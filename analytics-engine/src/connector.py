"""
The feed this engine analyzes, read from the same connectors/ files the
ingestion service polls, so both sides agree on the agency id, the time zone
and the cadence.
"""

import json
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo


@dataclass(frozen=True)
class Connector:
    id: str
    timezone: str
    poll_seconds: int
    static_url: str


def load_connector(connectors_dir: Path | str, agency_id: str) -> Connector:
    """
    Raises:
        ValueError: If there is no such connector or a value is not usable.
    """
    # Compared against the directory instead of joined into a path, so an id
    # can never point outside of it.
    paths = {path.stem: path for path in Path(connectors_dir).glob("*.json")}
    if agency_id not in paths:
        raise ValueError(f"No connector file for agency '{agency_id}'")
    raw = json.loads(paths[agency_id].read_text(encoding="utf-8"))

    try:
        connector = Connector(
            id=raw["id"],
            timezone=raw["timezone"],
            poll_seconds=raw["realtime"]["pollSeconds"],
            static_url=raw["static"]["url"],
        )
        ZoneInfo(connector.timezone)
    except (KeyError, TypeError, OSError) as err:
        # ZoneInfoNotFoundError is a KeyError
        raise ValueError(f"Connector '{agency_id}' is not valid: {err!r}") from err

    if connector.id != agency_id:
        raise ValueError(f"Connector '{agency_id}' declares the id '{connector.id}'")
    if not isinstance(connector.poll_seconds, int) or connector.poll_seconds <= 0:
        raise ValueError(f"Connector '{agency_id}': pollSeconds must be positive")
    # FUTURE FIX: feeds behind a token exchange have no fixed static URL.
    if not connector.static_url or urlsplit(connector.static_url).scheme != "https":
        raise ValueError(f"Connector '{agency_id}': the static URL must be https")
    return connector
