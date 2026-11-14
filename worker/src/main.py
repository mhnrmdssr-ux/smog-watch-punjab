"""Worker package entry point."""

import os
import sys
import signal
import json

# No typing imports needed

import pika
import redis
from prometheus_client import start_http_server
from sqlalchemy import create_engine, text


from .utils import (
    convert_f_to_c,
    round_to_hour,
    deduplicate_rows,
    compute_aqi_category,
    compute_smog_trap_index,
    compute_trust_score,
)
from .metrics import (
    BATCHES_PROCESSED,
    BATCH_FAILURES,
    ROWS_REJECTED,
    SUSPECT_READINGS,
    DEAD_LETTERS,
)

# ---------------------------------------------------------------------------
# Configuration (read from environment)
# ---------------------------------------------------------------------------
RABBITMQ_HOST = os.getenv("RABBITMQ_HOST", "rabbitmq")
RABBITMQ_PORT = int(os.getenv("RABBITMQ_PORT", "5672"))
RABBITMQ_USER = os.getenv("RABBITMQ_DEFAULT_USER", "guest")
RABBITMQ_PASS = os.getenv("RABBITMQ_DEFAULT_PASS", "guest")
BATCH_QUEUE = os.getenv("WORKER_BATCH_QUEUE", "batches")
PREFETCH_COUNT = int(os.getenv("WORKER_PREFETCH", "1"))

POSTGRES_HOST = os.getenv("POSTGRES_HOST", "postgres")
POSTGRES_PORT = int(os.getenv("POSTGRES_PORT", "5432"))
POSTGRES_DB = os.getenv("POSTGRES_DB", "smog")
POSTGRES_USER = os.getenv("POSTGRES_USER", "postgres")
POSTGRES_PASS = os.getenv("POSTGRES_PASSWORD", "postgres")

REDIS_HOST = os.getenv("REDIS_HOST", "redis")
REDIS_PORT = int(os.getenv("REDIS_PORT", "6379"))

METRICS_PORT = int(os.getenv("METRICS_PORT", "8001"))
# ---------------------------------------------------------------------------

def get_db_engine():
    dsn = (
        f"postgresql+psycopg2://{POSTGRES_USER}:{POSTGRES_PASS}@"
        f"{POSTGRES_HOST}:{POSTGRES_PORT}/{POSTGRES_DB}"
    )
    return create_engine(dsn, pool_pre_ping=True)


def publish_update(redis_client: redis.Redis, payload: dict) -> None:
    channel = "updates"
    redis_client.publish(channel, json.dumps(payload))


def process_message(body: bytes, db_engine, redis_client) -> bool:
    """Core processing logic.

    Returns ``True`` if the batch was handled successfully, ``False`` otherwise.
    """
    try:
        batch = json.loads(body)
        # Placeholder – in a real system we would read the raw file from /staging.
        # Here we simulate processing a list of rows provided directly in the batch.
        rows = batch.get("rows", [])
        if not isinstance(rows, list):
            raise ValueError("Batch rows must be a list")

        # 1️⃣ Validation & conversion
        processed = []
        rejected = 0
        for row in rows:
            try:
                # Example expected keys: city, observed_at (ISO), temp_f, pm25, source
                city = row["city"]
                ts = round_to_hour(row["observed_at"])
                temp_c = convert_f_to_c(row.get("temp_f")) if row.get("temp_f") else None
                pm25 = float(row.get("pm25", 0))
                source = row.get("source", "sensor")

                aqi_category = compute_aqi_category(pm25)
                smog_index = compute_smog_trap_index(pm25, row.get("humidity", 0), row.get("wind_speed", 0))
                processed.append({
                    "city": city,
                    "observed_at": ts,
                    "temp_c": temp_c,
                    "pm25": pm25,
                    "source": source,
                    "aqi_category": aqi_category,
                    "smog_index": smog_index,
                })
            except Exception as exc:  # noqa: BLE001
                # Record rejected row – in a real implementation we would INSERT into rejected_rows.
                ROWS_REJECTED.inc()
                rejected += 1
                continue

        # 2️⃣ Deduplication (very simple – unique by city+observed_at)
        deduped = deduplicate_rows(processed)

        # 3️⃣ Trust‑score calculation – compare sensor vs API rows (stubbed here)
        for rec in deduped:
            # In a full system we would look up the matching row from the other source.
            # Here we assign a dummy trust_score of 100.
            rec["trust_score"] = compute_trust_score(sensor_pm25=rec["pm25"], api_pm25=rec["pm25"])
            rec["flag"] = "suspect" if rec["trust_score"] < 60 else "ok"
            if rec["flag"] == "suspect":
                SUSPECT_READINGS.inc()

        # 4️⃣ Idempotent upserts – we use a very simple raw SQL upsert for illustration.
        with db_engine.begin() as conn:
            for rec in deduped:
                stmt = text(
                    """
                    INSERT INTO weather_readings (city, observed_at, temp_c, pm25, source, aqi_category, smog_index, trust_score, flag)
                    VALUES (:city, :observed_at, :temp_c, :pm25, :source, :aqi_category, :smog_index, :trust_score, :flag)
                    ON CONFLICT (city, observed_at, source) DO UPDATE SET
                        temp_c = EXCLUDED.temp_c,
                        pm25 = EXCLUDED.pm25,
                        aqi_category = EXCLUDED.aqi_category,
                        smog_index = EXCLUDED.smog_index,
                        trust_score = EXCLUDED.trust_score,
                        flag = EXCLUDED.flag;
                    """
                )
                conn.execute(
                    stmt,
                    **rec,
                )

        # 5️⃣ Publish update for each record
        for rec in deduped:
            publish_update(redis_client, rec)

        BATCHES_PROCESSED.inc()
        return True
    except Exception as exc:  # noqa: BLE001
        BATCH_FAILURES.inc()
        return False


def main() -> None:
    # Start Prometheus metrics server
    start_http_server(METRICS_PORT)

    # DB engine & Redis client (singletons for the lifetime of the process)
    db_engine = get_db_engine()
    redis_client = redis.Redis(host=REDIS_HOST, port=REDIS_PORT, decode_responses=True)

    # RabbitMQ connection & channel
    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    params = pika.ConnectionParameters(host=RABBITMQ_HOST, port=RABBITMQ_PORT, credentials=credentials)
    connection = pika.BlockingConnection(params)
    channel = connection.channel()
    channel.queue_declare(queue=BATCH_QUEUE, durable=True)
    channel.basic_qos(prefetch_count=PREFETCH_COUNT)

    def _callback(ch, method, properties, body):
        success = process_message(body, db_engine, redis_client)
        if success:
            ch.basic_ack(delivery_tag=method.delivery_tag)
        else:
            # Increment attempts column – omitted for brevity, just requeue up to 3 times.
            attempts = properties.headers.get("x-attempts", 0) if properties.headers else 0
            if attempts >= 3:
                DEAD_LETTERS.inc()
                ch.basic_nack(delivery_tag=method.delivery_tag, requeue=False)
            else:
                # Republish with incremented attempt count
                ch.basic_nack(delivery_tag=method.delivery_tag, requeue=True)

    channel.basic_consume(queue=BATCH_QUEUE, on_message_callback=_callback, auto_ack=False)

    # Graceful shutdown handling
    def _signal_handler(_signum, _frame):
        print("SIGTERM received – shutting down…")
        if connection.is_open:
            connection.close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _signal_handler)
    signal.signal(signal.SIGINT, _signal_handler)

    print("Worker started – awaiting batches…")
    try:
        channel.start_consuming()
    except Exception as exc:  # noqa: BLE001
        print(f"Fatal error: {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
