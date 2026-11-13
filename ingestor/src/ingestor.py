# ingestor/src/ingestor.py
"""Ingestor service

- Periodically fetches Open‑Meteo weather and air‑quality APIs for configured cities.
- Saves raw JSON responses to the shared ``/staging`` volume.
- Inserts a row into the ``batches`` table (status=staged).
- Publishes a persistent RabbitMQ message for the batch.
- Watches ``/staging/inbox`` for sensor CSV files and treats each new file as a batch.
- Exposes Prometheus metrics and a simple health endpoint.
"""

import os
import json
import uuid
import time
import logging
import asyncio
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Dict

import requests
import psycopg2
from psycopg2.extras import RealDictCursor
import pika
from prometheus_client import Counter, start_http_server
from watchdog.observers import Observer
from watchdog.events import FileSystemEventHandler

# ---------------------------------------------------------------------------
# Configuration (environment variables)
# ---------------------------------------------------------------------------
INGEST_INTERVAL = int(os.getenv("INGEST_INTERVAL_SECONDS", "300"))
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

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
    handlers=[logging.StreamHandler()],
)
log = logging.getLogger("ingestor")

# ---------------------------------------------------------------------------
# Prometheus metrics
# ---------------------------------------------------------------------------
BATCHES_STAGED = Counter("batches_staged_total", "Number of batches staged")
API_FAILURES = Counter("api_failures_total", "Number of API request failures")

# ---------------------------------------------------------------------------
# Helper utilities
# ---------------------------------------------------------------------------
CITIES = {
    "Lahore": (31.5497, 74.3436),
    "Faisalabad": (31.4504, 73.1350),
    "Multan": (30.1575, 71.5249),
    "Islamabad": (33.6844, 73.0479),
    "Karachi": (24.8607, 67.0011),
    "Peshawar": (34.0151, 71.5785),
}

WEATHER_URL = "https://api.open-meteo.com/v1/forecast"
AIR_URL = "https://air-quality-api.open-meteo.com/v1/air-quality"

# ---------------------------------------------------------------------------
# Database helper
# ---------------------------------------------------------------------------

def get_pg_conn():
    return psycopg2.connect(POSTGRES_DSN, cursor_factory=RealDictCursor)

def insert_batch(conn, batch_id: str, source: str, file_path: str) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO batches (batch_id, source, file_path, status)
            VALUES (%s, %s, %s, 'staged')
            """,
            (batch_id, source, file_path),
        )
    conn.commit()

# ---------------------------------------------------------------------------
# RabbitMQ helper
# ---------------------------------------------------------------------------

def get_rabbit_channel():
    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    params = pika.ConnectionParameters(host=RABBITMQ_HOST, port=RABBITMQ_PORT, credentials=credentials)
    connection = pika.BlockingConnection(params)
    channel = connection.channel()
    # Declare main queue and dead‑letter queue
    channel.queue_declare(queue="batches", durable=True, arguments={
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": "batches.dlq",
    })
    channel.queue_declare(queue="batches.dlq", durable=True)
    return channel, connection

def publish_batch(channel, batch_id: str, source: str, file_path: str) -> None:
    message = json.dumps({"batch_id": batch_id, "source": source, "file_path": file_path})
    channel.basic_publish(
        exchange="",
        routing_key="batches",
        body=message,
        properties=pika.BasicProperties(delivery_mode=2),  # persistent
    )

# ---------------------------------------------------------------------------
# API fetcher
# ---------------------------------------------------------------------------

def fetch_json(url: str, params: Dict) -> Dict:
    backoff = 1
    for attempt in range(5):
        try:
            resp = requests.get(url, params=params, timeout=10)
            resp.raise_for_status()
            return resp.json()
        except Exception as e:
            API_FAILURES.inc()
            log.warning("API request failed (%s) – attempt %s – retrying in %s sec", e, attempt + 1, backoff)
            time.sleep(backoff)
            backoff *= 2
    raise RuntimeError(f"Failed to fetch {url} after retries")

def ingest_weather_and_air():
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for city, (lat, lon) in CITIES.items():
        # --- Weather ---
        weather_params = {
            "latitude": lat,
            "longitude": lon,
            "hourly": "temperature_2m,relative_humidity_2m,wind_speed_10m,rain",
            "wind_speed_unit": "ms",
            "timezone": "UTC",
            "past_days": 1,
            "forecast_days": 1,
        }
        try:
            weather_json = fetch_json(WEATHER_URL, weather_params)
        except Exception as exc:
            log.error("Weather fetch failed for %s: %s", city, exc)
            continue
        # Save raw file
        weather_dir = API_ROOT / "weather"
        weather_dir.mkdir(parents=True, exist_ok=True)
        weather_file = weather_dir / f"{city}_{timestamp}.json"
        weather_file.write_text(json.dumps(weather_json, ensure_ascii=False))
        batch_id = str(uuid.uuid4())
        # DB & RabbitMQ
        with get_pg_conn() as conn:
            insert_batch(conn, batch_id, "weather", str(weather_file))
        channel, conn_rmq = get_rabbit_channel()
        publish_batch(channel, batch_id, "weather", str(weather_file))
        channel.close()
        conn_rmq.close()
        BATCHES_STAGED.inc()
        log.info("Staged weather batch %s for %s", batch_id, city)

        # --- Air quality ---
        air_params = {
            "latitude": lat,
            "longitude": lon,
            "hourly": "pm10,pm2_5,ozone,nitrogen_dioxide,us_aqi",
            "timezone": "UTC",
            "past_days": 1,
            "forecast_days": 1,
        }
        try:
            air_json = fetch_json(AIR_URL, air_params)
        except Exception as exc:
            log.error("Air fetch failed for %s: %s", city, exc)
            continue
        air_dir = API_ROOT / "air"
        air_dir.mkdir(parents=True, exist_ok=True)
        air_file = air_dir / f"{city}_{timestamp}.json"
        air_file.write_text(json.dumps(air_json, ensure_ascii=False))
        batch_id = str(uuid.uuid4())
        with get_pg_conn() as conn:
            insert_batch(conn, batch_id, "air", str(air_file))
        channel, conn_rmq = get_rabbit_channel()
        publish_batch(channel, batch_id, "air", str(air_file))
        channel.close()
        conn_rmq.close()
        BATCHES_STAGED.inc()
        log.info("Staged air batch %s for %s", batch_id, city)

# ---------------------------------------------------------------------------
# Sensor CSV watcher
# ---------------------------------------------------------------------------
class InboxHandler(FileSystemEventHandler):
    def __init__(self):
        super().__init__()

    def on_created(self, event):
        if event.is_directory:
            return
        path = Path(event.src_path)
        if path.suffix.lower() != ".csv":
            return
        log.info("Detected new sensor CSV: %s", path)
        try:
            self.process_csv(path)
        except Exception as exc:
            log.exception("Failed processing sensor CSV %s: %s", path, exc)

    def process_csv(self, csv_path: Path):
        # Move original to processed folder after handling
        batch_id = str(uuid.uuid4())
        with get_pg_conn() as conn:
            insert_batch(conn, batch_id, "sensor", str(csv_path))
        channel, conn_rmq = get_rabbit_channel()
        publish_batch(channel, batch_id, "sensor", str(csv_path))
        channel.close()
        conn_rmq.close()
        BATCHES_STAGED.inc()
        # Ensure processed folder exists
        INBOX_PROCESSED.mkdir(parents=True, exist_ok=True)
        dest = INBOX_PROCESSED / csv_path.name
        csv_path.replace(dest)
        log.info("Batch %s queued for sensor CSV %s", batch_id, csv_path.name)

def start_watcher():
    INBOX_ROOT.mkdir(parents=True, exist_ok=True)
    event_handler = InboxHandler()
    observer = Observer()
    observer.schedule(event_handler, str(INBOX_ROOT), recursive=False)
    observer.start()
    log.info("Started inbox watcher on %s", INBOX_ROOT)
    return observer

# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------

def periodic_task(stop_event: threading.Event):
    while not stop_event.is_set():
        try:
            ingest_weather_and_air()
        except Exception as exc:
            log.exception("Unexpected error in ingest loop: %s", exc)
        # Sleep until next interval or until stopped
        stop_event.wait(INGEST_INTERVAL)

def start_metrics_server():
    # Expose metrics on port 8000 (same port used for health check).
    start_http_server(8000)
    log.info("Prometheus metrics server started on :8000")

# Simple health endpoint using Flask (optional – we can rely on TCP connect)
from flask import Flask, Response
app = Flask(__name__)

@app.route("/health")
def health():
    return Response("OK", status=200)

def run_flask():
    # Run Flask in a separate thread – it will also serve /metrics because start_http_server runs on the same port.
    app.run(host="0.0.0.0", port=8001, debug=False)

def main():
    stop_event = threading.Event()
    # Start background services
    start_metrics_server()
    flask_thread = threading.Thread(target=run_flask, daemon=True)
    flask_thread.start()
    observer = start_watcher()
    # Start periodic ingestion loop
    try:
        periodic_task(stop_event)
    finally:
        stop_event.set()
        observer.stop()
        observer.join()
        log.info("Ingestor shutting down gracefully")

if __name__ == "__main__":
    main()
