"""Sensor CSV generator for Smog Watch Punjab.

Usage:
  python -m sensor_generator generate --once [--seed S]
  python -m sensor_generator generate --continuous --interval N

Sensor PM2.5 = real Open-Meteo PM2.5 for the same city/hour + small noise,
then deliberate faults are injected:
  * ~FAULT_RATE missing values (pm25 or temp left empty)
  * ONE drifting sensor (DRIFT_CITY): error grows every hour
  * ONE stuck sensor (STUCK_CITY): same value repeated from hour STUCK_FROM
  * some temperatures in Fahrenheit (plain number, e.g. 75.4)
  * duplicate rows
CSVs go to INBOX_ROOT, fault reports (JSON) to REPORT_ROOT.
"""

import argparse
import csv
import json
import logging
import os
import random
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s sensor_generator %(message)s")
log = logging.getLogger("sensor_generator")

STAGING_ROOT = Path(os.getenv("STAGING_ROOT", "/staging"))
INBOX_ROOT = Path(os.getenv("INBOX_ROOT", str(STAGING_ROOT / "inbox")))
REPORT_ROOT = Path(os.getenv("REPORT_ROOT", str(STAGING_ROOT / "reports")))

FAULT_RATE = float(os.getenv("FAULT_RATE", "0.10"))
DRIFT_CITY = os.getenv("DRIFT_CITY", "Multan")
STUCK_CITY = os.getenv("STUCK_CITY", "Karachi")
DRIFT_PER_HOUR = float(os.getenv("DRIFT_PER_HOUR", "2.0"))
STUCK_FROM = int(os.getenv("STUCK_FROM", "6"))
HOURS = int(os.getenv("SENSOR_HOURS", "24"))
DEFAULT_INTERVAL = 3600

CITIES = {
    "Lahore": (31.5497, 74.3436),
    "Faisalabad": (31.4504, 73.1350),
    "Multan": (30.1575, 71.5249),
    "Islamabad": (33.6844, 73.0479),
    "Karachi": (24.8607, 67.0011),
    "Peshawar": (34.0151, 71.5785),
}


def fetch_api_pm25(lat: float, lon: float) -> dict:
    """Return {'2026-11-14T10:00': pm2_5} from Open-Meteo (30s timeout, 3 retries)."""
    url = (
        "https://air-quality-api.open-meteo.com/v1/air-quality?"
        f"latitude={lat}&longitude={lon}&hourly=pm2_5&timezone=UTC&past_days=1&forecast_days=1"
    )
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(url, timeout=30) as resp:
                data = json.load(resp)
            return {t: v for t, v in zip(data["hourly"]["time"], data["hourly"]["pm2_5"]) if v is not None}
        except (OSError, ValueError, KeyError) as exc:
            wait = 2 ** attempt
            log.warning("Open-Meteo attempt %d failed: %s (retry in %ds)", attempt, exc, wait)
            time.sleep(wait)
    log.error("Open-Meteo unreachable, using fallback base values for this city")
    return {}


def generate_city(city: str, lat: float, lon: float, base_dt: datetime, seed: int):
    rng = random.Random(f"{seed}-{city}")
    api = fetch_api_pm25(lat, lon)
    rows = []
    faults = {
        "city": city,
        "base_source": "open_meteo" if api else "fallback_random",
        "drifting_sensor": city == DRIFT_CITY,
        "stuck_sensor": city == STUCK_CITY,
        "missing_pm25": [],
        "missing_temp": [],
        "fahrenheit": [],
        "duplicates": [],
    }
    stuck_value = None

    for i in range(HOURS):
        dt = base_dt - timedelta(hours=HOURS - 1 - i)
        ts = dt.strftime("%Y-%m-%d %H:%M")
        base = api.get(dt.strftime("%Y-%m-%dT%H:%M"))
        if base is None:
            base = 60.0 + rng.uniform(-10, 10)
        pm25 = max(0.0, base + rng.gauss(0, 2.0))

        if city == DRIFT_CITY:
            pm25 += DRIFT_PER_HOUR * i
        if city == STUCK_CITY and i >= STUCK_FROM:
            if stuck_value is None:
                stuck_value = round(pm25, 1)
            pm25 = stuck_value

        pm25 = round(pm25, 1)
        temp = round(rng.uniform(18, 30), 1)  # Celsius; F values are always > 60

        if rng.random() < 0.08:
            temp = round(temp * 9 / 5 + 32, 1)
            faults["fahrenheit"].append(ts)

        pm25_out, temp_out = pm25, temp
        if rng.random() < FAULT_RATE:
            if rng.random() < 0.7:
                pm25_out = ""
                faults["missing_pm25"].append(ts)
            else:
                temp_out = ""
                faults["missing_temp"].append(ts)

        rows.append([city, ts, pm25_out, temp_out])

    for idx in rng.sample(range(len(rows)), k=max(1, len(rows) // 20)):
        rows.append(list(rows[idx]))
        faults["duplicates"].append(rows[idx][1])

    rng.shuffle(rows)
    return rows, faults


def write_files(city: str, base_dt: datetime, rows: list, faults: dict) -> Path:
    INBOX_ROOT.mkdir(parents=True, exist_ok=True)
    REPORT_ROOT.mkdir(parents=True, exist_ok=True)
    stamp = base_dt.strftime("%Y%m%d_%H%M%S")
    csv_path = INBOX_ROOT / f"{city}_{stamp}.csv"
    tmp_path = INBOX_ROOT / f"{city}_{stamp}.tmp"  # not *.csv, so ingestor ignores it while writing
    with tmp_path.open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["city", "timestamp", "pm25", "temp"])
        writer.writerows(rows)
    tmp_path.replace(csv_path)
    with (REPORT_ROOT / f"{city}_{stamp}_faults.json").open("w") as f:
        json.dump(faults, f, indent=2)
    return csv_path


def run_cycle(seed: int) -> None:
    base_dt = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    for city, (lat, lon) in CITIES.items():
        rows, faults = generate_city(city, lat, lon, base_dt, seed)
        path = write_files(city, base_dt, rows, faults)
        log.info("wrote %s (%d rows, base=%s)", path.name, len(rows), faults["base_source"])


def main() -> None:
    parser = argparse.ArgumentParser(description="Sensor CSV generator for Smog Watch Punjab")
    parser.add_argument("generate", nargs="?", help="subcommand")
    parser.add_argument("--once", action="store_true", help="generate one set of CSVs")
    parser.add_argument("--continuous", action="store_true", help="generate forever")
    parser.add_argument("--interval", type=int, default=DEFAULT_INTERVAL, help="seconds between cycles")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    if not (args.once or args.continuous):
        parser.error("Either --once or --continuous must be specified")

    if args.once:
        run_cycle(args.seed)
    else:
        while True:
            run_cycle(args.seed)
            time.sleep(args.interval)


if __name__ == "__main__":
    main()