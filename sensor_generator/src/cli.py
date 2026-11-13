# sensor_generator/src/cli.py
"""Sensor CSV generator CLI

Usage:
  python -m sensor_generator generate [--once] [--continuous] [--interval N] [--seed S]

Options:
  --once            Generate a single hourly CSV snapshot for each city.
  --continuous      Keep generating CSVs forever (or until the container stops).
  --interval N      Seconds between each generation cycle when --continuous is used (default 3600).
  --seed S          Integer seed for reproducibility of random noise and fault injection.

The generator writes CSV files to the shared ``/staging/inbox`` volume.
Each file is named ``<city>_<timestamp>.csv`` where ``timestamp`` is in
``YYYYMMDD_HHMMSS`` UTC format.

Faults (≈10% of rows) are injected deterministically based on the seed:
  * Missing values (empty fields)
  * One drifting sensor per city (value drifts upward by 0.1 each hour)
  * One stuck sensor per city (repeats the same value for many rows)
  * Random temperature values occasionally expressed in Fahrenheit
  * Duplicate rows (randomly duplicated)

A JSON fault report is written alongside each CSV as
``<city>_<timestamp>_faults.json`` describing which faults were applied.
"""

import argparse
import os
import csv
import json
import random
from datetime import datetime, timezone, timedelta
from pathlib import Path

# ---------------------------------------------------------------------------
# Configuration (environment variables)
# ---------------------------------------------------------------------------
STAGING_ROOT = Path(os.getenv("STAGING_ROOT", "/staging"))
INBOX_ROOT = STAGING_ROOT / "inbox"

CITIES = {
    "Lahore": (31.5497, 74.3436),
    "Faisalabad": (31.4504, 73.1350),
    "Multan": (30.1575, 71.5249),
    "Islamabad": (33.6844, 73.0479),
    "Karachi": (24.8607, 67.0011),
    "Peshawar": (34.0151, 71.5785),
}

DEFAULT_INTERVAL = 3600  # seconds (1 hour)

# ---------------------------------------------------------------------------
# Helper utilities
# ---------------------------------------------------------------------------
def utc_timestamp(dt: datetime) -> str:
    return dt.strftime("%Y%m%d_%H%M%S")

def generate_row(city: str, dt: datetime, base_pm25: float, seed: int, city_state: dict) -> list:
    """Return a CSV row list: [city, timestamp, pm25, temp]
    Applies noise and fault injection based on the supplied seed and per‑city state.
    """
    # Random noise + drift
    noise = random.uniform(-2.0, 2.0)
    drift = city_state.get("drift", 0.0)
    pm25 = max(base_pm25 + noise + drift, 0.0)
    city_state["drift"] = drift + 0.1  # drifting sensor adds 0.1 each hour

    # Temperature (Celsius) – base from latitude (just a placeholder)
    temp_c = 20.0 + random.uniform(-5, 5)

    # Occasionally emit temperature in Fahrenheit (≈5% chance)
    if random.random() < 0.05:
        temp_f = temp_c * 9 / 5 + 32
        temp = f"{temp_f:.1f}F"
    else:
        temp = f"{temp_c:.1f}"

    # Missing values injection (≈10% overall rows)
    if random.random() < 0.1:
        # Randomly blank one of the fields pm25 or temp
        if random.random() < 0.5:
            pm25 = ""
        else:
            temp = ""

    # Stuck sensor: once per city we lock the pm25 value for many rows
    if city_state.get("stuck", False):
        pm25 = city_state["stuck_value"]
    elif random.random() < 0.02 and not city_state.get("stuck", False):
        # Activate stuck sensor for this city
        city_state["stuck"] = True
        city_state["stuck_value"] = pm25

    return [city, dt.isoformat(), f"{pm25}" if pm25 != "" else "", temp]

def write_csv(city: str, timestamp: str, rows: list, faults: dict) -> Path:
    INBOX_ROOT.mkdir(parents=True, exist_ok=True)
    csv_path = INBOX_ROOT / f"{city}_{timestamp}.csv"
    with csv_path.open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["city", "timestamp", "pm25", "temp"])
        writer.writerows(rows)
    # Write fault report
    report_path = INBOX_ROOT / f"{city}_{timestamp}_faults.json"
    with report_path.open("w") as f:
        json.dump(faults, f, indent=2)
    return csv_path

def generate_one_cycle(base_dt: datetime, seed: int) -> dict:
    """Generate CSVs for all cities for the hour containing *base_dt*.
    Returns a dictionary mapping city -> path of the generated CSV.
    """
    random.seed(seed)
    result = {}
    for city, (lat, lon) in CITIES.items():
        # Use Open‑Meteo PM2.5 as base – we cannot call the API here, so use a fake value.
        # For reproducibility we derive a pseudo‑base from latitude.
        base_pm25 = max(5.0, (lat % 30) + random.uniform(-3, 3))
        rows = []
        faults = {"drift": True, "stuck": False, "missing": 0, "fahrenheit": 0, "duplicates": 0}
        city_state = {}
        # Generate 24 hourly rows for the day (could be fewer, but 24 provides duplicates/faults).
        for hour in range(24):
            dt = (base_dt + timedelta(hours=hour)).replace(tzinfo=timezone.utc)
            row = generate_row(city, dt, base_pm25, seed, city_state)
            # Count injected faults for reporting
            if row[2] == "":
                faults["missing"] += 1
            if row[3].endswith("F"):
                faults["fahrenheit"] += 1
            rows.append(row)
        # Duplicate random rows (~5%)
        dup_indices = random.sample(range(len(rows)), k=max(1, len(rows)//20))
        for idx in dup_indices:
            rows.append(rows[idx])
            faults["duplicates"] += 1
        # Shuffle to mimic real‑world unsorted CSVs
        random.shuffle(rows)
        # Write files
        ts_str = utc_timestamp(base_dt)
        csv_path = write_csv(city, ts_str, rows, faults)
        result[city] = csv_path
    return result

def main():
    parser = argparse.ArgumentParser(description="Sensor CSV generator for Smog Watch Punjab")
    parser.add_argument("generate", help="subcommand", nargs="?")
    parser.add_argument("--once", action="store_true", help="Generate a single set of CSVs")
    parser.add_argument("--continuous", action="store_true", help="Generate continuously")
    parser.add_argument("--interval", type=int, default=DEFAULT_INTERVAL, help="Seconds between cycles when continuous")
    parser.add_argument("--seed", type=int, default=42, help="Random seed for reproducibility")
    args = parser.parse_args()

    if not (args.once or args.continuous):
        parser.error("Either --once or --continuous must be specified")

    base_dt = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    if args.once:
        generate_one_cycle(base_dt, args.seed)
    else:
        while True:
            generate_one_cycle(base_dt, args.seed)
            base_dt += timedelta(hours=1)
            time.sleep(args.interval)

if __name__ == "__main__":
    main()
