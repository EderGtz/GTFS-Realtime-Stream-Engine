#!/usr/bin/env bash
#
# Tests deploy.sh against throwaway git repositories, with stub docker and curl
# commands. Needs only bash, git and coreutils; it never talks to a real Docker.

set -Eeuo pipefail

readonly NEVER_PUSHED_SHA=0123456789abcdef0123456789abcdef01234567
readonly INTERRUPT_WAIT_STEPS=100

DEPLOY_SCRIPT=$(readlink -f "$(dirname "${BASH_SOURCE[0]}")/deploy.sh")
WORK_DIR=$(mktemp -d)
readonly DEPLOY_SCRIPT WORK_DIR
trap 'rm -rf "$WORK_DIR"' EXIT

FAILURES=0
CASES=0
EXIT_CODE=0

# ── Stubs ──────────────────────────────────────────────────────

# The stub keeps images as text files: tags/NAME and containers/SERVICE hold an
# image ID. "build" creates a new ID, "up" points the container at the tag.
write_stubs() {
    mkdir -p "$WORK_DIR/bin"
    cat >"$WORK_DIR/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >>"$STUB_DIR/calls"

tag_file() { echo "$STUB_DIR/tags/${1//\//_}"; }
is_failing() { [[ -f $STUB_DIR/fail-$1 && $(<"$STUB_DIR/fail-$1") == "$2" ]]; }

inspect() {
    local service=${*: -1} image
    service=${service#container-}
    image=$(<"$STUB_DIR/containers/$service")
    case $* in
        *.State.Status*)
            local health=healthy
            if [[ $service == ingestion || $service == archive-compactor ]]; then health=none; fi
            if [[ $image == new-* ]] && is_failing health "$service"; then health=unhealthy; fi
            if [[ $image == new-* ]] && is_failing restarts "$service"; then
                local count=0
                [[ ! -f $STUB_DIR/restarts ]] || count=$(<"$STUB_DIR/restarts")
                echo $((count + 1)) >"$STUB_DIR/restarts"
                echo "restarting $count $health"
            else
                echo "running 0 $health"
            fi ;;
        *.Config.Image*) echo "gtfs-$service" ;;
        *.Image*) echo "$image" ;;
    esac
}

compose() {
    local source=docker-compose.yml
    while [[ $1 == -* ]]; do
        if [[ $1 == -f && $2 == - ]]; then source=-; fi
        shift 2
    done
    local command=$1 service=${*: -1}
    case $command in
        config)
            if [[ $* != *--hash* ]]; then cat "$source"; exit; fi
            # Like the real one, the hash ignores the build section.
            cat "$source" | awk '
                /^[^ ]/ {in_services = ($1 == "services:")}
                in_services && /^  [^ ]/ {name = $1; sub(":", "", name); text[name] = "h"}
                in_services && /^    / && !/build:/ {gsub(" ", ""); text[name] = text[name] $0}
                END {for (name in text) print name, text[name]}' ;;
        ps) [[ ! -f $STUB_DIR/containers/$service ]] || echo "container-$service" ;;
        build)
            if [[ -f $STUB_DIR/slow-build ]]; then touch "$STUB_DIR/build-started"; sleep 1; fi
            if is_failing build "$service"; then exit 17; fi
            echo "new-$service" >"$(tag_file "gtfs-$service")" ;;
        up)
            if [[ $* == *--force-recreate* && -f $STUB_DIR/fail-rollback ]]; then exit 1; fi
            echo "up-at $(git rev-parse HEAD)" >>"$STUB_DIR/calls"
            cp "$(tag_file "gtfs-$service")" "$STUB_DIR/containers/$service" ;;
        logs) echo "secret log line of $service" ;;
        *) echo "stub: unexpected compose command $command" >&2; exit 99 ;;
    esac
}

case "$1 ${2:-}" in
    "compose "*) shift; compose "$@" ;;
    "inspect "*) shift; inspect "$@" ;;
    "tag "*)
        if [[ -f $(tag_file "$2") ]]; then cp "$(tag_file "$2")" "$(tag_file "$3")"
        else echo "$2" >"$(tag_file "$3")"; fi ;;
    "image rm") rm -f "$(tag_file "$3")" ;;
    "image prune" | "builder prune") [[ ! -f $STUB_DIR/fail-prune ]] ;;
    *) echo "stub: unexpected docker command $1" >&2; exit 99 ;;
esac
STUB
    cat >"$WORK_DIR/bin/curl" <<'STUB'
#!/usr/bin/env bash
echo "curl ${*: -1}" >>"$STUB_DIR/calls"
[[ ! -f $STUB_DIR/fail-curl || $(<"$STUB_DIR/containers/api") != new-* ]]
STUB
    cat >"$WORK_DIR/bin/df" <<'STUB'
#!/usr/bin/env bash
free_kib=99999999
[[ ! -f $STUB_DIR/disk-full ]] || free_kib=1048576
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\nstub 0 0 %s 0%% /\n' "$free_kib"
STUB
    chmod +x "$WORK_DIR"/bin/*
}

# ── Fixture ────────────────────────────────────────────────────

write_compose_file() {
    cat >docker-compose.yml <<'YAML'
name: gtfs
services:
  mongodb:
    image: mongo:7.0
  postgres:
    image: postgres:16
  kafka:
    image: kafka:3.9.0
  ingestion:
    build: Dockerfile
  api:
    build: Dockerfile.api
    ports: 3000
  analytics:
    build: Dockerfile
  archive:
    build: Dockerfile
  archive-compactor:
    build: Dockerfile
volumes:
  mongodb_data:
YAML
}

# Each case starts from: origin/main = server HEAD, every container on old-SERVICE.
new_fixture() {
    CASE_DIR=$(mktemp -d "$WORK_DIR/case.XXXXXX")
    ORIGIN=$CASE_DIR/origin.git
    DEV=$CASE_DIR/dev
    SERVER=$CASE_DIR/server
    export STUB_DIR=$CASE_DIR/stub HOME=$CASE_DIR/home
    mkdir -p "$STUB_DIR/tags" "$STUB_DIR/containers" "$HOME"
    touch "$STUB_DIR/calls"

    git init --quiet --bare -b main "$ORIGIN"
    git clone --quiet "$ORIGIN" "$DEV" 2>/dev/null
    cd "$DEV"
    git checkout --quiet -B main
    write_compose_file
    mkdir deploy
    cp "$DEPLOY_SCRIPT" deploy/deploy.sh
    push_file README.md first
    git clone --quiet "$ORIGIN" "$SERVER"
    START_SHA=$(git rev-parse HEAD)

    local service
    for service in mongodb postgres kafka ingestion api analytics archive archive-compactor; do
        echo "old-$service" >"$STUB_DIR/containers/$service"
        echo "old-$service" >"$STUB_DIR/tags/gtfs-$service"
    done
}

# Commits and pushes the file plus anything else changed in the dev clone.
push_file() {
    mkdir -p "$(dirname "$1")"
    echo "$2" >"$1"
    git add --all
    git commit --quiet -m "change $1"
    git push --quiet origin main 2>/dev/null
    TARGET=$(git rev-parse HEAD)
}

run_deploy() {
    EXIT_CODE=0
    SSH_ORIGINAL_COMMAND=$1 DEPLOY_REPO=$SERVER "$DEPLOY_SCRIPT" \
        >"$CASE_DIR/output" 2>&1 </dev/null || EXIT_CODE=$?
}

# ── Assertions ─────────────────────────────────────────────────

check() {
    local description=$1
    shift
    if ! "$@"; then
        FAILURES=$((FAILURES + 1))
        echo "  FAILED: $description"
        sed 's/^/    | /' "$CASE_DIR/output" "$STUB_DIR/calls"
    fi
}

equals() { [[ $1 == "$2" ]]; }
output_has() { grep -qF -- "$1" "$CASE_DIR/output"; }
has_call() { grep -qF -- "$1" "$STUB_DIR/calls"; }
lacks_call() { ! has_call "$1"; }
no_calls() { [[ ! -s $STUB_DIR/calls ]]; }
is_missing() { [[ ! -e $1 ]]; }

expect_exit() { check "exit code is $1, got $EXIT_CODE" equals "$EXIT_CODE" "$1"; }
expect_head() { check "server HEAD is $1" equals "$(git -C "$SERVER" rev-parse HEAD)" "$1"; }

# Services in the order in which a compose command was called for them.
expect_services() {
    local command=$1 expected=$2 actual
    actual=$(awk -v c="$command" '$2 == "compose" && $3 == c {print $NF}' "$STUB_DIR/calls" | paste -sd' ')
    check "compose $command ran for '$expected', got '$actual'" equals "$actual" "$expected"
}

expect_image() {
    check "$1 runs $2" equals "$(<"$STUB_DIR/containers/$1")" "$2"
    check "gtfs-$1 is tagged $2" equals "$(<"$STUB_DIR/tags/gtfs-$1")" "$2"
}

expect_nothing_touched() {
    expect_head "$START_SHA"
    expect_services build ''
    expect_services up ''
}

# ── Cases ──────────────────────────────────────────────────────

test_malformed_requests_are_refused() {
    push_file ingestion-service/frontend/map.ts new
    local request
    # shellcheck disable=SC2016  # the literal text is the point
    local requests=('' "${TARGET:0:39}" "${TARGET}0" "${TARGET^^}" "$TARGET; rm -rf x" "$TARGET"$'\n' \
        "$TARGET"$'\n'"id" " $TARGET" "$(printf 'A%.0s' {1..40})" main 'bash -i' '$(id)' '--help')
    for request in "${requests[@]}"; do
        run_deploy "$request"
        expect_exit 2
        check "nothing ran for a malformed request" no_calls
        check "no state was written" is_missing "$HOME/.local"
    done
    expect_nothing_touched
}

test_missing_request_is_refused() {
    EXIT_CODE=0
    env -u SSH_ORIGINAL_COMMAND DEPLOY_REPO="$SERVER" "$DEPLOY_SCRIPT" >"$CASE_DIR/output" 2>&1 || EXIT_CODE=$?
    expect_exit 2
    check "nothing ran" no_calls
}

test_ssh_request_wins_over_the_argument() {
    EXIT_CODE=0
    SSH_ORIGINAL_COMMAND=id DEPLOY_REPO=$SERVER "$DEPLOY_SCRIPT" "$TARGET" >"$CASE_DIR/output" 2>&1 || EXIT_CODE=$?
    expect_exit 2
}

test_argument_is_accepted_by_hand() {
    push_file docs/guide.md new
    EXIT_CODE=0
    env -u SSH_ORIGINAL_COMMAND DEPLOY_REPO="$SERVER" "$DEPLOY_SCRIPT" "$TARGET" >"$CASE_DIR/output" 2>&1 || EXIT_CODE=$?
    expect_exit 0
    expect_head "$TARGET"
}

test_sha_outside_origin_main_is_refused() {
    run_deploy "$NEVER_PUSHED_SHA"
    expect_exit 2
    # Known to the server, but only through another branch.
    git checkout --quiet -b feature
    git commit --quiet --allow-empty -m feature
    git push --quiet origin feature 2>/dev/null
    git -C "$SERVER" fetch --quiet origin feature
    run_deploy "$(git rev-parse HEAD)"
    expect_exit 2
    expect_nothing_touched
    check "docker was not called" no_calls
}

test_older_sha_is_a_no_op() {
    push_file ingestion-service/frontend/map.ts new
    git -C "$SERVER" pull --quiet
    run_deploy "$START_SHA"
    expect_exit 0
    expect_head "$TARGET"
    check "docker was not called" no_calls
}

test_docs_only_change_restarts_nothing() {
    push_file docs/guide.md new
    push_file ingestion-service/tests/a.test.ts new
    push_file analytics-engine/README.md new
    push_file archive-consumer/writer_test.go new
    run_deploy "$TARGET"
    expect_exit 0
    expect_head "$TARGET"
    expect_services build ''
    expect_services up ''
}

test_frontend_change_updates_only_the_api() {
    push_file ingestion-service/frontend/map.ts new
    run_deploy "$TARGET"
    expect_exit 0
    expect_head "$TARGET"
    expect_services build api
    expect_services up api
    expect_image api new-api
    check "up leaves dependencies alone" has_call 'compose up -d --no-deps --no-build api'
    check "/health was checked" has_call 'curl http://127.0.0.1:3000/health'
    check "/map was checked" has_call 'curl http://127.0.0.1:3000/map'
    check "the rollback tag was removed" is_missing "$STUB_DIR/tags/gtfs-rollback_api:previous"
    check "the marker was removed" is_missing "$HOME/.local/state/gtfs-deploy/in-progress"
}

test_paths_map_to_their_services() {
    local path expected rows=(
        'ingestion-service/src/public/map.css|api'
        'ingestion-service/src/api/server.ts|api'
        'ingestion-service/Dockerfile.api|api'
        'ingestion-service/Dockerfile|ingestion'
        'ingestion-service/package.json|ingestion api'
        'analytics-engine/src/main.py|analytics'
        'connectors/mbta.json|ingestion analytics'
        'archive-consumer/main.go|archive'
        'archive-compactor/uv.lock|archive-compactor'
    )
    for row in "${rows[@]}"; do
        path=${row%|*} expected=${row#*|}
        : >"$STUB_DIR/calls"
        push_file "$path" new
        run_deploy "$TARGET"
        expect_exit 0
        expect_services build "$expected"
    done
}

test_shared_source_builds_everything_before_any_restart() {
    push_file ingestion-service/src/utils/logger.ts new
    run_deploy "$TARGET"
    expect_exit 0
    expect_services build 'ingestion api'
    expect_services up 'ingestion api'
    local last_build first_up
    last_build=$(grep -n 'compose build' "$STUB_DIR/calls" | tail -n 1 | cut -d: -f1)
    first_up=$(grep -n 'compose up' "$STUB_DIR/calls" | head -n 1 | cut -d: -f1)
    check "all builds come before the first restart" test "$last_build" -lt "$first_up"
}

test_application_compose_changes_update_the_service() {
    sed -i 's/ports: 3000/ports: 3001/' docker-compose.yml
    push_file docs/a.md new
    run_deploy "$TARGET"
    expect_exit 0
    expect_services up api

    : >"$STUB_DIR/calls"
    sed -i 's/build: Dockerfile.api/build: Dockerfile.other/' docker-compose.yml
    push_file docs/b.md new
    run_deploy "$TARGET"
    expect_exit 0
    expect_services build api
}

expect_infrastructure_stop() {
    push_file ingestion-service/frontend/map.ts new
    run_deploy "$TARGET"
    expect_exit 3
    check "the message names '$1'" output_has "$1"
    expect_nothing_touched
    check "no image was tagged" lacks_call 'docker tag'
}

test_infrastructure_service_change_stops() {
    sed -i 's/mongo:7.0/mongo:8.0/' docker-compose.yml
    expect_infrastructure_stop 'service mongodb'
}

test_volume_change_stops() {
    sed -i 's/mongodb_data:/other_data:/' docker-compose.yml
    expect_infrastructure_stop 'top-level volumes'
}

test_new_service_stops() {
    sed -i 's/^volumes:/  redis:\n    image: redis\nvolumes:/' docker-compose.yml
    expect_infrastructure_stop 'the list of services'
}

expect_rolled_back() {
    expect_exit 1
    expect_head "$START_SHA"
    expect_image api old-api
    expect_image ingestion old-ingestion
    check "the rollback is reported" output_has 'Rollback complete'
    check "the marker was removed" is_missing "$HOME/.local/state/gtfs-deploy/in-progress"
}

test_failed_build_rolls_back_without_restarts() {
    push_file ingestion-service/src/config.ts new
    echo api >"$STUB_DIR/fail-build"
    run_deploy "$TARGET"
    expect_rolled_back
    expect_services up ''
}

test_unhealthy_service_rolls_back() {
    push_file ingestion-service/src/config.ts new
    echo api >"$STUB_DIR/fail-health"
    run_deploy "$TARGET"
    expect_rolled_back
    expect_services up 'ingestion api ingestion api'
    check "the rollback starts from the previous compose file" \
        equals "$(grep up-at "$STUB_DIR/calls" | tail -n 1)" "up-at $START_SHA"
    check "container logs stay out of the public output" equals "$(grep -c 'secret log' "$CASE_DIR/output")" 0

    # The same commit can be deployed once the cause is gone.
    rm "$STUB_DIR/fail-health"
    run_deploy "$TARGET"
    expect_exit 0
    expect_image api new-api
}

test_restarting_service_without_healthcheck_rolls_back() {
    push_file ingestion-service/src/config.ts new
    echo ingestion >"$STUB_DIR/fail-restarts"
    run_deploy "$TARGET"
    expect_rolled_back
    expect_services up 'ingestion ingestion'
}

test_api_that_does_not_answer_rolls_back() {
    push_file ingestion-service/frontend/map.ts new
    touch "$STUB_DIR/fail-curl"
    run_deploy "$TARGET"
    expect_rolled_back
}

test_termination_rolls_back() {
    push_file ingestion-service/frontend/map.ts new
    touch "$STUB_DIR/slow-build"
    SSH_ORIGINAL_COMMAND=$TARGET DEPLOY_REPO=$SERVER "$DEPLOY_SCRIPT" >"$CASE_DIR/output" 2>&1 &
    local pid=$! step
    for ((step = 0; step < INTERRUPT_WAIT_STEPS; step++)); do
        [[ ! -e $STUB_DIR/build-started ]] || break
        sleep 0.1
    done
    kill -TERM "$pid"
    EXIT_CODE=0
    wait "$pid" || EXIT_CODE=$?
    expect_rolled_back
    expect_services up ''
}

test_failed_rollback_is_reported_and_blocks_the_next_run() {
    push_file ingestion-service/frontend/map.ts new
    echo api >"$STUB_DIR/fail-health"
    touch "$STUB_DIR/fail-rollback"
    run_deploy "$TARGET"
    expect_exit 1
    check "the failed rollback is reported" output_has 'THE ROLLBACK FAILED'
    rm "$STUB_DIR"/fail-*
    run_deploy "$TARGET"
    expect_exit 1
    check "the next run asks for a person" output_has 'An earlier deploy did not finish'
}

test_dropped_connection_does_not_stop_the_deploy() {
    push_file ingestion-service/frontend/map.ts new
    # The reader is gone before the first line, like a closed SSH channel.
    SSH_ORIGINAL_COMMAND=$TARGET DEPLOY_REPO=$SERVER "$DEPLOY_SCRIPT" 2>&1 | true || true
    cp "$HOME/.local/state/gtfs-deploy/deploy.log" "$CASE_DIR/output"
    expect_head "$TARGET"
    expect_image api new-api
    check "the log is complete" output_has "Deployed $TARGET"
}

test_dirty_tree_is_refused() {
    push_file ingestion-service/frontend/map.ts new
    echo edited >"$SERVER/README.md"
    run_deploy "$TARGET"
    expect_exit 1
    expect_nothing_touched
    check "the local edit survives" equals "$(<"$SERVER/README.md")" edited
}

test_other_branch_is_refused() {
    push_file ingestion-service/frontend/map.ts new
    git -C "$SERVER" checkout --quiet -b other
    run_deploy "$TARGET"
    expect_exit 1
    expect_nothing_touched
}

test_low_disk_stops_before_the_merge() {
    push_file ingestion-service/frontend/map.ts new
    touch "$STUB_DIR/disk-full"
    run_deploy "$TARGET"
    expect_exit 1
    expect_nothing_touched
}

test_failed_prune_does_not_fail_the_deploy() {
    push_file ingestion-service/frontend/map.ts new
    touch "$STUB_DIR/fail-prune"
    run_deploy "$TARGET"
    expect_exit 0
    expect_image api new-api
}

test_outdated_installed_copy_is_reported() {
    push_file deploy/deploy.sh changed
    run_deploy "$TARGET"
    expect_exit 0
    check "the difference is a warning" output_has 'WARNING: '
}

main() {
    export PATH=$WORK_DIR/bin:$PATH
    export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
    export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
    export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
    export DEPLOY_READY_TIMEOUT_SECONDS=1 DEPLOY_STABLE_SECONDS=0
    write_stubs

    local name
    for name in $(compgen -A function test_); do
        CASES=$((CASES + 1))
        echo "${name//_/ }"
        new_fixture
        "$name"
        check "no forbidden docker command" lacks_call 'compose down'
        check "volumes are never pruned" lacks_call 'volume'
        check "the system is never pruned" lacks_call 'system prune'
    done
    echo "$CASES cases, $FAILURES failed checks"
    ((FAILURES == 0))
}

main "$@"
