"""The features must not know anything about the hour that they forecast."""

import numpy as np
import pandas as pd
import pytest

from features import FEATURES, build_features, prepare_hours

TIMEZONE = "America/New_York"


@pytest.fixture
def stats() -> pd.DataFrame:
    """Three weeks of two routes, with random values that always repeat."""
    random = np.random.default_rng(7)
    hours = pd.date_range("2026-09-01", periods=21 * 24, freq="h", tz="UTC")
    rows = [
        {
            "route_id": route,
            "hour": hour,
            "avg_deviation": random.uniform(100, 400),
            "vehicle_count": int(random.integers(2, 9)),
            "on_time_pct": random.uniform(0, 100),
            "bunching_events": int(random.integers(0, 4)),
        }
        for route in ("1", "28")
        for hour in hours
    ]
    return pd.DataFrame(rows)


def test_changing_the_present_and_the_future_changes_no_feature(stats):
    moment = pd.Timestamp("2026-09-18 14:00", tz="UTC")
    changed = stats.copy()
    is_later = changed["hour"] >= moment
    for column in ("avg_deviation", "on_time_pct"):
        changed.loc[is_later, column] = 9999.0
    changed.loc[is_later, "bunching_events"] = 99

    def row(source):
        table = build_features(prepare_hours(source, TIMEZONE))
        return table.loc[table["hour"] == moment, FEATURES].reset_index(drop=True)

    assert len(row(stats)) == 2
    pd.testing.assert_frame_equal(row(stats), row(changed))


def test_a_missing_hour_is_unknown_and_not_the_one_before_it(stats):
    missing = pd.Timestamp("2026-09-18 13:00", tz="UTC")
    table = build_features(prepare_hours(stats[stats["hour"] != missing], TIMEZONE))
    following = table[table["hour"] == missing + pd.Timedelta(hours=1)]
    assert following["lag_1"].isna().all()
    assert following["lag_2"].notna().all()


def test_the_calendar_is_the_local_one(stats):
    hours = prepare_hours(stats, TIMEZONE)
    # 02:00 UTC of a Saturday is still Friday evening in Boston.
    row = hours[hours["hour"] == pd.Timestamp("2026-09-05 02:00", tz="UTC")].iloc[0]
    assert (row["clock"], row["weekday"], row["is_weekend"]) == (22, 4, False)
    assert row["date"] == pd.Timestamp("2026-09-04")


def test_needs_enough_days_to_say_what_is_usual(stats):
    table = build_features(prepare_hours(stats, TIMEZONE))
    first = table.loc[~table["is_weekend"], "date"].min()
    assert first >= pd.Timestamp("2026-09-08")
