# System Guarantees

This document describes the behavioral guarantees currently provided by the GTFS Realtime Stream Engine. These guarantees are based on the exact implementation and infrastructure design of the Phase 3 Analytics Engine. They are explicitly stated to clarify what the system *does* and *does not* promise.

## 1. Message Delivery

**Guarantee: At-least-once processing**

The system favors reliable processing over exact processing. Kafka's `enable.auto.commit` is set to `False`. The analytics consumer reads a window of messages, processes them, attempts to persist the computed metrics, and **only commits the Kafka offset if the database write is 100% successful**.

If the consumer crashes during processing, or if MongoDB is temporarily unavailable, the offset is not committed. Upon restart, Kafka will redeliver the uncommitted messages. Therefore, the same logical input may be processed multiple times. Exactly-once end-to-end processing is not guaranteed.

A failed write is also retried without a restart. The window's computed result stays in an in-memory queue, windows that arrive during the backoff are computed and queued behind it, and once the backoff expires the queue is written oldest first. The offset is committed only when the queue is empty, because a commit covers everything consumed so far.

`auto.offset.reset` is set to `latest`, but it only applies when the consumer group has no valid committed offset (the first run, or after the topic is recreated). In that case the consumer starts at the tail and earlier messages are skipped. Every other restart resumes from the last committed offset.

## 2. Metric Persistence

**Guarantee: Idempotent persistence with respect to defined natural keys**

To safely support the at-least-once delivery model without duplicating data, all metric persistence is idempotent. Computed Phase 3 metrics are persisted using MongoDB `Upsert` operations backed by database-level unique indexes.

*   **Bunching Events Key:** `agency_id`, `route_id`, `direction_id`, `vehicle_a`, `vehicle_b`, `start_time`
*   **Schedule Deviations Key:** `agency_id`, `vehicle_id`, `trip_id`, `stop_sequence`, `kind`, `scheduled_at`

If Kafka redelivers a previously processed window, MongoDB will attempt the upsert again, and recognize the existing natural key. A bunching event is updated in place. A schedule deviation is left as it was first written (`$setOnInsert`), so a vehicle that is still at the stop after a restart does not replace its real arrival with a later one. Duplicate metric documents will not be created.

## 3. Database Atomicity

**Guarantee: No cross-document transactions**

The system does not utilize MongoDB distributed transactions (which require a Replica Set topology). The `persist_window` operation executes batch writes for bunching events and schedule deviations independently.

If a batch partially succeeds and then encounters a database error, the operation halts and the Kafka offset is not committed. On the next retry cycle, the idempotency guarantees (see Section 2) ensure the partially written data safely converges to the correct state without duplication.

## 4. Bunching Event Identity and Updates

**Guarantee: Distinct incidents remain distinguishable, active incidents converge**

The natural key for a bunching event explicitly includes the `start_time`. This ensures that if the same two vehicles bunch at 10:00 AM, separate, and bunch again at 2:00 PM, they are persisted as two distinct incidents rather than silently overwriting the historical record.

For an ongoing incident, the system updates the existing document in place (updating `end_time`, `observation_count`, and preserving the absolute minimum `min_distance_meters` observed). It does not maintain an append-only audit log of intermediate states, aligning with the MVP goal of serving current live delays.

## 5. Ordering

**Guarantee: Partition-scoped ordering, per vehicle**

The analytics engine does not enforce global ordering across the entire pipeline. Kafka ordering is partition-scoped. The Ingestion Service publishes every message with `vehicle_id` as the Kafka message key (`ingestion-service/src/ingestion/producer.ts`), so all observations of one vehicle land on the same partition of `raw.vehicle-positions` (4 partitions) and are delivered in the order they were published. There is no ordering guarantee between different vehicles.

## 6. Data Loss

**Guarantee: No unconditional zero-data-loss guarantee**

While the at-least-once architecture and idempotent persistence strongly protect against data loss during downstream transient failures, the system is an MVP and does not provide an absolute zero-data-loss guarantee. Data may still be lost if Kafka evicts a message before processing (retention limits), or if the upstream Ingestion Service fails to publish to the broker. During a MongoDB outage longer than the in-memory retry queue holds (360 windows, about 6 hours), the oldest computed windows are dropped from memory; because their offsets were never committed, a restart recomputes them from Kafka as long as they are still within the 72h retention.

---

## 7. Archive Consumer (Roadmap #3)

**Guarantee: At-least-once archiving, commit-gated on durable writes**

The archive consumer (`archive-consumer/`, see `docs/archive-consumer.md`) joins the same `raw.vehicle-positions` topic under its own consumer group (`archive-group`), so its offsets and progress are fully independent of the analytics engine. It writes each message verbatim as one NDJSON line and follows the same delivery model as Section 1: a batch is written and fsynced to disk first, and only then are its Kafka offsets committed.

If the archive consumer crashes before the commit, Kafka redelivers the batch after restart. The NDJSON layer performs no deduplication, so **duplicate lines are possible** in the archive after a crash. Duplicates are accepted while missing data is not.

**Guarantee: Crash-safe files**

The active hour's file is plain NDJSON (appendable), so a crash leaves at most one partial line and every earlier line intact. That partial line is cut before the file is appended to or gzipped, so it never merges with another record; its offset was never committed, so Kafka redelivers it. Closed hours are gzipped via tmp-file + fsync + atomic rename, and the plain file is removed only after the `.ndjson.gz` and its directory entry are on disk. On startup the service finalizes (gzips) any stale plain files and appends to the current hour's file if it already exists.

**Guarantee: A closed hour never overwrites or hides new lines**

If the clock steps back into an hour that already has a `.ndjson.gz`, the new lines are added to that file as another gzip member. If an existing `.ndjson.gz` turns out to be damaged, it is renamed and kept, and the plain file is gzipped under the normal name.

**What the archive does NOT guarantee:** the caveats of Section 6 still apply — messages published while no consumer is running are lost once Kafka's retention window (72h) evicts them. The archive *extends* replayability far beyond 72h, but only for messages it actually received. Files are partitioned by archive write time (UTC), not vehicle event time.

---

## 8. Archive Compaction

**Guarantee: Compaction is idempotent, and raw deletion is gated on verification.**

The archive compactor (`archive-compactor/`, see `docs/archive-consumer.md`) folds fully-closed days of NDJSON.gz into zstd Parquet (`parquet/date=YYYY-MM-DD/`), keeping the source line verbatim in a `raw` column. Compaction is idempotent — re-folding a day reproduces the same output, and a day is only eligible once (at least `COMPACT_MIN_AGE_HOURS` old, default 48; every hourly file gzipped; no existing Parquet output; still inside the Parquet retention window).

Raw files are deleted only after **both** gates pass: a fresh count (every raw line must be a Parquet row or a line of an unreadable file, all re-read from disk — not a marker file) and a grace period (`COMPACT_KEEP_RAW_DAYS`, default 7 days of mtime; `0` deletes immediately after verification). If verification fails — for example a corrupt truncated `.gz` — nothing is deleted and `--once` reports an error, so the raw tier always remains the safe copy.

**Guarantee: A bad line neither blocks its day nor disappears.** A line that is not valid JSON is stored as a row with the line in `raw` and NULL in every other column. A line that Parquet text cannot hold, such as invalid UTF-8, is copied byte for byte to `_HH.unreadable.ndjson.gz` next to the Parquet files. The number of both is logged, and both count in the verification. They follow the retention of their day.

Days that are already past `PARQUET_KEEP_DAYS` when the compactor first sees them are not compacted, because they would be pruned at once. Their raw files were never verified, so they are kept and reported on every pass.

Schema evolution is non-breaking: unknown new fields survive verbatim in `raw`, and a malformed value in a known field degrades to NULL (`TRY_CAST`) rather than failing the whole compaction.

**What the compactor does NOT guarantee:** it does not deduplicate the raw lines (the raw tier may already contain crash duplicates, and the Parquet row count mirrors the lines on disk, duplicates included). It does not re-partition by event time — `date=` follows the raw tier's write-time date.
