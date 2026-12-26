"""Tests for main.run_once and the settings it reads.

They run whole passes over a small tree under ``tmp_path``, with a fixed clock.
"""

import gzip
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

import main
from config import AppConfig

NOW = datetime(2026, 12, 26, 3, 0, 0, tzinfo=UTC)
GOOD_LINE = b'{"agency_id":"mbta","vehicle_id":"1"}\n'


def make_config(
    root: Path, *, min_age_hours: int = 48, parquet_keep_days: int = 30
) -> AppConfig:
    return AppConfig(
        archive_dir=root,
        compact_min_age_hours=min_age_hours,
        compact_keep_raw_days=7,
        parquet_keep_days=parquet_keep_days,
    )


def make_day(root: Path, day: str, content: bytes = GOOD_LINE) -> Path:
    path = root / day / "05.ndjson.gz"
    path.parent.mkdir(parents=True)
    path.write_bytes(gzip.compress(content))
    return path


def compacted(root: Path) -> list[str]:
    return sorted(p.name for p in root.glob("parquet/*"))


def test_bad_lines_do_not_fail_the_day_and_are_logged(tmp_path: Path, caplog):
    day = "2026-12-20"
    make_day(tmp_path, day, GOOD_LINE + GOOD_LINE[:20] + GOOD_LINE + b"\xff\n")

    assert main.run_once(make_config(tmp_path), NOW) == 0

    assert compacted(tmp_path) == [f"date={day}"]
    warnings = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
    assert len(warnings) == 1
    assert f"bad lines in {day}: 1 not JSON" in warnings[0]
    assert "1 unreadable" in warnings[0]


def test_min_age_setting_reaches_the_age_gate(tmp_path: Path):
    make_day(tmp_path, "2026-12-23")  # 75h old

    main.run_once(make_config(tmp_path, min_age_hours=240), NOW)
    assert compacted(tmp_path) == []

    main.run_once(make_config(tmp_path), NOW)
    assert compacted(tmp_path) == ["date=2026-12-23"]


def test_day_past_retention_is_not_compacted_again_and_again(
    tmp_path: Path, monkeypatch, caplog
):
    raw = make_day(tmp_path, "2026-11-01")
    calls = []
    monkeypatch.setattr(main, "compact_day", lambda *args: calls.append(args))

    for days in range(3):
        now = NOW + timedelta(days=days)
        assert main.run_once(make_config(tmp_path), now) == 0

    assert calls == []
    # Nothing verified those raw files, so they stay and somebody hears of it.
    assert raw.exists()
    assert "raw files kept: 2026-11-01" in caplog.text


def test_day_past_retention_is_compacted_when_retention_is_off(tmp_path: Path):
    make_day(tmp_path, "2026-11-01")
    main.run_once(make_config(tmp_path, parquet_keep_days=0), NOW)
    assert compacted(tmp_path) == ["date=2026-11-01"]


def test_empty_day_dirs_are_not_compacted(tmp_path: Path, monkeypatch):
    (tmp_path / "2026-12-20").mkdir()
    calls = []
    monkeypatch.setattr(main, "compact_day", lambda *args: calls.append(args))

    assert main.run_once(make_config(tmp_path), NOW) == 0
    assert calls == []


def test_min_age_comes_from_the_environment(monkeypatch):
    monkeypatch.setenv("COMPACT_MIN_AGE_HOURS", "72")
    assert AppConfig.from_env().compact_min_age_hours == 72

    monkeypatch.delenv("COMPACT_MIN_AGE_HOURS")
    assert AppConfig.from_env().compact_min_age_hours == 48


def test_min_age_that_covers_the_current_day_is_rejected(monkeypatch):
    monkeypatch.setenv("COMPACT_MIN_AGE_HOURS", "23")
    with pytest.raises(ValueError, match="COMPACT_MIN_AGE_HOURS"):
        AppConfig.from_env()
