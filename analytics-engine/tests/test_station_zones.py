"""Tests for the helper of notebook 06, with a city made of a square grid."""

import json
import re
import sys
from pathlib import Path

import numpy as np
import pytest

pytest.importorskip("scipy")
NOTEBOOKS = Path(__file__).resolve().parents[1] / "notebooks" / "final"
sys.path.insert(0, str(NOTEBOOKS))

import station_zones as zones

SPACING = 1_000
GRID = np.array([[x, y] for x in range(5) for y in range(5)], float) * SPACING


def direction(wait=60, scheduled=120, passages=30, line="1"):
    return {
        "line": line,
        "wait_seconds": wait,
        "scheduled_seconds": scheduled,
        "passages": passages,
    }


def station(name, latitude, longitude, *directions):
    return {
        "name": name,
        "position": [latitude, longitude],
        "directions": list(directions) or [direction()],
    }


CAPTURE = {
    "measured_at": "2026-12-26T20:00:00Z",
    "stations": [
        station("Hidalgo L3", 19.4370, -99.1470, direction(60, line="3")),
        station("Hidalgo L7", 19.4375, -99.1470, direction(180, line="7")),
        station("Juárez L3", 19.4300, -99.1500),
        station("</script><b>", 19.4400, -99.1300),
        station("Sur", 19.4200, -99.1400),
    ],
}


def test_the_zones_of_a_grid_are_squares():
    inner = [i for i, (x, y) in enumerate(GRID) if 0 < x < 4000 and 0 < y < 4000]
    for i in inner:
        zone = zones.voronoi_zones(GRID)[i]
        assert zone.area == pytest.approx(SPACING**2)
        assert zone.centroid.coords[0] == pytest.approx(tuple(GRID[i]))


def test_the_farthest_spots_of_a_grid_are_the_centers_of_the_squares():
    spots = zones.farthest_spots(GRID, 3)
    assert spots["distance"].to_numpy() == pytest.approx(SPACING / np.sqrt(2))
    assert (spots[["x", "y"]] % SPACING).to_numpy() == pytest.approx(SPACING / 2)


def test_platforms_of_a_station_become_one_place():
    places, _ = zones.merge_platforms(CAPTURE)
    hidalgo = places.set_index("name").loc["Hidalgo"]
    assert len(places) == 4
    assert hidalgo["lines"] == ["3", "7"]
    assert (hidalgo["wait"], hidalgo["best"], hidalgo["worst"]) == (2, 1, 3)
    assert hidalgo["latitude"] == pytest.approx(19.43725)
    assert "Juárez L3" in set(places["name"])


def test_a_regular_service_waits_half_of_the_scheduled_time():
    figures = zones.waits([direction(wait=60, scheduled=120)])
    assert figures["wait"] == figures["planned"] == 1


@pytest.mark.parametrize(
    "unknown",
    [direction(wait=None), direction(scheduled=None), direction(passages=14)],
)
def test_a_wait_that_cannot_be_trusted_is_unknown(unknown):
    assert np.isnan(zones.waits([unknown])["wait"])
    assert zones.waits([unknown, direction(wait=120)])["wait"] == 2


def test_degrees_survive_the_round_trip():
    plane = zones.Plane(19.4, -99.1)
    points = plane.to_meters([19.5, 19.3], [-99.2, -99.0])
    assert plane.to_degrees(points) == pytest.approx(
        np.array([[19.5, -99.2], [19.3, -99.0]])
    )


def test_a_name_cannot_break_the_page():
    page = zones.build_map(CAPTURE, {"lines": []})
    content = re.search(r'id="data">(.*?)</script>', page, re.DOTALL).group(1)
    names = [place["name"] for place in json.loads(content)["places"]]
    assert "</script><b>" in names


def test_the_edge_of_the_network_can_be_the_farthest_spot():
    """With an empty side, the farthest place is on the outline."""
    spots = zones.farthest_spots(
        np.array([[0, 0], [4000, 0], [0, 900], [4000, 900]]), 1
    )
    assert spots["distance"].iloc[0] == pytest.approx(np.hypot(2000, 450), abs=50)
    ring = np.array([[0, 0], [4000, 0], [2000, 1500], [0, 3000], [4000, 3000]])
    best = zones.farthest_spots(ring, 1).iloc[0]
    grid = zones.grid_around(ring, 0, step=20)
    distances = np.min(
        np.hypot(*(grid[:, None] - ring[None]).transpose(2, 0, 1)), axis=1
    )
    assert best["distance"] == pytest.approx(distances.max(), abs=30)


@pytest.mark.parametrize("count", [0, 1, 2, 3])
def test_too_few_stations_are_explained(count):
    capture = {**CAPTURE, "stations": CAPTURE["stations"][1 : 1 + count]}
    with pytest.raises(ValueError, match="stations"):
        zones.build_map(capture, {"lines": []})


def test_stations_in_a_line_are_explained():
    in_line = [station(str(i), 19.4 + i / 100, -99.1) for i in range(5)]
    with pytest.raises(ValueError, match="line"):
        zones.build_map({**CAPTURE, "stations": in_line}, {"lines": []})
