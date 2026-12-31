# Forecasting

Forecasts of how the service will do in the next hours. **It is an experiment: nothing here runs in production.**

It is apart from `analytics-engine` because it is another kind of work: training runs once in a while and needs heavy libraries, while the engine must process live data every minute.

| Path | What it has |
|---|---|
| `src/features.py` | What is known about a route before an hour begins |
| `tests/` | Checks that no feature knows the future |
| `notebooks/01_next_hour.ipynb` | First test with the MBTA: a model against simple rules |

```bash
cd forecasting
uv sync
uv run pytest
uv run jupyter lab notebooks/
```

The data is `analytics-engine/notebooks/final/route_hourly_stats_N5.parquet`, already in the repository.
