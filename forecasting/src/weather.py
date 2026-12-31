"""
Weather of a city, hour by hour, aligned with the hours of the history.

Two sources that must not be confused: what really happened, which is only known
after the hour, and what was forecast a day before, which is known in time.

Data by Open-Meteo.com (CC BY 4.0). Run as a program to download it again:

    uv run python src/weather.py
"""

from __future__ import annotations

import json
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen

import pandas as pd

WEATHER_FILE = Path(__file__).resolve().parents[1] / "data" / "weather_boston.csv"
BOSTON = {"latitude": 42.36, "longitude": -71.06}
PERIOD = {"start_date": "2026-10-05", "end_date": "2026-12-30", "timezone": "UTC"}
ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
FORECAST_URL = "https://previous-runs-api.open-meteo.com/v1/forecast"

NAMES = {
    "temperature_2m": "temperature",
    "precipitation": "rain",
    "snowfall": "snow",
    "wind_gusts_10m": "gusts",
}
# Open-Meteo gives these as the total or the maximum of the hour that ends then.
OF_THE_HOUR_BEFORE = ["rain", "snow", "gusts"]

KNOWN_BEFORE = ["temperature_1", "rain_1", "snow_1", "gusts_1", "rain_6h"]
FORECAST = [f"{name}_forecast" for name in NAMES.values()]
REAL = [f"{name}_real" for name in NAMES.values()]


def download() -> pd.DataFrame:
    """What happened and what was forecast 24 hours before, by hour in UTC."""
    real = _fetch(ARCHIVE_URL, {column: name for column, name in NAMES.items()})
    forecast = _fetch(
        FORECAST_URL,
        {
            f"{column}_previous_day1": f"{name}_forecast"
            for column, name in NAMES.items()
        },
    )
    return real.merge(forecast, on="hour")


def _fetch(url: str, names: dict[str, str]) -> pd.DataFrame:
    query = urlencode({**BOSTON, **PERIOD, "hourly": ",".join(names)})
    with urlopen(f"{url}?{query}", timeout=60) as response:
        hourly = pd.DataFrame(json.load(response)["hourly"])
    hourly["hour"] = pd.to_datetime(hourly["time"], utc=True)
    return hourly.rename(columns=names)[["hour", *names.values()]]


def weather_features(weather: pd.DataFrame) -> pd.DataFrame:
    """One row per hour: KNOWN_BEFORE and FORECAST, which can be used, and REAL,
    which nobody knows in time and only serves to see how much it could help."""
    table = weather.set_index("hour").asfreq("h")
    for name in OF_THE_HOUR_BEFORE:
        table[name] = table[name].shift(-1)
        table[f"{name}_forecast"] = table[f"{name}_forecast"].shift(-1)
    for name in NAMES.values():
        table[f"{name}_1"] = table[name].shift(1)
        table[f"{name}_real"] = table[name]
    table["rain_6h"] = table["rain"].shift(1).rolling(6).sum()
    return table[KNOWN_BEFORE + FORECAST + REAL].reset_index()


if __name__ == "__main__":
    WEATHER_FILE.parent.mkdir(exist_ok=True)
    download().to_csv(WEATHER_FILE, index=False)
    print(f"Saved {WEATHER_FILE}")
