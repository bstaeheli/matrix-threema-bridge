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

Keep a mental note of the changed areas — you'll turn them into test hints in step 7.

## 2. Stop the bridge

```bash
dev/scripts/dev-bridge.sh stop
```

The script finds the bridge main process through port 9000, sends it SIGTERM and returns when the process, its workers and the port are gone. If it fails, stop and report its message. Never use `pkill` or SIGKILL: a killed worker can damage a Threema profile.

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

Run this from the checkout or worktree that you want to test. The script returns when all stored sessions are connected.

```bash
LOGFILE=$(mktemp /tmp/bridge-e2e-XXXXXX.log)
BRIDGE_LOG="$LOGFILE" dev/scripts/dev-bridge.sh start "$(git rev-parse --show-toplevel)"
sleep 30 # let late errors show up

# Anomaly scan
ANOMALIES=$(grep -iE "(error|fatal|panic|unhandled|uncaught|exception|SIGTERM|SIGKILL|failed to|could not|connection refused|AppService|registration)" "$LOGFILE" 2>/dev/null | grep -viE "(healthcheck|no error|ErrorBoundary)" || true)
```

Also collect Synapse anomalies:
```bash
COMPOSE="docker compose -f .devcontainer/bridge-dev/docker-compose.yml"
SYNAPSE_ANOMALIES=$($COMPOSE logs --since 2m synapse 2>/dev/null | grep -iE "(error|exception|panic|failed)" | grep -v "WARN" | head -20 || true)
```

## 6. Optional: live smoke test

Run it if the `LIVE_SMOKE_*` variables are set (see "Live smoke test" in `docs/DEVELOPMENT.md`); otherwise report it as skipped. It sends about ten messages between the two dedicated test identities through the live Threema servers, so run it once and not in a loop.

```bash
pnpm -s live-smoke            # about 10 s
pnpm -s live-smoke --restart  # also restarts the bridge; for changes to startup, sessions, storage or migrations
```

- Exit code 1: a scenario failed. Report the table and the matching lines of `$LOGFILE`.
- Exit code 2: the setup is wrong (variables, portals, login). Report the message; it says nothing about the bridge.
- `SKIP` is not a failure.

## 7. Report results

Print a structured summary:

```
=== E2E Restart Check ===

SYNAPSE:  <healthy / NOT healthy — describe issue>
BRIDGE:   <running PID XXXX / NOT running — describe issue>

ANOMALIES IN BRIDGE LOGS:
<paste $ANOMALIES, or "None detected">

ANOMALIES IN SYNAPSE LOGS:
<paste $SYNAPSE_ANOMALIES, or "None detected">

LIVE SMOKE TEST: <passed / failed scenarios / skipped, with reason>

=== Manual Test Checklist ===

Based on the current diff, test these things with your physical phones:

<generate 3–8 targeted bullet points based on what files/features changed>

Leave out what the smoke test has covered (text, reply, reaction, read receipt, edit, delete, image, file between the test logins). Always include the rest:
  □ Pair a Threema account (or confirm existing pairing still works after restart)
  □ Send a message from the phone (Threema → Matrix) and to the phone (Matrix → Threema)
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
- If the bridge fails to start, print the last 50 lines of the log file and stop — do not retry automatically.
- A SIGTERM to the `pnpm dev:bridge` parent does not stop the bridge. `dev-bridge.sh` signals the main process itself.
