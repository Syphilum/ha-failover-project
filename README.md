# HA Active-Passive Failover Project

Arsitektur High Availability **Active-Passive Failover** berbasis Docker Compose dengan **HAProxy**, dua instance **FastAPI** (`backend-primary` dan `backend-standby`), **PostgreSQL** dan **Redis** bersama, **alert-monitor** untuk notifikasi **WhatsApp (Fonnte)**, dashboard **React + Vite + Tailwind + Recharts**, observabilitas **Prometheus + Grafana**, serta skenario pengujian beban **Apache JMeter 300 user**.

## Arsitektur

Frontend (`:3000`) / JMeter 300 User -> HAProxy (`:8080`) -> `backend-primary` (prioritas utama) atau `backend-standby` (backup) -> PostgreSQL + Redis.

| Service | Container | Port Host | Peran |
| :--- | :--- | :--- | :--- |
| `haproxy` | `lb-haproxy` | `8080`, `8404` | Load balancer active-passive, Stats UI (`/stats`), `/metrics` |
| `backend-primary` | `be-primary` | `8001` | FastAPI Backend 1 (prioritas utama) |
| `backend-standby` | `be-standby` | `8002` | FastAPI Backend 2 (standby / backup) |
| `postgres` | `db-postgres` | `5432` | Database bersama (`items`, `failover_events`) |
| `redis` | `cache-redis` | `6379` | Tracking active requests, mode chaos, cooldown, hit counter |
| `alert-monitor` | `wa-alert-monitor` | - | Health check paralel & push notifikasi WhatsApp (Fonnte) |
| `frontend` | `fe-dashboard` | `3000` | Dashboard monitoring, CRUD, grafik real-time, panel chaos |
| `prometheus` | `obs-prometheus` | `9090` | Pengumpul metrik HAProxy & backend |
| `grafana` | `obs-grafana` | `3001` | Visualisasi metrik (`admin` / `admin`) |

## Persiapan & Menjalankan

1. Salin file konfigurasi environment:

```bash
cp .env.example .env
```

2. Isi `FONNTE_TOKEN` dan `WA_TARGET` (format `628xxxxxxxxxx`) di `.env`. Jika dikosongkan, sistem tetap mencatat event di database dan menampilkan log `[DRY-RUN WA]` tanpa error.

3. Bangun dan jalankan seluruh service:

```bash
docker compose up -d --build
docker compose ps
```

4. Akses layanan:
   - Dashboard Frontend: `http://localhost:3000`
   - HAProxy Stats UI: `http://localhost:8404/stats`
   - Grafana: `http://localhost:3001` (login `admin` / `admin`)
   - Prometheus: `http://localhost:9090`

## Uji Token WhatsApp (Opsional)

```bash
curl -X POST https://api.fonnte.com/send   -H "Authorization: TOKEN_FONNTE_KAMU"   -d "target=6281234567890"   -d "message=Tes koneksi alert failover HAProxy."
```

## Load Test Apache JMeter (300 User)

```bash
jmeter -n -t jmeter/failover_load_test.jmx -l jmeter/results.jtl -e -o jmeter/report
```

Buka `jmeter/report/index.html` setelah pengujian selesai untuk melihat laporan HTML.

## Skenario Demo Failover

- **Normal (0-40s):** Seluruh traffic 300 user ditangani `backend-primary`.
- **Crash (40s):** Jalankan `docker stop be-primary` atau klik **Simulasi Crash** di dashboard. HAProxy mengalihkan traffic ke `backend-standby` dalam ~2 detik dan `alert-monitor` mengirim alert WhatsApp.
- **Nol Kehilangan Data (60s):** Tambahkan item baru lewat form dashboard; data tersimpan di PostgreSQL lewat `backend-standby`.
- **Recovery & Failback (100s):** Jalankan `docker start be-primary` atau klik **Normal / Pulihkan**. Traffic otomatis kembali ke `backend-primary` dan alert `[PEMULIHAN]` dikirim ke WhatsApp.
- **Overload:** Klik **Simulasi Overload** atau turunkan `OVERLOAD_THRESHOLD` di `.env` lalu restart `backend-primary`.

## Upload ke GitHub

```bash
git init
git add .
git commit -m "feat: HA active-passive failover with HAProxy, FastAPI, WA alerts, React, and JMeter"
git branch -M main
git remote add origin https://github.com/USERNAME/REPO.git
git push -u origin main
```

File `.env`, `node_modules/`, `jmeter/results.jtl`, dan `jmeter/report/` sudah diabaikan otomatis melalui `.gitignore`.

## Membersihkan Stack

```bash
docker compose down -v
```
