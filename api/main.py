"""Smog Watch Punjab API: REST + WebSocket (Redis pub/sub) + Prometheus metrics."""

import asyncio
import json
import logging
import os
from contextlib import asynccontextmanager

import psycopg2
import redis.asyncio as aioredis
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, generate_latest
from psycopg2.extras import RealDictCursor

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s api %(message)s")
log = logging.getLogger("api")

PG_DSN = (
    f"host={os.getenv('POSTGRES_HOST', 'postgres')} port={os.getenv('POSTGRES_PORT', '5432')} "
    f"dbname={os.getenv('POSTGRES_DB', 'smog_watch')} user={os.getenv('POSTGRES_USER', 'postgres')} "
    f"password={os.getenv('POSTGRES_PASSWORD', 'postgres')}"
)
REDIS_HOST = os.getenv("REDIS_HOST", "redis")
REDIS_PORT = int(os.getenv("REDIS_PORT", "6379"))
CITIES = ["Lahore", "Faisalabad", "Multan", "Islamabad", "Karachi", "Peshawar"]
AQI_ALERT = 150
SMOG_ALERT = 60

REQUESTS = Counter("api_requests_total", "Total API requests")
WS_CLIENTS = Gauge("websocket_clients_connected", "Connected WebSocket clients")
WS_BROADCAST = Counter("ws_messages_broadcast_total", "Messages broadcast to WebSocket clients")

clients: set = set()


def query(sql, params=()):
    """Short-lived connection, returns list of dicts."""
    conn = psycopg2.connect(PG_DSN)
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql, params)
            return cur.fetchall()
    finally:
        conn.close()


async def broadcast(text: str) -> None:
    dead = []
    for ws in list(clients):
        try:
            await ws.send_text(text)
            WS_BROADCAST.inc()
        except Exception:
            dead.append(ws)
    for ws in dead:
        clients.discard(ws)
    WS_CLIENTS.set(len(clients))


async def redis_listener() -> None:
    """One subscription for all browsers; reconnects with backoff."""
    backoff = 1
    while True:
        try:
            r = aioredis.Redis(host=REDIS_HOST, port=REDIS_PORT, decode_responses=True)
            pubsub = r.pubsub()
            await pubsub.subscribe("updates")
            log.info("subscribed to Redis channel 'updates'")
            backoff = 1
            async for message in pubsub.listen():
                if message.get("type") == "message":
                    await broadcast(message["data"])
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("redis listener error: %s, retry in %ds", exc, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 15)


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(redis_listener())
    yield
    task.cancel()


app = FastAPI(title="Smog Watch Punjab API", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@app.middleware("http")
async def count_requests(request: Request, call_next):
    if request.url.path != "/metrics":
        REQUESTS.inc()
    return await call_next(request)


def latest_rows():
    # FIX: ORDER BY mein us_aqi DESC add kiya taake NULL wali rows skip hon
    air = query(
        "SELECT DISTINCT ON (city) city, observed_at, us_aqi, aqi_category, pm25, smog_trap_index "
        "FROM air_readings WHERE source='open_meteo' AND us_aqi IS NOT NULL AND observed_at <= now() "
        "ORDER BY city, us_aqi DESC NULLS LAST, observed_at DESC")
    
    trust = query(
        "SELECT DISTINCT ON (city) city, observed_at AS trust_at, sensor_pm25, gap_pct, trust_score, flag "
        "FROM trust_scores WHERE observed_at <= now() ORDER BY city, observed_at DESC")
    
    by_city = {c: {"city": c} for c in CITIES}
    for row in air:
        by_city.setdefault(row["city"], {"city": row["city"]}).update(row)
    for row in trust:
        by_city.setdefault(row["city"], {"city": row["city"]}).update(row)
    return list(by_city.values())


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/latest")
def latest():
    return latest_rows()


@app.get("/api/history")
def history(city: str = Query(...), limit: int = Query(45, ge=1, le=500)):
    if city not in CITIES:
        raise HTTPException(status_code=404, detail=f"unknown city {city}")
    return query(
        "SELECT observed_at, us_aqi, pm25 FROM ("
        "  SELECT observed_at, us_aqi, pm25 FROM air_readings "
        "  WHERE city=%s AND source='open_meteo' AND us_aqi IS NOT NULL AND observed_at <= now() "
        "  ORDER BY observed_at DESC LIMIT %s) t ORDER BY observed_at", (city, limit))


@app.get("/api/trust")
def trust(city: str = Query(None), limit: int = Query(50, ge=1, le=500)):
    if city is not None and city not in CITIES:
        raise HTTPException(status_code=404, detail=f"unknown city {city}")
    if city:
        return query("SELECT * FROM trust_scores WHERE city=%s AND observed_at <= now() "
                     "ORDER BY observed_at DESC LIMIT %s", (city, limit))
    return query("SELECT * FROM trust_scores WHERE observed_at <= now() "
                 "ORDER BY observed_at DESC LIMIT %s", (limit,))


@app.get("/api/alerts")
def alerts():
    out = []
    for r in latest_rows():
        city = r["city"]
        if (r.get("us_aqi") or 0) > AQI_ALERT:
            out.append({"type": "aqi", "city": city, "severity": "high",
                        "message": f"{city} AQI above {AQI_ALERT}"})
        if r.get("flag") == "suspect":
            out.append({"type": "sensor", "city": city, "severity": "medium",
                        "message": f"{city} sensor flagged suspect"})
        if (r.get("smog_trap_index") or 0) >= SMOG_ALERT:
            out.append({"type": "smog_trap", "city": city, "severity": "medium",
                        "message": f"Smog Trap Index high: {city}"})
    return out


@app.get("/api/stats")
def stats():
    tables = {}
    for t in ("weather_readings", "air_readings", "trust_scores", "rejected_rows", "batches"):
        tables[t] = query(f"SELECT count(*) AS n FROM {t}")[0]["n"]
    batches = {r["status"]: r["n"] for r in query("SELECT status, count(*) AS n FROM batches GROUP BY status")}
    return {"tables": tables, "batches_by_status": batches}


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    clients.add(ws)
    WS_CLIENTS.set(len(clients))
    try:
        while True:
            await ws.receive_text()  # keeps the connection open; raises on disconnect
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        clients.discard(ws)
        WS_CLIENTS.set(len(clients))