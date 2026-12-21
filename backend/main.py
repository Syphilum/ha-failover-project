import asyncio
import os
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

import redis
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, generate_latest
from pydantic import BaseModel, Field
from sqlalchemy import create_engine, text
from sqlalchemy.pool import QueuePool

NODE_ID = os.getenv("NODE_ID", "backend-primary")
NODE_ROLE = os.getenv("NODE_ROLE", "primary")
DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://hauser:hapassword123@postgres:5432/hadb")
REDIS_URL = os.getenv("REDIS_URL", "redis://redis:6379/0")
OVERLOAD_THRESHOLD = int(os.getenv("OVERLOAD_THRESHOLD", "45"))
OVERLOAD_COOLDOWN_SEC = int(os.getenv("OVERLOAD_COOLDOWN_SEC", "12"))

WITA = timezone(timedelta(hours=8))

MODE_KEY = f"node:{NODE_ID}:mode"
INFLIGHT_KEY = f"node:{NODE_ID}:inflight"
COOLDOWN_KEY = f"node:{NODE_ID}:cooldown_until"
HITS_KEY = f"hits:{NODE_ID}"

engine = create_engine(
    DATABASE_URL,
    poolclass=QueuePool,
    pool_size=20,
    max_overflow=30,
    pool_pre_ping=True,
)

redis_client = redis.Redis.from_url(REDIS_URL, decode_responses=True, max_connections=200)

REQ_COUNTER = Counter("app_requests_total", "Total HTTP requests", ["node", "path", "status"])
REQ_LATENCY = Histogram("app_request_duration_seconds", "Request duration seconds", ["node", "path"])
ACTIVE_GAUGE = Gauge("app_active_requests", "Active in-flight requests", ["node"])


def init_db():
    for attempt in range(20):
        try:
            with engine.begin() as conn:
                conn.execute(
                    text(
                        """
                        CREATE TABLE IF NOT EXISTS items (
                            id SERIAL PRIMARY KEY,
                            name TEXT NOT NULL,
                            category TEXT NOT NULL,
                            price NUMERIC(12, 2) NOT NULL,
                            served_by TEXT NOT NULL,
                            created_at TIMESTAMPTZ DEFAULT NOW()
                        )
                        """
                    )
                )
                conn.execute(
                    text(
                        """
                        CREATE TABLE IF NOT EXISTS failover_events (
                            id SERIAL PRIMARY KEY,
                            node_id TEXT NOT NULL,
                            previous_state TEXT NOT NULL,
                            current_state TEXT NOT NULL,
                            reason TEXT NOT NULL,
                            wa_sent BOOLEAN DEFAULT FALSE,
                            wa_response TEXT,
                            created_at TIMESTAMPTZ DEFAULT NOW()
                        )
                        """
                    )
                )
            return
        except Exception:
            if attempt == 19:
                raise
            time.sleep(2)


def get_active_count():
    now = time.time()
    try:
        pipe = redis_client.pipeline()
        pipe.zremrangebyscore(INFLIGHT_KEY, "-inf", now - 15)
        pipe.zcard(INFLIGHT_KEY)
        _, count = pipe.execute()
        return int(count)
    except Exception:
        return 0


def get_node_mode():
    try:
        return redis_client.get(MODE_KEY) or "normal"
    except Exception:
        return "normal"


def get_cooldown_remaining():
    try:
        until = float(redis_client.get(COOLDOWN_KEY) or 0)
        return max(0.0, round(until - time.time(), 1))
    except Exception:
        return 0.0


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    try:
        redis_client.setnx(MODE_KEY, "normal")
        redis_client.setnx("hits:backend-primary", 0)
        redis_client.setnx("hits:backend-standby", 0)
    except Exception:
        pass
    yield


app = FastAPI(title=f"HA API ({NODE_ID})", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Served-By", "X-Node-Role"],
)


class ItemCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    category: str = Field(min_length=1, max_length=60)
    price: float = Field(gt=0)


@app.middleware("http")
async def track_requests(request: Request, call_next):
    path = request.url.path
    is_probe = path.startswith("/health") or path.startswith("/metrics") or path.startswith("/admin")
    req_id = str(uuid.uuid4())
    start = time.time()

    if not is_probe:
        try:
            pipe = redis_client.pipeline()
            pipe.zadd(INFLIGHT_KEY, {req_id: start})
            pipe.zremrangebyscore(INFLIGHT_KEY, "-inf", start - 15)
            pipe.zcard(INFLIGHT_KEY)
            _, _, count = pipe.execute()
            ACTIVE_GAUGE.labels(node=NODE_ID).set(count)
            if count >= OVERLOAD_THRESHOLD and get_node_mode() == "normal":
                redis_client.set(
                    COOLDOWN_KEY,
                    str(time.time() + OVERLOAD_COOLDOWN_SEC),
                    ex=OVERLOAD_COOLDOWN_SEC + 5,
                )
        except Exception:
            pass

    try:
        response = await call_next(request)
    finally:
        if not is_probe:
            try:
                redis_client.zrem(INFLIGHT_KEY, req_id)
                ACTIVE_GAUGE.labels(node=NODE_ID).set(get_active_count())
            except Exception:
                pass

    elapsed = time.time() - start
    if not is_probe:
        REQ_COUNTER.labels(node=NODE_ID, path=path, status=str(response.status_code)).inc()
        REQ_LATENCY.labels(node=NODE_ID, path=path).observe(elapsed)

    response.headers["X-Served-By"] = NODE_ID
    response.headers["X-Node-Role"] = NODE_ROLE
    return response


@app.get("/health")
async def health():
    mode = get_node_mode()
    active = get_active_count()
    cooldown_left = get_cooldown_remaining()

    payload = {
        "node": NODE_ID,
        "role": NODE_ROLE,
        "mode": mode,
        "active_requests": active,
        "threshold": OVERLOAD_THRESHOLD,
        "cooldown_remaining": cooldown_left,
        "timestamp": datetime.now(WITA).isoformat(),
    }

    if mode == "crash":
        payload["status"] = "down"
        payload["reason"] = "simulated_crash"
        return JSONResponse(status_code=503, content=payload)

    if mode == "overload":
        payload["status"] = "overloaded"
        payload["reason"] = "simulated_overload"
        return JSONResponse(status_code=503, content=payload)

    if active >= OVERLOAD_THRESHOLD or cooldown_left > 0:
        payload["status"] = "overloaded"
        payload["reason"] = f"threshold_exceeded ({active}/{OVERLOAD_THRESHOLD})"
        return JSONResponse(status_code=503, content=payload)

    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception as exc:
        payload["status"] = "down"
        payload["reason"] = f"db_error: {str(exc)}"
        return JSONResponse(status_code=503, content=payload)

    payload["status"] = "up"
    return JSONResponse(status_code=200, content=payload)


@app.get("/metrics")
async def metrics():
    ACTIVE_GAUGE.labels(node=NODE_ID).set(get_active_count())
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.get("/api/work")
async def work(delay_ms: int = Query(default=50, ge=0, le=3000)):
    mode = get_node_mode()
    if mode == "crash":
        raise HTTPException(status_code=503, detail="node crashed")

    effective_delay = max(delay_ms, 600) if mode == "overload" else delay_ms
    if effective_delay > 0:
        await asyncio.sleep(effective_delay / 1000.0)

    try:
        hits = redis_client.incr(HITS_KEY)
    except Exception:
        hits = 0

    return {
        "status": "ok",
        "served_by": NODE_ID,
        "role": NODE_ROLE,
        "delay_ms": effective_delay,
        "node_hits": hits,
        "active_requests": get_active_count(),
        "timestamp": datetime.now(WITA).isoformat(),
    }


@app.get("/api/info")
def info():
    total_items = 0
    hits_primary = 0
    hits_standby = 0
    try:
        cached = redis_client.get("cache:total_items")
        if cached is not None:
            total_items = int(cached)
        else:
            with engine.connect() as conn:
                total_items = int(conn.execute(text("SELECT COUNT(*) FROM items")).scalar() or 0)
            redis_client.set("cache:total_items", total_items, ex=2)
        hits_primary = int(redis_client.get("hits:backend-primary") or 0)
        hits_standby = int(redis_client.get("hits:backend-standby") or 0)
    except Exception:
        pass

    return {
        "node": NODE_ID,
        "role": NODE_ROLE,
        "mode": get_node_mode(),
        "active_requests": get_active_count(),
        "threshold": OVERLOAD_THRESHOLD,
        "cooldown_remaining": get_cooldown_remaining(),
        "total_items": total_items,
        "hits_primary": hits_primary,
        "hits_standby": hits_standby,
        "server_time": datetime.now(WITA).isoformat(),
    }


@app.get("/api/items")
def list_items():
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                """
                SELECT id, name, category, price, served_by, created_at
                FROM items
                ORDER BY id DESC
                LIMIT 50
                """
            )
        ).mappings().all()
    items = [
        {
            "id": r["id"],
            "name": r["name"],
            "category": r["category"],
            "price": float(r["price"]),
            "served_by": r["served_by"],
            "created_at": r["created_at"].astimezone(WITA).isoformat(),
        }
        for r in rows
    ]
    return {"served_by": NODE_ID, "items": items}


@app.post("/api/items", status_code=201)
def create_item(payload: ItemCreate):
    with engine.begin() as conn:
        row = conn.execute(
            text(
                """
                INSERT INTO items (name, category, price, served_by)
                VALUES (:name, :category, :price, :served_by)
                RETURNING id, name, category, price, served_by, created_at
                """
            ),
            {
                "name": payload.name.strip(),
                "category": payload.category.strip(),
                "price": payload.price,
                "served_by": NODE_ID,
            },
        ).mappings().one()
    try:
        redis_client.delete("cache:total_items")
        redis_client.incr(HITS_KEY)
    except Exception:
        pass
    return {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "price": float(row["price"]),
        "served_by": row["served_by"],
        "created_at": row["created_at"].astimezone(WITA).isoformat(),
    }


@app.delete("/api/items/{item_id}")
def delete_item(item_id: int):
    with engine.begin() as conn:
        result = conn.execute(text("DELETE FROM items WHERE id = :id"), {"id": item_id})
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="item not found")
    try:
        redis_client.delete("cache:total_items")
    except Exception:
        pass
    return {"deleted": item_id, "served_by": NODE_ID}


@app.get("/api/events")
def list_events():
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                """
                SELECT id, node_id, previous_state, current_state, reason, wa_sent, wa_response, created_at
                FROM failover_events
                ORDER BY id DESC
                LIMIT 50
                """
            )
        ).mappings().all()
    events = [
        {
            "id": r["id"],
            "node_id": r["node_id"],
            "previous_state": r["previous_state"],
            "current_state": r["current_state"],
            "reason": r["reason"],
            "wa_sent": r["wa_sent"],
            "wa_response": r["wa_response"],
            "created_at": r["created_at"].astimezone(WITA).isoformat(),
        }
        for r in rows
    ]
    return {"served_by": NODE_ID, "events": events}


@app.get("/admin/status")
async def admin_status():
    return {
        "node": NODE_ID,
        "role": NODE_ROLE,
        "mode": get_node_mode(),
        "active_requests": get_active_count(),
        "threshold": OVERLOAD_THRESHOLD,
        "cooldown_remaining": get_cooldown_remaining(),
        "timestamp": datetime.now(WITA).isoformat(),
    }


@app.post("/admin/mode")
async def set_mode(target: str = Query(..., pattern="^(normal|overload|crash)$")):
    redis_client.set(MODE_KEY, target)
    if target == "normal":
        redis_client.delete(COOLDOWN_KEY)
    return {"node": NODE_ID, "mode": target, "updated_at": datetime.now(WITA).isoformat()}
