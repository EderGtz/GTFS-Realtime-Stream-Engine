# Phase 6: Production Deployment Runbook

**Status:** Running since 2026-09-25
**Stack:** Kafka (KRaft) + MongoDB + Ingestion Service + Analytics Engine + API

---

## Table of Contents

1. [Infrastructure](#1-infrastructure)
2. [Server Provisioning](#2-server-provisioning)
3. [Container Architecture](#3-container-architecture)
4. [Resource Limits](#4-resource-limits)
5. [docker-compose.yml](#5-docker-composeyml)
6. [Deployment](#6-deployment)
7. [Verification](#7-verification)
8. [Operations](#8-operations)
9. [Security](#9-security)
10. [Known Issues Encountered](#10-known-issues-encountered)
11. [Troubleshooting](#11-troubleshooting)
12. [Cost](#12-cost)

---

## 1. Infrastructure

### Hetzner CX23

Selected for its 4GB RAM, which comfortably accommodates the JVM heap
(Kafka), WiredTiger cache (MongoDB), pandas DataFrames (analytics
engine), and two Node.js processes without OOM risk. The 2 vCPUs handle
the concurrent Kafka consumer + analytics pipeline without contention.
At €4.49/month it undercuts comparable offerings from DigitalOcean
($6/mo for 1GB) and Linode ($5/mo for 1GB).

### Ubuntu 24.04 LTS

Chosen for broadest package compatibility and long-term support. The
Docker installation uses Docker's official APT repository, not Ubuntu's
snap package, to avoid the snap-specific quirks with Docker Compose.

### No domain, no TLS

The API serves public transit data with no authentication or PII. A
bare IP over HTTP is sufficient for a demo. Adding TLS
requires a domain, nginx as a reverse proxy, and certbot
for Let's Encrypt. It is deferred to a future iteration if the "Not Secure"
browser badge becomes a concern.

---

## 2. Server Provisioning

### SSH access

```bash
# Generate ed25519 key pair
ssh-keygen -t ed25519 -C "example@example.com"

# Add public key to Hetzner during server creation
cat ~/.ssh/id_ed25519.pub
```

### Non-root user

```bash
# As root on first SSH:
apt update && apt upgrade -y
adduser deployer
usermod -aG sudo deployer
rsync --archive --chown=deployer:deployer ~/.ssh /home/deployer

# All subsequent commands run as deployer
```

### Docker + Docker Compose

```bash
sudo apt install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker deployer
exit   # re-login for group change
```

### Enable Docker on boot

```bash
sudo systemctl enable docker
```

---

## 3. Container Architecture

### Multi-stage builds

Both Node.js services use two-stage builds: a `builder` stage (full
`npm ci` + `tsc` compilation) and a `runtime` stage (`npm ci --omit=dev`
+ compiled output only). This keeps devDependencies (typescript, vitest,
protobufjs-cli) out of the production image.

### Proto code generation in Docker

The `src/generated/` directory is gitignored. The builder stage runs
`npm run generate:types` to produce the protobuf JS bindings from the
committed `.proto` file, then `npm run build` to compile TypeScript.
Non-JS assets (proto, generated, public) are staged into `dist/` via
`cp -r` so the runtime needs a single `COPY --from=builder`.

### tsc output path

The tsconfig has `rootDir: "."`, so tsc emits to `dist/src/`, not
`dist/`. Entry points are therefore `dist/src/index.js` (poller) and
`dist/src/api/index.js` (API). This was discovered during the first
deploy — `npm run dev` uses `tsx` which bypasses the build entirely.

---

## 4. Resource Limits

The CX23's 4GB must accommodate eight containers plus the OS. Without
explicit limits, Kafka's JVM defaults to ~1GB heap and MongoDB's
WiredTiger cache defaults to ~50% of available RAM.

| Component       | Limit           | Why                                                     |
|-----------------|-----------------|---------------------------------------------------------|
| Kafka JVM heap  | 256MB (`-Xmx`)  | Single-node, low-throughput topic; 1GB default is wasteful |
| MongoDB cache   | 768MB (0.75 GB) | WiredTiger cache should cover the hottest working set (indexes + frequently-read documents); revisit when collection sizes change |
| Analytics engine| 2g `mem_limit`  | ~475 MiB steady; a GTFS-static reload peaks ~1.15 GB holding old and new lookups at once (README Known Limitations) |

**Observed steady-state memory** (measured 2026-11-02):

| Container     | RAM      |
|---------------|----------|
| analytics     | ~475 MB  |
| kafka         | ~485 MB  |
| mongodb       | ~680 MB  |
| api           | ~55 MB   |
| ingestion     | ~55 MB   |
| compactor     | ~30 MB   |
| postgres      | ~25 MB   |
| archive       | ~15 MB   |
| **Total**     | **~1.8 GB** (of 3.7 GB available) |

---

## 5. docker-compose.yml

The full compose file is maintained in the repository root. Key design
decisions:

### YAML anchor for shared environment

All three app services connect to the same Kafka and MongoDB. A
`x-common-env` anchor eliminates duplication:

```yaml
x-common-env: &common-env
  KAFKA_BROKER: kafka:29092
  MONGO_URI: mongodb://mongodb:27017/gtfs_realtime
  MONGO_DATABASE: gtfs_realtime
```

Services merge with `<<: *common-env` and add service-specific vars
(analytics uses `KAFKA_BROKERS` (plural) due to the Python config
naming convention).

### Port bindings

| Port  | Binding     | Access          | Reason                                    |
|-------|-------------|-----------------|-------------------------------------------|
| 27017 | `127.0.0.1` | localhost only  | MongoDB — no auth, must not face internet |
| 5432  | `127.0.0.1` | localhost only  | PostgreSQL — same reasoning               |
| 9092  | `127.0.0.1` | localhost only  | Kafka — same reasoning                    |
| 3000  | `0.0.0.0`   | internet        | API + map;  the public-facing endpoint    |

### MongoDB version pinned to 7.0

`mongo:latest` (8.0) has a known incompatibility with Linux kernel
6.19+ (SERVER-121912). Pinned to 7.0 until the upstream fix lands.

### Health checks and startup ordering

Infrastructure services (Kafka, MongoDB) have health checks with
`start_period` to account for cold-start time. Application services
use `depends_on: condition: service_healthy` to avoid connection
refused errors on startup.

### No `.env` file needed

All configuration is inline via the YAML anchor and `environment:`
blocks. The ingestion service's `process.loadEnvFile()` and analytics
engine's `dotenv.load_dotenv()` silently skip when no `.env` file
exists, falling back to the environment variables Docker Compose
provides.

---

## 6. Deployment

```bash
ssh deployer@157.90.113.98
cd ~/workspace/GTFS-Realtime-Stream-Engine

# First deploy
docker compose build
docker compose up -d

```

Build takes 2-5 minutes on first run (dependency download), ~30 seconds
on subsequent runs (layer caching). Kafka and MongoDB volumes persist across rebuilds.

### Continuous deployment

After the first deploy, every push to `main` deploys itself:

1. The seven CI workflows run. Each one that ends starts
   `.github/workflows/deploy.yml`, whose `gate` job continues only when all
   seven have passed for that exact commit. Pull requests and forks never
   get past it.
2. The `deploy` job connects over SSH as `deployer` with a key used for
   nothing else, and sends the commit SHA.
3. The server runs `/usr/local/bin/gtfs-deploy`, a copy of
   `deploy/deploy.sh`. It accepts only a 40-character SHA that belongs to
   `origin/main`, and takes a lock so deploys never overlap.
4. It rebuilds the application services whose files changed, one at a time,
   restarts them, and waits until they are ready.
5. If anything fails, it restores the previous commit and images, and the
   workflow ends in error.

| Exit code | Meaning |
|---|---|
| 0 | Deployed, or the server already had the commit |
| 1 | Failed. Anything already changed was rolled back; if the rollback failed too, the log says so |
| 2 | Refused: not a SHA, or not a commit of `origin/main` |
| 3 | The commit changes MongoDB, PostgreSQL, Kafka, volumes, networks or the list of services. Nothing was applied |

After exit code 3, apply the commit by hand as described in
[Operations](#8-operations). The full log is on the server, in
`~/.local/state/gtfs-deploy/deploy.log`.

GitHub needs an environment called `production`, limited to `main`, with the
secrets `DEPLOY_SSH_KEY` and `DEPLOY_KNOWN_HOSTS` and the variable
`DEPLOY_HOST`.

### Updating the deploy script

A push does not change the installed script: otherwise anyone able to push
could change what the key may execute. The deploy log warns when both copies
differ. To install a new version, as root on the server:

```bash
install -o root -g root -m 0755 \
  /home/deployer/workspace/GTFS-Realtime-Stream-Engine/deploy/deploy.sh \
  /usr/local/bin/gtfs-deploy
```

### Rolling back by hand

The usual way is to revert on `main`, which goes through CI and deploys:

```bash
git revert <bad-commit>
git push origin main
```

If production cannot wait for CI, put the previous version up first, as
`deployer`. Name only the services the bad commit changed:

```bash
cd ~/workspace/GTFS-Realtime-Stream-Engine
git reset --hard <good-commit>
docker compose build api
docker compose up -d --no-deps api
```

Then revert on `main` as well, or the next push deploys the bad commit again.

If a deploy was cut off by a reboot, or its rollback failed, the next one
refuses to start. Check the containers, bring them to the commit written in
`~/.local/state/gtfs-deploy/in-progress`, and delete that file.

### Rotating the deploy key

```bash
# 1. New key, in memory only
dir=$(mktemp -d -p /dev/shm)
ssh-keygen -q -t ed25519 -N '' -C gtfs-deploy -f "$dir/key"

# 2. As root on the server: replace the line that ends in gtfs-deploy in
#    /home/deployer/.ssh/authorized_keys with this one
echo "restrict,command=\"/usr/local/bin/gtfs-deploy\" $(cat "$dir/key.pub")"

# 3. Store the private key in GitHub, then delete it
gh secret set DEPLOY_SSH_KEY --env production < "$dir/key"
rm -r "$dir"
```

To cut access at once, delete that line from `authorized_keys`.

`DEPLOY_KNOWN_HOSTS` pins the server's host key. It changes only if the server
is rebuilt; compare the new fingerprint through the Hetzner console before
storing it.

---

## 7. Verification

```bash
# All containers running
docker ps

# API returning live data
curl -s http://localhost:3000/v1/status/live | python3 -m json.tool | head -20

# MongoDB accumulating documents
docker compose exec mongodb mongosh --eval "use gtfs_realtime; db.schedule_deviations.countDocuments(); db.bunching_events.countDocuments()"

# Memory within budget
docker stats --no-stream

# Map loading in browser
# http://157.90.113.98:3000/map
```

The API returns data after the analytics engine completes at least one
processing window (60s) plus the live window filter (3 min). First
deploy patience: ~4 minutes before the map shows markers.

---

## 8. Operations

### Updating the code by hand

Pushing to `main` does this on its own (see
[Continuous deployment](#continuous-deployment)). By hand, for infrastructure
changes:

```bash
git pull origin main
docker compose build        # rebuilds only changed layers
docker compose up -d        # restarts changed containers
```

### Reading logs

```bash
docker compose logs --tail=50 ingestion
docker compose logs --tail=50 analytics
docker compose logs --tail=50 api
```

### Disk cleanup

```bash
docker system prune -f      # removes unused images, build cache
```

---

## 9. Security

### Firewall (UFW)

```bash
sudo ufw allow 22/tcp       # SSH
sudo ufw allow 3000/tcp     # API + Map
sudo ufw enable
```

**What UFW does and does not control here:** UFW does NOT filter
Docker-published ports. Docker creates its own iptables NAT rules that
bypass UFW's INPUT chain, so `ufw status` can show "3000 allowed" while
that allowance is not what admits (or blocks) traffic to published
containers. The real control is the port bindings in `docker-compose.yml`:
infrastructure ports (MongoDB, PostgreSQL, Kafka) bind to `127.0.0.1` and
only the API publishes `0.0.0.0:3000`. When adding a published port,
choose its binding there — UFW still usefully covers SSH and any
non-Docker services.

### helmet configuration

The API uses helmet for HTTP security headers, but disables HSTS and
CSP `upgrade-insecure-requests` since the server runs over plain HTTP.
Without this, browsers would silently upgrade script requests to
HTTPS, causing the map to fail to load (blank page, no errors in
console).

### Transport security (deliberate tradeoff)

The stack runs plain HTTP on a public IP by decision, not oversight:

- The exposed surface is read-only public transit data — there are no
  accounts, no write endpoints, and nothing secret in the responses.
- Rate limiting, CORS and helmet headers are in place.

Real TLS needs a domain pointed at the box plus a terminating reverse
proxy in front of port 3000. Until a domain exists, HTTP-only is the
accepted posture (also listed in README "Known Limitations").

---

## 10. Known Issues Encountered

These were discovered during the first deployment and fixed. Documented
for future reference.

### MongoDB kernel incompatibility (2026-09-25)

**Symptom:** MongoDB container exits immediately with "Linux kernel
versions 6.19 and newer has a known incompatibility."

**Fix:** Pinned image to `mongo:7.0` instead of `mongo:latest` (8.0).
See SERVER-121912.

### tsc output path mismatch (2026-09-25)

**Symptom:** `Cannot find module '/app/dist/api/index.js'` on startup.

**Root cause:** `tsconfig.json` has `rootDir: "."`, so tsc emits to
`dist/src/`, not `dist/`. Locally, `tsx` bypasses the build entirely,
so this was never observed.

**Fix:** Updated Dockerfile CMDs to `dist/src/index.js` and
`dist/src/api/index.js`. Updated asset staging to `dist/src/proto/`
and `dist/src/generated/`.

### pino-pretty not available in production (2026-09-25)

**Symptom:** `Error: unable to determine transport target for "pino-pretty"`

**Root cause:** `pino-pretty` is a devDependency. The runtime stage uses
`npm ci --omit=dev`. The logger unconditionally configured it as a
transport.

**Fix:** Logger now checks `NODE_ENV === 'production'` and skips both
`pino-pretty` and `pino-roll` transports. In production, pino outputs
structured JSON to stdout (machine-parseable, lower overhead). Added
`ENV NODE_ENV=production` to both Node.js Dockerfiles.

### Helmet HSTS/CSP breaks map over HTTP (2026-09-25)

**Symptom:** Map page loads but shows blank background. No errors in
browser console. `map.js` and `map-logic.js` return 0 bytes.

**Root cause:** helmet's defaults include `Strict-Transport-Security`
and CSP `upgrade-insecure-requests`. The browser upgrades HTTP requests
to HTTPS, but the server has no TLS — scripts silently fail.

**Fix:** `hsts: false` and `upgradeInsecureRequests: null` in the
helmet configuration. See `ingestion-service/src/api/server.ts`.

---

## 11. Troubleshooting

### Service won't start — connection refused

The `depends_on: condition: service_healthy` should prevent this, but
if Kafka or MongoDB health checks are slow:

```bash
docker compose restart <service-name>
```

### Port 3000 already in use

```bash
sudo lsof -i :3000
# Kill the process or change API_PORT in docker-compose.yml
```

### Map shows nothing

```bash
# 1. API returning data?
curl http://localhost:3000/v1/status/live

# 2. Analytics producing deviations?
docker compose logs --tail=20 analytics | grep "Window persisted"

# 3. Wait 3-4 minutes — first window needs time to fill
```

### OOM kills

```bash
dmesg | grep -i oom
docker stats --no-stream
```

The 4GB CX23 has headroom (steady state ~1.8 GB — see Resource Limits).
If an OOM does occur, `docker stats --no-stream` shows which container
grew; the analytics engine's GTFS-static reload peak is the known large
consumer.

---

## 12. Cost

| Item              | Monthly cost     |
|-------------------|------------------|
| Hetzner CX23      | €4.49 (~$4.90)   |
| Domain            | $0 (using IP)    |
| TLS               | $0 (plain HTTP)  |
| MBTA API key      | $0 (public feed) |
| **Total**         | **~€4.49/month** |