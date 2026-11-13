# Smog Watch Punjab

A live air‑quality ingestion pipeline for the Punjab region. This repository contains:

- PostgreSQL schema (`db/init.sql`)
- Ingestor service (fetches Open‑Meteo weather/air APIs, watches sensor CSVs)
- Sensor‑generator CLI (creates realistic sensor CSVs with configurable faults)
- RabbitMQ queueing, Redis pub/sub, Prometheus metrics, and a simple `docker‑compose.yml` that launches the whole stack.

The first step provides a fully functional ingest pipeline that can be started with a single:

```
 docker compose up --build
```

Subsequent steps will add workers, a FastAPI/WebSocket API, nginx dashboard, and monitoring.
