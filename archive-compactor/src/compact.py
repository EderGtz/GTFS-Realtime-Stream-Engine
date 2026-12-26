"""Compaction core: fold one fully-closed day of NDJSON.gz into zstd Parquet.

raw-first + promoted columns approach:

  * raw:           the exact NDJSON line bytes, so nothing is ever lost and any
                   field that doesn't fit the fixed schema still survives.
  * promoted cols: a fixed, explicit schema derived from raw with DuckDB's
                   JSON path functions, for cheap analytical queries.

A bad line never blocks its day and is never thrown away:

  * not JSON:    a normal row with ``raw`` intact and NULL promoted columns.
  * unreadable:  a line a Parquet text column cannot hold goes byte for byte to
                 ``_HH.unreadable.ndjson.gz`` next to the Parquet files.
"""

from __future__ import annotations

import gzip
import os
import shutil
import tempfile
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import duckdb

from eligibility import PARQUET_DIR_NAME, PARQUET_DIR_PREFIX

# The delimiter is a control byte (SOH, \x01) that can never appear in a
# JSON.stringify() line since JavaScript escapes every U+0000..U+001F, so the whole
# physical line collapses into a single CSV field: the raw NDJSON line, which is raw
# byte for byte. Commas would split the line, which is exactly why the delimiter is
# not the default comma. Quoting is off for the same reason: a broken line may
# start with a quote, and must keep it.
#
# One raw line = one row. The `WHERE raw <> ''` drops only a
# hypothetical stray blank line (a file ending in '\n' does not produce one on
# its own), and is a cheap correctness net rather than a load-bearing filter.
_RAW_LINES_READ_SQL = """
SELECT raw
FROM read_csv({source}, header = false, columns = {{'raw': 'VARCHAR'}}, delim = chr(1),
              quote = '', escape = '')
WHERE raw <> ''
"""

# DuckDB's CSV reader refuses lines from this size on.
_MAX_LINE_BYTES = 2_000_000

# pyarrow, pandas and Spark skip names that start with an underscore, so the
# file does not break reading the day's directory as a dataset.
_UNREADABLE_PREFIX = "_"
_UNREADABLE_SUFFIX = ".unreadable.ndjson.gz"

# What reading a corrupt or truncated .gz can raise.
_GZIP_ERRORS = (OSError, EOFError, zlib.error)


def _sql_str(value: str) -> str:
    """Return ``value`` as a SQL string literal (single quotes, embedded quotes
    doubled).

    The source glob and the COPY destination are interpolated as literals not
    bound as prepared parameters: DuckDB refuses to prepare DDL/``TO`` clauses
    with ``?``.
    """
    return "'" + value.replace("'", "''") + "'"


def _raw_lines(path: Path) -> Iterator[bytes]:
    """Yield the non-blank lines of one .gz as bytes, without their newline."""
    with gzip.open(path, "rb") as source:
        for line in source:
            line = line.removesuffix(b"\n")
            if line:
                yield line


def _is_readable(line: bytes) -> bool:
    """True when DuckDB reads the line back as exactly one identical text value.

    Broken JSON is readable. What is not: invalid UTF-8 (a record cut inside a
    character), our own delimiter, a carriage return (a second line break to the
    CSV reader) and oversized lines. JSON.stringify() produces none of them.
    """
    if len(line) >= _MAX_LINE_BYTES or b"\x01" in line or b"\r" in line:
        return False
    try:
        line.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


def _split_hour(src_path: Path, readable_path: Path, unreadable_path: Path) -> None:
    """Copy every line of an hour to one of two files, byte for byte."""
    with (
        gzip.open(readable_path, "wb", compresslevel=1) as readable,
        gzip.open(unreadable_path, "wb") as unreadable,
    ):
        for line in _raw_lines(src_path):
            target = readable if _is_readable(line) else unreadable
            target.write(line + b"\n")


@dataclass(frozen=True)
class _HourCounts:
    source_lines: int
    malformed_lines: int
    unreadable_lines: int


def _fold_hour(src_path: Path, output_dir: Path) -> _HourCounts:
    """Fold one hour's raw lines into ``<output_dir>/HH.parquet``."""
    hour = src_path.name.split(".")[0]  # "HH" from HH.ndjson.gz
    source_lines = 0
    unreadable_lines = 0
    for line in _raw_lines(src_path):
        source_lines += 1
        unreadable_lines += not _is_readable(line)

    parquet_path = output_dir / f"{hour}.parquet"
    if not unreadable_lines:
        malformed = _write_parquet(src_path, parquet_path)
        return _HourCounts(source_lines, malformed, 0)

    # On the archive disk, not in /tmp, which is memory in production.
    readable_path = output_dir / f".{hour}.readable.ndjson.gz"
    unreadable_path = output_dir / f"{_UNREADABLE_PREFIX}{hour}{_UNREADABLE_SUFFIX}"
    _split_hour(src_path, readable_path, unreadable_path)
    malformed = _write_parquet(readable_path, parquet_path)
    readable_path.unlink()
    return _HourCounts(source_lines, malformed, unreadable_lines)


def _write_parquet(src_path: Path, dst_path: Path) -> int:
    """Write one Parquet row per line; return how many lines are not JSON."""
    # json_extract() raises on broken JSON, so the columns are read from `doc`,
    # which is NULL for those lines, while `raw` keeps the line itself.
    lines_sql = (
        "SELECT raw, CASE WHEN json_valid(raw) THEN raw END AS doc FROM ("
        + _RAW_LINES_READ_SQL.format(source=_sql_str(str(src_path)))
        + ")"
    )
    con = duckdb.connect()
    try:
        con.execute("SET threads=1")
        con.execute("SET preserve_insertion_order=false")
        con.execute("SET temp_directory='/tmp/duckdb-spool'")
        malformed = con.execute(
            f"SELECT count(*) FROM ({lines_sql}) t WHERE doc IS NULL"
        ).fetchone()[0]
        con.execute(
            f"COPY (SELECT {_PROMOTED_COLUMNS_SQL} FROM ({lines_sql}) t) "
            f"TO {_sql_str(str(dst_path))} "
            f"(FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 20000)"
        )
    finally:
        con.close()
    return malformed


def _parquet_dir(archive_dir: Path, day: str) -> Path:
    """The Hive-partition output dir for one day: <archive>/parquet/date=<day>."""
    return archive_dir / PARQUET_DIR_NAME / f"{PARQUET_DIR_PREFIX}{day}"


# One expression per promoted column, ordered to match the documented schema
# (docs/archive-consumer.md): agency_id, vehicle_id, trip_id, route_id,
# direction_id, location, timestamp, bearing, speed, current_stop_sequence,
# stop_id, current_status, ingested_at, raw. `doc` is the line when it is valid
# JSON and NULL otherwise, see _write_parquet.
_PROMOTED_COLUMNS_SQL = """
    json_extract_string(doc, '$.agency_id')              AS agency_id,
    json_extract_string(doc, '$.vehicle_id')             AS vehicle_id,
    json_extract_string(doc, '$.trip_id')                AS trip_id,
    json_extract_string(doc, '$.route_id')                AS route_id,
    TRY_CAST(json_extract(doc, '$.direction_id') AS BIGINT)
                                                          AS direction_id,
    TRY_CAST(json_extract(doc, '$.location')
             AS STRUCT("type" VARCHAR, coordinates DOUBLE[]))
                                                          AS location,
    TRY_CAST(json_extract_string(doc, '$.timestamp') AS TIMESTAMP)
                                                          AS timestamp,
    TRY_CAST(json_extract(doc, '$.bearing') AS DOUBLE)    AS bearing,
    TRY_CAST(json_extract(doc, '$.speed') AS DOUBLE)      AS speed,
    TRY_CAST(json_extract(doc, '$.current_stop_sequence') AS BIGINT)
                                                          AS current_stop_sequence,
    json_extract_string(doc, '$.stop_id')                 AS stop_id,
    json_extract_string(doc, '$.current_status')          AS current_status,
    TRY_CAST(json_extract_string(doc, '$.ingested_at') AS TIMESTAMP)
                                                          AS ingested_at,
    raw
"""


@dataclass(frozen=True)
class CompactResult:
    """Outcome of compacting one day."""

    # Which day was compacted
    day: str

    # Absolute paths of the source hourly files consumed, oldest hour first.
    source_files: tuple[str, ...]

    # Raw NDJSON lines read
    source_lines: int

    # Rows in the produced Parquet, read back from disk
    parquet_rows: int

    # Published output directory: <archive>/parquet/date=<day>. None when there
    # was nothing to compact (no source files at all).
    output_dir: str | None

    # Lines that are not JSON: rows with only ``raw`` filled in.
    malformed_lines: int = 0

    # Lines kept in the ``_HH.unreadable.ndjson.gz`` files instead of Parquet.
    unreadable_lines: int = 0


def compact_day(archive_dir: Path, day: str) -> CompactResult:
    """Compact one day's ``HH.ndjson.gz`` files into ``parquet/date=<day>/``.

    ``archive_dir`` - raw archive root (the Go consumer's ARCHIVE_DIR)

    ``day`` - ``YYYY-MM-DD`` directory inside ``archive_dir``. The caller (eligibility.py,
    then main.py) is responsible for only passing old, fully-gzipped,
    not-yet-compacted days — this function does the mechanical fold.

    Returns a :class:`CompactResult` with the source/output paths and the row
    counts. A day with no closed hourly files is *not* an error: it returns
    zero counts and a ``None`` output dir, so an empty tree stays a no-op.
    """
    archive_dir = Path(archive_dir)
    source_files = sorted((archive_dir / day).glob("*.ndjson.gz"))
    output_dir = _parquet_dir(archive_dir, day)

    if not source_files:
        return CompactResult(
            day=day,
            source_files=(),
            source_lines=0,
            parquet_rows=0,
            output_dir=None,
        )

    parquet_root = archive_dir / PARQUET_DIR_NAME
    parquet_root.mkdir(parents=True, exist_ok=True)
    tmp_output_dir = Path(
        tempfile.mkdtemp(
            prefix=f".{PARQUET_DIR_PREFIX}{day}.",
            dir=parquet_root,
        )
    )
    try:
        hours = [_fold_hour(path, tmp_output_dir) for path in source_files]
        os.replace(tmp_output_dir, output_dir)
    except Exception:
        shutil.rmtree(tmp_output_dir, ignore_errors=True)
        raise

    return CompactResult(
        day=day,
        source_files=tuple(str(p) for p in source_files),
        source_lines=sum(hour.source_lines for hour in hours),
        # Read back from the published output: with the unreadable lines, it
        # should add up to source_lines.
        parquet_rows=_count_parquet_rows(output_dir),
        output_dir=str(output_dir),
        malformed_lines=sum(hour.malformed_lines for hour in hours),
        unreadable_lines=sum(hour.unreadable_lines for hour in hours),
    )


# ─── Verify-then-delete ──────────────────────────────────────────────────────
#
# Task 11: the raw tier is only ever deleted *after* two independent gates pass
# (grace window, then row-count verification). The order matters: grace is
# checked first because there is nothing to do until the window closes, and
# verification — which re-reads the whole day from disk — is only worth the cost
# when deletion is actually due.


class VerificationError(RuntimeError):
    """A day failed its row-count verification, so its raw files were kept.

    Raised by :func:`delete_raw_day` instead of a result flag: a failure here is
    a real problem the caller must act on. Subclassing RuntimeError (no bespoke
    hierarchy) keeps the exception banal — main.py catches it, logs it, and maps
    it to a non-zero ``--once`` exit.
    """


def _count_source_lines(archive_dir: Path, day: str) -> int:
    """Re-count the raw lines across ``<day>``'s gz files, fresh from disk.

    This is independent of the read that happened during compaction: deletion
    routinely runs days later in a different process, so it must never trust the
    counts the compaction run held in memory.
    """
    return _count_lines(sorted((archive_dir / day).glob("*.ndjson.gz")))


def _count_unreadable_lines(output_dir: Path) -> int:
    """Re-count the lines kept next to the day's Parquet, fresh from disk."""
    pattern = f"{_UNREADABLE_PREFIX}*{_UNREADABLE_SUFFIX}"
    return _count_lines(sorted(output_dir.glob(pattern)))


def _count_lines(paths: list[Path]) -> int:
    return sum(1 for path in paths for _ in _raw_lines(path))


def _count_parquet_rows(output_dir: Path) -> int:
    """Re-count the rows in the day's published Parquet, fresh from disk."""
    con = duckdb.connect()
    try:
        return con.execute(
            "SELECT count(*) FROM read_parquet("
            + _sql_str(str(output_dir / "*.parquet"))
            + ")"
        ).fetchone()[0]
    finally:
        con.close()


def verify_counts(archive_dir: Path, day: str) -> bool:
    """True when every raw line of the day is accounted for, re-counted on disk.

    Each line must be either a Parquet row or a line of an unreadable file.

    WHY re-count over a marker file: a ``compacted.ok`` marker is one more piece
    of state to keep consistent across crashes, retries and manual cleanups, and
    it can drift from reality (marker present, Parquet truncated). Re-counting
    both representations *is* the ground truth, with nothing to desynchronize.
    Fail-closed on either side: a source that can't be read (corrupt/truncated
    .gz) reports unverified rather than risking the only copy of the data.
    """
    output_dir = _parquet_dir(archive_dir, day)
    try:
        source_lines = _count_source_lines(archive_dir, day)
        kept_lines = _count_parquet_rows(output_dir)
        kept_lines += _count_unreadable_lines(output_dir)
    except (duckdb.Error, *_GZIP_ERRORS):
        return False
    return source_lines == kept_lines


def delete_raw_day(
    archive_dir: Path,
    day: str,
    *,
    keep_raw_days: int,
    now: datetime | None = None,
) -> tuple[str, ...]:
    """Verify-then-delete one day's raw ``HH.ndjson.gz`` files.

    Returns the paths actually deleted (empty means "nothing deleted"). The raw
    files are unlinked only when **both** hold:

    1. the grace period elapsed — the Parquet output is at least
       ``keep_raw_days`` days old (``0`` deletes immediately after verification);
    2. verification succeeded — a fresh re-count finds every raw line in the
       output (see :func:`verify_counts`).

    A verification failure raises :class:`VerificationError` *without* deleting
    anything (the raw tier is the safe copy and stays intact); a missing output
    dir or already-deleted raw files are plain no-ops, which is what makes
    re-runs idempotent.
    """
    now = now or datetime.now(UTC)
    raw_files = sorted((archive_dir / day).glob("*.ndjson.gz"))
    output_dir = _parquet_dir(archive_dir, day)

    # A previous run already finished the deletion → idempotent no-op.
    if not raw_files:
        return ()

    # No Parquet output → nothing was ever verified, so never delete raw.
    # Eligibility normally prevents reaching this point; the guard keeps the
    # function fail-safe if it is called by hand.
    if not output_dir.is_dir():
        return ()

    # Grace first: before the window closes there is nothing to delete, so skip
    # the (read-heavy) verification rather than re-reading the day every tick.
    if not _grace_elapsed(output_dir.stat().st_mtime, keep_raw_days, now):
        return ()

    if not verify_counts(archive_dir, day):
        raise VerificationError(
            f"verification failed for {day}: the output does not account for "
            f"every raw line; kept raw files for re-inspection"
        )

    deleted: list[str] = []
    for path in raw_files:
        path.unlink()
        deleted.append(str(path))
    return tuple(deleted)


def _grace_elapsed(output_mtime: float, keep_raw_days: int, now: datetime) -> bool:
    """True when the Parquet output is at least ``keep_raw_days`` days old.

    Mtime-based and coarse to whole days: the grace window exists so a human can
    re-run the compactor and eyeball the Parquet while the raw copy is still
    present, so day-precision is plenty (and mtimes are the "manual lever" the
    plan documents for a restored/copied tree). ``0`` (or negative) means
    "immediately": delete as soon as verification has passed.
    """
    if keep_raw_days <= 0:
        return True
    age_seconds = now.timestamp() - output_mtime
    return age_seconds >= keep_raw_days * 24 * 3600
