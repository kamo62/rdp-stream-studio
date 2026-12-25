#!/usr/bin/env bash
# Run on the Linux Docker host. Read literal values without executing .env.
set -euo pipefail
if [[ -f .env ]]; then
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ -z $line || $line == '#'* ]] && continue
    key=${line%%=*}
    case "$key" in
      MT5_CONTAINER|X11_SOURCE_DISPLAY|X11_AUTHORITY_PATH|BIND_ADDRESS|STUDIO_PORT|PREVIEW_PORT|PUBLIC_NOVNC_URL|STUDIO_CONTAINER|STUDIO_IMAGE|STUDIO_DATA|STUDIO_CPUS|STUDIO_MEMORY)
        [[ $line == *=* ]] || exit 1
        if [[ -z ${!key+x} ]]; then printf -v "$key" '%s' "${line#*=}"; fi ;;
    esac
  done < .env
fi
source_container=${1:-${MT5_CONTAINER:?Set MT5_CONTAINER or pass a desktop container name}}
image=${2:-${STUDIO_IMAGE:-rdp-stream-studio:local}}
display=${X11_SOURCE_DISPLAY:-:1}
auth=${X11_AUTHORITY_PATH:-.XDG/Xauthority}
bind=${BIND_ADDRESS:-127.0.0.1}
port=${STUDIO_PORT:-3000}
if [[ ! $display =~ ^:(0|[1-9][0-9]*)$ || $display == :99 || $auth == /* || $auth == *..* || $auth == *,* ]]; then
  echo 'Expected a local display other than :99 and an authority path relative to /config.' >&2
  exit 1
fi
limits=()
if [[ -n ${STUDIO_CPUS:-} ]]; then limits+=(--cpus "$STUDIO_CPUS"); fi
if [[ -n ${STUDIO_MEMORY:-} ]]; then limits+=(--memory "$STUDIO_MEMORY" --memory-swap "$STUDIO_MEMORY"); fi
ports=(-p "$bind:$port:3000")
if [[ -n ${PREVIEW_PORT:-} ]]; then ports+=(-p "$bind:$PREVIEW_PORT:3000"); fi
root=$(docker inspect -f '{{.GraphDriver.Data.MergedDir}}' "$source_container")
config=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/config"}}{{.Source}}{{end}}{{end}}' "$source_container")
hostname=$(docker inspect -f '{{.Config.Hostname}}' "$source_container")
if [[ $root != /* || $config != /* || $(docker inspect -f '{{.State.Running}}' "$source_container") != true ]]; then
  echo 'Expected a running overlay2 desktop with /config mounted.' >&2
  exit 1
fi
socket=/tmp/.X11-unix/X${display#:}
docker exec "$source_container" test -S "$socket"
docker exec "$source_container" test -f "/config/$auth"
exec docker run --rm --name "${STUDIO_CONTAINER:-rdp-stream-studio-x11}" \
  --hostname "$hostname" --log-opt max-size=5m --log-opt max-file=2 \
  --mount "type=bind,src=$root$socket,dst=$socket,readonly" \
  --mount "type=bind,src=$config/$auth,dst=/run/mt5.auth,readonly" \
  -v "${STUDIO_DATA:-rdp-stream-studio-data}:/tmp/rdp-stream-studio" \
  -e X11_SOURCE_DISPLAY="$display" -e X11_SOURCE_AUTHORITY=/run/mt5.auth \
  -e AUTO_RESTART_STREAM=false -e PUBLIC_NOVNC_URL="${PUBLIC_NOVNC_URL:-}" \
  "${limits[@]}" "${ports[@]}" "$image"
