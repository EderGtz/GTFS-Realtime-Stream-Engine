#!/usr/bin/env bash
#
# Deploys one commit of origin/main on the production server.
#
# CI connects with a dedicated SSH key whose authorized_keys entry forces this
# script, so the only input an attacker holding that key controls is
# SSH_ORIGINAL_COMMAND. It must be a full commit SHA already on origin/main.
#
# The server runs a root-owned copy, so a push cannot change what the key may
# execute. After editing this file, install it again by hand, as root:
#   install -o root -g root -m 0755 deploy/deploy.sh /usr/local/bin/gtfs-deploy
#
# By hand, as deployer: gtfs-deploy FULL_COMMIT_SHA
#
# Exit codes:
#   0  deployed, or the server already contains the commit
#   1  failed; if anything had been changed, a rollback was attempted
#   2  refused: not a SHA, or not a commit of origin/main
#   3  infrastructure changed; nothing was applied, a person has to do it

# Several functions are only called from traps.
# shellcheck disable=SC2329

set -Eeuo pipefail

readonly EXIT_FAILED=1
readonly EXIT_REFUSED=2
readonly EXIT_INFRASTRUCTURE=3

readonly DEFAULT_REPO=/home/deployer/workspace/GTFS-Realtime-Stream-Engine
readonly COMPOSE_FILE_NAME=docker-compose.yml
readonly OVERRIDE_FILE_NAME=docker-compose.override.yml
readonly API_URL=http://127.0.0.1:3000

readonly LOCK_TIMEOUT_SECONDS=1200
readonly FETCH_TIMEOUT_SECONDS=120
readonly READY_TIMEOUT_SECONDS=120
# The analytics engine loads a whole GTFS-static feed before its first heartbeat.
readonly ANALYTICS_READY_TIMEOUT_SECONDS=480
readonly STABLE_SECONDS=15
readonly POLL_INTERVAL_SECONDS=1
# Fail fast on a crash loop instead of leaving the public page down until the
# readiness timeout.
readonly CRASH_LOOP_RESTARTS=3
readonly MIN_FREE_KIB=$((3 * 1024 * 1024))
readonly BUILD_CACHE_LIMIT=1GB
readonly LOG_MAX_BYTES=$((5 * 1024 * 1024))
readonly LOG_KEEP_BYTES=$((1024 * 1024))

readonly INFRA_SERVICES=(mongodb postgres kafka)
# Restart order: writers before the API that reads what they write.
readonly APP_SERVICES=(archive archive-compactor ingestion analytics api)

REPO=''
SELF=''
STATE_DIR=''
LOG_FILE=''
LOGGER_PID=''
TARGET_SHA=''
PREVIOUS_SHA=''
FINAL_CODE=''
ROLLBACK_ARMED=0
RESTARTED=()
declare -A AFFECTED=()
declare -A IMAGE_REF=()

log() {
    printf '[%(%Y-%m-%d %H:%M:%S)T] %s\n' -1 "$*"
}

# Must not be called from a command substitution: the exit code would be lost.
fail() {
    FINAL_CODE=$1
    shift
    log "ERROR: $*" >&2
    exit "$FINAL_CODE"
}

# ── Request, output and lock ───────────────────────────────────

read_request() {
    local request=$1
    # The rejected text is not echoed: it is untrusted and the CI log is public.
    if [[ ! $request =~ ^[0-9a-f]{40}$ ]]; then
        echo 'Refused: the only accepted request is a full 40-character commit SHA.' >&2
        exit "$EXIT_REFUSED"
    fi
    TARGET_SHA=$request
}

# tee -p keeps writing the file after the SSH side of the pipe is gone, so a
# dropped connection cannot stop a deploy halfway.
start_logging() {
    mkdir -p "$STATE_DIR"
    chmod 700 "$STATE_DIR"
    LOG_FILE=$STATE_DIR/deploy.log
    # tee creates the file in the background, possibly after trim_log reads it.
    touch "$LOG_FILE"
    exec > >(trap '' HUP PIPE INT TERM; exec tee -a -p "$LOG_FILE") 2>&1
    LOGGER_PID=$!
}

stop_logging() {
    exec >&- 2>&-
    wait "$LOGGER_PID"
}

acquire_lock() {
    local lock_fd
    exec {lock_fd}>"$STATE_DIR/deploy.lock"
    flock -w "$LOCK_TIMEOUT_SECONDS" "$lock_fd" ||
        fail "$EXIT_FAILED" "Another deploy still holds the lock after $LOCK_TIMEOUT_SECONDS seconds."
}

# Truncates in place because tee already holds the file open in append mode.
trim_log() {
    local size
    size=$(stat -c %s "$LOG_FILE")
    if ((size > LOG_MAX_BYTES)); then
        tail -c "$LOG_KEEP_BYTES" "$LOG_FILE" >"$LOG_FILE.tmp"
        cat "$LOG_FILE.tmp" >"$LOG_FILE"
        rm -f "$LOG_FILE.tmp"
    fi
}

# ── Checks that change nothing ─────────────────────────────────

# A reboot or SIGKILL between the merge and the last restart leaves HEAD at a
# commit that is not running. Without this marker the next run would call it done.
require_no_unfinished_deploy() {
    local marker=$STATE_DIR/in-progress
    if [[ -e $marker ]]; then
        fail "$EXIT_FAILED" "An earlier deploy did not finish or could not roll back." \
            "Last good commit: $(<"$marker"). Check the containers by hand, then delete $marker."
    fi
}

require_clean_main() {
    [[ $(git symbolic-ref --short -q HEAD || true) == main ]] ||
        fail "$EXIT_FAILED" "The server repository is not on branch main."
    [[ -z $(git status --porcelain --untracked-files=no) ]] ||
        fail "$EXIT_FAILED" "The server repository has local changes in tracked files."
}

fetch_main() {
    log "Fetching origin/main."
    GIT_TERMINAL_PROMPT=0 timeout "$FETCH_TIMEOUT_SECONDS" \
        git fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main'
}

require_commit_on_main() {
    if ! git cat-file -e "$TARGET_SHA^{commit}" 2>/dev/null ||
        ! git merge-base --is-ancestor "$TARGET_SHA" refs/remotes/origin/main; then
        fail "$EXIT_REFUSED" "Refused: $TARGET_SHA is not a commit of origin/main."
    fi
}

is_already_deployed() {
    git merge-base --is-ancestor "$TARGET_SHA" HEAD
}

require_fast_forward() {
    git merge-base --is-ancestor HEAD "$TARGET_SHA" ||
        fail "$EXIT_FAILED" "The server is on $PREVIOUS_SHA, which is not an ancestor of the target."
}

require_free_disk() {
    local path free_kib
    # /var/lib holds the images; it can be another filesystem than the repo.
    for path in "$REPO" /var/lib; do
        free_kib=$(df -Pk "$path" | awk 'NR == 2 {print $4}')
        ((free_kib >= MIN_FREE_KIB)) ||
            fail "$EXIT_FAILED" "Only $((free_kib / 1024)) MiB free on $path; $((MIN_FREE_KIB / 1024)) MiB needed to build."
    done
}

warn_if_installed_copy_differs() {
    if ! cmp -s "$SELF" "$REPO/deploy/deploy.sh"; then
        log "WARNING: $SELF differs from deploy/deploy.sh at $TARGET_SHA. Install the new version by hand if the change is wanted."
    fi
}

# ── What changed ───────────────────────────────────────────────

# Renders the compose file of a commit the way compose would load it from the
# work tree, including a local override file. The rendered text contains
# secrets from .env: never print it.
compose_at() {
    local revision=$1
    shift
    local files=(-f -)
    if [[ -f $OVERRIDE_FILE_NAME ]]; then
        files+=(-f "$OVERRIDE_FILE_NAME")
    fi
    git show "$revision:$COMPOSE_FILE_NAME" |
        docker compose "${files[@]}" --project-directory "$REPO" "$@"
}

hash_of() {
    awk -v service="$2" '$1 == service {print $2}' <<<"$1"
}

top_level_block() {
    awk -v key="$2:" '/^[^ ]/ {inside = ($1 == key)} inside' <<<"$1"
}

build_block() {
    top_level_block "$1" services | awk -v service="  $2:" '
        /^  [^ ]/ {in_service = ($0 == service); in_build = 0}
        in_service && /^    [^ ]/ {in_build = ($1 == "build:")}
        in_build'
}

report_infrastructure_changes() {
    local old_hashes=$1 new_hashes=$2 old_config=$3 new_config=$4 service key
    for service in "${INFRA_SERVICES[@]}"; do
        if [[ $(hash_of "$old_hashes" "$service") != "$(hash_of "$new_hashes" "$service")" ]]; then
            echo "service $service"
        fi
    done
    if [[ $(awk '{print $1}' <<<"$old_hashes" | sort) != "$(awk '{print $1}' <<<"$new_hashes" | sort)" ]]; then
        echo 'the list of services'
    fi
    # Another project name would start a second stack next to this one.
    for key in name volumes networks; do
        if [[ $(top_level_block "$old_config" "$key") != "$(top_level_block "$new_config" "$key")" ]]; then
            echo "top-level $key"
        fi
    done
}

compare_compose_files() {
    local old_hashes new_hashes old_config new_config changes service
    old_hashes=$(compose_at HEAD config --hash '*')
    new_hashes=$(compose_at "$TARGET_SHA" config --hash '*')
    old_config=$(compose_at HEAD config)
    new_config=$(compose_at "$TARGET_SHA" config)

    changes=$(report_infrastructure_changes "$old_hashes" "$new_hashes" "$old_config" "$new_config")
    if [[ -n $changes ]]; then
        fail "$EXIT_INFRASTRUCTURE" "$COMPOSE_FILE_NAME changes infrastructure:" \
            "$(paste -sd, - <<<"$changes" | sed 's/,/, /g'). Nothing was applied; apply this commit by hand."
    fi

    # Compose leaves the build section out of the service hash.
    for service in "${APP_SERVICES[@]}"; do
        if [[ $(hash_of "$old_hashes" "$service") != "$(hash_of "$new_hashes" "$service")" ||
            $(build_block "$old_config" "$service") != "$(build_block "$new_config" "$service")" ]]; then
            AFFECTED[$service]=1
        fi
    done
}

# Order matters: in a case pattern, * also matches slashes.
mark_services_for_path() {
    case $1 in
        # The poller never imports src/api, and its image has no frontend.
        ingestion-service/frontend/* | ingestion-service/src/public/* | \
            ingestion-service/src/api/* | ingestion-service/Dockerfile.api)
            AFFECTED[api]=1 ;;
        ingestion-service/Dockerfile) AFFECTED[ingestion]=1 ;;
        ingestion-service/src/*) AFFECTED[api]=1 AFFECTED[ingestion]=1 ;;
        ingestion-service/tests/* | ingestion-service/*.md | \
            ingestion-service/.env.example | ingestion-service/vitest.config.ts) ;;
        ingestion-service/*) AFFECTED[api]=1 AFFECTED[ingestion]=1 ;;
        analytics-engine/src/*) AFFECTED[analytics]=1 ;;
        analytics-engine/tests/* | analytics-engine/notebooks/* | analytics-engine/*.md) ;;
        analytics-engine/*) AFFECTED[analytics]=1 ;;
        connectors/*) AFFECTED[ingestion]=1 AFFECTED[analytics]=1 ;;
        archive-consumer/*_test.go) ;;
        archive-consumer/*) AFFECTED[archive]=1 ;;
        archive-compactor/tests/*) ;;
        archive-compactor/*) AFFECTED[archive-compactor]=1 ;;
    esac
}

mark_changed_paths() {
    local path paths_file=$STATE_DIR/changed-paths
    # Without --no-renames, a file moved between services would only show up
    # under its new path. A file, not a pipe, so that a git error is not lost.
    git diff --name-only --no-renames -z HEAD "$TARGET_SHA" >"$paths_file"
    while IFS= read -r -d '' path; do
        mark_services_for_path "$path"
    done <"$paths_file"
    rm -f "$paths_file"
}

affected_services() {
    local service
    for service in "${APP_SERVICES[@]}"; do
        if [[ -n ${AFFECTED[$service]:-} ]]; then
            echo "$service"
        fi
    done
}

# ── Build, restart and verify ──────────────────────────────────

rollback_tag() {
    echo "gtfs-rollback/$1:previous"
}

container_id() {
    docker compose ps --all --quiet "$1" | head -n 1
}

# Tagged before the build, which moves the image name and would otherwise
# leave the running image without one.
save_previous_image() {
    local service=$1 container image
    container=$(container_id "$service")
    [[ -n $container ]] ||
        fail "$EXIT_FAILED" "Service $service has no container, so there would be nothing to roll back to. Start it by hand first."
    image=$(docker inspect --format '{{.Image}}' "$container")
    IMAGE_REF[$service]=$(docker inspect --format '{{.Config.Image}}' "$container")
    docker tag "$image" "$(rollback_tag "$service")"
    log "Previous image of $service: $image"
}

ready_timeout_seconds() {
    local default=$READY_TIMEOUT_SECONDS
    if [[ $1 == analytics ]]; then
        default=$ANALYTICS_READY_TIMEOUT_SECONDS
    fi
    echo "${DEPLOY_READY_TIMEOUT_SECONDS:-$default}"
}

# Ready means healthy, or without a healthcheck, running for a while with no
# restarts. Restarts count from the first look, since an unchanged container
# keeps its old counter.
wait_until_ready() {
    local service=$1 container timeout deadline running_since=$SECONDS
    local status restarts health first_restarts=''
    local stable_seconds=${DEPLOY_STABLE_SECONDS:-$STABLE_SECONDS}
    container=$(container_id "$service") || return 1
    timeout=$(ready_timeout_seconds "$service")
    deadline=$((SECONDS + timeout))

    while true; do
        read -r status restarts health < <(docker inspect --format \
            '{{.State.Status}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
            "$container") || return 1
        first_restarts=${first_restarts:-$restarts}
        if [[ $health == healthy ]]; then
            return 0
        fi
        if ((restarts - first_restarts >= CRASH_LOOP_RESTARTS)); then
            log "$service is in a crash loop."
            return 1
        fi
        if [[ $health == none ]]; then
            if [[ $status != running ]] || ((restarts > first_restarts)); then
                log "$service did not stay up (status $status, restarts $restarts)."
                return 1
            fi
            if ((SECONDS - running_since >= stable_seconds)); then
                return 0
            fi
        fi
        if ((SECONDS >= deadline)); then
            log "$service was not ready after $timeout seconds (status $status, health $health)."
            return 1
        fi
        sleep "$POLL_INTERVAL_SECONDS"
    done
}

api_answers() {
    local path
    for path in /health /map; do
        if ! curl --fail --silent --show-error --max-time 10 --output /dev/null "$API_URL$path"; then
            log "The API does not answer $path."
            return 1
        fi
    done
}

verify_service() {
    wait_until_ready "$1" || return 1
    if [[ $1 == api ]]; then
        api_answers || return 1
    fi
    log "$1 is ready."
}

# Kept on the server only: container logs may hold secrets and the CI log is public.
save_container_logs() {
    local target=$STATE_DIR/failed-$1.log
    docker compose logs --no-color --tail 200 "$1" >"$target" 2>&1 || true
    log "Logs of the failed $1 container: $target"
}

build_services() {
    local service
    # One at a time, to keep the peak memory of a build low.
    for service in "$@"; do
        log "Building $service."
        docker compose build "$service" || fail "$EXIT_FAILED" "The build of $service failed."
    done
}

restart_services() {
    local service
    for service in "$@"; do
        log "Restarting $service."
        RESTARTED+=("$service")
        docker compose up -d --no-deps --no-build "$service" ||
            fail "$EXIT_FAILED" "Could not start $service."
        if ! verify_service "$service"; then
            save_container_logs "$service"
            fail "$EXIT_FAILED" "$service did not become ready."
        fi
    done
}

# ── Rollback and cleanup ───────────────────────────────────────

# Runs from the EXIT trap with errexit off: every step is tried even if an
# earlier one failed, and the result is reported at the end.
rollback() {
    local service failed=0
    log "Rolling back to $PREVIOUS_SHA."
    # First, so that the containers start from the previous compose file. The
    # tree was verified clean, so this cannot discard anybody's work.
    git reset --hard --quiet "$PREVIOUS_SHA" || failed=1
    for service in "${!IMAGE_REF[@]}"; do
        docker tag "$(rollback_tag "$service")" "${IMAGE_REF[$service]}" || failed=1
    done
    for service in "${RESTARTED[@]}"; do
        docker compose up -d --no-deps --no-build --force-recreate "$service" || failed=1
    done
    for service in "${RESTARTED[@]}"; do
        verify_service "$service" || failed=1
    done

    if ((failed)); then
        log "ERROR: THE ROLLBACK FAILED. The server needs attention now. Last good commit: $PREVIOUS_SHA; its images are tagged gtfs-rollback/SERVICE:previous."
        return
    fi
    rm -f "$STATE_DIR/in-progress"
    log "Rollback complete: the server runs $PREVIOUS_SHA again."
}

on_exit() {
    local code=$?
    trap - EXIT ERR
    # A second signal must not interrupt the rollback.
    trap '' INT TERM
    set +e
    if ((code != 0)); then
        # A tool that happens to exit with 2 or 3 must not look like a refusal.
        code=${FINAL_CODE:-$EXIT_FAILED}
    fi
    if ((ROLLBACK_ARMED)); then
        rollback
        code=$EXIT_FAILED
    fi
    stop_logging
    exit "$code"
}

install_traps() {
    trap on_exit EXIT
    trap 'log "Command failed at line $LINENO." >&2' ERR
    trap 'fail "$EXIT_FAILED" "Interrupted."' INT TERM
}

# Never a volume or system prune. A failure here does not undo a good deploy.
prune_docker() {
    local service
    for service in "${APP_SERVICES[@]}"; do
        docker image rm "$(rollback_tag "$service")" >/dev/null 2>&1 || true
    done
    docker image prune -f || log "WARNING: could not prune dangling images."
    # --keep-storage is the name of the flag in older versions of buildx.
    docker builder prune -f --max-used-space "$BUILD_CACHE_LIMIT" 2>/dev/null ||
        docker builder prune -f --keep-storage "$BUILD_CACHE_LIMIT" ||
        log "WARNING: could not prune the build cache."
}

# ── Main ───────────────────────────────────────────────────────

prepare() {
    acquire_lock
    trim_log
    log "Requested: $TARGET_SHA"
    require_no_unfinished_deploy
    require_clean_main
    fetch_main
    require_commit_on_main
    PREVIOUS_SHA=$(git rev-parse HEAD)
}

apply_commit() {
    local service
    for service in "$@"; do
        save_previous_image "$service"
    done

    echo "$PREVIOUS_SHA" >"$STATE_DIR/in-progress"
    ROLLBACK_ARMED=1
    git merge --ff-only --quiet "$TARGET_SHA"
    build_services "$@"
    restart_services "$@"
    ROLLBACK_ARMED=0
    rm -f "$STATE_DIR/in-progress"
}

main() {
    # Byte ranges: in some locales [a-f] also matches uppercase letters.
    export LC_ALL=C
    shopt -s inherit_errexit
    trap '' HUP PIPE
    read_request "${SSH_ORIGINAL_COMMAND-${1-}}"

    REPO=${DEPLOY_REPO:-$DEFAULT_REPO}
    SELF=$(readlink -f "${BASH_SOURCE[0]}")
    STATE_DIR=$HOME/.local/state/gtfs-deploy
    export BUILDKIT_PROGRESS=plain
    start_logging
    install_traps
    cd "$REPO"

    prepare
    if is_already_deployed; then
        log "Nothing to do: the server is on $PREVIOUS_SHA, which already contains $TARGET_SHA."
        exit 0
    fi
    require_fast_forward
    compare_compose_files
    mark_changed_paths

    local services
    mapfile -t services < <(affected_services)
    log "Services to update: ${services[*]:-none}"
    if ((${#services[@]})); then
        require_free_disk
    fi
    apply_commit "${services[@]}"
    warn_if_installed_copy_differs
    if ((${#services[@]})); then
        prune_docker
    fi
    log "Deployed $TARGET_SHA."
    exit 0
}

main "$@"
