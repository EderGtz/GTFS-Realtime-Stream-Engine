import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

# connectors/ sits at the repository root; the image sets CONNECTORS_DIR.
_DEFAULT_CONNECTORS_DIR = Path(__file__).resolve().parents[2] / "connectors"


@dataclass(frozen=True)
class AppConfig:
    kafka_brokers: str
    kafka_topic: str
    kafka_group_id: str
    mongo_uri: str
    mongo_database: str
    mongo_retry_base_seconds: float
    mongo_retry_max_seconds: float
    mongo_retry_jitter_seconds: float
    pg_dsn: str
    agency_id: str
    connectors_dir: str
    healthcheck_data_url: str | None = None

    @classmethod
    def from_env(cls) -> "AppConfig":
        try:
            return cls(
                kafka_brokers=os.environ["KAFKA_BROKERS"],
                kafka_topic=os.getenv("KAFKA_TOPIC", "raw.vehicle-positions"),
                kafka_group_id=os.getenv("KAFKA_GROUP_ID", "analytics-engine"),
                mongo_uri=os.environ["MONGO_URI"],
                mongo_database=os.getenv("MONGO_DATABASE") or "gtfs_realtime",
                mongo_retry_base_seconds=float(
                    os.getenv("MONGO_RETRY_BASE_SECONDS", "1")
                ),
                mongo_retry_max_seconds=float(
                    os.getenv("MONGO_RETRY_MAX_SECONDS", "60")
                ),
                mongo_retry_jitter_seconds=float(
                    os.getenv("MONGO_RETRY_JITTER_SECONDS", "1")
                ),
                pg_dsn=os.environ["PG_DSN"],
                agency_id=os.getenv("AGENCY_ID", "mbta"),
                connectors_dir=os.getenv(
                    "CONNECTORS_DIR", str(_DEFAULT_CONNECTORS_DIR)
                ),
                healthcheck_data_url=os.getenv("HEALTHCHECKS_DATA_URL") or None,
            )
        except KeyError as e:
            raise RuntimeError(f"Missing mandatory environment variable: {e}")
