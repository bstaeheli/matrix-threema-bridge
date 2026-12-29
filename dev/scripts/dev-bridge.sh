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
# A new git worktree has no config, .env or vendor tree. `start` links the git-ignored files from the
# main checkout and uses its vendor tree, unless the worktree has its own. Both must be at the same commit.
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

main_checkout() { git -C "$1" worktree list --porcelain | sed -n '1s/^worktree //p'; }

# Commit of the vendor tree in checkout $1. In an empty submodule directory, git would answer for the checkout.
vendor_commit() {
  local vendor="$1/vendor/threema-desktop"
  [[ "$(git -C "$vendor" rev-parse --show-toplevel 2>/dev/null)" == "$(realpath "$vendor")" ]] ||
    die "cannot read the version of $vendor. Delete that directory, or replace it with 'git submodule update --init'."
  git -C "$vendor" rev-parse HEAD
}

# Sets UPSTREAM_ROOT to the checkout whose vendor tree the bridge will use: its own, else that of the main checkout.
# Refuses another upstream version than in the main checkout: it could migrate the shared Threema profiles, which
# cannot be undone.
check_vendor() {
  local dir main expected actual changes
  dir="$(cd "$1" && git rev-parse --show-toplevel)"
  main="$(main_checkout "$dir")"
  expected="$(vendor_commit "$main")"
  if [[ -e "$dir/vendor/threema-desktop/package.json" ]]; then
    export UPSTREAM_ROOT="$dir"
    actual="$(vendor_commit "$dir")"
  else
    export UPSTREAM_ROOT="$main"
    actual="$(git -C "$dir" rev-parse HEAD:vendor/threema-desktop)"
  fi
  [[ "$actual" == "$expected" ]] ||
    die "$dir uses vendor/threema-desktop at $actual, but $main has $expected. The bridge was not started."
  # The commit does not show changed files. The bridge itself leaves build output in the vendor tree.
  changes="$(git -C "$UPSTREAM_ROOT/vendor/threema-desktop" status --porcelain -- . ':(exclude,glob)**/.matrix-threema-bridge-*/**')"
  [[ -z "$changes" ]] ||
    echo "Warning: $UPSTREAM_ROOT/vendor/threema-desktop has changed files:"$'\n'"$changes" >&2
}

start() {
  local dir="$1" main log running
  dir="$(cd "$dir" && git rev-parse --show-toplevel)"
  main="$(main_checkout "$dir")"
  check_vendor "$dir"
  running="$(bridge_pid)" # an own statement, so that its failure ends the script
  [[ -z "$running" ]] || die "a bridge is already running: $(status)"
  [[ -d "$dir/apps/bridge/node_modules" ]] || die "run 'pnpm install --frozen-lockfile' in $dir first"

  for f in .env dev/config/bridge.dev.yaml dev/config/registration.yaml; do
    [[ -e "$dir/$f" ]] && continue
    [[ -e "$main/$f" ]] || die "$main/$f is missing"
    ln -s "$main/$f" "$dir/$f"
    echo "Linked $f from $main"
  done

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
    check_vendor "$target" # before the stop, so that a refusal leaves the running bridge alone
    stop
    start "$target"
    ;;
  *)
    sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
    exit 2
    ;;
esac
