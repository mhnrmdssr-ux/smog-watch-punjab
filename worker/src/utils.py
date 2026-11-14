"""Utility functions for the Smog Watch worker.

Implemented minimally to satisfy the processing pipeline and unit‑tests.
"""
import datetime
import math
from typing import List, Dict, Any


def convert_f_to_c(fahrenheit: float) -> float:
    """Convert Fahrenheit to Celsius, rounded to one decimal.

    The rule used by the worker: values > 60°F in Pakistani cities are
    considered Fahrenheit and are converted. Callers should apply the
    threshold before invoking this helper.
    """
    return round((fahrenheit - 32) * 5 / 9, 1)


def round_to_hour(timestamp: str) -> str:
    """Round an ISO‑8601 timestamp to the start of the hour (UTC).

    Returns the ISO string with minutes, seconds and fractions set to 0.
    """
    dt = datetime.datetime.fromisoformat(timestamp)
    dt = dt.replace(minute=0, second=0, microsecond=0, tzinfo=datetime.timezone.utc)
    return dt.isoformat()


def deduplicate_rows(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Deduplicate by ``city`` + ``observed_at``.

    Later rows win (the typical *last write wins* semantics).
    """
    seen = {}
    for row in rows:
        key = (row.get("city"), row.get("observed_at"))
        seen[key] = row
    return list(seen.values())


def compute_aqi_category(pm25: float) -> str:
    """Return the US‑EPA AQI category for a given PM2.5 concentration.

    The mapping is simplified to the six categories required.
    """
    if pm25 <= 12:
        return "Good"
    if pm25 <= 35.4:
        return "Moderate"
    if pm25 <= 55.4:
        return "Unhealthy for Sensitive Groups"
    if pm25 <= 150.4:
        return "Unhealthy"
    if pm25 <= 250.4:
        return "Very Unhealthy"
    return "Hazardous"


def compute_smog_trap_index(pm25: float, humidity: float, wind_speed: float) -> float:
    """A placeholder Smog‑Trap‑Index (0‑100).

    Formula: ``pm25 * (1 - wind_speed/10) * (1 + humidity/100)`` capped at 100.
    """
    index = pm25 * (1 - wind_speed / 10) * (1 + humidity / 100)
    return min(max(index, 0), 100)


def compute_trust_score(sensor_pm25: float, api_pm25: float) -> float:
    """Compute a trust score (0‑100) based on percentage gap.

    ``gap = abs(sensor - api) / api * 100`` (api assumed non‑zero).
    Penalty is ``min(gap, 40)``; trust = ``100 - penalty``.
    """
    if api_pm25 == 0:
        return 0.0
    gap = abs(sensor_pm25 - api_pm25) / api_pm25 * 100
    penalty = min(gap, 40)
    return max(0, 100 - penalty)


def detect_stuck_sensor(values: List[float], consecutive: int = 4) -> bool:
    """Detect a sensor that reports the same value for ``consecutive`` hours.
    """
    if len(values) < consecutive:
        return False
    # Simple sliding‑window check
    for i in range(len(values) - consecutive + 1):
        window = values[i : i + consecutive]
        if all(v == window[0] for v in window):
            return True
    return False
