"""
The zone of each station: the part of the city that has it closest (Voronoi).

Used by 06_station_zones.ipynb. Running it as a program draws the zones on a
map with the latest figures and opens it in the browser:

    uv run python notebooks/final/station_zones.py

The stations come from the public API of this project, which already measures how
long a rider waits at each one. They are not kept in the repository, because the
agency does not give the right to distribute its data.
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import re
import webbrowser
from pathlib import Path

import numpy as np
import pandas as pd
import requests
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import Voronoi, cKDTree
from shapely.geometry import MultiPoint, Point, Polygon

API_URL = os.environ.get("FLEET_API_URL", "https://157.90.113.98:3000")
AGENCY = "metrobus-cdmx"
DATA_DIR = Path(__file__).resolve().parents[2] / "data" / "station_zones"
TEMPLATE = Path(__file__).with_name("station_zones.html")
PORT = 8765

METERS_PER_DEGREE = 111_320
# Platforms this close are one place for a rider: each line has its own stop.
SAME_PLACE_METERS = 100
# A usual limit for how far people walk to a rapid bus.
WALK_LIMIT_METERS = 1_000
# Streets are not straight, and 4.5 km/h is a normal pace.
DETOUR = 1.3
# With fewer buses seen than this share of the timetable, a long wait more likely
# means that they are on a detour, where nobody counts them.
MIN_SEEN = 0.5
WALK_METERS_PER_MINUTE = 75


def download(kind: str) -> dict:
    """The "stations" or the "lines", as the live map reads them."""
    response = requests.get(f"{API_URL}/v1/fleet/{AGENCY}/{kind}", timeout=30)
    response.raise_for_status()
    return response.json()


def load() -> tuple[dict, dict]:
    """The stations and the lines, downloaded once and kept on disk: a notebook
    must give the same result every time. Delete the files to measure again."""
    captures = []
    for kind in ("stations", "lines"):
        path = DATA_DIR / f"{kind}.json"
        if not path.exists():
            capture = download(kind)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(capture))
        captures.append(json.loads(path.read_text()))
    return captures[0], captures[1]


class Plane:
    """Degrees to meters around a point. Exact enough for one city."""

    def __init__(self, latitude: float, longitude: float):
        self.origin = np.array([longitude, latitude])
        self.scale = METERS_PER_DEGREE * np.array([np.cos(np.radians(latitude)), 1])

    def to_meters(self, latitudes, longitudes) -> np.ndarray:
        return (np.column_stack([longitudes, latitudes]) - self.origin) * self.scale

    def to_degrees(self, points) -> np.ndarray:
        """[latitude, longitude] of each point."""
        return (np.asarray(points) / self.scale + self.origin)[:, ::-1]


# ── From platforms to places ─────────────────────────────────────────────


def merge_platforms(capture: dict) -> tuple[pd.DataFrame, Plane]:
    """One row per place. Two platforms of the same station would otherwise split
    its zone in two halves that mean nothing."""
    stations = capture["stations"]
    if not stations:
        raise ValueError("The capture has no stations")
    latitudes, longitudes = np.array([s["position"] for s in stations]).T
    plane = Plane(latitudes.mean(), longitudes.mean())
    points = plane.to_meters(latitudes, longitudes)

    pairs = cKDTree(points).query_pairs(SAME_PLACE_METERS, output_type="ndarray")
    links = coo_matrix(
        (np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(len(points),) * 2
    )
    _, group = connected_components(links, directed=False)

    rows = []
    for label in range(group.max() + 1):
        members = np.flatnonzero(group == label)
        x, y = points[members].mean(axis=0)
        directions = [d for i in members for d in stations[i]["directions"]]
        rows.append(
            {
                "name": place_name([stations[i]["name"] for i in members]),
                "lines": sorted({d["line"] for d in directions}),
                "x": x,
                "y": y,
                **waits(directions),
            }
        )
    places = pd.DataFrame(rows).sort_values("name", ignore_index=True)
    degrees = plane.to_degrees(places[["x", "y"]])
    return places.assign(latitude=degrees[:, 0], longitude=degrees[:, 1]), plane


def place_name(names: list[str]) -> str:
    """Without what tells the platforms apart: "Hidalgo L3" is "Hidalgo"."""
    if len(names) == 1:
        return names[0]
    platform = r"(\s+(L\d+|E\d+|AICM|Norte|Sur|Ote|Pte|\(ret\)))+$"
    return " / ".join(sorted({re.sub(platform, "", name) for name in names}))


def waits(directions: list[dict]) -> dict:
    """Minutes that a rider waits, measured and planned.

    Someone who arrives at any moment waits half of the time between buses, if
    they are regular. The API already counts the irregular gaps in the measured
    one. A place takes the middle value of its directions.
    """
    known = [
        d for d in directions if d["wait_seconds"] is not None and seen(d) >= MIN_SEEN
    ]
    if not known:
        return dict.fromkeys(("wait", "planned", "best", "worst"), np.nan)
    measured = np.array([d["wait_seconds"] for d in known]) / 60
    planned = np.array([d["scheduled_seconds"] for d in known]) / 2 / 60
    return {
        "wait": np.median(measured),
        "planned": np.median(planned),
        "best": measured.min(),
        "worst": measured.max(),
    }


def seen(direction: dict) -> float:
    """Buses seen in the last hour, as a share of the timetable."""
    scheduled = direction["scheduled_seconds"]
    return direction["passages"] * scheduled / 3600 if scheduled else 0.0


# ── The zones ────────────────────────────────────────────────────────────


def voronoi_zones(points: np.ndarray) -> list[Polygon]:
    """The zone of each point, in the same order.

    The outer zones never end. Four points very far away close them, at a
    distance where they change nothing inside the city.
    """
    far = 1e6
    corners = np.array([[far, 0], [-far, 0], [0, far], [0, -far]])
    diagram = Voronoi(np.vstack([points, corners]))
    return [
        Polygon(diagram.vertices[diagram.regions[diagram.point_region[i]]])
        for i in range(len(points))
    ]


def add_zones(places: pd.DataFrame) -> pd.DataFrame:
    """Adds two shapes: `zone`, which covers the inside of the network, and
    `reach`, the part that is close enough to walk."""
    points = places[["x", "y"]].to_numpy()
    network = network_outline(points)
    if len(points) < 4 or network.area < 1:
        raise ValueError("The zones need at least four stations, not all in a line")
    zones = voronoi_zones(points)
    reach = [
        zone.intersection(Point(point).buffer(WALK_LIMIT_METERS))
        for zone, point in zip(zones, points)
    ]
    return places.assign(
        zone=[zone.intersection(network) for zone in zones],
        reach=reach,
        reach_km2=[shape.area / 1e6 for shape in reach],
        walk=walking_minutes(points),
    )


def network_outline(points: np.ndarray) -> Polygon:
    """The area between the stations: outside of it there is no network to judge."""
    return MultiPoint(points).convex_hull


def walking_minutes(points: np.ndarray) -> np.ndarray:
    """Average walk to each station from anywhere in its reach."""
    spots = grid_around(points, WALK_LIMIT_METERS, step=40)
    distance, owner = cKDTree(points).query(spots)
    near = distance <= WALK_LIMIT_METERS
    total = np.bincount(owner[near], distance[near], minlength=len(points))
    count = np.bincount(owner[near], minlength=len(points))
    return total / count * DETOUR / WALK_METERS_PER_MINUTE


def grid_around(points: np.ndarray, margin: float, step: float) -> np.ndarray:
    low, high = points.min(axis=0) - margin, points.max(axis=0) + margin
    xs, ys = (np.arange(a, b, step) for a, b in zip(low, high))
    return np.stack(np.meshgrid(xs, ys), axis=-1).reshape(-1, 2)


def farthest_spots(points: np.ndarray, count: int) -> pd.DataFrame:
    """The places inside the network that are farthest from every station.

    Inside a zone, the farthest point from its station is always a corner of the
    zone, so only the corners need to be measured.
    """
    outline = network_outline(points)
    zones = [zone.intersection(outline) for zone in voronoi_zones(points)]
    corners = np.vstack([zone.exterior.coords for zone in zones if not zone.is_empty])
    distance, _ = cKDTree(points).query(corners)

    chosen: list[int] = []
    for i in np.argsort(-distance):
        # Another corner of the same hole says nothing new.
        if all(np.hypot(*(corners[i] - corners[j])) > distance[j] for j in chosen):
            chosen.append(i)
        if len(chosen) == count:
            break
    return pd.DataFrame(
        {
            "x": corners[chosen, 0],
            "y": corners[chosen, 1],
            "distance": distance[chosen],
        }
    )


# ── The map ──────────────────────────────────────────────────────────────


def build_map(capture: dict, lines: dict) -> str:
    """The page, with everything inside except the background and Leaflet."""
    places, plane = merge_platforms(capture)
    places = add_zones(places)
    points = places[["x", "y"]].to_numpy()
    spots = farthest_spots(points, 10)

    def outline(shape: Polygon) -> list:
        if shape.is_empty:
            return []
        return plane.to_degrees(shape.simplify(5).exterior.coords).round(5).tolist()

    def number(value: float) -> float | None:
        return None if pd.isna(value) else round(float(value), 2)

    nearest = cKDTree(points).query(spots[["x", "y"]])[1]
    content = {
        "measured_at": capture["measured_at"],
        "walk_limit": WALK_LIMIT_METERS,
        "meters_per_minute": WALK_METERS_PER_MINUTE / DETOUR,
        "places": [
            {
                "name": place.name,
                "lines": place.lines,
                "at": [round(place.latitude, 5), round(place.longitude, 5)],
                "zone": outline(place.zone),
                "reach": outline(place.reach),
                **{
                    key: number(getattr(place, key))
                    for key in ("wait", "planned", "best", "worst")
                },
            }
            for place in places.itertuples(index=False)
        ],
        "spots": [
            {
                "at": at.round(5).tolist(),
                "meters": round(distance),
                "nearest": int(i),
            }
            for at, distance, i in zip(
                plane.to_degrees(spots[["x", "y"]]), spots["distance"], nearest
            )
        ],
        "routes": [
            {"line": line["id"], "color": f"#{line['color']}", "paths": line["paths"]}
            for line in lines["lines"]
        ],
    }
    # A "<" could close the script tag that holds the data.
    data = json.dumps(content, ensure_ascii=False).replace("<", chr(92) + "u003c")
    return TEMPLATE.read_text(encoding="utf-8").replace("__DATA__", data)


def main() -> None:
    folder = DATA_DIR / "map"
    folder.mkdir(parents=True, exist_ok=True)
    # A server, because the background map refuses pages opened as a file. Only
    # this computer can reach it.
    handler = functools.partial(
        http.server.SimpleHTTPRequestHandler, directory=str(folder)
    )
    address = f"http://localhost:{PORT}"
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    except OSError:
        raise SystemExit(f"Port {PORT} is in use. Is the map open at {address}?")

    with server:
        page = build_map(download("stations"), download("lines"))
        (folder / "index.html").write_text(page, encoding="utf-8")
        print(f"The map is at {address}. Press Ctrl+C to stop.", flush=True)
        webbrowser.open(address)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
