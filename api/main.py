from fastapi import FastAPI, WebSocket, Depends, Query, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import os, json, asyncio, redis
from sqlalchemy import create_engine, text
from prometheus_client import Counter, generate_latest, CONTENT_TYPE_LATEST

app = FastAPI()

# CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Prometheus metrics
REQUESTS = Counter("api_requests_total", "Total API requests")

def get_db_engine():
    dsn = (
        f"postgresql+psycopg2://{os.getenv('POSTGRES_USER', 'postgres')}:{os.getenv('POSTGRES_PASSWORD', 'postgres')}@"
        f"{os.getenv('POSTGRES_HOST', 'postgres')}:{os.getenv('POSTGRES_PORT', '5432')}/{os.getenv('POSTGRES_DB', 'smog')}"
    )
    return create_engine(dsn, pool_pre_ping=True)

engine = get_db_engine()
redis_client = redis.Redis(host=os.getenv('REDIS_HOST', 'redis'), port=int(os.getenv('REDIS_PORT', '6379')),
                         decode_responses=True)

@app.get("/health")
async def health():
    REQUESTS.inc()
    return {"status": "ok"}

@app.get("/api/latest")
async def latest():
    REQUESTS.inc()
    with engine.connect() as conn:
        result = conn.execute(text("SELECT * FROM weather_readings ORDER BY observed_at DESC LIMIT 1"))
        row = result.fetchone()
        return row._asdict() if row else {}

@app.get("/api/history")
async def history(city: str = Query(...), limit: int = Query(10)):
    REQUESTS.inc()
    with engine.connect() as conn:
        result = conn.execute(
            text("SELECT * FROM weather_readings WHERE city = :city ORDER BY observed_at DESC LIMIT :limit")
        , {"city": city, "limit": limit})
        return [r._asdict() for r in result]

@app.get("/api/trust")
async def trust(city: str = Query(...)):
    REQUESTS.inc()
    with engine.connect() as conn:
        result = conn.execute(
            text("SELECT trust_score FROM weather_readings WHERE city = :city ORDER BY observed_at DESC LIMIT 1"),
            {"city": city}
        )
        row = result.fetchone()
        return {"city": city, "trust_score": row[0] if row else None}

@app.get("/api/alerts")
async def alerts():
    REQUESTS.inc()
    # Placeholder: return suspect rows count
    with engine.connect() as conn:
        cnt = conn.execute(text("SELECT COUNT(*) FROM weather_readings WHERE flag = 'suspect'"))
        return {"suspect_count": cnt.fetchone()[0]}

@app.get("/api/stats")
async def stats():
    REQUESTS.inc()
    with engine.connect() as conn:
        total = conn.execute(text("SELECT COUNT(*) FROM weather_readings"))
        avg_aqi = conn.execute(text("SELECT AVG(pm25) FROM weather_readings"))
        return {"total_readings": total.fetchone()[0], "avg_pm25": float(avg_aqi.fetchone()[0] or 0)}

@app.get("/metrics")
async def metrics():
    return JSONResponse(content=generate_latest(), media_type=CONTENT_TYPE_LATEST)

@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    pubsub = redis_client.pubsub()
    pubsub.subscribe('updates')
    try:
        while True:
            message = pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
            if message:
                await ws.send_text(message['data'])
            await asyncio.sleep(0.1)
    except Exception:
        await ws.close()
        raise
