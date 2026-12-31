# Mexico and the Universal GTFS Connector: Plan

**Status:** access to Metrobús granted and its live feed checked on 2026-12-22.
Phases 1 and 2 were completed on 2026-12-25. Metrobús has a live map at
`/map/metrobus-cdmx` since 2026-12-26, fed by a snapshot instead of the pipeline (see
Phase 4) and shows how often a bus leaves each station (Phase 3).
**Relation to other docs:** builds on [`multi-agency-vision.md`](multi-agency-vision.md)
and replaces its implementation order. Section 7 lists what changed since it
was written.

## 1. Summary

- **First feed: Metrobús (Mexico City).** It is the only Mexican agency found
  with a GTFS-Realtime vehicle feed that can be obtained. It needs a manual
  registration.
- **Its feed has no `trip_id`**, so schedule deviation cannot be computed as it
  is for the MBTA. The metrics for Metrobús are **bunching** and **headway**:
  the real gap between consecutive buses against the scheduled one. For a bus
  line that runs every 3 minutes, that is also what riders notice.
- **"Universal" means:** any agency that publishes GTFS plus GTFS-Realtime
  vehicle positions is added with one JSON file. The connector measures what
  the feed contains and turns on only the metrics it can support.
- **Order:** make the pipeline multi-agency without changing what it does for
  the MBTA, migrate the database keys, then connect Metrobús.
- **Storage decides how a feed is collected.** Polling interval and archiving
  are set per connector. Section 6 explains the choice for Metrobús.

## 2. Feeds in Mexico

"Checked" means the file was downloaded and parsed on 2026-12-22.

| Feed | Static GTFS, checked | Realtime | License |
|---|---|---|---|
| **Metrobús, CDMX** | Official file: 85 routes on all 7 lines, 46,871 trips, 21,522 of them that day, shapes, real timetable | **Yes**, after registration | Free, non-profit publishing only |
| Va y Ven, Yucatán | 169 routes, 40,955 trips, valid, updated 2026-12-21 | None found | Not stated |
| SETRAN, Jalisco | 412 routes, 142,482 trips, valid to 2027. Times look generated from fixed headways | No public endpoint | Not stated |
| BinniBus, Oaxaca | 79 routes, 6,846 trips. Some calendars end 2026-12-31 | None found | Not stated |
| SEMOVI, CDMX (Metro, RTP, trolleybus, Cablebús) | 301 routes, by frequency. 1 active trip: calendars ended in 2025 | None found | CC-BY-4.0 |
| Qrobús, Querétaro | 217 routes. Expired 2026-10-17 | None found | Not stated |
| Aguascalientes | 48 routes, by frequency. Expired 2025-12-31 | None found | Not stated |

No GTFS was found for Monterrey, Puebla, León, Mexibús, Tijuana, Hermosillo,
Chihuahua, Ciudad Juárez, Campeche, Xalapa or Tren Maya. That rests on catalogs
and web searches, not on asking the agencies.

Without realtime there is nothing to stream, so static-only cities are out of
scope. They become one more JSON file the day they publish positions.

Sources: [Mobility Database](https://files.mobilitydatabase.org/feeds_v2.csv),
[Codeando México GTFS hub](https://hdtp.codeandomexico.org/datos),
[Metrobús open data](https://www.metrobus.cdmx.gob.mx/portal-ciudadano/datos-abiertos).

### What the Metrobús feed contains

Measured on the live feed on 2026-12-22, from 22:18 to 22:27 local time, with
`feed:check` and ten captures 30 seconds apart. It listed 840 vehicles, of
which 28% had not reported for more than 5 minutes: almost all were parked and
without a route. The figures below leave them out.

| Field | Present | Consequence |
|---|---|---|
| Position, timestamp, vehicle ID | 100% | Enough for the map |
| `route_id`, `direction_id` | 76% | Headway and bunching for those vehicles |
| `route_id` found in the official static file | 72% | Above the 60% needed |
| `trip_id`, `stop_id`, `current_status`, `current_stop_sequence` | 0% | No matching by trip. Stop passages must be inferred from the route shape |

New positions arrive every 30 seconds. `start_time` is UTC instead of local
time. Still to measure: rush hour.

Matching `start_time` to the nearest scheduled trip was tested and rejected:
with departures every 3 minutes it was barely better than chance (on an older
public snapshot).

## 3. The connector

### One file per feed

`connectors/mbta.json` describes today's behavior. Metrobús would be:

```json
{
  "id": "metrobus-cdmx",
  "name": "Metrobús",
  "timezone": "America/Mexico_City",
  "map": { "center": [19.40, -99.15], "zoom": 12 },
  "attribution": "To be confirmed with Metrobús",
  "realtime": {
    "vehiclePositionsUrl": null,
    "pollSeconds": 30,
    "timeoutSeconds": 10,
    "maxPositionAgeSeconds": 300,
    "startTimeZone": "UTC"
  },
  "static": { "url": null, "refreshHours": 24 },
  "auth": {
    "type": "token-exchange",
    "userEnv": "METROBUS_USER",
    "passwordEnv": "METROBUS_PASSWORD"
  },
  "archive": false,
  "metrics": { "scheduleDeviation": "off", "bunching": "auto", "headway": "auto" }
}
```

- **Secrets never go in the file**, only the name of the environment variable.
- URLs are null here because the token exchange returns them.
- A feed that breaks a rule of the specification gets a named option, like
  `startTimeZone`, and never an `if (agency === ...)` in the code.

### Interchangeable parts

| Part | Options | Used by |
|---|---|---|
| Authentication | none, header, query parameter, token exchange | MBTA: none. Metrobús: token exchange |
| Trip matching | by `trip_id`, or by route and direction only | MBTA: `trip_id`. Metrobús: route |
| Stop passages | reported by the feed, or inferred from the shape | MBTA: reported. Metrobús: inferred |
| Metrics | schedule deviation, bunching, headway | According to the capabilities |

### Capabilities, not promises

| The feed has | Metrics |
|---|---|
| `trip_id` that matches the static file, stops, and a real timetable | Deviation, bunching, headway |
| `route_id`, `direction_id` and shapes | Bunching, headway |
| Service by frequency (`frequencies.txt` with `exact_times=0`) | Bunching, headway. Deviation is undefined |
| Only TripUpdates | None at first. The connector must say so instead of reporting a healthy empty feed |

A metric that is off shows as "not available", never as zero.

### Checking a feed before adding it

`npm run feed:check -- connectors/metrobus-cdmx.json` captures about 20 polls
and reports the share of vehicles with each field, how many `route_id` and
`trip_id` values exist in the static file, real cadence, stale positions,
calendar validity, and the metrics it can support. Its captures become the test
fixtures. This tool is what makes the connector universal in practice.

### Headway metric

1. Project each position onto its route shape and record when it passes a stop.
2. For each stop, route and direction, measure the time since the previous bus.
3. Divide by the scheduled gap at that hour.

A ratio near 1 is regular service. A long gap is the bad case, a very short one
is bunching. Severity limits must come from captured data, as the MBTA limits
did, not from this document.

## 4. Phases

Each phase ends in production with the MBTA unchanged. Phases 1 to 3 are useful
even if Metrobús never answers.

### Phase 0: access and evidence (starts now, needs a person)

1. Done: registered at the [Metrobús portal](https://metrobus-gtfs.sinopticoplus.com/)
   on 2026-12-22. Access must be renewed before 2027-06-22.
2. Done: the **username and password API** was granted on 2026-12-23 and the
   connector's token exchange works with it.
3. Ask in writing whether a public live map, a public API and a public archive
   are allowed. The terms permit publishing without profit but grant no rights
   to distribute the data.
4. Done at night. Repeat at rush hour.

**Gate:** continue to phase 4 only if at least 60% of vehicles that reported in
the last 5 minutes carry a `route_id` found in the static file, positions are refreshed every 45 seconds or
faster, and the answer to point 3 allows the map.

### Phase 1: agency-aware code, same behavior (done)

1. Analytics ignores agencies it does not know. **This goes first:** today it
   never reads `agency_id` and would process Mexican buses as MBTA ones.
2. Connector files and their validation, with `mbta.json` as the only entry.
3. Poller: one independent loop per feed, with a request timeout (there is none
   today) and its own backoff and heartbeat.
4. Time zone from the connector, checked against `agency.txt`, replacing
   `America/New_York`.
5. Loader: accept files without `direction_id` or `route_long_name`, which are
   optional in GTFS and stop the service today. Wait between failed reloads.
6. Pair detection that works at the feed's cadence. At 60 seconds the current
   code finds nothing.

**Done when:** replaying the same MBTA capture before and after gives identical
results, and a second synthetic agency with the same IDs is ignored. Checked
with five hours of real MBTA data (587,547 positions).

### Phase 2: database keys (done)

Every key starts with `agency_id`. The analytics engine migrates old data the
first time it starts, so there is no manual step:

| Store | Key |
|---|---|
| PostgreSQL `route_hourly_stats` | Agency, route and hour |
| MongoDB bunching | Agency plus the previous key |
| MongoDB deviations | Agency plus the previous key, plus `scheduled_at`. Before, the same vehicle on the same trip on another day overwrote the earlier record |
| MongoDB `pipeline_status` | One document per agency |

The Kafka message key is still the vehicle ID: two agencies with the same ID
only share a partition, which mixes nothing.

**Going back:** the previous version cannot use the new keys. Before a rollback,
restore a backup, or remove the repeated documents and create the old unique
indexes again.

### Phase 3: feed check and headway (done for snapshot feeds)

`feed:check` exists, and `src/fleet/headway.ts` measures how often a bus
really leaves each station. It runs inside the snapshot cycle and keeps only
the last hour, in memory:

1. Read each route's shape, stops and timetable. Metrobús publishes its shapes
   backwards and gives every route the same `direction_id`, so the direction
   of travel comes from the order of the stops.
2. Follow each bus along its shape and work out when it crossed each stop,
   between two reports at most 3 minutes apart.
3. Group by station, line and direction: average gap, longest gap, average wait
   of a rider, and the gap in the timetable for the same hour.

**Checked** by driving simulated buses exactly on the timetable of a weekday
morning: 97% of 510 platforms counted within 10% of the real number of
departures, with a median error of zero.

**History, since 2026-12-31:** when an hour ends, the average wait of each station,
line and direction goes to PostgreSQL (`station_hourly_waits`, kept 120 days). It
is our own figure: positions are still not stored. After 6 hours of the same kind
(weekday or weekend) the map says what is usual, and when the wait is worse, with
the rule of notebook 07. An hour with a pause or a stopped feed is not kept.

**Limits:** about 1 in 8 buses moving on the lines does not report a route and
cannot be counted, so real gaps can be shorter than shown. A restart begins the
hour again.

### Phase 4: Metrobús

1. Token exchange with renewal before expiry (URLs last 10 minutes).
2. The connector file, stale-position filter and UTC start times.
3. Run hidden for a week: collected and measured, not shown.
4. Calibrate headway limits with that week.

**Shipped first, 2026-12-26:** a live map without Kafka, history or database
migration. A connector with `"delivery": "snapshot"` is polled by the ingestion
service (`src/fleet/`), which replaces one document with the latest positions
and bunched pairs. The API serves it at `/v1/fleet/:agencyId` only while it is
fresh, so `"enabled": false` in the connector takes the map down after 10
minutes. One page
(`fleet.html`) serves every such feed; its name, city, center and credit come
from the connector. No position accumulates, and the plate numbers of the feed are dropped.

### Phase 5: API and map

1. `/v1/agencies` and `/v1/agencies/:id/...`. Current paths stay as MBTA
   aliases, so nothing public breaks.
2. City selector. Center, name, time zone, credit and example routes come from
   the API.
3. The legend follows the capabilities: minutes late for the MBTA, long and
   short gaps for Metrobús.
4. Times in the agency's zone, with the zone shown.

## 5. Changes by service

| Service | Main files |
|---|---|
| ingestion-service | `src/config.ts`, `ingestion/poller.ts`, `producer.ts`, `validator.ts`, `utils/requestWithRetry.ts`, `api/routes/*`, `api/routeCatalog.ts` |
| Frontend | `map.ts`, `map-logic.ts`, `lib/severity.ts`, `panels/*`, `map.html` |
| analytics-engine | `consumer.py`, `gtfs_static/*`, `metrics/*`, `db/*`, `alerting.py`, `main.py` |
| archive-consumer | Skip feeds with `archive: false` |
| Deployment | `docker-compose.yml`: `additional_contexts` so images can read `connectors/`. `deploy/deploy.sh`: a change there rebuilds ingestion, analytics and API. The script on the server is updated by hand |

Analytics stays as **one process with separate state per agency**, reloading
one timetable at a time. A second process would repeat the memory cost and add
a service, which the automatic deployment does not apply. The condition is
that a feed that fails to load cannot stop the others.

## 6. Storage

Metrobús reports about as many vehicles as the MBTA, so stored the same way it
would roughly double what the system keeps. Two settings bring that down:

- **Poll every 30 seconds.** Positions change at that pace, so polling faster
  only stores duplicates.
- **Do not archive raw messages.** This also respects the open question about
  distributing raw data.

Capacity must be measured before phase 4, including the memory peak of a
timetable reload.

## 7. What changed since the vision document

- "Today" is already computed in the agency's time zone, and 30-second feeds
  already produce bunching events.
- Pairs waiting at terminals are already excluded.
- Static data takes far less memory than the document says.
- Still true: fixed time zone, keys without agency, limits tuned on the MBTA.

## 8. Risks

| Risk | Response |
|---|---|
| Metrobús does not answer or denies use | Phases 1 to 3 stand on their own. Prove the connector with an open feed from another country |
| Access lasts 6 months | Alert 30 days before it ends |
| Realtime routes missing from the static file | Use the static file of the same API. Count and show the unmatched share |
| A migration damages history | Backup, tested restore, additive steps, primary key last |
| The connector grows an exception per agency | Named options only, each with a test and at least one feed that uses it |

## 9. Decisions needed

1. Approval for the database migration in phase 2.
2. Whether to start phase 1. Nothing blocks it.
