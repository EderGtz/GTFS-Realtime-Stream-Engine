"""The weather of an hour must not be known before it."""

import numpy as np
import pandas as pd
import pytest

from weather import FORECAST, KNOWN_BEFORE, NAMES, weather_features

MOMENT = pd.Timestamp("2026-12-01 12:00", tz="UTC")


@pytest.fixture
def weather() -> pd.DataFrame:
    random = np.random.default_rng(7)
    hours = pd.date_range("2026-12-01", periods=48, freq="h", tz="UTC")
    columns = [*NAMES.values(), *FORECAST]
    values = random.uniform(0, 10, (len(hours), len(columns)))
    return pd.DataFrame(values, columns=columns).assign(hour=hours)


def at(table: pd.DataFrame, hour: pd.Timestamp) -> pd.Series:
    return table.set_index("hour").loc[hour]


def test_the_real_weather_of_the_hour_is_not_among_what_is_known(weather):
    changed = weather.copy()
    # Rain stamped 13:00 fell from 12:00 to 13:00, during the hour to forecast.
    changed.loc[changed["hour"] > MOMENT, list(NAMES.values())] = 999.0
    usable = KNOWN_BEFORE + FORECAST
    before = at(weather_features(weather), MOMENT)[usable]
    after = at(weather_features(changed), MOMENT)[usable]
    pd.testing.assert_series_equal(before, after)


def test_rain_belongs_to_the_hour_in_which_it_fell(weather):
    raw = weather.set_index("hour")
    row = at(weather_features(weather), MOMENT)
    hour = pd.Timedelta(hours=1)
    assert row["rain_real"] == raw.loc[MOMENT + hour, "rain"]
    assert row["rain_forecast"] == raw.loc[MOMENT + hour, "rain_forecast"]
    assert row["rain_1"] == raw.loc[MOMENT, "rain"]
    last_six = raw.loc[MOMENT - 5 * hour : MOMENT, "rain"].sum()
    assert row["rain_6h"] == pytest.approx(last_six)


def test_temperature_is_measured_at_the_start_of_the_hour(weather):
    raw = weather.set_index("hour")
    row = at(weather_features(weather), MOMENT)
    assert row["temperature_real"] == raw.loc[MOMENT, "temperature"]
