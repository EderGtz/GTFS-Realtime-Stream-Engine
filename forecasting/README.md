# Forecasting

Forecasts of how the service will do in the next hours. **It is a finished experiment, closed on 2026-12-30: nothing here runs in production.**

**Conclusion:** a model beats the usual value of each hour (78 seconds of error against 93), but hardly the best simple rule (84), and it cannot announce problems before they begin, only tell which ones will last. The weather did not help. It is worth opening again only with a new source of data, such as road works, accidents or events.

It is apart from `analytics-engine` because it is another kind of work: training runs once in a while and needs heavy libraries, while the engine must process live data every minute.

| Path | What it has |
|---|---|
| `src/features.py` | What is known about a route before an hour begins |
| `tests/` | Checks that no feature knows the future |
| `src/weather.py`, `data/` | Weather of Boston, real and as it was forecast a day before |
| `src/backtest.py` | Forecasts of past weeks without knowing what came after |
| `notebooks/01_next_hour.ipynb` | First test with the MBTA: a model against simple rules |
| `notebooks/02_weather.ipynb` | Does it help to know the weather? No |

```bash
cd forecasting
uv sync
uv run pytest
uv run jupyter lab notebooks/
```

The data is `analytics-engine/notebooks/final/route_hourly_stats_N5.parquet`, already in the repository. Weather data by [Open-Meteo.com](https://open-meteo.com/), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
