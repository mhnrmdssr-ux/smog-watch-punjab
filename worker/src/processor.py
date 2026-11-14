"""Core processing logic for a batch.
All functions are pure and unit‑testable; they take plain Python values and return new data structures.
"""

from datetime import datetime
from typing import List, Dict, Any, Tuple

from .utils import (
    f_to_c,
    round_to_hour,
    deduplicate_rows,
    aqi_from_pm25,
    aqi_category,
    smog_trap_index,
)

# ------------ Conversion helpers ------------

def _normalize_weather_row(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize a weather JSON row.
    Expected keys: city, time (ISO), temperature, humidity, windSpeed, rain.
    Returns dict with fields matching ``weather_readings`` table.
    """
    city = raw.get("city")
    observed = round_to_hour(datetime.fromisoformat(raw.get("time")))
    temp = f_to_c(float(raw.get("temperature"))) if raw.get("temperature") is not None else None
    humidity = float(raw.get("humidity")) if raw.get("humidity") is not None else None
    wind = float(raw.get("windSpeed")) if raw.get("windSpeed") is not None else None
    rain = float(raw.get("rain")) if raw.get("rain") is not None else None
    return {
        "city": city,
        "observed_at": observed,
        "temp_c": temp,
        "humidity": humidity,
        "wind_ms": wind,
        "rain_mm": rain,
        "source": "open_meteo",
    }


def _normalize_air_row(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize an air JSON row.
    Expected keys: city, time, pm25, pm10, aqi (optional).
    Returns dict for ``air_readings`` table with derived fields.
    """
    city = raw.get("city")
    observed = round_to_hour(datetime.fromisoformat(raw.get("time")))
    pm25 = float(raw.get("pm25")) if raw.get("pm25") is not None else None
    pm10 = float(raw.get("pm10")) if raw.get("pm10") is not None else None
    us_aqi = int(raw.get("aqi")) if raw.get("aqi") is not None else None
    # If AQI missing, compute from pm25
    if us_aqi is None and pm25 is not None:
        us_aqi = aqi_from_pm25(pm25)
    aqi_cat = aqi_category(us_aqi) if us_aqi is not None else None
    # Smog trap index requires wind & humidity – not available here, set None
    smog_idx = None
    return {
        "city": city,
        "observed_at": observed,
        "pm25": pm25,
        "pm10": pm10,
        "us_aqi": us_aqi,
        "aqi_category": aqi_cat,
        "smog_trap_index": smog_idx,
        "source": "open_meteo",
    }


def _normalize_sensor_row(raw: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Normalize a CSV sensor row.
    Returns two dicts: one for ``weather_readings`` and one for ``air_readings``.
    The raw dict is expected to have the same keys as the CSV header.
    """
    city = raw.get("city")
    observed = round_to_hour(datetime.fromisoformat(raw.get("observed_at")))
    # Weather part
    weather = {
        "city": city,
        "observed_at": observed,
        "temp_c": f_to_c(float(raw.get("temperature"))) if raw.get("temperature") is not None else None,
        "humidity": float(raw.get("humidity")) if raw.get("humidity") is not None else None,
        "wind_ms": float(raw.get("wind")) if raw.get("wind") is not None else None,
        "rain_mm": float(raw.get("rain")) if raw.get("rain") is not None else None,
        "source": "sensor",
    }
    # Air part
    pm25 = float(raw.get("pm25")) if raw.get("pm25") is not None else None
    pm10 = float(raw.get("pm10")) if raw.get("pm10") is not None else None
    aqi_val = int(raw.get("aqi")) if raw.get("aqi") is not None else None
    if aqi_val is None and pm25 is not None:
        aqi_val = aqi_from_pm25(pm25)
    air = {
        "city": city,
        "observed_at": observed,
        "pm25": pm25,
        "pm10": pm10,
        "us_aqi": aqi_val,
        "aqi_category": aqi_category(aqi_val) if aqi_val is not None else None,
        "smog_trap_index": smog_trap_index(pm25 or 0, weather["wind_ms"] or 0, weather["humidity"] or 0) if pm25 is not None else None,
        "source": "sensor",
    }
    return weather, air

# ------------ Validation & rejection ------------

def _validate_row(row: Dict[str, Any], required: List[str]) -> Tuple[bool, str]:
    """Check that all *required* keys are present and not ``None``.
    Returns ``(True, "")`` if valid, otherwise ``(False, reason)``.
    """
    missing = [k for k in required if row.get(k) is None]
    if missing:
        return False, f"missing fields: {', '.join(missing)}"
    return True, ""

# ------------ Trust score ------------

def compute_trust_score(api_pm25: float, sensor_pm25: float, gap_threshold: float = 40.0) -> Tuple[float, bool]:
    """Return ``trust_score`` (0‑100) and ``flag`` (suspect?)
    ``gap_pct`` = absolute percentage difference between the two values.
    ``trust_score`` = 100 - min(100, gap_pct * 2)  (example linear penalty).
    Flag is set when ``gap_pct`` > ``gap_threshold`` or values are impossible.
    """
    if api_pm25 < 0 or sensor_pm25 < 0:
        return 0.0, True
    gap_pct = (
        abs(api_pm25 - sensor_pm25)
        / max(api_pm25, sensor_pm25)
        * 100
        if max(api_pm25, sensor_pm25) != 0
        else 0
    )
    trust = max(0.0, 100.0 - min(100.0, gap_pct * 2))
    flag = gap_pct > gap_threshold or sensor_pm25 > 1000 or api_pm25 > 1000
    return trust, flag


def detect_stuck(series: List[float], N: int = 4) -> bool:
    """Detect a sensor that reported the *exact same* value for ``N`` consecutive hours.
    ``series`` should be ordered chronologically.
    """
    if len(series) < N:
        return False
    for i in range(len(series) - N + 1):
        window = series[i : i + N]
        if all(v == window[0] for v in window):
            return True
    return False

# ------------ Main batch processor ------------

def process_batch(source: str, raw_rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Process a batch of rows coming from *source* ("weather", "air", or "sensor").
    Returns a dict with:
    * ``weather`` – list of normalized weather rows to upsert
    * ``air`` – list of normalized air rows to upsert
    * ``rejected`` – list of ``{"reason": str, "raw": dict}``
    * ``duplicates_removed`` – count of rows eliminated by deduplication
    """
    weather_out: List[Dict[str, Any]] = []
    air_out: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []

    for raw in raw_rows:
        try:
            if source == "weather":
                norm = _normalize_weather_row(raw)
                ok, reason = _validate_row(norm, ["city", "observed_at", "temp_c"])
                if not ok:
                    rejected.append({"reason": reason, "raw": raw})
                    continue
                weather_out.append(norm)
            elif source == "air":
                norm = _normalize_air_row(raw)
                ok, reason = _validate_row(norm, ["city", "observed_at", "pm25"])
                if not ok:
                    rejected.append({"reason": reason, "raw": raw})
                    continue
                air_out.append(norm)
            elif source == "sensor":
                weather_norm, air_norm = _normalize_sensor_row(raw)
                ok_w, reason_w = _validate_row(weather_norm, ["city", "observed_at", "temp_c"])
                ok_a, reason_a = _validate_row(air_norm, ["city", "observed_at", "pm25"])
                if not ok_w:
                    rejected.append({"reason": reason_w, "raw": raw})
                else:
                    weather_out.append(weather_norm)
                if not ok_a:
                    rejected.append({"reason": reason_a, "raw": raw})
                else:
                    air_out.append(air_norm)
            else:
                rejected.append({"reason": f"unknown source {source}", "raw": raw})
        except Exception as exc:
            rejected.append({"reason": f"exception: {exc}", "raw": raw})

    # Deduplicate within each table
    before_w = len(weather_out)
    before_a = len(air_out)
    weather_out = deduplicate_rows(weather_out)
    air_out = deduplicate_rows(air_out)
    dup_removed = (before_w - len(weather_out)) + (before_a - len(air_out))

    return {
        "weather": weather_out,
        "air": air_out,
        "rejected": rejected,
        "duplicates_removed": dup_removed,
    }
