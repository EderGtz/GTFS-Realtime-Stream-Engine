"""
One immutable snapshot of the process environment, read once at startup.
Unlike other modules of the repo,  there are no mandatory, secret-bearing
variables in this one: this compactor only touches local files, so every
knob has a sane default and a missing variable is recoverable rather than fatal.
"""

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

from eligibility import DEFAULT_MIN_AGE_HOURS

load_dotenv()

# Defaults mirror the Phase 2 design table in the roadmap plan:
#   48h is the minimum age before a day is eligible to compact (eligibility.py),
#   7d  is the grace period before verified raw files are deleted (Task 11).
DEFAULT_COMPACT_MIN_AGE_HOURS = DEFAULT_MIN_AGE_HOURS
# Below this the current day would qualify, while the consumer still writes it.
LOWEST_COMPACT_MIN_AGE_HOURS = 24
DEFAULT_COMPACT_KEEP_RAW_DAYS = 7
# Parquet retention (retention.py): bounded growth for the compacted tier.
# ~90 MB/day measured in production, so 30 days plateaus at ~2.7 GB. 0 keeps
# every compacted day forever.
DEFAULT_PARQUET_KEEP_DAYS = 30


@dataclass(frozen=True)
class AppConfig:
    """
    Compactor runtime configuration.
    """

    # Root of the raw NDJSON.gz archive tree (the Go consumer's ARCHIVE_DIR):
    #   <archive_dir>/YYYY-MM-DD/HH.ndjson.gz            (raw tier)
    #   <archive_dir>/parquet/date=YYYY-MM-DD/...        (compacted tier)
    # Defaults to "../data/archive" so a run executed from archive-compactor/
    # resolves the repo-root data/archive — the same directory archive-consumer
    # points one level up for host runs (Docker Compose overrides this to
    # /data/archive inside the container).
    archive_dir: Path

    # Minimum hours a day dir must be older than (measured from its 00:00 UTC)
    # before it is eligible to compact.
    compact_min_age_hours: int

    # Grace period, in whole days, before *verified* raw files are deleted.
    # 0 = delete immediately after verification.
    compact_keep_raw_days: int

    # Retention, in whole days, for compacted Parquet day dirs (retention.py).
    # 0 disables pruning (keep forever).
    parquet_keep_days: int

    @classmethod
    def from_env(cls) -> "AppConfig":
        """
        Build config from the environment, falling back to documented defaults.
        """
        min_age_hours = int(
            os.getenv("COMPACT_MIN_AGE_HOURS", str(DEFAULT_COMPACT_MIN_AGE_HOURS))
        )
        if min_age_hours < LOWEST_COMPACT_MIN_AGE_HOURS:
            raise ValueError(
                f"COMPACT_MIN_AGE_HOURS must be at least "
                f"{LOWEST_COMPACT_MIN_AGE_HOURS}, got {min_age_hours}"
            )
        return cls(
            archive_dir=Path(os.getenv("ARCHIVE_DIR", "../data/archive")),
            compact_min_age_hours=min_age_hours,
            compact_keep_raw_days=int(
                os.getenv("COMPACT_KEEP_RAW_DAYS", str(DEFAULT_COMPACT_KEEP_RAW_DAYS))
            ),
            parquet_keep_days=int(
                os.getenv("PARQUET_KEEP_DAYS", str(DEFAULT_PARQUET_KEEP_DAYS))
            ),
        )
