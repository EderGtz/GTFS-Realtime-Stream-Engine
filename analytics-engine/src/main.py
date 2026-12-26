"""
main.py

Entry point for the analytics engine: wires together GTFS-static data, the
raw.vehicle-positions Kafka consumer, both metrics modules, and MongoDB
persistence into one running process.

Configuration is read directly from environment variables here rather than a
separate config.py, mirroring the fail-loud-on-missing-value discipline
ingestion-service's config.ts already established on the TypeScript side
(envOrThrow).

In this file there were two relevant design decisions:

1. auto.offset.reset = "latest", not "earliest". The notebooks always used
   "earliest", which was correct for one-off exploration/backfill, but it is wrong for a
   continuously-running production consumer for the following reasons:
   With "earliest", every restart would replay the full retained backlog
   (up to 72h per docker-compose.yml's KAFKA_LOG_RETENTION_HOURS) as if it were new,
   which would cause a large processing lag spike and potentially, re-emitting "new"
   bunching events for long-past history, before even catching up to real time.
   This setting only applies when the consumer group has no valid committed offset
   (the first run, or after the topic is recreated): the consumer then starts at the
   current tail and earlier messages are skipped, which is accepted as a documented gap
   for this MVP. A normal restart resumes from the last committed offset regardless.

Graceful shutdown: AnalyticsConsumer.run()'s own loop only catches
KeyboardInterrupt (SIGINT, e.g. Ctrl+C), but container orchestrators (Docker in this case),
send SIGTERM on shutdown, not SIGINT. Left unhandled, a SIGTERM would
kill the process immediately, bypassing Python's exception handling entirely and
skipping every finally block (including MetricsWriter.close() and the Kafka
consumer's own cleanup). SIGTERM is translated into a KeyboardInterrupt here so it
flows through the exact same, already-tested shutdown path, deliberately minimal
rather than adding a stop-flag to AnalyticsConsumer's loop itself.
"""

import datetime
import signal
import sys
from pathlib import Path

from alerting import DataQualityAlerter, HealthcheckNotifier
from config import AppConfig
from connector import load_connector
from consumer import AnalyticsConsumer, WindowResult, download_and_extract_gtfs
from db.hourly_history import HourlyHistory
from db.pg_writer import PgWriter
from db.writer import (
    MetricsWriter,
    PersistWindowResult,
    build_pipeline_status_document,
)
from utils.logger import get_logger

logger = get_logger("analytics-engine.main")


def _handle_sigterm(signum, frame) -> None:
    logger.info("Received SIGTERM, shutting down gracefully...")
    raise KeyboardInterrupt()


# Read by the compose healthcheck. The consumer loop touches it, so it means "the
# engine is working", not just "the process exists": the deployment waits for it
# before accepting a new version. A quiet feed does not stop it.
HEARTBEAT_FILE = Path("/tmp/analytics-heartbeat")


def main() -> None:
    signal.signal(signal.SIGTERM, _handle_sigterm)

    # A file left by an earlier process would make this one look healthy.
    HEARTBEAT_FILE.unlink(missing_ok=True)

    try:
        config = AppConfig.from_env()
        feed = load_connector(config.connectors_dir, config.agency_id)
    except (RuntimeError, ValueError) as e:
        logger.critical(e)
        sys.exit(1)

    logger.info("Checking for GTFS-static updates on startup...")
    download_and_extract_gtfs(url=feed.static_url)

    writer = MetricsWriter(
        mongo_uri=config.mongo_uri,
        agency_id=feed.id,
        db_name=config.mongo_database,
    )
    pg_writer = PgWriter(dsn=config.pg_dsn)

    # data-level alerts + the pipeline_status heartbeat behind
    # GET /v1/pipeline/status. The poller's dead-man's switch lives in the
    # ingestion service; these rules watch the DATA instead -- on Nov 1-2 2026
    # the poller stayed healthy while the matching stage silently dropped
    # nearly everything. See alerting.py for the rule design.
    alerter = DataQualityAlerter(
        notifier=HealthcheckNotifier(config.healthcheck_data_url),
        deviation_count_between=writer.count_deviations_between,
    )

    def on_window_result(result: WindowResult) -> PersistWindowResult:
        persist_window_result = writer.persist_window(result)
        logger.info(
            "Window persisted: %d record(s) examined, %d bunching action(s), %d deviation result(s).",
            result.total_records,
            persist_window_result["bunching_written"],
            persist_window_result["deviations_written"],
        )

        # A retried window already went through everything below on its first
        # attempt (the Mongo write is the only part that failed). Repeating it
        # would double-count the alert counters.
        if result.is_retry:
            return persist_window_result

        # evaluate the data-level alerts (  matched ratio + weekly
        # deviation volume) and refresh the pipeline_status document behind
        # GET /v1/pipeline/status. Both are cheap and failure-contained inside
        # the alerter/writer -- they must never block the persist path above.
        now = datetime.datetime.now(datetime.UTC)
        alerter.observe_window(result.matching, now)
        writer.write_pipeline_status(
            build_pipeline_status_document(
                result,
                agency_id=feed.id,
                cumulative_matching=alerter.cumulative_matching,
                active_alerts=alerter.active_alerts(),
                now=now,
            )
        )

        # PostgreSQL is the historical side store: a failure there must not kill
        # the consumer or block the offsets.
        history.observe(result)
        if persist_window_result["success"]:
            history.write_closed_hours()

        return persist_window_result

    kafka_config = {
        "bootstrap.servers": config.kafka_brokers,
        "group.id": config.kafka_group_id,
        "auto.offset.reset": "latest",
        "enable.auto.commit": False,
    }

    consumer = AnalyticsConsumer(
        kafka_config=kafka_config,
        topic=config.kafka_topic,
        feed=feed,
        on_window_result=on_window_result,
        on_alive=HEARTBEAT_FILE.touch,
        retry_base_seconds=config.mongo_retry_base_seconds,
        retry_max_seconds=config.mongo_retry_max_seconds,
        retry_jitter_seconds=config.mongo_retry_jitter_seconds,
    )

    # Shares the timetable of the consumer, which keeps it up to date.
    history = HourlyHistory(
        source=writer, sink=pg_writer, timetable=consumer.static_data
    )
    history.resume(datetime.datetime.now(datetime.UTC))

    try:
        consumer.run()
    except KeyboardInterrupt:
        logger.info("Received exit signal. Shutting down...")
    except Exception:
        logger.exception("Fatal error during execution. Exiting.")
        sys.exit(1)
    finally:
        # Nothing to save here: the next start rebuilds the unfinished hour.
        pg_writer.close()
        writer.close()
        logger.info("Shutdown complete. Analytics Engine stopped")


if __name__ == "__main__":
    main()
