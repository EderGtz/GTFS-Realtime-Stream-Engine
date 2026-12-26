"""Unit tests for connector.py."""

import json
from pathlib import Path

import pytest
from feeds import MBTA_FEED

from connector import load_connector

CONNECTORS_DIR = Path(__file__).resolve().parents[2] / "connectors"


def write_connector(directory: Path, **overrides) -> None:
    raw = {
        "id": "demo",
        "timezone": "America/Merida",
        "realtime": {"pollSeconds": 30},
        "static": {"url": "https://example.test/gtfs.zip"},
    } | overrides
    (directory / "demo.json").write_text(json.dumps(raw))


def test_reads_the_mbta_connector_of_the_repository():
    assert load_connector(CONNECTORS_DIR, "mbta") == MBTA_FEED


@pytest.mark.parametrize("agency_id", ["unknown", "", "../demo", "demo.json"])
def test_refuses_an_agency_without_a_connector_file(tmp_path, agency_id):
    (tmp_path / "connectors").mkdir()
    write_connector(tmp_path)

    with pytest.raises(ValueError, match="No connector file"):
        load_connector(tmp_path / "connectors", agency_id)


@pytest.mark.parametrize(
    "overrides",
    [
        {"id": "another"},
        {"timezone": "America/Nowhere"},
        {"timezone": None},
        {"realtime": {}},
        {"realtime": {"pollSeconds": 0}},
        {"static": {"url": None}},
        {"static": {"url": "http://example.test/gtfs.zip"}},
        {"static": {"url": "file:///etc/passwd"}},
    ],
)
def test_refuses_an_unusable_value(tmp_path, overrides):
    write_connector(tmp_path, **overrides)

    with pytest.raises(ValueError, match="demo"):
        load_connector(tmp_path, "demo")
