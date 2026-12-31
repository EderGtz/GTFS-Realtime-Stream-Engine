"""
What is known about a route before an hour begins.

Every row is one route and one hour to forecast. Its columns only use hours that
had already ended, because a forecast that has seen the future looks great in a
notebook and fails in production.
"""

from __future__ import annotations

import pandas as pd

TARGET = "avg_deviation"
# The same rule as the live map (07_what_is_normal.ipynb).
LOOKBACK_DAYS = 56
MIN_HOURS = 6
MIN_VEHICLES = 2
LAGS = (1, 2, 3, 24)
FEATURES = [
    "route_id",
    "clock",
    "weekday",
    "usual",
    "high",
    "lag_1",
    "lag_2",
    "lag_3",
    "lag_24",
    "vehicles_1",
    "on_time_1",
    "bunching_1",
    "extra_1",
    "network_extra_1",
]


def prepare_hours(stats: pd.DataFrame, timezone: str) -> pd.DataFrame:
    """The usable hours of route_hourly_stats, with their local calendar."""
    hours = stats[stats["vehicle_count"] >= MIN_VEHICLES].copy()
    local = hours["hour"].dt.tz_convert(timezone)
    hours["clock"] = local.dt.hour
    hours["weekday"] = local.dt.day_of_week
    hours["is_weekend"] = hours["weekday"] >= 5
    hours["date"] = local.dt.tz_localize(None).dt.normalize()
    return hours


def add_usual(hours: pd.DataFrame, value: str = TARGET) -> pd.DataFrame:
    """Adds the median and the 90th percentile of the same hour on earlier days."""
    groups = ["route_id", "clock", "is_weekend"]
    result = []
    for date, today in hours.groupby("date"):
        since = date - pd.Timedelta(days=LOOKBACK_DAYS)
        past = hours[(hours["date"] < date) & (hours["date"] >= since)]
        by_group = past.groupby(groups)[value]
        usual = by_group.quantile([0.5, 0.9]).unstack().reindex(columns=[0.5, 0.9])
        usual.columns = ["usual", "high"]
        usual = usual[by_group.count() >= MIN_HOURS]
        result.append(today.join(usual, on=groups))
    return pd.concat(result)


def build_features(hours: pd.DataFrame) -> pd.DataFrame:
    """One row per hour to forecast, for the hours with a usual value."""
    table = add_usual(hours)
    table["extra"] = table[TARGET] - table["usual"]
    for lag in LAGS:
        table = _join_past(table, table, {TARGET: f"lag_{lag}"}, lag, ["route_id"])
    recent = {
        "vehicle_count": "vehicles_1",
        "on_time_pct": "on_time_1",
        "bunching_events": "bunching_1",
        "extra": "extra_1",
    }
    table = _join_past(table, table, recent, 1, ["route_id"])
    # Snow or a big event slows down every route, not only one.
    network = table.groupby("hour", as_index=False)["extra"].median()
    table = _join_past(table, network, {"extra": "network_extra_1"}, 1, [])
    table["route_id"] = table["route_id"].astype("category")
    return table[table["usual"].notna()].reset_index(drop=True)


def _join_past(
    table: pd.DataFrame,
    source: pd.DataFrame,
    names: dict[str, str],
    lag_hours: int,
    keys: list[str],
) -> pd.DataFrame:
    """Joined by time and not by position: some hours are missing."""
    past = source[[*keys, "hour", *names]].rename(columns=names)
    past = past.assign(hour=past["hour"] + pd.Timedelta(hours=lag_hours))
    return table.merge(past, on=[*keys, "hour"], how="left")
