-- db/init.sql
-- PostgreSQL schema for Smog Watch Punjab

CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; -- for UUID generation if needed

-- batches table
CREATE TABLE IF NOT EXISTS batches (
    batch_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    source TEXT NOT NULL CHECK (source IN ('weather','air','sensor')),
    file_path TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('staged','processing','done','failed','dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_batches_status ON batches(status);
CREATE INDEX IF NOT EXISTS idx_batches_created_at ON batches(created_at);

-- weather_readings table (source can be 'open_meteo' or 'sensor')
CREATE TABLE IF NOT EXISTS weather_readings (
    city TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('open_meteo','sensor')),
    observed_at TIMESTAMPTZ NOT NULL,
    temp_c DOUBLE PRECISION,
    humidity DOUBLE PRECISION,
    wind_ms DOUBLE PRECISION,
    rain_mm DOUBLE PRECISION,
    PRIMARY KEY (city, source, observed_at)
);

-- air_readings table (source can be 'open_meteo' or 'sensor')
CREATE TABLE IF NOT EXISTS air_readings (
    city TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('open_meteo','sensor')),
    observed_at TIMESTAMPTZ NOT NULL,
    pm25 DOUBLE PRECISION,
    pm10 DOUBLE PRECISION,
    us_aqi INTEGER,
    aqi_category TEXT,
    smog_trap_index DOUBLE PRECISION,
    PRIMARY KEY (city, source, observed_at)
);

-- trust_scores table
CREATE TABLE IF NOT EXISTS trust_scores (
    city TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    api_pm25 DOUBLE PRECISION,
    sensor_pm25 DOUBLE PRECISION,
    gap_pct DOUBLE PRECISION,
    trust_score DOUBLE PRECISION,
    flag TEXT CHECK (flag IN ('ok','suspect')),   -- FIX: was BOOLEAN, worker writes 'ok'/'suspect'
    PRIMARY KEY (city, observed_at)
);

-- rejected_rows table
CREATE TABLE IF NOT EXISTS rejected_rows (
    batch_id UUID NOT NULL REFERENCES batches(batch_id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    raw_row JSONB NOT NULL,
    inserted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- sensible indexes for performance
CREATE INDEX IF NOT EXISTS idx_weather_city_source ON weather_readings(city, source);
CREATE INDEX IF NOT EXISTS idx_air_city_source ON air_readings(city, source);
CREATE INDEX IF NOT EXISTS idx_trust_city ON trust_scores(city);
CREATE INDEX IF NOT EXISTS idx_trust_city_time ON trust_scores(city, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_rejected_batch ON rejected_rows(batch_id);