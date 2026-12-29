#!/usr/bin/env bash
# dev-bridge.sh — stop, start and inspect the dev bridge on the host.
#
# Usage: dev/scripts/dev-bridge.sh status|stop|start|restart [checkout]
#
#   status              PID and checkout of the running bridge (exit 1 if none runs)
#   stop                SIGTERM to the bridge main process; returns when it, its workers and the port are gone
#   start [checkout]    start from this or another checkout/worktree; returns when all sessions are connected
#   restart [checkout]  stop + start (default: the checkout that the running bridge was started from)
#
# The bridge is found through its listening port, never by a name pattern: signalling the `pnpm dev:bridge`
# parent does not stop it. Nothing is ever killed with SIGKILL, since that can damage a Threema profile.
#
# A git worktree has no config, .env or vendor tree of its own. `start` links the git-ignored files from the
# main checkout and uses its vendor tree, if that is at the commit the worktree expects.
#
# Environment: BRIDGE_PORT (default 9000), BRIDGE_LOG (default: a new file in $TMPDIR).
set -euo pipefail

PORT="${BRIDGE_PORT:-9000}"
STOP_TIMEOUT=60
START_TIMEOUT=240
CONNECT_TIMEOUT=60

die() {
  echo "dev-bridge: $*" >&2
  exit 1
}

port_busy() { [[ -n "$(ss -ltnH "sport = :$PORT")" ]]; }

# PID of the bridge main process, empty if the port is free. Refuses any other program on the port.
bridge_pid() {
  port_busy || return 0
  local pid
  pid="$(ss -ltnpH "sport = :$PORT" | grep -oP 'pid=\K[0-9]+' | sort -u)"
  [[ "$pid" =~ ^[0-9]+$ ]] || die "port $PORT is in use, but not by exactly one process of this user"
  if ! tr '\0' '\n' <"/proc/$pid/cmdline" | grep -qx 'src/main.ts' ||
    [[ "$(readlink "/proc/$pid/cwd")" != */apps/bridge ]]; then
    die "port $PORT is used by PID $pid, which is not a dev bridge"
  fi
  echo "$pid"
}

checkout_of() { dirname "$(dirname "$(readlink "/proc/$1/cwd")")"; }

descendants() {
  local child
  for child in $(pgrep -P "$1" || true); do
    echo "$child"
    descendants "$child"
  done
}

status() {
  local pid
  pid="$(bridge_pid)"
  [[ -n "$pid" ]] || die "no bridge on port $PORT"
  local dir
  dir="$(checkout_of "$pid")"
  echo "bridge PID $pid, port $PORT, checkout $dir ($(git -C "$dir" log -1 --format='%h %s' 2>/dev/null || echo 'no git'))"
}

stop() {
  local pid pids alive
  pid="$(bridge_pid)"
  if [[ -z "$pid" ]]; then
    echo "No bridge on port $PORT."
    return
  fi
  pids="$pid $(descendants "$pid" | tr '\n' ' ')"
  echo "Stopping bridge PID $pid (with children: ${pids#"$pid" })"
  kill -TERM "$pid"
  for ((i = 0; i < STOP_TIMEOUT; i++)); do
    alive=""
    for p in $pids; do [[ -d "/proc/$p" ]] && alive+=" $p"; done
    if [[ -z "$alive" ]] && ! port_busy; then
      echo "Bridge stopped, port $PORT is free."
      return
    fi
    sleep 1
  done
  die "still running after ${STOP_TIMEOUT}s:${alive:- (port $PORT busy)}. Look at the log before you kill anything."
}

start() {
  local dir="$1" main log expected actual running
  dir="$(cd "$dir" && git rev-parse --show-toplevel)"
  main="$(git -C "$dir" worktree list --porcelain | sed -n '1s/^worktree //p')"
  running="$(bridge_pid)" # an own statement, so that its failure ends the script
  [[ -z "$running" ]] || die "a bridge is already running: $(status)"
  [[ -d "$dir/apps/bridge/node_modules" ]] || die "run 'pnpm install --frozen-lockfile' in $dir first"

  for f in .env dev/config/bridge.dev.yaml dev/config/registration.yaml; do
    [[ -e "$dir/$f" ]] && continue
    [[ -e "$main/$f" ]] || die "$main/$f is missing"
    ln -s "$main/$f" "$dir/$f"
    echo "Linked $f from $main"
  done
  if [[ ! -e "$dir/vendor/threema-desktop/package.json" ]]; then
    expected="$(git -C "$dir" rev-parse HEAD:vendor/threema-desktop)"
    actual="$(git -C "$main/vendor/threema-desktop" rev-parse HEAD)"
    # A different upstream version could migrate the Threema profiles, which cannot be undone.
    [[ "$expected" == "$actual" ]] || die "$dir needs vendor/threema-desktop at $expected, $main has $actual"
    export UPSTREAM_ROOT="$main"
  fi

  log="${BRIDGE_LOG:-$(mktemp "${TMPDIR:-/tmp}/dev-bridge-XXXXXX.log")}"
  (umask 077 && : >"$log")
  echo "Starting bridge from $dir, log: $log"
  (cd "$dir" && exec setsid nohup pnpm dev:bridge >"$log" 2>&1 </dev/null) &
  local launcher=$!

  for ((i = 0; ; i++)); do
    grep -q '"msg":"Matrix-Threema bridge is running"' "$log" && break
    kill -0 "$launcher" 2>/dev/null || die "the bridge exited during startup, see $log"
    ((i < START_TIMEOUT)) || die "the bridge is not up after ${START_TIMEOUT}s, see $log"
    sleep 1
  done
  curl -fsS -o /dev/null "http://localhost:$PORT/health" || die "/health does not answer, see $log"
  if grep -q '"msg":"Failed to restore Threema session"' "$log"; then die "a session was not restored, see $log"; fi

  local want have
  want="$(grep -oP '"count":\K[0-9]+(?=,"msg":"Restored stored Threema sessions")' "$log" || echo 0)"
  for ((i = 0; ; i++)); do
    # The reflection queue is dry: the login is connected and has caught up with the mediator.
    have="$(grep 'ReflectionQueueDry received' "$log" | grep -oP '"loginId":"\K[^"]+' | sort -u | wc -l || true)"
    ((have >= want)) && break
    ((i < CONNECT_TIMEOUT)) || die "only $have of $want sessions connected after ${CONNECT_TIMEOUT}s, see $log"
    sleep 1
  done
  echo "Bridge is up, $have of $want sessions connected."
  status
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
case "${1:-}" in
  status) status ;;
  stop) stop ;;
  start) start "${2:-$here}" ;;
  restart)
    running="$(bridge_pid)"
    target="${2:-$([[ -n "$running" ]] && checkout_of "$running" || echo "$here")}"
    stop
    start "$target"
    ;;
  *)
    sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
    exit 2
    ;;
esac
