"""Smog Watch worker: clean, upsert, trust-score, publish.

Smog Trap Index (0-100) = 100 * pm_score * (0.5 + 0.25*wind_score + 0.25*hum_score)
  pm_score   = min(pm25/150, 1)
  wind_score = 1 - min(wind_ms/6, 1)          (low wind -> high)
  hum_score  = clamp((humidity-40)/50, 0, 1)  (high humidity -> high)
Trust score = 100 - min(gap_pct, 100), gap_pct = |sensor-api| / max(api, 1) * 100.
Suspect if gap > 40, value < 0 or > 1000, or sensor stuck for STUCK_HOURS hours.
Timestamps without timezone are treated as UTC.
"""

import csv
import json
import logging
import os
import signal
import time
from datetime import datetime, timezone
from pathlib import Path

import pika
import psycopg2
import redis
from pika.exceptions import AMQPError
from prometheus_client import Counter, Histogram, start_http_server

RABBIT_HOST = os.getenv("RABBITMQ_HOST", "rabbitmq")
RABBIT_PORT = int(os.getenv("RABBITMQ_PORT", "5672"))
RABBIT_USER = os.getenv("RABBITMQ_DEFAULT_USER", "guest")
RABBIT_PASS = os.getenv("RABBITMQ_DEFAULT_PASS", "guest")
QUEUE, DLQ = "batches", "batches.dlq"
MAX_ATTEMPTS = 3
METRICS_PORT = int(os.getenv("METRICS_PORT", "8001"))
F_THRESHOLD = float(os.getenv("F_THRESHOLD", "60"))      # temp above this = Fahrenheit
STUCK_HOURS = int(os.getenv("STUCK_HOURS", "4"))
GAP_SUSPECT = float(os.getenv("GAP_SUSPECT", "40"))
SLOW_SECONDS = float(os.getenv("WORKER_SLOW_SECONDS", "0"))  # for fault-tolerance demo
PG_DSN = (
    f"host={os.getenv('POSTGRES_HOST', 'postgres')} port={os.getenv('POSTGRES_PORT', '5432')} "
    f"dbname={os.getenv('POSTGRES_DB', 'smog_watch')} user={os.getenv('POSTGRES_USER', 'postgres')} "
    f"password={os.getenv('POSTGRES_PASSWORD', 'postgres')}"
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s worker %(message)s")
logging.getLogger("pika").setLevel(logging.WARNING)
log = logging.getLogger("worker")

BATCHES_PROCESSED = Counter("batches_processed_total", "Batches processed")
BATCH_FAILURES = Counter("batch_failures_total", "Batch failures")
PROCESSING_SECONDS = Histogram("processing_seconds", "Batch processing time")
ROWS_REJECTED = Counter("rows_rejected_total", "Rows written to rejected_rows")
SUSPECT_READINGS = Counter("suspect_readings_total", "Readings flagged suspect")
DEAD_LETTERS = Counter("dead_letters_total", "Batches sent to the DLQ")

BREAKPOINTS = [(0.0, 12.0, 0, 50), (12.1, 35.4, 51, 100), (35.5, 55.4, 101, 150),
               (55.5, 150.4, 151, 200), (150.5, 250.4, 201, 300),
               (250.5, 350.4, 301, 400), (350.5, 500.4, 401, 500)]


# ----------------------------- pure logic -----------------------------
def pm25_to_aqi(pm):
    if pm is None or pm < 0:
        return None
    pm = int(pm * 10) / 10
    for lo, hi, ilo, ihi in BREAKPOINTS:
        if pm <= hi:
            return round((ihi - ilo) / (hi - lo) * (max(pm, lo) - lo) + ilo)
    return 500


def aqi_category(aqi):
    if aqi is None:
        return None
    for limit, name in ((50, "Good"), (100, "Moderate"), (150, "Unhealthy for Sensitive Groups"),
                        (200, "Unhealthy"), (300, "Very Unhealthy")):
        if aqi <= limit:
            return name
    return "Hazardous"


def smog_index(pm25, wind, hum):
    pm_score = min((pm25 or 0) / 150, 1)
    wind_score = 1 - min((wind or 0) / 6, 1)
    hum_score = min(max(((hum or 0) - 40) / 50, 0), 1)
    return round(100 * pm_score * (0.5 + 0.25 * wind_score + 0.25 * hum_score), 1)


def f_to_c(v):
    return round((v - 32) * 5 / 9, 1)


def parse_ts(s):
    dt = datetime.strptime(s.strip().replace("T", " ")[:16], "%Y-%m-%d %H:%M")
    return dt.replace(minute=0, tzinfo=timezone.utc)


def city_of(path):
    return Path(path).name.split("_")[0]


def parse_api(path, source):
    h = json.loads(Path(path).read_text(encoding="utf-8"))["hourly"]
    city, out = city_of(path), []
    for i, t in enumerate(h["time"]):
        ts = parse_ts(t)
        if source == "weather":
            out.append((city, "open_meteo", ts, h["temperature_2m"][i],
                        h["relative_humidity_2m"][i], h["wind_speed_10m"][i], h["rain"][i]))
        else:
            aqi = h["us_aqi"][i]
            out.append((city, "open_meteo", ts, h["pm2_5"][i], h["pm10"][i], aqi, aqi_category(aqi)))
    return out


def parse_sensor(path):
    """Returns (weather_rows, air_rows, rejected[(raw_row, reason)]). Dedups by city+hour."""
    air, wx, rejected = {}, {}, []
    with open(path, newline="", encoding="utf-8") as f:
        for raw in csv.DictReader(f):
            try:
                city, ts = raw["city"].strip(), parse_ts(raw["timestamp"])
            except (KeyError, ValueError, AttributeError):
                rejected.append((raw, "invalid city or timestamp"))
                continue
            pm_val = temp_c = None
            pm, tp = (raw.get("pm25") or "").strip(), (raw.get("temp") or "").strip()
            if pm == "":
                rejected.append((raw, "missing pm25"))
            else:
                try:
                    pm_val = float(pm)
                except ValueError:
                    rejected.append((raw, "invalid pm25"))
            if tp == "":
                rejected.append((raw, "missing temp"))
            else:
                try:
                    t = float(tp)
                    temp_c = f_to_c(t) if t > F_THRESHOLD else t
                except ValueError:
                    rejected.append((raw, "invalid temp"))
            if pm_val is not None:
                aqi = pm25_to_aqi(pm_val)
                air[(city, ts)] = (city, "sensor", ts, pm_val, None, aqi, aqi_category(aqi))
            if temp_c is not None:
                wx[(city, ts)] = (city, "sensor", ts, temp_c, None, None, None)
    return list(wx.values()), list(air.values()), rejected


# ----------------------------- database -----------------------------
def upsert_weather(cur, rows):
    cur.executemany(
        "INSERT INTO weather_readings (city, source, observed_at, temp_c, humidity, wind_ms, rain_mm) "
        "VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (city, source, observed_at) DO UPDATE SET "
        "temp_c=EXCLUDED.temp_c, humidity=EXCLUDED.humidity, wind_ms=EXCLUDED.wind_ms, rain_mm=EXCLUDED.rain_mm",
        rows)


def upsert_air(cur, rows):
    cur.executemany(
        "INSERT INTO air_readings (city, source, observed_at, pm25, pm10, us_aqi, aqi_category) "
        "VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (city, source, observed_at) DO UPDATE SET "
        "pm25=EXCLUDED.pm25, pm10=EXCLUDED.pm10, us_aqi=EXCLUDED.us_aqi, aqi_category=EXCLUDED.aqi_category",
        rows)


def refresh_smog(cur, cities):
    for city in cities:
        cur.execute(
            "SELECT a.source, a.observed_at, a.pm25, w.wind_ms, w.humidity FROM air_readings a "
            "JOIN weather_readings w ON w.city=a.city AND w.observed_at=a.observed_at AND w.source='open_meteo' "
            "WHERE a.city=%s AND a.pm25 IS NOT NULL", (city,))
        cur.executemany(
            "UPDATE air_readings SET smog_trap_index=%s WHERE city=%s AND source=%s AND observed_at=%s",
            [(smog_index(p, wd, h), city, s, t) for s, t, p, wd, h in cur.fetchall()])


def compute_trust(cur, keys):
    """Whichever source arrives second finds both rows and writes the score (idempotent upsert)."""
    latest = {}
    for city, ts in sorted(keys):
        cur.execute("SELECT source, pm25 FROM air_readings WHERE city=%s AND observed_at=%s", (city, ts))
        d = dict(cur.fetchall())
        api, sen = d.get("open_meteo"), d.get("sensor")
        if api is None or sen is None:
            continue
        cur.execute("SELECT pm25 FROM air_readings WHERE city=%s AND source='sensor' AND observed_at<=%s "
                    "ORDER BY observed_at DESC LIMIT %s", (city, ts, STUCK_HOURS))
        vals = [r[0] for r in cur.fetchall()]
        stuck = len(vals) == STUCK_HOURS and None not in vals and len(set(vals)) == 1
        gap = abs(sen - api) / max(api, 1.0) * 100
        trust = round(max(100 - min(gap, 100), 0), 1)
        suspect = gap > GAP_SUSPECT or sen < 0 or sen > 1000 or stuck
        flag = "suspect" if suspect else "ok"
        cur.execute(
            "INSERT INTO trust_scores (city, observed_at, api_pm25, sensor_pm25, gap_pct, trust_score, flag) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (city, observed_at) DO UPDATE SET "
            "api_pm25=EXCLUDED.api_pm25, sensor_pm25=EXCLUDED.sensor_pm25, gap_pct=EXCLUDED.gap_pct, "
            "trust_score=EXCLUDED.trust_score, flag=EXCLUDED.flag",
            (city, ts, api, sen, round(gap, 1), trust, flag))
        if suspect:
            SUSPECT_READINGS.inc()
        cur.execute("SELECT us_aqi, aqi_category, smog_trap_index FROM air_readings "
                    "WHERE city=%s AND source='open_meteo' AND observed_at=%s", (city, ts))
        aqi, cat, smog = cur.fetchone()
        latest[city] = {
            "city": city,
            "source": "sensor",
            "observed_at": ts.isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "us_aqi": aqi,
            "aqi_category": cat,
            "pm25": sen,
            "trust_score": trust,
            "flag": flag,
            "smog_trap_index": smog,
        }
    return list(latest.values())


def latest_open_meteo_events(cur, cities):
    """Fetch latest non-future Open-Meteo air reading per city for live WebSocket broadcasts."""
    events = []
    now_iso = datetime.now(timezone.utc).isoformat()
    for city in sorted(cities):
        cur.execute(
            "SELECT observed_at, us_aqi, aqi_category, pm25, smog_trap_index "
            "FROM air_readings "
            "WHERE city=%s AND source='open_meteo' AND us_aqi IS NOT NULL AND observed_at <= now() "
            "ORDER BY observed_at DESC LIMIT 1",
            (city,),
        )
        row = cur.fetchone()
        if row:
            obs_at, aqi, cat, pm25, smog = row
            events.append({
                "city": city,
                "source": "open_meteo",
                "observed_at": obs_at.isoformat(),
                "updated_at": now_iso,
                "us_aqi": aqi,
                "aqi_category": cat,
                "pm25": pm25,
                "smog_trap_index": smog,
            })
    return events


def process(cur, batch_id, source, file_path):
    cur.execute("DELETE FROM rejected_rows WHERE batch_id IN (SELECT batch_id FROM batches WHERE file_path=%s)",
                (file_path,))  # replay-safe: no duplicate rejected rows
    cities, keys = set(), set()
    if source == "weather":
        rows = parse_api(file_path, source)
        upsert_weather(cur, rows)
        cities = {r[0] for r in rows}
    elif source == "air":
        rows = parse_api(file_path, source)
        upsert_air(cur, rows)
        cities = {r[0] for r in rows}
        keys = {(r[0], r[2]) for r in rows}
    elif source == "sensor":
        wx, air, rejected = parse_sensor(file_path)
        upsert_weather(cur, wx)
        upsert_air(cur, air)
        for raw, reason in rejected:
            cur.execute("INSERT INTO rejected_rows (batch_id, reason, raw_row) VALUES (%s,%s,%s)",
                        (batch_id, reason, json.dumps(raw)))
        ROWS_REJECTED.inc(len(rejected))
        cities = {r[0] for r in air} | {r[0] for r in wx}
        keys = {(r[0], r[2]) for r in air}
    else:
        raise ValueError(f"unknown source {source}")
    refresh_smog(cur, cities)
    events = compute_trust(cur, keys)
    if source in ("air", "weather"):
        emitted_cities = {ev["city"] for ev in events}
        events.extend(latest_open_meteo_events(cur, cities - emitted_cities))
    return events


def mark_failure(batch_id):
    try:
        conn = psycopg2.connect(PG_DSN)
        with conn, conn.cursor() as cur:
            cur.execute("UPDATE batches SET attempts=attempts+1, updated_at=now(), "
                        "status=CASE WHEN attempts+1>=%s THEN 'dead' ELSE 'failed' END "
                        "WHERE batch_id=%s RETURNING attempts", (MAX_ATTEMPTS, batch_id))
            row = cur.fetchone()
        conn.close()
        return row[0] if row else MAX_ATTEMPTS
    except psycopg2.Error:
        log.exception("could not record failure")
        return 0


# ----------------------------- consumer -----------------------------
def main():
    start_http_server(METRICS_PORT)
    rds = redis.Redis(host=os.getenv("REDIS_HOST", "redis"), port=int(os.getenv("REDIS_PORT", "6379")))
    params = pika.ConnectionParameters(
        host=RABBIT_HOST, port=RABBIT_PORT, heartbeat=300,
        credentials=pika.PlainCredentials(RABBIT_USER, RABBIT_PASS))
    while True:
        try:
            conn = pika.BlockingConnection(params)
            break
        except AMQPError:
            log.warning("RabbitMQ not ready, retrying in 3s")
            time.sleep(3)
    ch = conn.channel()
    ch.queue_declare(queue=DLQ, durable=True)
    ch.queue_declare(queue=QUEUE, durable=True,
                     arguments={"x-dead-letter-exchange": "", "x-dead-letter-routing-key": DLQ})
    ch.basic_qos(prefetch_count=1)

    def on_message(channel, method, props, body):
        t0 = time.time()
        try:
            msg = json.loads(body)
            bid, source, path = msg["batch_id"], msg["source"], msg["file_path"]
        except (ValueError, KeyError, TypeError):
            log.error("malformed message, sending to DLQ")
            DEAD_LETTERS.inc()
            channel.basic_nack(method.delivery_tag, requeue=False)
            return
        try:
            pg = psycopg2.connect(PG_DSN)
            try:
                with pg, pg.cursor() as cur:
                    cur.execute("UPDATE batches SET status='processing', updated_at=now() WHERE batch_id=%s", (bid,))
                    if SLOW_SECONDS:
                        time.sleep(SLOW_SECONDS)
                    events = process(cur, bid, source, path)
                    cur.execute("UPDATE batches SET status='done', updated_at=now() WHERE batch_id=%s", (bid,))
            finally:
                pg.close()
            channel.basic_ack(method.delivery_tag)  # only after commit
            for ev in events:
                try:
                    rds.publish("updates", json.dumps(ev))
                except redis.RedisError:
                    log.warning("redis publish failed")
            BATCHES_PROCESSED.inc()
            PROCESSING_SECONDS.observe(time.time() - t0)
            log.info("batch %s (%s) done, %d trust events", bid, source, len(events))
        except Exception:
            log.exception("batch %s failed", bid)
            BATCH_FAILURES.inc()
            if mark_failure(bid) >= MAX_ATTEMPTS:
                DEAD_LETTERS.inc()
                channel.basic_nack(method.delivery_tag, requeue=False)  # -> batches.dlq
            else:
                channel.basic_nack(method.delivery_tag, requeue=True)

    ch.basic_consume(queue=QUEUE, on_message_callback=on_message, auto_ack=False)

    def stop(*_):
        conn.add_callback_threadsafe(ch.stop_consuming)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    log.info("worker started, waiting for batches")
    ch.start_consuming()
    conn.close()


if __name__ == "__main__":
    main()