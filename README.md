# GTFS Realtime Stream Engine

> **Status: live, with two feeds.** The MBTA pipeline was completed and closed on
> 2026-11-24. Work resumed in December 2026 to support more agencies, and a
> second feed, Metrobús (Mexico City), is now online.
>
> - **Built the full event-driven pipeline, end to end:** raw GTFS-Realtime
>   ingestion → Kafka → Python analytics (schedule deviation + bunching) →
>   MongoDB/PostgreSQL → Express API + Leaflet map. Six layers, all custom code.
> - **Ran 60 days in production before the first close** (2026-09-25 → 2026-11-24) on a single
>   small VPS with nobody watching it: ~2.7M vehicle pings/day,
>   ≈160M processed in total, and the last hands-on fix was 2026-11-13 —
>   the final 11 days ran untouched.
> - **Operated it like production:** 19 incident postmortems, a
>   dead-man's-switch heartbeat plus data-level alerting, and a two-tier
>   archive (NDJSON.gz → verified zstd Parquet, with retention) that preserves
>   94M+ pings verbatim.
> - **Closed every operational item at shutdown** — route-ID lookup, search UX,
>   Parquet retention, swallowed prod logs. The last design
>   gap, storage keys without an agency, was closed on 2026-12-25. See [`docs/incidents/`](docs/incidents/README.md)
>   for the full history and [`docs/retrospective.md`](docs/retrospective.md)
>   for the write-up.
>
> Demo: https://157.90.113.98:3000/map (MBTA) and
> https://157.90.113.98:3000/map/metrobus-cdmx (Metrobús).

An event-driven pipeline that ingests, processes, and analyzes public transit telemetry. Deployed and running live at `https://157.90.113.98:3000/map`.

![Live map: 41 of 227 vehicles more than 5 minutes late, with the delay printed on each late vehicle](docs/img/live_map.png)

## Why This Project Exists

Many transit dashboard projects consume a pre-processed status API provided by the transit agency and render it directly, which gets working software in front of users quickly. This project takes a different path: it ingests **raw binary GTFS-Realtime feeds** (the Protobuf format transit agencies publish), decouples ingestion from processing with **Kafka**, and computes its own delay and bunching metrics. The goal is to demonstrate the full event-driven pipeline: ingestion, streaming, analytics, serving; rather than the visualization layer.

The pipeline itself is the core product. It runs continuously against live MBTA data and produces real metrics. A Leaflet map served from the same Express server shows the data in context, and a `curl`/terminal demo proves the API works. The data refreshes every ~30 seconds.

**Two kinds of feed.** Each file in `connectors/` describes one feed, and its `delivery` decides how it is handled. The MBTA is a `pipeline` feed: it goes through every layer below. Metrobús is a `snapshot` feed: the poller keeps only its latest state in MongoDB for a live map, without Kafka, analytics or archive. Its feed has no trip ids, so delays against the timetable cannot be computed the same way. The plan is in [`docs/mexico-connector-plan.md`](docs/mexico-connector-plan.md).

## Live Deployment

The full stack runs on a single small VPS as eight Docker Compose containers — the five app containers built from this repo's five Dockerfiles, plus MongoDB, PostgreSQL and Kafka (upstream images). The pipeline has been running unattended since 2026-09-25.

**Access:**
- Map: https://157.90.113.98:3000/map
- Metrobús, Mexico City: https://157.90.113.98:3000/map/metrobus-cdmx
- API: https://157.90.113.98:3000/v1/status/live

For the full deployment runbook, see `docs/phase6-deployment-guide.md`.

## Architecture Overview

This is the path of a `pipeline` feed, today the MBTA:

```
                        [ MBTA GTFS-Realtime Feed ]
                                  │
                                  ▼
          ┌──────────────────────────────────────────────┐
          │     ingestion-service (TypeScript)           │
          │  - Polls MBTA feed on an interval            │
          │  - Decodes Protobuf → typed JSON             │
          │  - Validates & skips malformed entries       │
          │  - Publishes to Kafka                        │
          └───────────────────────┬──────────────────────┘
                                  │  (Kafka event stream)
                       ┌────────────────────────┐
                       │     Apache Kafka       │
                       │  raw.vehicle-positions │
                       └──────────┬─────────────┘
                                  │  (consumer groups)
        ┌────────────────────────────────────────────────┐
        │     analytics-engine (Python + pandas)         │
        │  - Loads & periodically refreshes GTFS-static  │
        │  - Joins real-time pings against schedule      │
        │  - Computes delay & bunching metrics           │
        └───────────────────────┬────────────────────────┘
                                  │  (persisted metrics)
                       ┌────────────────────────┐
                       │  MongoDB (live state)  │
                       │  bunching_events       │
                       │  schedule_deviations   │
                       │  (2dsphere on location)│
                       │  + PostgreSQL:         │
                       │  route_hourly_stats    │
                       └──────────┬─────────────┘
                                  │
        ┌────────────────────────────────────────────────┐
        │       public-api (TypeScript / Express)        │
        │  - Serves computed delays & analytics          │
        │  - GET /v1/status/live                         │
        └────────────────────────────────────────────────┘
                                 │
                         (Leaflet map at /map
                          + curl / terminal demo)
```

An independent second consumer group archives the same stream untouched —
see [`docs/archive-consumer.md`](docs/archive-consumer.md):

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

**Six layers:**

1. **Ingestion (TypeScript):** Polls MBTA's raw Protobuf feed, decodes, validates, publishes to Kafka.
2. **Streaming (Kafka, KRaft mode):** Single broker, 4 partitions, decouples high-frequency ingestion from batch analytics.
3. **Analytics (Python + pandas):** Kafka consumer that joins real-time pings against GTFS-static schedules, computes schedule deviation and bunching detection.
4. **Storage (MongoDB + PostgreSQL):** MongoDB holds the live layer (idempotent upserts with unique natural-key indexes, 2dsphere geospatial index for the map); PostgreSQL holds hourly history (`route_hourly_stats` for the routes, `station_hourly_waits` for the Metrobús stations), which also tells when a route or a station is worse than usual.
5. **Serving API (Express):** REST endpoint exposing computed metrics, served alongside a Leaflet map.
6. **Archive (Go):** Independent second consumer group (`archive-group`) writing raw messages verbatim to NDJSON.gz — [`docs/archive-consumer.md`](docs/archive-consumer.md).

## Tech Stack

| Layer | Technology | Responsibility |
|---|---|---|
| Ingestion | TypeScript, Node.js, `protobufjs` | Poll MBTA feed, decode Protobuf, validate, publish to Kafka |
| Event Broker | Apache Kafka, Docker | Decouple ingestion from analytics; buffer against feed hiccups |
| Analytics Engine | Python 3.12+, `confluent-kafka`, `pandas`, `numpy` | Join real-time pings against static schedule, compute delay/bunching |
| Data Store | MongoDB + PostgreSQL 16 | MongoDB: live state + geospatial (map queries). PostgreSQL: hourly history behind `GET /v1/routes/:id/history` |
| Serving API | TypeScript, Node.js, Express | REST endpoint exposing computed metrics |
| Archive | Go, `segmentio/kafka-go` | Second consumer group (`archive-group`): write raw messages verbatim to NDJSON.gz — [`docs/archive-consumer.md`](docs/archive-consumer.md) |
| Archive Compactor | Python 3.12, DuckDB, `pyarrow` | Daily batch: fold closed NDJSON.gz days into zstd Parquet, verify, then delete raw — [`docs/archive-consumer.md`](docs/archive-consumer.md) |
| Runtime | Docker Compose on a VPS | Full stack running 24/7 on a single server |

**Why two databases (deliberate split, not a half-finished migration):** the live
layer is upsert-heavy and geospatial — MongoDB's 2dsphere indexes serve the map
and `GET /v1/status/live`. History is relational — "average delay per hour over
7 days" is SQL's home turf. The analytics engine therefore writes both: MongoDB
first (live state, offset-commit gated), and PostgreSQL through a
retry path of its own that degrades independently — a Postgres outage does not stop a
consumer that is already running. Starting is different: the engine needs
Postgres to start, and exits after a few failed attempts until Docker restarts it.

## Build Phases

Each phase is a working, demoable checkpoint. Detailed implementation notes, acceptance criteria, and testing breakdowns are in [`docs/phases.md`](docs/phases.md).

### Phase 1 — Ingestion Service

Polls the MBTA feed every 15 seconds, decodes raw binary Protobuf into typed JSON, validates coordinates, and publishes to Kafka. Malformed entries are logged and skipped. Unit and integration test suites across all services, CI on every push.

![Terminal Ingestion Demo](docs/img/phase1_demo.gif)

### Phase 2 — Event Streaming (Kafka)

Refactored ingestion to publish to Kafka instead of writing directly to Mongo. Decouples polling cadence from processing. Enables multiple independent consumers without touching ingestion code.

![Kafka round-trip integration test](docs/img/phase2_roundtrip.gif)

### Phase 3 — Analytics Engine

Python Kafka consumer that loads GTFS-static schedules, joins real-time pings against scheduled stop times, and computes two metrics: schedule deviation (how late is this bus) and bunching detection (are two buses on the same route within 100m for 30+ seconds). Thresholds set from real MBTA data, not guessed. Once per hour it also measures bunching and gaps in time: how many vehicles reached a stop in under 25% or over 175% of the scheduled headway, which adapts to each route and hour.

### Phase 4 — Serving API

Express API exposing `GET /v1/status/live` — current delays, bunching events, and metadata — and `GET /v1/pipeline/status`, which answers "how would you know if it broke?" in one curl: last message age, Kafka consumer lag, last GTFS-static reload, the ping-matching counters, and any data-level alerts currently firing. Helmet security headers, CORS, rate limiting, error sanitization. Separate entry point from the poller with independent lifecycle.

![Phase 4 Live API Demo](docs/img/phase4_demo.gif)

### Phase 5 — Map, Enrichment & Anti-Flicker

Live map of every vehicle that reached a stop in the last 3 minutes. The headline says how many are more than 5 minutes late, and the legend doubles as the distribution. Severity is encoded in size, shape and printed minutes as well as color, so it reads with any color vision; bunched pairs get a ring and a link. Pressing a legend category highlights only those vehicles. "On time" means within 3 minutes of the timetable everywhere: map, API and history.

Each route has its live figures and up to 14 days of hourly history. The freshness line shows the age of the vehicle positions, not of the last request, so a stopped pipeline is visible. TypeScript with no UI framework, a CSP without inline code, and OpenStreetMap tiles muted once as they load, so zooming stays smooth.

<img src="docs/img/live_map_mobile.png" alt="The same map on a phone, filtered to the very late vehicles from the legend" width="300">

### Phase 6 — Production Deployment

Deployed on a VPS via Docker Compose: eight containers — the five app services built from this repo's five Dockerfiles (multi-stage builds), plus MongoDB, PostgreSQL and Kafka on upstream images. MongoDB pinned to 7.0 (kernel 6.19 compat). Resource limits: Kafka 256MB heap, MongoDB 768MB cache (0.75 GB). UFW firewall (its actual scope is documented in the runbook). Running unattended since 2026-09-25. Observability is layered: a Healthchecks.io dead-man's switch on the poller (one ping per successful cycle — silence is the alarm) plus data-level alerts on matched-ping ratio (below 50% for 30 minutes) and hourly deviation volume vs the same hour last week, which is what would have caught the Nov 2026 matching-stage incident that a poller-only heartbeat missed.

Full runbook: [`docs/phase6-deployment-guide.md`](docs/phase6-deployment-guide.md)

## Known Limitations

These are deliberate, documented tradeoffs. Detailed explanations are in [`docs/phases.md`](docs/phases.md) and [`docs/guarantees.md`](docs/guarantees.md).

- **Sustained MongoDB outage triggers exponential backoff.** Consumer applies backoff with jitter; Kafka polling continues. Windows computed during the outage are kept in memory and written in order when MongoDB returns, and offsets are not committed until then. The queue is bounded at 360 windows (about 6 hours); past that the oldest window is dropped from memory and is only recovered by a restart, which replays from the last committed offset.
- **A consumer group with no committed offset starts at the tail.** `auto.offset.reset = "latest"` applies only when the group has no valid committed offset: the first run, or after the topic is recreated. Messages published before the consumer joins are skipped in that case — accepted as a documented gap for this MVP. A normal restart is not affected: offsets are committed manually after each successful write, so the consumer resumes from its last commit and Kafka redelivers the rest ([`docs/guarantees.md`](docs/guarantees.md), Section 1).
- **Overlap boundary assumption.** `OVERLAP_SECONDS >= MIN_CONSECUTIVE_OBSERVATIONS * POLL_INTERVAL_SECONDS` — satisfied exactly, with no margin.
- **Poll-interval bucket jitter can split continuous bunching events.** Real MBTA cadence has ~16s median jitter against the nominal 15s interval.
- **Departure deviations are disabled.** The last-STOPPED_AT heuristic was never validated against real data. Disabled pending empirical validation.
- **GTFS-static reload runs inside the consume loop.** A reload (forced daily to refresh the active-service window, and whenever MBTA republishes) pauses consumption for ~6 s and holds old and new lookups at once — measured peak RSS ~1.15 GB against ~0.7 GB for a single load, which is why the analytics container's `mem_limit` is 2g. The unfiltered (fail-open) rebuild path is bounded: lookups over 1.5M `stop_times` rows are refused with an error (measured ~3.1 GB unfiltered on the real feed — far past the cap) rather than OOM-killed. Columnar lookups and a background-thread swap are documented future work.
- **No cross-document atomicity.** Bunching and deviation writes are separate `bulk_write` calls. Idempotent upserts ensure retry convergence.
- **Archive can contain duplicate lines after a crash.** The archive consumer commits Kafka offsets only after fsync; a crash in between redelivers the batch. At-least-once, same philosophy as above ([`docs/archive-consumer.md`](docs/archive-consumer.md)).
- **Archive files are partitioned by write time, not event time.** Files are organized by when the message was archived (UTC), not when the vehicle moved. The PostgreSQL hourly stats bucket by arrival hour for the same reason.
- **HTTPS on an IP address, without a domain.** Caddy ([`deploy/https/`](deploy/https/)) gets a Let's Encrypt certificate that lasts six days and renews it by itself. If the renewal fails for days, browsers refuse the page. A domain would allow normal certificates and HSTS.
- **Route lookups only know routes the stack has data for.** `/v1/routes/:id/...` resolves IDs case-insensitively against the route IDs seen in MongoDB/Postgres, then matches exactly. A valid GTFS route that has never produced a ping answers 404 (with a hint), and there is no alias table — MBTA's Silver Line is `741`–`749` in GTFS, not `SL1`.

## How to Run

### Local — Infrastructure in Docker, Services in Terminal

This setup runs only Kafka, MongoDB and PostgreSQL as Docker containers, and the four application services (ingestion, API, analytics, archive) as separate terminal processes. It's the best option for debugging: you get live logs in each terminal, can attach a debugger to any service, and restart a single service without waiting for a Docker build.

**Prerequisites:** Node.js 20+, Python 3.12+, [uv](https://docs.astral.sh/uv/), Go 1.27+, Docker.

**1. Create `.env` files** (one for Docker Compose and one per service, copied
from the `.env.example` files already in the repo):

```bash
cp .env.example .env
cp ingestion-service/.env.example ingestion-service/.env
cp analytics-engine/.env.example analytics-engine/.env
cp archive-consumer/.env.example archive-consumer/.env
```

Change `POSTGRES_PASSWORD` in the root file and put the same password in the
`PG_DSN` of `ingestion-service/.env` and `analytics-engine/.env`.

The service files point to `localhost` because the Docker Compose ports are
mapped to `127.0.0.1` (MongoDB on 27017, Kafka on 9092, PostgreSQL on 5432).
The root file uses the container names, since only Compose reads it.

Metrobús needs its own credentials (`METROBUS_USER`, `METROBUS_PASSWORD`).
Without them only that feed fails; the MBTA needs none.

**2. Start infrastructure:**

```bash
docker compose up -d --wait mongodb kafka postgres
```

**3. Install dependencies:**

```bash
cd ingestion-service && npm ci && npm run generate:types && cd ..
cd analytics-engine && uv sync && cd ..
```

**4. Start each service in its own terminal:**

```bash
# Terminal 1 — Ingestion (polls MBTA feed, publishes to Kafka)
cd ingestion-service && npm run dev

# Terminal 2 — API (serves /v1/status/live and /map)
cd ingestion-service && npm run start:api

# Terminal 3 — Analytics (consumes Kafka, computes metrics, writes to MongoDB and PostgreSQL)
cd analytics-engine && uv run python src/main.py

# Terminal 4 — Archive (appends raw messages to data/archive/)
cd archive-consumer && go run .
```

The map is at `http://localhost:3000/map` and the API at
`http://localhost:3000/v1/status/live`.

The map frontend is TypeScript (`ingestion-service/frontend/`) bundled to
`src/public/dist/map.js` by `npm run build:frontend` — a `tsc --noEmit`
type-check against the shared API contract (`src/api/types.ts`) followed by
a single esbuild command. `npm run start:api` runs it automatically; while
iterating on the frontend use `npm run dev:frontend` (esbuild watch mode)
and reload the browser.

**Why this approach:** each service runs directly on the host, so changes to source code take effect on the next restart, so no Docker build step is required. If you're iterating on the analytics engine's bunching detection logic, for example, you edit the Python file, `Ctrl+C` the analytics terminal, run it again, and see the result immediately.

### Local — Running as Docker Compose (all containers)

If you just want to see the full stack running without touching terminals:

```bash
cp .env.example .env     # then change POSTGRES_PASSWORD
mkdir -p data/archive && sudo chown 10001:10001 data/archive   # user of the archive containers
docker compose up -d
```

This starts all containers (Kafka, MongoDB, PostgreSQL, ingestion, API, analytics, archive, archive-compactor). The map is at `http://localhost:3000/map` and the API at `http://localhost:3000/v1/status/live`.

**Important: after making code changes, the running containers will still be running the old code.** Docker images are built once at `up` time. If you edit source files and want the containers to pick up the changes, you must rebuild:

```bash
docker compose up -d --build
```

Without `--build`, Docker reuses the existing images and your changes are invisible.

### Production Server

Every push to `main` deploys itself once all seven CI workflows pass for that commit. The server rebuilds only the application services that changed, waits until they are healthy, and goes back to the previous commit if they are not. Changes to MongoDB, PostgreSQL or Kafka stop the deploy and are applied by hand.

How it works, manual rollback and key rotation: [Section 6 of the runbook](docs/phase6-deployment-guide.md#6-deployment).

## Repository Structure

```
GTFS-Realtime-Stream-Engine/
├── docker-compose.yml            # All eight containers: Kafka, MongoDB, PostgreSQL + five app services
├── deploy/                       # Deploy script, and the HTTPS entry of the server (https/)
├── .env.example                  # Variables docker-compose.yml reads (copy to .env)
├── README.md
├── LICENSE                       # MIT
│
├── ingestion-service/             # Phases 1, 2, 4, 5 — TypeScript
│   ├── .env.example              # Required env vars (copy to .env)
│   ├── Dockerfile                # Multi-stage: poller (dist/src/index.js)
│   ├── Dockerfile.api            # Multi-stage: API + static map files
│   ├── .dockerignore
│   ├── frontend/                   # Map page TypeScript modules (Phase 5)
│   │   ├── map.ts                    # Bundle entry: Leaflet map + 30s refresh loop
│   │   ├── map-logic.ts              # Marker caches, popups, route filter
│   │   ├── lib/                      # Shared: severity bands, typed fetch, formatting, languages
│   │   ├── charts/                   # history-chart.ts (Chart.js trend + bucketing)
│   │   └── panels/                   # Overview, freshness, route view, mobile sheet
│   ├── src/
│   │   ├── index.ts                # Entry point: starts poller
│   │   ├── config.ts               # Environment-based configuration
│   │   ├── proto/                    # GTFS-Realtime Protobuf specification
│   │   ├── ingestion/                # Poller, decoder, validator, Kafka producer
│   │   ├── fleet/                    # Live map of feeds that keep only their latest state, headways, route lines
│   │   ├── db/                       # MongoDB read connection (Phase 4)
│   │   ├── api/                      # Express API: server, routes, middleware (Phase 4)
│   │   ├── public/                   # Served statics: map.html, map.css (design tokens), fonts + built dist/
│   │   └── utils/                    # Structured logging
│   └── tests/                        # unit + integration (testcontainers)
│
├── analytics-engine/               # Phases 3, 5 — Python
│   ├── .env.example              # Required env vars (copy to .env)
│   ├── Dockerfile                # Python 3.12-slim + uv, two-phase dep install
│   ├── .dockerignore
│   ├── src/
│   │   ├── main.py                 # Entry point: wires config, writer, consumer
│   │   ├── consumer.py             # Kafka consumer, time-windowed batching
│   │   ├── gtfs_static/            # GTFS-static loader + periodic refresh
│   │   ├── metrics/                # Schedule deviation + bunching detection
│   │   ├── db/                     # MongoDB upsert persistence
│   │   └── utils/                  # Structured logging
│   ├── notebooks/                  # Jupyter exploration (01-04)
│   └── tests/                      # unit + integration (testcontainers)
│
├── archive-consumer/               # Roadmap #3 — Go (docs/archive-consumer.md)
│   ├── .env.example              # Required env vars (copy to .env)
│   ├── Dockerfile                # Multi-stage: static binary, non-root
│   ├── main.go                   # Entry point + graceful shutdown
│   ├── archive.go                # Consume loop: batch → write → fsync → commit
│   ├── writer.go                 # NDJSON writer: hourly rotation + gzip
│   ├── config.go / env.go        # Fail-loud config + .env loader
│   └── *_test.go                 # Unit + integration (testcontainers, KRaft)
│
├── archive-compactor/              # Roadmap #3 — Python compaction tier (docs/archive-consumer.md)
│   ├── Dockerfile                # Python 3.12-slim + uv, layer-cached deps
│   ├── src/main.py               # --once + daily loop, SIGTERM-clean shutdown
│   ├── src/config.py             # envOrDefault config (ARCHIVE_DIR, COMPACT_*)
│   ├── src/eligibility.py        # Which days are safe to compact
│   ├── src/compact.py            # NDJSON.gz day → zstd Parquet; verify-then-delete
│   └── tests/                    # pytest unit tests (no Docker)
│
├── connectors/                     # One JSON file per transit feed; `enabled` decides which ones are polled
│
├── deploy/
│   ├── deploy.sh                 # Runs on the server: deploy one commit, roll back on failure
│   └── test-deploy.sh            # Its tests, with stub Docker and temporary git repos
│
├── tests/
│   ├── fixtures/gtfs/              # Shared real-world GTFS fixtures used by BOTH services' test suites
│   └── contracts/                  # Shared API↔schema contracts (enforced by both test suites)
│
├── docs/
│   ├── incidents/                  # 19 incident postmortems + index (Oct-Nov 2026)
│   ├── retrospective.md            # Project retrospective: lessons and top incidents
│   ├── phases.md                   # Detailed phase documentation + ADRs
│   ├── phase6-deployment-guide.md  # Production deployment runbook
│   ├── guarantees.md               # System guarantees: delivery, persistence, ordering
│   ├── archive-consumer.md         # Archive + compaction tier: design and operations
│   ├── analyticsEngineProcessingCycle.md  # How the analytics consumer loop works
│   ├── kafkaIntegrationTestExplanation.md # Testcontainers Kafka round-trip test
│   ├── number-flow-explained.md    # Why each layer shows different counts
│   ├── multi-agency-vision.md      # Long-term: multi-agency platform + JWT
│   ├── whole-fleet-map.md          # Design notes: show every vehicle, not just problems
│   └── img/                        # Demo screenshots and GIFs
│
└── .github/
    └── workflows/                  # Seven CI workflows + deploy.yml (CD)
```

**Why two services and not one:** ingestion (TypeScript, I/O-bound polling) and analytics (Python, pandas/data-shape work) are genuinely different workloads decoupled by Kafka. `ingestion-service` also owns the serving API and the Leaflet map since it's the same runtime that already talks to MongoDB and Express.

**Why no `adapters/` directory:** a feed is one JSON file in `connectors/`, not a class. Both agencies publish GTFS and GTFS-Realtime, so what differs between them (URLs, login, timezone, how the data is delivered) fits in settings that the same poller and decoder read.

## Documentation

| Document | Description |
|---|---|
| [`docs/phases.md`](docs/phases.md) | Detailed implementation notes, acceptance criteria, and testing breakdowns for each build phase (1–6). Also contains the Architecture Decision Records (ADRs). |
| [`docs/phase6-deployment-guide.md`](docs/phase6-deployment-guide.md) | Production deployment runbook — Docker Compose setup, resource limits, UFW firewall, issues encountered, and step-by-step deploy commands. |
| [`docs/guarantees.md`](docs/guarantees.md) | System guarantees and documented tradeoffs — delivery semantics, persistence strategy, ordering guarantees, and what happens during failures. |
| [`docs/analyticsEngineProcessingCycle.md`](docs/analyticsEngineProcessingCycle.md) | Explains how the analytics engine's consumer loop works — time-windowed batching, overlap strategy, commit gating, and the lifecycle of a processing window. |
| [`docs/kafkaIntegrationTestExplanation.md`](docs/kafkaIntegrationTestExplanation.md) | How the Kafka round-trip integration test works using testcontainers — spinning up a real broker, publishing, consuming, and verifying the message in CI. |
| [`docs/number-flow-explained.md`](docs/number-flow-explained.md) | Why the stats panel, the API response, and the map show different counts — what each number represents and where it comes from in the pipeline. |
| [`docs/multi-agency-vision.md`](docs/multi-agency-vision.md) | Analysis from before the second feed: what the single-agency pipeline assumed, and what supporting more agencies would take. |
| [`docs/archive-consumer.md`](docs/archive-consumer.md) | Design, semantics, and operations for the Go archive consumer and the Python compaction tier — the second Kafka consumer group that writes raw messages to NDJSON.gz, plus the daily verify-then-delete Parquet compaction and its retention policy. |
| [`docs/incidents/README.md`](docs/incidents/README.md) | Index of the 19 incident postmortems (2026-10-05 → 2026-11-08) — timeline, evidence, root cause, fix, and the alert that would have caught it, for every production incident. |
| [`docs/retrospective.md`](docs/retrospective.md) | Project retrospective: what was learned, the three incidents worth retelling, and what would be done differently. |

## License

MIT — see [LICENSE](LICENSE).
