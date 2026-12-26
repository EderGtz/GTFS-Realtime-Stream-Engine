"""Connectors shared by the tests."""

from connector import Connector

MBTA_FEED = Connector(
    id="mbta",
    timezone="America/New_York",
    poll_seconds=15,
    static_url="https://cdn.mbta.com/MBTA_GTFS.zip",
)
