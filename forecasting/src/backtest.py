"""Forecasts of past weeks, each by a model that only saw the weeks before it."""

from __future__ import annotations

from collections.abc import Iterator

import lightgbm as lgb
import pandas as pd

from features import TARGET

# Chosen once in 01_next_hour.ipynb, not tuned.
PARAMS = {
    "n_estimators": 400,
    "learning_rate": 0.05,
    "num_leaves": 31,
    "min_child_samples": 100,
    "subsample": 0.8,
    "subsample_freq": 1,
    "colsample_bytree": 0.8,
    "verbose": -1,
}
WEEK = pd.Timedelta(days=7)
MIN_EXTRA_SECONDS = 60


def is_bad(table: pd.DataFrame) -> pd.Series:
    """Worse than usual, with the rule of the live map."""
    extra = table[TARGET] - table["usual"]
    return (table[TARGET] > table["high"]) & (extra >= MIN_EXTRA_SECONDS)


def _weeks(table: pd.DataFrame, starts) -> Iterator[tuple[pd.DataFrame, pd.DataFrame]]:
    for start in starts:
        week = (table["date"] >= start) & (table["date"] < start + WEEK)
        yield table[table["date"] < start], table[week]


def forecast_seconds(table, features, starts, seed=7) -> pd.Series:
    """The forecast of TARGET for every row of those weeks."""
    result = []
    for past, week in _weeks(table, starts):
        model = lgb.LGBMRegressor(objective="l1", random_state=seed, **PARAMS)
        model.fit(past[features], past[TARGET])
        result.append(pd.Series(model.predict(week[features]), index=week.index))
    return pd.concat(result)


def chance_of_bad(table, features, starts, seed=7) -> pd.Series:
    """The chance that the hour is bad, for every row of those weeks."""
    result = []
    for past, week in _weeks(table, starts):
        model = lgb.LGBMClassifier(objective="binary", random_state=seed, **PARAMS)
        model.fit(past[features], is_bad(past))
        chance = model.predict_proba(week[features])[:, 1]
        result.append(pd.Series(chance, index=week.index))
    return pd.concat(result)
