# Archive Consumer

**Status: IMPLEMENTED** (Phase 1 consumer + Phase 2 compaction tier).
Everything in the "Design", "Semantics", "Operations", and "Storage tiering"
sections below is built and tested.

A standalone Go service that consumes the same `raw.vehicle-positions` Kafka
topic as the analytics engine, as a **second, independent consumer group**
(`archive-group`), and appends every message verbatim to date-partitioned
NDJSON files. This is just pure I/O: no parsing, no transformation, no metrics.

The analytics engine can be rewritten or die entirely and the archive keeps writing. It also extends history beyond
Kafka's 72-hour retention (`KAFKA_LOG_RETENTION_HOURS` in docker-compose.yml).

```
                       ┌────────────────────────┐
                       │     Apache Kafka       │
                       │  raw.vehicle-positions │
                       └──────────┬─────────────┘
                                  │  (archive-group)
                       ┌──────────▼─────────────┐
                       │   archive-consumer     │
                       │   (Go, pure I/O)       │
                       └──────────┬─────────────┘
                                  ▼
              data/archive/YYYY-MM-DD/HH.ndjson(.gz)   (UTC)
```

Code lives in `archive-consumer/`:

| File | Responsibility |
|---|---|
| `main.go` | Wiring: config → writer → kafka.Reader → consume loop; SIGTERM/SIGINT graceful shutdown; minute-level stats log |
| `config.go` | Fail-loud env config (same discipline as `ingestion-service/src/config.ts`) |
| `writer.go` | NDJSON writer: hourly rotation, gzip finalization, recovery after a crash |
| `archive.go` | Consume loop: batch → write → fsync → commit (at-least-once) |
| `env.go` | Minimal `.env` loader for local dev |
| `archive_integration_test.go` | Real-Kafka test (testcontainers, KRaft): round-trip, decoupling, restart behavior |

## File layout

```
data/archive/                  ← bind-mounted to /data/archive in compose
  2026-10-20/
    00.ndjson.gz               ← closed hour, gzipped
    01.ndjson                  ← active hour: plain, appendable
```

- One Kafka message = one NDJSON line, **byte-identical** to the value
  ingestion-service published (`producer.ts` `publishTelemetries`).
- Partitioned by **write time (UTC)**, not event time — see decisions below.
- The active hour's file stays plain so a crash costs at most its last line and
  a restart can append to it. Each file is gzipped to `.ndjson.gz` when its hour
  is over (at rotation or at the next startup).
- A `.ndjson.gz` can hold several gzip members, one after the other, if the
  clock stepped back into an hour that was already closed. `zcat`, Python and
  DuckDB read them as one file.

## Semantics

**At-least-once, same as the rest of the pipeline** (see `docs/guarantees.md`
§7). The loop batches up to 500 messages or 1 second, then: write all lines →
flush + fsync → commit offsets. If anything fails before the commit, nothing
is committed and Kafka redelivers after restart. Consequences:

- **Duplicates are possible** (a crash between fsync and commit redelivers the
  batch → those lines appear twice). Accepted; the file layer has no dedup.
- **No data loss** from consumer-side failures: uncommitted = redelivered.

**Crash and recovery story:**

- Crash mid-write → the plain file ends with at most one partial line; all
  previous lines are intact (this is why the active file is plain, not gz).
  Before the file is appended to or gzipped, the partial line is cut and logged.
  Nothing is lost: its offset was never committed, so Kafka redelivers it.
- Crash mid-gzip → the `.gz` is written to a tmp file, fsynced and renamed, and
  the directory is fsynced, all before the plain file is removed. A power loss
  leaves at least one complete copy.
- Both `HH.ndjson` and `HH.ndjson.gz` exist → if the `.gz` already ends with the
  plain file's lines (crash between rename and removal), the plain file is
  dropped. If not (the clock stepped back), its lines are added to the `.gz`.
- The existing `.gz` is damaged → it is renamed to `HH.ndjson.gz.corrupt-<n>`
  with an error in the log, and the plain file is gzipped in its place. The
  compactor ignores the renamed file, and nothing deletes it.
- Restart within the same hour → appends to the existing plain file.
- Restart later → startup gzips every stale plain file whose hour is over.

## Design decisions (the WHY)

| Decision | Why |
|---|---|
| `segmentio/kafka-go`, not `confluent-kafka-go` | Pure Go (no cgo/librdkafka build chain), static binary, tiny image. At MBTA volume (~40 msg/s) performance differences are irrelevant; a small memory footprint matters more. |
| Verbatim NDJSON, no envelope | Pure I/O: the writer appends bytes it never looks at, so nothing in this service can alter data. Each line is replayable to Kafka as-is and readable with `zcat`/`jq`/`tail -f`. An offset/partition envelope was rejected as transformation creep. |
| Partition by write time (UTC) | No per-message parsing; rotation is just the clock. Event-time partitioning would require parsing every message and reopening old files for late arrivals. Trade-off: a manual `earliest` backfill lands 72h of history into the *current* hour's file. |
| Hourly rotation | ~43MB/hour raw at MBTA volume — big enough to avoid the small-files/inode problem many tiny archives hit, small enough for `zgrep`/DuckDB to target a day. |
| gzip on close, not streamed | A crash mid-hour leaves a *valid partial* plain file. Streaming gzip would leave one corrupt `.gz` and lose the hour. gzip (stdlib) over zstd: universally readable; at ~150-250MB/day the extra ~30% ratio of zstd buys little. Swap later if disk ever becomes scarce. |
| Manual commit after fsync | The at-least-once contract: nothing is acknowledged to Kafka until it is durable on disk. |
| `ARCHIVE_AUTO_OFFSET_RESET=latest` default | Matches the documented gap of the analytics consumer (`docs/guarantees.md` §6) — one consistent behavior across the system. `earliest` is the manual backfill switch (first run only; after that the group resumes from its own commits). |
| Batch 500 msgs / 1s | Bounds duplicate windows and syscall count; 1s caps latency before a low-traffic batch reaches disk. |
| Non-root container (uid 10001) | The service only needs write access to one directory; least privilege. |

## Operations

**Host run (local dev):**

```bash
docker compose up -d kafka
cd archive-consumer && cp .env.example .env   # points at localhost:9092 and ../data/archive
go run .
```

**Compose (production):** the `archive` service in docker-compose.yml.
One prerequisite on first deploy — the bind-mounted dir must be writable by
the container user (uid 10001):

```bash
mkdir -p data/archive && sudo chown 10001:10001 data/archive
```

**Environment variables** (see `archive-consumer/.env.example`):
`KAFKA_BROKERS` (mandatory), `KAFKA_TOPIC`, `KAFKA_GROUP_ID`, `ARCHIVE_DIR`,
`ARCHIVE_AUTO_OFFSET_RESET`.

**Disk budget:** ~43MB/hour raw, ~150-250MB/day gzipped. Both tiers are pruned by the compactor: raw
files after verify-then-delete (grace `COMPACT_KEEP_RAW_DAYS`), compacted
Parquet days after `PARQUET_KEEP_DAYS` — see the tiering section below.

**Replay:** `zcat data/archive/*/*.ndjson.gz | jq ...` for analysis;
re-publishing a day to Kafka is a small script over the raw lines (each line is
the original message value).

## Reference research

Design informed by two real archivers (researched 2026-10-07):

- [Kurt Raschke, "GTFS-realtime archiver design considerations"](https://kurtraschke.com/2025/12/gtfs-realtime-archiver-design)
  — surveys binary/relational/tabular/JSON archival models. Takeaways applied
  here: raw-on-disk is the right minimal-infra tier; a crash must never corrupt
  a whole hour (→ plain-while-active + atomic rename); hourly files avoid the
  many-small-files/inode trap.
- [JarvusInnovations/gtfs-realtime-archiver](https://github.com/JarvusInnovations/gtfs-realtime-archiver)
  (gtfsrt.io) — raw-first storage with daily downstream compaction to Parquet.
  That two-stage shape is exactly the planned phase below.

## Known limitations

- **Duplicate lines after a crash** (between fsync and offset commit). By
  design of at-least-once; no dedup layer exists.
- **Write-time partitioning**: files are organized by when the archive wrote
  the message, not when the vehicle moved. Fine for the main use case (rolling
  history); a problem only for event-time backfills.
- **Retention deletes, it does not offload**: `PARQUET_KEEP_DAYS` bounds both
  tiers on disk, but a pruned day is gone unless it was offloaded to object
  storage first (the standing recommendation from the disk-pressure incident).
- **Single writer per directory**: one consumer process per `ARCHIVE_DIR`.

## Storage tiering: daily compaction to Parquet

A second service (`archive-compactor/`, Python + DuckDB/pyarrow) folds complete
days of NDJSON.gz into one Hive-partitioned zstd Parquet directory
(`data/archive/parquet/date=YYYY-MM-DD/`) and, once verified, deletes the raw
day it folded. The raw tier stays optimized for safe I/O; the Parquet tier is
optimized for cheap historical analysis (DuckDB/pandas/Polars push the `date=`
partition down and run SQL over a day in milliseconds).

```
data/archive/
  2026-10-20/
    00.ndjson.gz            ← raw tier: verbatim Kafka lines, one gz per closed hour
  2026-10-30/
    07.ndjson               ← active hour (transient, plain)
  parquet/
    date=2026-10-20/
      00.parquet            ← compacted tier: one zstd Parquet file per hour
      01.parquet
      _01.unreadable.ndjson.gz   ← only if that hour had lines Parquet cannot hold
```

**Fidelity — why the `raw` column exists.** Parquet is rigid; NDJSON is not.
Every compacted row keeps a `raw` column holding the source line **byte for
byte** (read as raw lines, never parsed-then-reserialized — reserialization
drifts key order and number formatting). Alongside it sits a fixed schema of
promoted columns: `agency_id`, `vehicle_id`, `trip_id`, `route_id`,
`direction_id`, `location` (GeoJSON struct, `[lon, lat]` order preserved),
`timestamp`, `bearing`, `speed`, `current_stop_sequence`, `stop_id`,
`current_status`, `ingested_at`.

**Schema evolution.** An unknown new field compacts fine and survives only in
`raw`; a malformed *known* field degrades to NULL (`TRY_CAST`) instead of
aborting the whole day's write. Replay back to NDJSON is `SELECT raw FROM ...`.

**Bad lines.** They never block a day and are never thrown away. A line that is
not valid JSON becomes a normal row: `raw` holds the line and every promoted
column is NULL. A line that a Parquet text column cannot hold (invalid UTF-8, a
stray control byte the reader splits on, or 2 MB and longer) is copied byte for
byte to `_HH.unreadable.ndjson.gz` in the same directory; the underscore makes
pyarrow and pandas skip it. Both are counted in a warning when the day is
compacted. To find the first kind:
`SELECT raw FROM ... WHERE NOT json_valid(raw)`.

**Eligibility** (a day is compacted only when all hold): at least
`COMPACT_MIN_AGE_HOURS` since its 00:00 UTC (default 48, minimum 24); it has
hourly files and every one is `.gz` (no plain leftover); no existing Parquet
output (idempotency — re-folding and re-running are no-ops); not past
`PARQUET_KEEP_DAYS`. A day past that window would be pruned in the same pass, so
it is skipped with a warning and its raw files stay until somebody removes them
or raises the retention.

**Verify-then-delete.** Raw files are deleted only when a fresh re-count shows
Parquet rows + unreadable lines == raw lines, *and* the Parquet output is older than
`COMPACT_KEEP_RAW_DAYS` (default 7; `0` = delete immediately after
verification). A verification failure keeps the raw tier intact and makes
`--once` exit non-zero, so the raw NDJSON remains the safe copy.

**Retention.** The compacted tier has no verify-then-delete step of its own —
it grew ~90 MB/day with no bound until this policy landed. Each pass prunes
`parquet/date=YYYY-MM-DD` dirs once the day turns `PARQUET_KEEP_DAYS` old
(default 30; `0` = keep forever). Retention failure counts as a pass failure,
because a silent skip is how a disk refills.

**Running:** default loop mode (immediate pass on startup, then daily at
~03:00 UTC); `--once` for a single pass. Env: `ARCHIVE_DIR`,
`COMPACT_MIN_AGE_HOURS`, `COMPACT_KEEP_RAW_DAYS`, `PARQUET_KEEP_DAYS`. See
also `docs/guarantees.md` §8.
