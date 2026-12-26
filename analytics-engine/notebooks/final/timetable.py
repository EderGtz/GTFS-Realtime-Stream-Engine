"""
The MBTA timetable of a given day, for the notebooks.

A capture only makes sense against the timetable that was valid that day, and
the engine always keeps the latest one. The MBTA publishes the old ones.
"""

import csv
import io
import zipfile
from pathlib import Path

import requests

ARCHIVE_INDEX_URL = "https://cdn.mbta.com/archive/archived_feeds.txt"
DATA_DIR = Path(__file__).resolve().parents[2] / "data"
FILES = (
    "stops.txt",
    "trips.txt",
    "stop_times.txt",
    "calendar.txt",
    "calendar_dates.txt",
)


def timetable_dir(date: str) -> Path:
    """Folder with the timetable valid on `date` (YYYY-MM-DD). The first call
    downloads it."""
    directory = DATA_DIR / f"MBTA_GTFS_{date}"
    if all((directory / name).exists() for name in FILES):
        return directory

    index = requests.get(ARCHIVE_INDEX_URL, timeout=30)
    index.raise_for_status()
    day = date.replace("-", "")
    url = next(
        (
            row["archive_url"]
            for row in csv.DictReader(io.StringIO(index.text))
            if row["feed_start_date"] <= day <= row["feed_end_date"]
        ),
        None,
    )
    if url is None:
        raise ValueError(f"The MBTA archive has no timetable for {date}")

    print(f"Downloading the timetable of {date}...")
    response = requests.get(url, timeout=300)
    response.raise_for_status()
    directory.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        for name in FILES:
            archive.extract(name, directory)
    return directory
