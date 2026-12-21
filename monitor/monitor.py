import os
import time
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import create_engine, text

DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://hauser:hapassword123@postgres:5432/hadb")
FONNTE_TOKEN = os.getenv("FONNTE_TOKEN", "").strip()
WA_TARGET = os.getenv("WA_TARGET", "").strip()
POLL_INTERVAL_SEC = float(os.getenv("POLL_INTERVAL_SEC", "2"))
PRIMARY_HEALTH_URL = os.getenv("PRIMARY_HEALTH_URL", "http://backend-primary:8000/health")
STANDBY_HEALTH_URL = os.getenv("STANDBY_HEALTH_URL", "http://backend-standby:8000/health")

FAIL_THRESHOLD = 2
RECOVERY_THRESHOLD = 2
WITA = timezone(timedelta(hours=8))

engine = create_engine(DATABASE_URL, pool_pre_ping=True)

NODES = [
    {"id": "backend-primary", "url": PRIMARY_HEALTH_URL, "role": "primary"},
    {"id": "backend-standby", "url": STANDBY_HEALTH_URL, "role": "standby"},
]

states = {
    node["id"]: {
        "state": None,
        "pending_state": None,
        "streak": 0,
    }
    for node in NODES
}


def wait_for_db():
    for attempt in range(30):
        try:
            with engine.begin() as conn:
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
            print("[monitor] Database siap.")
            return
        except Exception as exc:
            print(f"[monitor] Menunggu database ({attempt + 1}/30): {exc}")
            time.sleep(2)
    raise RuntimeError("Database tidak dapat dihubungi")


def send_whatsapp(message: str):
    if not FONNTE_TOKEN or not WA_TARGET:
        print(f"[monitor][DRY-RUN WA] {message}")
        return False, "TOKEN_NOT_CONFIGURED"

    try:
        resp = httpx.post(
            "https://api.fonnte.com/send",
            headers={"Authorization": FONNTE_TOKEN},
            data={"target": WA_TARGET, "message": message},
            timeout=10.0,
        )
        ok = resp.status_code == 200
        try:
            body = resp.json()
            if isinstance(body, dict) and "status" in body:
                ok = ok and bool(body.get("status"))
        except Exception:
            pass
        print(f"[monitor][WA status={resp.status_code}] {resp.text}")
        return ok, f"HTTP {resp.status_code}: {resp.text[:200]}"
    except Exception as exc:
        print(f"[monitor][WA ERROR] {exc}")
        return False, str(exc)[:200]


def record_event(node_id: str, prev_state: str, curr_state: str, reason: str, wa_sent: bool, wa_response: str):
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                INSERT INTO failover_events (node_id, previous_state, current_state, reason, wa_sent, wa_response)
                VALUES (:node_id, :prev, :curr, :reason, :wa_sent, :wa_response)
                """
            ),
            {
                "node_id": node_id,
                "prev": prev_state,
                "curr": curr_state,
                "reason": reason,
                "wa_sent": wa_sent,
                "wa_response": wa_response,
            },
        )


def build_message(node_id: str, role: str, prev_state: str, curr_state: str, reason: str):
    ts = datetime.now(WITA).strftime("%Y-%m-%d %H:%M:%S WITA")
    if node_id == "backend-primary":
        if curr_state == "DOWN":
            return (
                f"[ALERT KRITIS] {node_id} CRASH / DOWN\n"
                f"Waktu: {ts}\n"
                f"Status: {prev_state} -> {curr_state}\n"
                f"Penyebab: {reason}\n"
                f"Aksi LB: Traffic dialihkan otomatis ke backend-standby."
            )
        if curr_state == "OVERLOADED":
            return (
                f"[PERINGATAN OVERLOAD] {node_id} kelebihan beban\n"
                f"Waktu: {ts}\n"
                f"Status: {prev_state} -> {curr_state}\n"
                f"Penyebab: {reason}\n"
                f"Aksi LB: Traffic dialihkan sementara ke backend-standby."
            )
        return (
            f"[PEMULIHAN] {node_id} kembali NORMAL\n"
            f"Waktu: {ts}\n"
            f"Status: {prev_state} -> {curr_state}\n"
            f"Aksi LB: Traffic diprioritaskan kembali ke backend-primary."
        )

    return (
        f"[STANDBY ALERT] {node_id} ({role}) berubah status\n"
        f"Waktu: {ts}\n"
        f"Status: {prev_state} -> {curr_state}\n"
        f"Penyebab: {reason}"
    )


def probe(url: str):
    try:
        resp = httpx.get(url, timeout=2.5)
        if resp.status_code == 200:
            return "UP", "health_ok"
        data = {}
        try:
            data = resp.json()
        except Exception:
            pass
        status = data.get("status", "down")
        reason = data.get("reason", f"http_{resp.status_code}")
        if status == "overloaded":
            return "OVERLOADED", reason
        return "DOWN", reason
    except Exception as exc:
        return "DOWN", exc.__class__.__name__


def main():
    wait_for_db()
    print("[monitor] Mulai memantau backend-primary dan backend-standby...")

    while True:
        for node in NODES:
            node_id = node["id"]
            observed, reason = probe(node["url"])
            tracker = states[node_id]

            if tracker["state"] is None:
                if observed == "UP":
                    tracker["state"] = "UP"
                    print(f"[monitor] Baseline awal {node_id}: UP")
                else:
                    tracker["streak"] += 1
                    if tracker["streak"] >= 5:
                        tracker["state"] = observed
                        tracker["streak"] = 0
                        print(f"[monitor] Baseline awal {node_id}: {observed} ({reason})")
                continue

            if observed == tracker["state"]:
                tracker["pending_state"] = None
                tracker["streak"] = 0
                continue

            if observed == tracker["pending_state"]:
                tracker["streak"] += 1
            else:
                tracker["pending_state"] = observed
                tracker["streak"] = 1

            needed = RECOVERY_THRESHOLD if observed == "UP" else FAIL_THRESHOLD
            if tracker["streak"] >= needed:
                prev_state = tracker["state"]
                tracker["state"] = observed
                tracker["pending_state"] = None
                tracker["streak"] = 0

                msg = build_message(node_id, node["role"], prev_state, observed, reason)
                wa_sent, wa_response = send_whatsapp(msg)
                record_event(node_id, prev_state, observed, reason, wa_sent, wa_response)
                print(f"[monitor] TRANSISI {node_id}: {prev_state} -> {observed} ({reason})")

        time.sleep(POLL_INTERVAL_SEC)


if __name__ == "__main__":
    main()
