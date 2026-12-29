#!/usr/bin/env bash
# Explicit opt-in docker test. When nested, the caller owns the one RUN_TMP.
set -euo pipefail
umask 077
app_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
owns_run=0
if [[ -z ${RUN_TMP:-} ]]; then
  RUN_TMP=$(mktemp -d /tmp/paircoach-pr2-XXXXXX)
  owns_run=1
fi
[[ "$RUN_TMP" =~ ^/tmp/paircoach-pr2-[a-zA-Z0-9]+$ && -d "$RUN_TMP" && ! -L "$RUN_TMP" ]]
export RUN_TMP TMPDIR="$RUN_TMP" TMP="$RUN_TMP" TEMP="$RUN_TMP"
export PAIRCOACH_OBS_TEST_PROJECT="paircoach-obs-smoke-$(node -e 'console.log(require("node:crypto").randomBytes(6).toString("hex"))')"
export PAIRCOACH_OBS_GRAFANA_PORT=0 PAIRCOACH_OBS_TEMPO_PORT=0 PAIRCOACH_OBS_PROMETHEUS_PORT=0 PAIRCOACH_OBS_OTLP_PORT=0
export PAIRCOACH_CODEX_STATE="$RUN_TMP/codex-state"
cleanup_stack="$RUN_TMP/smoke-compose.env"
missing_images=()
{
  for variable in RUN_TMP PAIRCOACH_OBS_TEST_PROJECT PAIRCOACH_OBS_GRAFANA_PORT PAIRCOACH_OBS_TEMPO_PORT PAIRCOACH_OBS_PROMETHEUS_PORT PAIRCOACH_OBS_OTLP_PORT; do
    printf 'export %s=%q\n' "$variable" "${!variable}"
  done
  printf 'node %q clean\n' "$app_root/scripts/observability.mjs"
} > "$cleanup_stack"
clean() {
  local result=$?
  trap - EXIT INT TERM
  if (( result )); then
    for service in tempo prometheus collector; do
      docker logs --tail 8 "$PAIRCOACH_OBS_TEST_PROJECT-$service-1" >&2 || true
    done
  fi
  if bash "$cleanup_stack"; then
    rm -- "$cleanup_stack"
  else
    printf 'Compose cleanup failed for %s. Retry %s\n' "$PAIRCOACH_OBS_TEST_PROJECT" "$cleanup_stack" >&2
    exit 1
  fi
  for image in "${missing_images[@]}"; do
    if docker image inspect "$image" >/dev/null 2>&1; then
      if ! docker image rm "$image"; then
        printf 'Could not remove test image %s\n' "$image" >&2
        result=1
      fi
    fi
  done
  if [[ "$owns_run" == 1 ]]; then
    node -e 'const fs=require("node:fs"); const tmp=process.env.RUN_TMP; if (!/^\/tmp\/paircoach-pr2-[a-zA-Z0-9]+$/.test(tmp) || fs.realpathSync(tmp)!==tmp) process.exit(1); fs.rmSync(tmp,{recursive:true});'
  fi
  exit "$result"
}
trap clean EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$app_root"
printf 'Smoke project %s\n' "$PAIRCOACH_OBS_TEST_PROJECT"
images=$(PAIRCOACH_OBS_UID="$(id -u)" PAIRCOACH_OBS_GID="$(id -g)" \
  PAIRCOACH_OBS_STATE_DIR="$RUN_TMP/$PAIRCOACH_OBS_TEST_PROJECT" \
  docker compose --env-file /dev/null -f .observability/docker-compose.yml \
    -p "$PAIRCOACH_OBS_TEST_PROJECT" config --images)
while IFS= read -r image; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then missing_images+=("$image"); fi
done <<< "$images"
node scripts/observability.mjs up
node scripts/observability.mjs status > "$RUN_TMP/observability-status"
cat "$RUN_TMP/observability-status"
node --import tsx scripts/observability-smoke.ts "$RUN_TMP/observability-status"
