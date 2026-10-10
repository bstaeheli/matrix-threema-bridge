---
name: e2e-restart
description: Before a bridge PR: stop Synapse + bridge, restart both, monitor logs for anomalies, then print targeted test hints based on what changed. Run this before every PR that touches bridge code.
model: haiku
---

The user wants to do a pre-PR end-to-end restart check. This is the standard gate before merging any bridge change.

**Your job (in order):**

## 1. Diff-based test hints

Before touching any process, read what changed so you can give targeted advice at the end.

```bash
# What changed on this branch vs main?
git log main..HEAD --oneline 2>/dev/null || git log --oneline -10
git diff main...HEAD --stat 2>/dev/null || git diff HEAD~1 --stat
```

Keep a mental note of the changed areas — you'll turn them into test hints in step 6.

## 2. Stop the bridge

Find and kill the running bridge process tree. The top-level process is `pnpm dev:bridge`; send SIGTERM to it so tsx gets a clean shutdown signal.

```bash
# Find the root pnpm process (not tsx — the parent pnpm that spawned it)
BRIDGE_PID=$(pgrep -f "[p]npm dev:bridge" | head -1)
if [ -n "$BRIDGE_PID" ]; then
  echo "Stopping bridge (PID $BRIDGE_PID)…"
  kill -TERM "$BRIDGE_PID"
  # Give it up to 10 s to exit
  for i in $(seq 1 10); do
    sleep 1
    kill -0 "$BRIDGE_PID" 2>/dev/null || { echo "Bridge stopped."; break; }
  done
  # Force-kill if still alive
  kill -0 "$BRIDGE_PID" 2>/dev/null && kill -KILL "$BRIDGE_PID" && echo "Bridge force-killed."
else
  echo "No running bridge found — skipping."
fi
```

Also kill any orphaned tsx process just in case:
```bash
pkill -f "[t]sx.*src/main.ts"; pkill -f "[w]orker.ts" 2>/dev/null; true
```

## 3. Stop Synapse

```bash
COMPOSE="docker compose -f .devcontainer/bridge-dev/docker-compose.yml"
echo "Stopping Synapse…"
$COMPOSE stop synapse
echo "Synapse stopped."
```

## 4. Start Synapse

```bash
COMPOSE="docker compose -f .devcontainer/bridge-dev/docker-compose.yml"
echo "Starting Synapse…"
$COMPOSE up -d synapse

# Wait for healthy (up to 120 s)
echo "Waiting for Synapse health…"
for i in $(seq 1 24); do
  sleep 5
  STATUS=$($COMPOSE ps synapse --format json 2>/dev/null | python3 -c "import sys,json; print(json.loads(sys.stdin.readline()).get('Health',''))" 2>/dev/null || echo "unknown")
  echo "  [${i}] health=$STATUS"
  if [ "$STATUS" = "healthy" ]; then
    echo "Synapse is healthy."
    break
  fi
done
# Final check
curl -fSs http://localhost:8008/health && echo "Synapse health endpoint OK." || echo "WARNING: Synapse health endpoint not responding!"
```

## 5. Start the bridge and monitor logs

Start bridge in background, capture its output to a temp file, and tail it for 60 seconds while watching for anomalies.

```bash
LOGFILE=$(mktemp /tmp/bridge-e2e-XXXXXX.log)
echo "Starting bridge (logs → $LOGFILE)…"
cd /home/dev/scm/matrix-threema-bridge
nohup pnpm dev:bridge >"$LOGFILE" 2>&1 &
BRIDGE_NEW_PID=$!
echo "Bridge PID: $BRIDGE_NEW_PID"

# Tail logs for 60 s; print everything and collect anomaly lines
echo "=== Bridge log (60 s) ==="
ANOMALIES=""
for i in $(seq 1 60); do
  sleep 1
  NEW=$(tail -n +1 "$LOGFILE" 2>/dev/null)
  echo "$NEW" | grep -v "^$" | tail -5   # show last 5 lines per tick (deduplicated below in summary)
done
echo "=== End of live tail ==="

# Anomaly scan
ANOMALIES=$(grep -iE "(error|fatal|panic|unhandled|uncaught|exception|SIGTERM|SIGKILL|failed to|could not|connection refused|AppService|registration)" "$LOGFILE" 2>/dev/null | grep -viE "(healthcheck|no error|ErrorBoundary)" || true)
```

Also collect Synapse anomalies:
```bash
COMPOSE="docker compose -f .devcontainer/bridge-dev/docker-compose.yml"
SYNAPSE_ANOMALIES=$($COMPOSE logs --since 2m synapse 2>/dev/null | grep -iE "(error|exception|panic|failed)" | grep -v "WARN" | head -20 || true)
```

## 6. Report results

Print a structured summary:

```
=== E2E Restart Check ===

SYNAPSE:  <healthy / NOT healthy — describe issue>
BRIDGE:   <running PID XXXX / NOT running — describe issue>

ANOMALIES IN BRIDGE LOGS:
<paste $ANOMALIES, or "None detected">

ANOMALIES IN SYNAPSE LOGS:
<paste $SYNAPSE_ANOMALIES, or "None detected">

=== Manual Test Checklist ===

Based on the current diff, test these things with your physical phones:

<generate 3–8 targeted bullet points based on what files/features changed>

Always include regardless of diff:
  □ Pair a Threema account (or confirm existing pairing still works after restart)
  □ Send a message Threema → Matrix and Matrix → Threema
  □ Check that the management bot responds in the management room
  □ Verify no "ERROR" lines appear in the bridge log during the test
```

**How to write the test hints:**
- Read the changed files/areas from step 1.
- Map them to user-visible behaviors: e.g. reaction handling → "test reactions both directions", profile code → "check display name and avatar appear correctly in Matrix", migration → "verify existing rooms/messages still work after restart".
- Be specific: name the feature, name the direction (Threema→Matrix or Matrix→Threema), name what to look for.
- If you see changes to the pairing flow, connection handling, or WASM init: flag it prominently — these are the areas most prone to regression (COR-08/COR-09).
- If no diff is available (clean branch), give the standard smoke-test list only.

## Notes

- The compose file is always at `.devcontainer/bridge-dev/docker-compose.yml` relative to the repo root.
- The bridge reads its config from `dev/config/bridge.dev.yaml` and the password from `.env` (`THREEMA_KEY_STORAGE_PASSWORD`). Both must exist or the bridge will fail to start.
- If the bridge fails to start (process exits within 10 s), print the last 50 lines of the log file and stop — do not retry automatically.
- The "SIGTERM-PID gotcha": always kill the parent `pnpm dev:bridge` process, not the tsx child directly. The parent forwards the signal so tsx can flush state cleanly.
