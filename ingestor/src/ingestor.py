"""Ingestor service for Smog Watch Punjab.

- Every INGEST_INTERVAL_SECONDS fetches Open-Meteo weather + air-quality for 6 cities.
- Saves each API response EXACTLY as received under /staging/api/<source>/.
- Polls /staging/inbox for sensor CSVs (every INBOX_POLL_SECONDS).
- For every file: insert a row in `batches` (status=staged) BEFORE publishing one
  persistent message to the `batches` queue.
- On startup the queue is rebuilt from the DB (all status='staged' batches), so the
  queue and the database never drift apart after a restart.
- Prometheus metrics on :8000, health endpoint on :8001.
"""

import json
import logging
import os
import signal
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import pika
import psycopg2
import requests
from flask import Flask, Response
from pika.exceptions import AMQPError
from prometheus_client import Counter, start_http_server

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------
INGEST_INTERVAL = int(os.getenv("INGEST_INTERVAL_SECONDS", "300"))
INBOX_POLL_SECONDS = int(os.getenv("INBOX_POLL_SECONDS", "30"))
STAGING_ROOT = Path(os.getenv("STAGING_ROOT", "/staging"))
API_ROOT = STAGING_ROOT / "api"
INBOX_ROOT = STAGING_ROOT / "inbox"
INBOX_PROCESSED = STAGING_ROOT / "inbox_processed"

POSTGRES_DSN = (
    f"host={os.getenv('POSTGRES_HOST', 'postgres')} "
    f"port={os.getenv('POSTGRES_PORT', '5432')} "
    f"dbname={os.getenv('POSTGRES_DB', 'smog_watch')} "
    f"user={os.getenv('POSTGRES_USER', 'postgres')} "
    f"password={os.getenv('POSTGRES_PASSWORD', 'postgres')}"
)
RABBITMQ_HOST = os.getenv("RABBITMQ_HOST", "rabbitmq")
RABBITMQ_PORT = int(os.getenv("RABBITMQ_PORT", "5672"))
RABBITMQ_USER = os.getenv("RABBITMQ_DEFAULT_USER", "guest")
RABBITMQ_PASS = os.getenv("RABBITMQ_DEFAULT_PASS", "guest")
QUEUE = "batches"
DLQ = "batches.dlq"

CITIES = {
    "Lahore": (31.5497, 74.3436),
    "Faisalabad": (31.4504, 73.1350),
    "Multan": (30.1575, 71.5249),
    "Islamabad": (33.6844, 73.0479),
    "Karachi": (24.8607, 67.0011),
    "Peshawar": (34.0151, 71.5785),
}
API_SOURCES = {
    "weather": (
        "https://api.open-meteo.com/v1/forecast",
        {
            "hourly": "temperature_2m,relative_humidity_2m,wind_speed_10m,rain",
            "wind_speed_unit": "ms",
            "timezone": "UTC",
            "past_days": 1,
            "forecast_days": 1,
        },
    ),
    "air": (
        "https://air-quality-api.open-meteo.com/v1/air-quality",
        {
            "hourly": "pm10,pm2_5,ozone,nitrogen_dioxide,us_aqi",
            "timezone": "UTC",
            "past_days": 1,
            "forecast_days": 1,
        },
    ),
}

# --------------------------------------------------------------------------
# Logging and metrics
# --------------------------------------------------------------------------
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logging.getLogger("pika").setLevel(logging.WARNING)
logging.getLogger("werkzeug").setLevel(logging.WARNING)
log = logging.getLogger("ingestor")

BATCHES_STAGED = Counter("batches_staged_total", "Number of batches staged")
API_FAILURES = Counter("api_failures_total", "Number of API request failures")

stop_event = threading.Event()


# --------------------------------------------------------------------------
# Database
# --------------------------------------------------------------------------
@contextmanager
def db():
    """Postgres connection that commits on success and ALWAYS closes."""
    conn = psycopg2.connect(POSTGRES_DSN)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def insert_batch(batch_id: str, source: str, file_path: str) -> None:
    with db() as conn, conn.cursor() as cur:
        cur.execute(
            "INSERT INTO batches (batch_id, source, file_path, status) "
            "VALUES (%s, %s, %s, 'staged') ON CONFLICT (batch_id) DO NOTHING",
            (batch_id, source, file_path),
        )


# --------------------------------------------------------------------------
# RabbitMQ
# --------------------------------------------------------------------------
def rabbit_connection() -> pika.BlockingConnection:
    params = pika.ConnectionParameters(
        host=RABBITMQ_HOST,
        port=RABBITMQ_PORT,
        credentials=pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS),
        heartbeat=60,
        blocked_connection_timeout=30,
    )
    return pika.BlockingConnection(params)


def declare_queues(channel) -> None:
    """Idempotent. Arguments must stay identical to the existing queue."""
    channel.queue_declare(queue=DLQ, durable=True)
    channel.queue_declare(
        queue=QUEUE,
        durable=True,
        arguments={"x-dead-letter-exchange": "", "x-dead-letter-routing-key": DLQ},
    )


def declare_queues_with_retry(max_attempts: int = 12) -> None:
    backoff = 1
    for attempt in range(1, max_attempts + 1):
        try:
            conn = rabbit_connection()
            try:
                declare_queues(conn.channel())
            finally:
                conn.close()
            log.info("RabbitMQ queues declared (attempt %d)", attempt)
            return
        except (AMQPError, OSError) as exc:
            log.warning("RabbitMQ not ready (attempt %d): %s - retry in %ds", attempt, exc, backoff)
            time.sleep(backoff)
            backoff = min(backoff * 2, 15)
    raise RuntimeError("Failed to declare RabbitMQ queues after retries")


def _publish(channel, batch_id: str, source: str, file_path: str) -> None:
    channel.basic_publish(
        exchange="",
        routing_key=QUEUE,
        body=json.dumps({"batch_id": batch_id, "source": source, "file_path": file_path}),
        properties=pika.BasicProperties(delivery_mode=2, content_type="application/json"),
    )


def publish_batch(batch_id: str, source: str, file_path: str) -> bool:
    """Publish one persistent message (publisher confirms on). Returns success.
    On failure the batch stays 'staged' in the DB and is re-queued at next startup."""
    backoff = 1
    for attempt in range(1, 6):
        try:
            conn = rabbit_connection()
            try:
                ch = conn.channel()
                ch.confirm_delivery()
                _publish(ch, batch_id, source, file_path)
            finally:
                conn.close()
            return True
        except (AMQPError, OSError) as exc:
            log.warning("Publish failed (attempt %d): %s - retry in %ds", attempt, exc, backoff)
            time.sleep(backoff)
            backoff *= 2
    log.error("Could not publish batch %s; it stays 'staged' in the DB", batch_id)
    return False


def resync_queue_from_db() -> None:
    """Make the queue match the DB: purge ready messages, republish every
    batch with status='staged'. Batches being processed are not touched."""
    with db() as conn, conn.cursor() as cur:
        cur.execute("SELECT batch_id, source, file_path FROM batches WHERE status = 'staged' ORDER BY created_at")
        rows = cur.fetchall()
    conn = rabbit_connection()
    try:
        ch = conn.channel()
        declare_queues(ch)
        ch.confirm_delivery()
        ch.queue_purge(QUEUE)
        for batch_id, source, file_path in rows:
            _publish(ch, batch_id, source, file_path)
    finally:
        conn.close()
    log.info("Queue resynced from DB: %d staged batch(es) republished", len(rows))


# --------------------------------------------------------------------------
# API ingestion
# --------------------------------------------------------------------------
def fetch_raw(url: str, params: dict) -> str:
    """Return the response body EXACTLY as received (validated as JSON)."""
    backoff = 1
    for attempt in range(1, 6):
        try:
            resp = requests.get(url, params=params, timeout=30)
            resp.raise_for_status()
            resp.json()  # validate only; we store resp.text untouched
            return resp.text
        except (requests.RequestException, ValueError) as exc:
            API_FAILURES.inc()
            log.warning("API request failed (%s) attempt %d, retry in %ds", exc, attempt, backoff)
            time.sleep(backoff)
            backoff *= 2
    raise RuntimeError(f"Failed to fetch {url} after retries")


def ingest_api_cycle() -> None:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for city, (lat, lon) in CITIES.items():
        for source, (url, base_params) in API_SOURCES.items():
            if stop_event.is_set():
                return
            try:
                raw = fetch_raw(url, {**base_params, "latitude": lat, "longitude": lon})
            except RuntimeError as exc:
                log.error("%s fetch failed for %s: %s", source, city, exc)
                continue
            out_dir = API_ROOT / source
            out_dir.mkdir(parents=True, exist_ok=True)
            path = out_dir / f"{city}_{stamp}.json"
            path.write_text(raw, encoding="utf-8")
            batch_id = str(uuid.uuid4())
            insert_batch(batch_id, source, str(path))      # DB first
            publish_batch(batch_id, source, str(path))     # then queue
            BATCHES_STAGED.inc()
            log.info("Staged %s batch %s for %s", source, batch_id, city)


def periodic_task() -> None:
    while not stop_event.is_set():
        try:
            ingest_api_cycle()
        except Exception:
            log.exception("Unexpected error in ingest cycle")
        stop_event.wait(INGEST_INTERVAL)


# --------------------------------------------------------------------------
# Sensor CSV inbox polling
# --------------------------------------------------------------------------
def poll_inbox() -> None:
    """Every INBOX_POLL_SECONDS: each *.csv becomes a batch(source='sensor').
    The batch stores the FINAL path (inbox_processed) because that is where
    the worker will read it. *.tmp files are ignored."""
    while not stop_event.is_set():
        try:
            files = sorted(p for p in INBOX_ROOT.iterdir() if p.is_file() and p.suffix.lower() == ".csv")
            if files:
                log.info("Scan found %d CSV(s) in inbox", len(files))
            for csv_path in files:
                dest = INBOX_PROCESSED / csv_path.name
                batch_id = str(uuid.uuid4())
                insert_batch(batch_id, "sensor", str(dest))   # DB first
                csv_path.replace(dest)                        # move (overwrites on replay)
                publish_batch(batch_id, "sensor", str(dest))  # then queue
                BATCHES_STAGED.inc()
                log.info("Staged sensor batch %s from %s", batch_id, csv_path.name)
        except Exception:
            log.exception("Error scanning inbox")
        stop_event.wait(INBOX_POLL_SECONDS)


# --------------------------------------------------------------------------
# Health endpoint and main
# --------------------------------------------------------------------------
app = Flask(__name__)


@app.route("/health")
def health():
    return Response("OK", status=200)


def main() -> None:
    signal.signal(signal.SIGTERM, lambda *_: stop_event.set())
    signal.signal(signal.SIGINT, lambda *_: stop_event.set())

    for d in (INBOX_ROOT, INBOX_PROCESSED, API_ROOT, STAGING_ROOT / "reports"):
        d.mkdir(parents=True, exist_ok=True)

    # Health + metrics first, so a slow network never makes the container unhealthy.
    threading.Thread(
        target=lambda: app.run(host="0.0.0.0", port=8001, debug=False), daemon=True
    ).start()
    start_http_server(8000)
    log.info("Prometheus metrics server started on :8000")

    declare_queues_with_retry()
    try:
        resync_queue_from_db()
    except (AMQPError, OSError):
        log.exception("Queue resync failed; continuing")

    poller = threading.Thread(target=poll_inbox, daemon=True)
    poller.start()
    try:
        periodic_task()
    finally:
        stop_event.set()
        poller.join(timeout=5)
        log.info("Ingestor stopped")


if __name__ == "__main__":
    main()