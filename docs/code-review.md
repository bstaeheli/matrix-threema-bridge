# Code Review: matrix-threema-bridge

- **Date:** 2026-06-02
- **Reviewed state:** `main` @ `08a42d4`
- **Method:** Four sequential passes (Security → Correctness & Stability → Maintainability & Quality → Architecture & Design). Every finding is anchored to `file:line`; the locations were actually opened.
- **Depth:** **Review-only — no source code is changed.** This report was the only write. Findings + concrete fix recommendations serve as a prioritized backlog for a later, separate implementation phase. (Tier 1 has since been implemented — see the resolved callouts below.)

## Scope

- **In scope (first-party):** `apps/bridge/src/**`, `apps/bridge/test/**`, `Dockerfile` + `docker/`, `deploy/ansible/**`, `.forgejo/workflows/**`, config/workspace files.
- **Out of scope:** `vendor/threema-desktop` (git submodule, upstream third-party). Only the *interface* the bridge uses (coupling/drift) is considered — not the upstream code itself.

## Severity definitions

| Severity | Meaning |
|---|---|
| **Critical** | Directly exploitable, high impact (e.g. cross-user data leak, RCE). Fix immediately. |
| **High** | Serious weakness, exploitable/broken under realistic conditions. Fix before production. |
| **Medium** | Relevant risk/defect with constraints or preconditions. Schedule it. |
| **Low** | Low impact or latent (not currently reachable). Clean up. |
| **Info** | Observation/hardening note, no concrete defect. |

## Summary

| Area | Critical | High | Medium | Low | Info | Σ |
|---|---|---|---|---|---|---|
| Security (SEC) | 0 | 2 | 3 | 3 | 1 | 9 |
| Correctness & Stability (COR) | 0 | 3 | 4 | 2 | 0 | 9 |
| Maintainability & Quality (QUA) | 0 | 0 | 2 | 3 | 0 | 5 |
| Architecture & Design (ARC) | 0 | 2 | 3 | 3 | 0 | 8 |
| **Σ** | **0** | **7** | **12** | **11** | **1** | **31** |

> No critical findings. The 6 high-severity items: 3 configuration/fail-open weaknesses (SEC), one lifecycle design defect (COR-01/ARC-01, same root cause, ✅ fixed for the restart path), and two defects found by the 2026-06-04 live-pairing probe (**COR-08** duplicate connection right after pairing, **COR-09** libthreema WASM single-init breaks in-process reload). COR-08 and COR-09 are now **✅ resolved** by the process-per-login architecture (ARC-08, WI-4–WI-6) and verified live (checkpoints 1–3: load+send+receive, crash self-heal, pairing with no 4112). The core isolation model at the content layer is solid.

---

## Pass 1 — Security

### [SEC-01] Access control is "fail-open" when `allowed_users` is missing/empty            Severity: High

> ✅ **Resolved** (Tier 1, branch `fix/tier1-hardening`): `createAllowedUserMatcher` is now fail-closed — an empty/missing list denies all. Tests updated.

- **File:** `apps/bridge/src/config.ts:66-77`; default matcher in `apps/bridge/src/matrix/MatrixAppServiceRuntime.ts` (`isAllowedUser`, ~lines 64/81)
- **Finding:** `createAllowedUserMatcher` returns `() => true` when the pattern list is `undefined` **or empty**. If the `bridge.allowed_users` block is missing from the config (or accidentally rendered empty), the bridge allows **every** Matrix user.
- **Impact:** With an omitted/empty allowlist, any (even federated) Matrix account can use the bridge, start a Threema pairing, and create resources/sessions. The example and Ansible configs do set `allowed_users` (e.g. `@*:domain`), but omitting it fails **open silently** instead of closed.
- **Recommendation:** Fail-closed: an empty/undefined list → **deny all**. An open deployment should require an explicit wildcard (`@*:domain`), never the absence of the setting. Optionally log a warning at startup when a wildcard is active.

### [SEC-02] Global shared key-storage password with empty fallback            Severity: High — 🟢 mitigation accepted (won't-fix on the per-login part)

> ✅ **Mitigated** (Tier 1, branch `fix/tier1-hardening`): an empty `THREEMA_KEY_STORAGE_PASSWORD` now causes a fail-fast (start refused), so identities are never written with an empty-derived key.
>
> 🟢 **Per-login refactor deliberately not pursued (operator decision, 2026-06-06):** the move to a random per-login secret is **accepted as won't-fix** for this deployment. The residual risk is understood and accepted: a single compromised `THREEMA_KEY_STORAGE_PASSWORD` unlocks **all** users' key storage. This is acceptable for the current single-operator / small-trusted-group model; revisit if the bridge is ever opened to mutually-distrusting tenants.

- **File:** `apps/bridge/src/main.ts:249` and `apps/bridge/src/main.ts:329` — `process.env.THREEMA_KEY_STORAGE_PASSWORD ?? ""`
- **Finding:** The password for **all** users' Threema key storage comes from a single environment variable; if unset, the **empty string** is used. Deriving via Argon2 over an empty password leaves the key storage effectively unprotected.
- **Impact:** (1) A single compromised secret unlocks the Threema identities of **all** bridge users — undermining the otherwise clean per-user isolation exactly at the most sensitive material (private Threema keys). (2) Without the variable set, identities are effectively **unencrypted** at rest in the profile directory.
- **Recommendation:** Generate a random per-login secret and store it securely (DB column/secret store) instead of a global value. **Refuse** to start on an empty password, or at least warn loudly; never default to `""`.

### [SEC-03] `registration.yaml` with AS/HS tokens is written host-world-readable (0644)            Severity: High

> ✅ **Resolved** (Tier 1, branch `fix/tier1-hardening`): mode is now `0640`, group-owned via `matrix_threema_bridge_registration_group` (default: MDAD's `matrix` group) so Synapse can still read it. Documented in `docs/DEPLOYMENT.md`.

- **File:** `deploy/ansible/roles/matrix-threema-bridge/tasks/setup_install.yml:32` (mode `0644`); template `deploy/ansible/roles/matrix-threema-bridge/templates/registration.yaml.j2:9-10` embeds `as_token`/`hs_token`
- **Finding:** `registration.yaml` inherently contains `as_token` and `hs_token`, yet is written with mode `0644` (world-readable) to the host — while `config.yaml` correctly gets `0640` (`setup_install.yml:21`).
- **Impact:** Any local account on the host can read the AppService tokens. With the `as_token` the bridge can be fully impersonated (send messages as any ghost, read events); the `hs_token` allows forging homeserver→AS transactions.
- **Recommendation:** Set mode to `0640` (or `0600`), owner = bridge uid (1000), analogous to `config.yaml`.

### [SEC-04] AppService namespace regex too broad / not domain-anchored            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/matrix/MatrixAppServiceRegistration.ts:46-47`; mirrored in `deploy/ansible/roles/matrix-threema-bridge/templates/registration.yaml.j2:15-18`
- **Finding:** The user namespaces were `@threema_.*` (exclusive) and `@<senderLocalpart>:.*` (non-exclusive). Neither was anchored to the homeserver domain nor at the end (`$` missing). `@threema_.*` thus claimed `@threema_*` localparts on **all** domains.
- **Impact:** Over-claiming: the exclusive claim was not limited to the local HS and could collide with other bridges; unanchored `.*` patterns matched more than intended. In practice Synapse only routes for its own domain, but the registration entry was still too broad and semantically wrong.
- **✅ Resolved:** Both patterns are now anchored to the homeserver domain and end (`$`): `@threema_.*:<domain>$` (exclusive) and `@<senderLocalpart>:<domain>$` (non-exclusive), with the domain regex-escaped so its dots are literal. The domain is threaded through `MatrixAppServiceRegistrationOptions.homeserverDomain` (fed from `config.homeserver.domain` in `main.ts`), and the Ansible template mirrors it via `matrix_threema_bridge_homeserver_domain | regex_escape`. A focused test asserts the namespaces match local-domain MXIDs but not the same localparts on a foreign homeserver, and that the escaped dot is not a wildcard.

### [SEC-05] Logging in the headless runtime bypasses Pino redaction            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` — among others the blob-URL log `:309`, DGID capture/log `:805-816`, device IDs `:793-799`, various `console.info/debug/warn` in the virtual source
- **Finding:** The bundled headless runtime uses `console.*` throughout. These outputs do **not** go through the Pino redaction allowlist defined in `main.ts:52-68`. Logged items include the DGID (64-char hex device-group identifier), device IDs, (partially) masked blob URLs, and contact identities.
- **Impact:** Sensitive identifiers land on stdout regardless of the redaction config; in `format: json` production logs they are persisted and can be aggregated. Weakens the confidentiality of device/identity metadata.
- **Recommendation:** Route runtime logging through the already-injected logger factory or a redaction-aware sink; do not log DGID/device IDs/URLs at `info`, but at `debug` and/or masked.
- **✅ Step 1 (QUA-03):** Runtime/backend logging no longer bypasses Pino — it flows through `threema-runtime`/`threema-backend` Pino children, so central level control and JSON formatting apply uniformly.
- **✅ Resolved (value masking):** All runtime *and* vendor logging funnels through a single host-side sink (`HeadlessBackendRuntimeLoader.#createRuntimeLogSink`), which now applies `maskRuntimeLogSecrets()` to both the composed message and every string arg before handing them to Pino. This closes the gap Pino's path-based `redact` can't reach (identifiers embedded in free text): it strips the `deviceId=`/`deviceGroupId=` query params from blob-mirror URLs (the `directBlobDownload: fetching <url>` line logged both in full at `info`) and masks standalone 64-char hex DGIDs (e.g. the vendor `… DGID = <hex>` line), keeping only a short prefix for log correlation. Done host-side in type-checked TS so the bundled runtime stays byte-identical; covered by `test/headless-runtime-log-redaction.test.ts`. *Residual (accepted):* masking targets the documented string-embedded identifiers; secrets buried inside structured object args are not deep-scanned, and 8-char contact identities are not masked (too generic to pattern-match without corrupting ordinary text).

### [SEC-06] Latent path traversal in profile path resolution            Severity: Low — ✅ resolved

- **File:** `apps/bridge/src/storage/profile-paths.ts` (`createProfileResolver`); ingestion of a caller-supplied `loginId` in `apps/bridge/src/storage/SqlUserLoginStore.ts:75`
- **Finding:** The resolver joined `profileRoot` with `loginId` without verifying the result stayed inside `profileRoot`. `createUserLogin` accepts an optional, externally supplied `loginId`.
- **Impact:** Was **not reachable**: in production `loginId` is generated via `createLoginId` as `sha256/base64url` (22 chars) (`user-logins.ts:42-44`) — the charset `[A-Za-z0-9_-]` contains neither `.` nor `/`. If an attacker-influenced `loginId` had ever reached the resolver, `../` would have escaped `profileRoot`.
- **✅ Resolved:** `createProfileResolver` now defends in two layers (fail-closed, throws): the `loginId` must match `^[A-Za-z0-9_-]+$` (the production `createLoginId` charset — no separators, no `.`), and after `path.resolve` the result is re-checked for strict containment via `path.relative(root, resolved)` (rejects empty, `..` segments, and absolute re-roots). The containment check is belt-and-suspenders so the guarantee survives a future charset loosening. Covered by `test/profile-paths.test.ts` (valid ids resolve under the root; `..`, separators, `.`, empty, and absolute paths are rejected). Existing login ids (`createLoginId` output, hyphenated test ids) all satisfy the charset, so no behaviour change for valid input.

### [SEC-07] Dedup keyed only by Threema message ID, not scoped per user/login            Severity: Low — ✅ resolved

- **File:** `apps/bridge/src/storage/SqlBridgeEventStore.ts:66-72` (`hasEventForThreemaMessage` without an `owner`/`login` filter); `listEvents` `:47-54` (global, unscoped)
- **Finding:** The dedup check during backfill (`main.ts:487`) queries only by `threema_message_id`. These IDs are client-side random u64 values (see generation in `HeadlessBackendRuntimeLoader.ts:863-865`). `listEvents()` additionally returns all events without an owner filter (currently not exposed externally).
- **Impact:** A theoretical cross-user collision of a message ID could suppress a legitimate inbound message of **another** user. Low probability, but an isolation/scoping gap; `listEvents` would be a data-leak path if used in the future.
- **Recommendation:** Scope dedup to `(owner_matrix_user_id, login_id, threema_message_id)`; add an owner filter to any listing API before exposing it.
- **✅ Resolution:** `hasEventForThreemaMessage(owner, login, threemaMessageId)` is now scoped by owner + login + `direction='threema-to-matrix'` (and the backfill early-out at `main.ts` passes the session's owner/login). A new `hasEventForMatrixMessage(owner, login, matrixEventId)` mirrors it for the outbound path. `listEvents(ownerMatrixUserId?)` takes an optional owner filter. The v2 migration's partial unique indexes are likewise keyed on `(owner, login, …, direction)`, so the scoping is enforced at the storage layer too.

### [SEC-08] Unauthenticated health endpoint discloses version info            Severity: Low

> ✅ **Resolved** (Tier 1, branch `fix/tier1-hardening`): `/health` now returns only `{ ok: true }`, no version.

- **File:** `apps/bridge/src/main.ts:453-459` — `/health`, `authenticate: false`, response `{ ok: true, version: BRIDGE_VERSION }`
- **Finding:** The health check is intentionally unauthenticated (reasonable for liveness probes), but returns the exact bridge version.
- **Impact:** Unauthenticated version disclosure facilitates targeted attacks against known weaknesses of a version. Low impact.
- **Recommendation:** Return only `{ ok: true }` in the unauthenticated response; put the version behind auth or omit it entirely.

### [SEC-09] Direct blob-download fallback uses default TLS without pinning            Severity: Info — ✅ resolved

- **File:** `apps/bridge/src/threema/runtime/headless-backend-runtime.runtime.ts` (`directBlobDownload`, `httpsGet`)
- **Finding:** When the internal blob download hangs in headless mode, a fallback fetches the encrypted blob directly from the Threema blob mirror via `https.get` (system CA, no pinning) and decrypts it in-memory via `tweetnacl.secretbox` (24-byte nonce, last byte `1`).
- **Impact:** Low: the payload is end-to-end NaCl-encrypted — a MITM at the TLS layer would only get ciphertext; the key comes from the (already decrypted) message view. Positive: media is processed **in-memory**, no temp files. Timeouts (30s/5s/15s) are set.
- **✅ Resolved (as a consequence of ARC-06):** the blob fallback uses `node:https`, which goes through the now-patched `tls.connect`, so the blob-mirror host (`*.threema.ch` / `*.test.threema.ch`) is SPKI-pinned like every other Threema connection. The payload was already E2E-encrypted; transport is now pinned too.

### Positives / strengths (Security)

- **Parameterized SQL throughout:** all `Sql*Store` classes use `?` placeholders, no string concatenation (`SqlUserLoginStore.ts`, `SqlRemoteUserStore.ts`, `SqlBridgeEventStore.ts`, `SqlPortalStore.ts`).
- **Owner-scoped data models:** `remote_users`, `portals`, `bridge_state` have composite primary keys **including** `owner_matrix_user_id` (`schema.ts:14-53`); read/write paths filter consistently by owner+login.
- **Dual ownership enforcement:** Matrix→Threema send checks `event.sender === portal.ownerMatrixUserId` (`AppServiceTextMessageRouter.ts:95-97`); session access goes through `#requireOwnedLogin` (`BridgeSessionManager.ts:188-194`).
- **Ghost localpart sanitization:** `sanitizeLocalpart` in `remote-users.ts` restricts to `[a-z0-9._=-]`.
- **Echo protection:** `suppressEcho` + bot/ghost sender filters (`MatrixAppServiceRuntime.handleMatrixEvent`), plus an outbound filter (`direction === 1`) in the headless runtime.
- **AS auth delegated to the library:** `hs_token` verification of inbound transactions is handled by `matrix-appservice-bridge`.
- **Safe runtime artifacts:** the esbuild runtime bundle is written into an `mkdtemp` directory and removed again in `finally` (`HeadlessBackendRuntimeLoader.ts:146-156`).
- **Redaction allowlist** for tokens, DB URI, `joinUri`, `qrCode.*` is present (`main.ts:52-68`).
- **Infra hardening:** the container runs as non-root (`Dockerfile:146`, `USER node`, uid 1000); no secrets baked into the image; `validate_config.yml` enforces non-empty tokens/DB password; `config.yaml` is `0640`.

---

## Pass 2 — Correctness & Stability

### [COR-01] Sessions are never really stopped (`stop()` is a no-op) → "Duplicate connection" on reconnect/restart            Severity: High — ✅ resolved

- **File:** `apps/bridge/src/session/BridgeSessionManager.ts:248-250` (`UserBridgeSession.stop()` only sets `#status = "stopped"`); reuse of the same session at `:196-205` (`#getOrCreateSession`); reconnect path `:90-94`; `start()` early-return `:223-226`; trigger in `apps/bridge/src/main.ts:234-243`. The underlying client (`ThreemaBridgeClient`/`ThreemaDesktopAdapter`) has **no** `disconnect()` method.
- **Finding:** `stop()` only marks the session as stopped, but **neither** closes the Threema backend connection **nor** disposes the loaded identity. `reconnectSession()` calls `stopSession()` → `startSession()`; because the same `UserBridgeSession` instance remains in the `#sessions` map and is reused, `start()` calls `loadExistingIdentity()` again on the same client → a **second** backend connection is created while the first is still alive.
- **Impact:** Threema rejects the second connection (`code=4112 Duplicate connection`, DESK-487). The `onConnectionError` handler (`main.ts:234-243`) then triggers **another** reconnect after 5s, which again produces a duplicate connection → an **endless flap loop**. The same pattern occurs on restart: because shutdown does not disconnect cleanly (see COR-07), the Threema server still holds the old device connection, and `startStoredSessions()` runs into the same collision. This is the known issue noted in `PROJECTPLAN.md` — confirmed here with its causal chain.
- **Recommendation:** Introduce a real `disconnect()`/`dispose()` operation on `ThreemaBridgeClient` that closes the backend endpoint/connection and frees the WASM/endpoint resources; `UserBridgeSession.stop()` must **await** it and set the status only afterwards. On reconnect, either remove the session from `#sessions` and build a **fresh** client, or explicitly disconnect the client before reconnecting. Add backoff + a cap to reconnect to break the flap loop.
- **✅ Resolution:** Added `disconnect()` to `ThreemaBridgeClient`, threaded from the runtime (`HeadlessBackendRuntimeLoader` now exposes a `disconnect()` that calls `connectionManager.disconnectAndDisableAutoConnect()` — closes the CSP connection **and** disables auto-reconnect) → adapter → `UserBridgeSession.stop()` (now `async`, awaits the disconnect). `stopSession()`/`stopAllSessions()`/`unpairUser()` await it, and `stopSession()` **evicts** the session from `#sessions` so `reconnectSession()` (= stop→start) builds a **fresh** client/backend — no second connection against a live one. Covered by new tests in `bridge-session-manager.test.ts` (disconnect-on-stop + eviction, reconnect rebuilds, robust stop-all) and `threema-adapter.test.ts`.

### [COR-02] `unhandledRejection` listeners accumulate per identity load            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts:833-846`
- **Finding:** Every `loadExistingIdentity` call registers a new process-wide handler via `process.on('unhandledRejection', connectionErrorHandler)`. That handler removes itself **only** when the rejected reason is recognized as a connection error. On every reconnect/reload (see COR-01) another handler is added; non-matching rejections leave all old handlers installed.
- **Impact:** Listener leak with `MaxListenersExceededWarning`; on a single matching rejection **multiple** stale handlers fire → multiple reconnects triggered in parallel, amplifying the flap loop from COR-01.
- **Recommendation:** Register exactly **one** process-wide handler (e.g. in the loader constructor), or remove the previous handler before adding a new one and tie the handler's lifetime to the session (remove in `stop()`).
- **✅ Resolution:** The per-load `connectionErrorHandler` is now hoisted and **deregistered on `disconnect()`** (and still self-removes when it fires), so its lifetime is bounded to the live session and removed on stop — no accumulation across reconnects/reloads.

### [COR-03] `unhandledRejection` in the main process is swallowed (no exit), inconsistent with `uncaughtException`            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/main.ts:580-582` (fatal log only) versus `:576-578` (`uncaughtException` → `process.exit(1)`)
- **Finding:** An unhandled promise rejection is merely logged; the process keeps running in a potentially inconsistent state. `uncaughtException`, by contrast, terminates the process. Node has terminated on `unhandledRejection` by default since v15 — here that is deliberately suppressed.
- **Impact:** After an unhandled rejection (e.g. a failed DB write with half-finished state) the bridge keeps running half-broken instead of letting the orchestrator restart it — errors are masked. There is also a subtle interaction with the connection-error handler (COR-02), which also listens on `unhandledRejection`.
- **Recommendation:** Define the policy explicitly: either treat as fatal (log cleanly → `exit`, leave the restart to the orchestrator) or handle it in a typed, targeted way. Document or align the deviation from `uncaughtException`.
- **✅ Resolution:** Policy decided and documented in code: **non-fatal by design** for a multi-user bridge. The known Threema connection rejections are now handled and deregistered per session in the runtime; the global handler logs genuinely unexpected rejections at `error` level (down from `fatal`) and intentionally does **not** exit — killing the process would tear down every user's session for one stray rejection. The deviation from `uncaughtException` is now explained in a comment.

### [COR-04] First-contact race: concurrent messages create duplicate rooms / a dropped message            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/matrix/ThreemaIncomingTextRouter.ts:280-318` (`#ensureGhostAndPortal`) and `:320-348` (group variant); `createPortal` check-then-insert in `apps/bridge/src/storage/SqlPortalStore.ts:55-61`
- **Finding:** `#ensureGhostAndPortal` does `getPortalByConversation` → if empty, `#createDirectPortal`. If two messages of the same **new** conversation arrive concurrently, both see "no portal", both call `ensureDirectRoom` (→ **two** Matrix rooms) and then `createPortal`. The second `createPortal` throws `DuplicatePortalError`, which is **not** caught here (unlike the recovery path `#sendWithPortalRecovery:264-275`) → the exception propagates to `main.ts` and the message is dropped.
- **Impact:** Orphaned Matrix rooms (one without a portal record) and an error-logged, **undelivered** message. Threema delivers largely serially per connection, hence moderate risk — but backfill (async IIFE) and live dispatch run concurrently.
- **Recommendation:** Serialize per conversation (in-memory mutex keyed on `threemaConversationId`), **or** catch `DuplicatePortalError` in `#ensureGhostAndPortal` and reload the portal (as already done in the recovery path). Ideally reserve the DB portal record **before** creating the Matrix room to avoid orphaned rooms.
- **✅ Resolution:** Both recommended guards are in place. A per-conversation in-memory mutex (`#withConversationLock`, keyed `owner|login|conversationId`, self-cleaning tail-promise chain) serializes `#ensureGhostAndPortal` / `#ensureGroupGhostAndPortal`, so concurrent first-contact creates exactly one room and one portal. As belt-and-suspenders (and for multi-process safety), portal creation is wrapped in `DuplicatePortalError` recovery (`#createDirectPortalRecovering` / `#createGroupPortalRecovering`) that re-fetches the persisted portal instead of letting the exception drop the message.

### [COR-05] No dedup guard on the Matrix→Threema path (redelivery → duplicate send)            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/matrix/AppServiceTextMessageRouter.ts:89-111`; counterpart with dedup on Threema→Matrix: `apps/bridge/src/main.ts:487`
- **Finding:** `routeMatrixEvent` first sends to Threema and **then** calls `recordEvent`, but **never** checks whether `event.eventId` was already processed. There is no `hasEventForMatrixMessage` query (unlike the inbound path, which uses `hasEventForThreemaMessage`). Dedup against transaction retries rests solely on `matrix-appservice-bridge`.
- **Impact:** If a Matrix event is redelivered (transaction retry across a restart, or a library edge case), it is sent to Threema **again** (duplicate Threema message). Risk depends on the library's txn store.
- **Recommendation:** Before sending, check `events` for an existing `matrix_event_id` (e.g. a new `hasEventForMatrixMessage` method) and skip — or explicitly document and safeguard the assumption "the library deduplicates".
- **✅ Resolution:** `routeMatrixEvent` now does an **atomic claim-before-send**: it `recordEvent`s the `matrix_event_id` (insert-or-ignore, backed by the v2 `events_matrix_dedup_idx` unique index) *before* contacting Threema. If the row was not inserted (a prior delivery already owns it), it returns `{ deduplicated: true }` without sending. On a successful send the Threema message id is attached; on send failure the claim is released so a genuine retry can re-send. `MatrixAppServiceRuntime` maps the dedup outcome to a clean `ignored / duplicate-event` result (no error notice).

### [COR-06] The dedup window between backfill and live dispatch is not atomic            Severity: Low — ✅ resolved

- **File:** `apps/bridge/src/main.ts:474-547` (backfill as a `void` IIFE, runs in parallel with live `onIncomingMessage`); dedup check `:487`; no supporting unique index in `apps/bridge/src/storage/schema.ts:37-45`
- **Finding:** Backfill and live delivery run concurrently. Dedup is check-then-route-then-record (`hasEventForThreemaMessage` → route → `recordEvent`) and **not** atomic: a live message and its backfilled copy can both pass the check before either writes `recordEvent` → double delivery to Matrix. `recordEvent` also only happens after a successful send; on a send failure there is no marker → the next backfill resends (acceptable retry, but uncapped).
- **Impact:** Rare duplicate messages in Matrix at startup. Low.
- **Recommendation:** Enforce idempotency via a unique index on `events(owner_matrix_user_id, login_id, threema_message_id, direction)` and make `recordEvent` the dedup authority (insert-or-ignore) instead of relying on the read check.
- **✅ Resolution:** The v2 migration adds the partial unique index `events_threema_dedup_idx (owner, login, threema_message_id, direction)`, and `recordEvent` is now insert-or-ignore (`INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`) returning `{ inserted }` — so it is the final dedup authority, not the read check. Both the live and backfill inbound paths now also run the scoped `hasEventForThreemaMessage` pre-check (previously only backfill did), shrinking the race window; the unique index guarantees at most one event row even if two passes race the read. *Residual (acceptable, Low):* a fully atomic claim-before-send on the inbound path was deliberately not added (it would require reserve/finalize plumbing for a Low-severity, startup-only duplicate-delivery window); the index + dual pre-check is the chosen trade-off.

### [COR-07] Graceful shutdown closes neither the HTTP listener nor disconnects Threema cleanly            Severity: Low — ✅ mostly resolved

- **File:** `apps/bridge/src/main.ts:549-568` (shutdown tasks + signal handlers); `stopAllSessions` → `session.stop()` (no-op, see COR-01) in `apps/bridge/src/session/BridgeSessionManager.ts:118-125`
- **Finding:** The shutdown tasks are `stop-threema-sessions` (calls the no-op `stop()`) and `close-database`. The AppService HTTP listener is not closed, running backfill IIFEs are neither awaited nor cancelled, and the Threema connections are not actively disconnected — they only die with `process.exit(0)`.
- **Impact:** Because the device connection is not cleanly unregistered, the Threema server still holds it for a while → the next start collides with "Duplicate connection" until the server-side timeout (the direct cause of the chain in COR-01).
- **Recommendation:** Real `disconnect()` in shutdown (see COR-01); close the HTTP listener; track in-flight routing/backfill and settle them with a bounded timeout before `exit`.
- **✅ Resolution:** Shutdown now (in order) closes the Matrix HTTP listener (`bridge.close()`), then disconnects all Threema sessions via the real `stopAllSessions()` → `disconnect()` (so the device connection is unregistered server-side, removing the duplicate-connection-on-restart cause), then closes the database. *Remaining (minor):* in-flight backfill IIFEs are still not explicitly awaited/cancelled with a bounded timeout — left as a small follow-up.
- **Live-probe note (2026-06-04):** The shutdown teardown was verified end-to-end against a real paired identity — SIGTERM disconnects cleanly (`close-matrix-listener → stop-threema-sessions → close-database → exit 0`) and a fresh process then reconnects with **no "Duplicate connection"**. However, the same probe surfaced two new defects that block the *in-process* paths (**COR-08**, **COR-09** below): COR-01's `stop()`→`disconnect()` fix is correct and necessary, but in-process reconnect/re-pair does not yield a working session — only a fresh-process single load does.

### [COR-08] Pairing leaves its connection open; the post-pairing session start collides ("Duplicate connection")            Severity: High — ✅ resolved

- **File:** `apps/bridge/src/session/BridgeSessionManager.ts` `completePairing` → `session.start()` → `loadExistingIdentity`; pairing path `ThreemaDesktopAdapter.startPairing` / runtime `startPairing`
- **Finding (live, 2026-06-04):** After a successful `!threema pair`, the device-join flow leaves a live CSP connection open. `completePairing` then calls `session.start()` → a **fresh** `loadExistingIdentity` that creates a **second** backend/connection for the same identity → the Threema server rejects it with **code 4112 "Duplicate connection"** (reproduced: probe log line 207). The session ends up in the error/reconnect path and is unusable ("Cannot send: Threema identity not loaded") until the process is restarted.
- **Impact:** The primary onboarding flow is broken in-process: immediately after pairing, the user cannot send/receive until a full process restart. High.
- **Recommendation:** Tear down the pairing/join connection before `completePairing` loads the identity (or reuse the pairing backend instead of opening a second one). Pairing needs the same real `disconnect()` hook that `stop()` got in COR-01, applied at the pairing→start handoff.
- **→ Resolved by ARC-08 (WI-6, commit `bb55a90`; verified live 2026-06-04):** under process-per-login the pairing child and the session child are separate processes. `ChildWorkerClient.startPairing` forks a transient pair-mode child that streams QR/emoji, writes key storage, and **exits** (closing the pairing connection); `startPairing` resolves only after that exit, so `completePairing` → a fresh session child loads with no overlapping connection. **Live checkpoint 3:** `!threema pair` end-to-end produced three distinct PIDs (boot session → pairing worker → post-pair session), **zero `4112`**, send+receive working with no manual restart.

### [COR-09] libthreema WASM can only be initialized once per process → in-process re-load panics            Severity: High — ✅ resolved

- **File:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (`#importRuntime` bundles a *fresh* runtime per call; the runtime's `initializeWasmPackages` re-inits libthreema); vendor `packages/libthreema-wasm/.../logging.rs:227`
- **Finding (live, 2026-06-04):** Every `loadExistingIdentity`/`startPairing` re-imports a freshly esbuild-bundled runtime that re-initializes the libthreema WASM module. libthreema's global logging/panic-hook can only be set **once per process**, so the 2nd+ init in a process **PANICs** ("Cannot initialize logging multiple times" / "cannot modify the panic hook from a panicking thread" — probe lines 165, 221) and the integration is blocked (`ThreemaBackendIntegrationBlockedError`, line 225). This is why `reconnectSession` (stop→start→re-load after a connection error) and `completePairing`'s post-pair load do not produce a working session.
- **Impact:** In-process recovery is non-functional: the auto-reconnect-after-connection-error path (and any second load) panics and blocks. The bridge can only obtain a healthy session via a **fresh process with exactly one load**. High — it undermines COR-01's in-process `reconnectSession` remedy.
- **Recommendation:** Initialize the libthreema WASM **once per process** and reuse it across loads (don't re-bundle/re-import a fresh runtime per `loadExistingIdentity`), **or** make reconnect a process-level restart (supervised restart) rather than an in-process reload until the vendor WASM supports re-init/teardown. `vendor/` is out of scope to change, so the bridge side must either cache the initialized runtime or delegate reconnect to a process restart.
- **→ Resolved by ARC-08 (WI-5, commit `c87dc1f`; verified live 2026-06-04):** under process-per-login, reconnect = the parent restarts that login's child process (a fresh single load) via `ReconnectSupervisor` with exponential backoff, isolated from other users — no in-process reload, so the once-per-process WASM/endpoint limits are never hit. **Live checkpoint 2:** SIGKILL the worker child → parent re-forks a new child (different PID, parent untouched) → reconnects, send/receive resumes.

### Positives / strengths (Correctness & Stability)

- **Per-message error isolation:** both live dispatch (`main.ts:204-228`) and the backfill loop (`:485-540`) wrap each message in `try/catch` — a faulty message does not kill the whole session.
- **Stale-portal recovery:** `#sendWithPortalRecovery` (`ThreemaIncomingTextRouter.ts:250-278`) detects `M_FORBIDDEN` (ghost removed from room), deletes the portal, recreates the room, and correctly handles a concurrent `DuplicatePortalError` via re-fetch.
- **Backfill with dedup + ordering:** uses `hasEventForThreemaMessage` and sorts by `receivedAt` (`HeadlessBackendRuntimeLoader.ts:574`).
- **Echo protection at both layers:** outbound filter `direction === 1` in the runtime + bot/ghost sender filters in `MatrixAppServiceRuntime`.
- **Shutdown framework:** `GracefulShutdown` runs tasks in reverse order, captures per-task errors individually, and prevents adding tasks after start (`GracefulShutdown.ts`).
- **Signal coverage:** `SIGTERM`/`SIGINT`/`SIGABRT` are handled; `uncaughtException` leads to a clean exit.

---

## Pass 3 — Maintainability & Quality

**Test baseline (grounded):** `pnpm test:bridge` → **105 tests, 104 pass / 0 fail / 1 skipped**; `pnpm build:bridge` (equivalent to `tsc --noEmit`) clean. 25 test files under `apps/bridge/test/`.

### [QUA-01] No linter/formatter in the first-party workspace            Severity: Medium — ✅ resolved

- **File:** no `eslint.config.*` / `.eslintrc*` / `.prettierrc*` present in the first-party tree; `package.json` (root) and `apps/bridge/package.json:9-13` have **no** `lint`/`format` scripts; CI (`.forgejo/workflows/docker.yml`) only runs `build:bridge` + `test:bridge` (lines 72/75), no lint step
- **Finding:** There is no automated style/correctness check. Especially with the `void promise.catch(...)` patterns and process-wide `process.on(...)` lifecycles common in the code, a type-aware lint setup would catch real bugs.
- **Impact:** Classes of defects go undetected — e.g. `no-floating-promises`/`no-misused-promises` would have flagged the listener leak from **COR-02** and the dead export from **QUA-02**; `require-await`/`no-unused-vars` keep the code consistent. Style drift must be caught manually in review.
- **Recommendation:** Introduce ESLint (typescript-eslint, typed) + Prettier with a correctness-focused rule set (`no-floating-promises`, `no-misused-promises`, `require-await`, `no-unused-vars`, `consistent-type-imports`), add a `lint` script, and wire it as a CI step before `test`.
- **✅ Resolution:** Flat-config ESLint with `typescript-eslint` typed linting (`recommendedTypeChecked`, via a dedicated `apps/bridge/tsconfig.eslint.json` covering `src` + `test`) + `eslint-config-prettier`; rules `no-floating-promises`, `no-misused-promises`, `no-unused-vars`, `consistent-type-imports` are on as errors. Prettier (`.prettierrc.json`, docs ignored) with `lint`/`lint:fix`/`format`/`format:check` scripts, and CI now runs **Lint** + **Format check** before Build/Test. *Note:* `require-await` is deliberately **off** — its autofix strips `async` from Promise-returning store/executor methods that `throw` (e.g. `createPortal`, `createUserLogin`), which would turn rejections into synchronous throws and break the `Promise` contract; this footgun is documented in `eslint.config.js`.

### [QUA-02] Dead export `toMatrixTextMessageEvent` with divergent semantics            Severity: Low — ✅ resolved

- **File:** `apps/bridge/src/matrix/MatrixAppServiceRuntime.ts:335-349`
- **Finding:** The function is exported but referenced neither in `src/` nor in `test/` (only its own definition + compiled `dist/`). Worse, it **drops** the media fields (`url`/`filename`/`info`) and thereby diverges from the live path (`handleMatrixEvent:113-124`, which passes those fields through).
- **Impact:** Dead code; worse, a **trap**: if someone wired this "mapper" up in the future, media messages would be silently lost.
- **Recommendation:** Remove it — or, if intended as the canonical mapper, actually use it in `handleMatrixEvent` **and** add the media fields. (A linter, QUA-01, would report the unused export.)
- **✅ Resolution:** Removed (`toMatrixTextMessageEvent` is gone; no references remain in `src/` or `test/`). The live `handleMatrixEvent` path, which correctly passes media fields, is the single mapper.

### [QUA-03] Two parallel logging systems: `console.*` alongside Pino            Severity: Low — ✅ resolved

- **File:** `apps/bridge/src/threema/HeadlessBackendPrimitives.ts:70-74` and the inline runtime source in `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (`createLoggerFactory`, various `console.*`)
- **Finding:** The backend/runtime layer builds `console`-based loggers that bypass the central Pino instance (levels, `format: json`, the redaction allowlist from `main.ts:46-69`). Two logging paths coexist; in production (`format: json`) only Pino is structured cleanly.
- **Impact:** Inconsistent logs (unstructured `console` lines mix into the JSON stream), uneven level control. The security facet (redaction bypass) is captured as **SEC-05**.
- **Recommendation:** Route backend/runtime logging through an injected Pino child or a thin adapter, so levels, JSON format, and redaction apply uniformly.
- **✅ Resolution:** A Pino `logger` is threaded `main.ts → HeadlessThreemaBackendHost → HeadlessBackendRuntimeLoader`. `HeadlessLoggerFactory` now logs through a `threema-backend` child when a logger is injected (console fallback otherwise). The inline runtime routes its `createLoggerFactory` and the scattered `[headless]` `console.*` calls through a module-level `hlog()` helper that forwards to an injected `onLog` sink → a `threema-runtime` Pino child (console fallback when unset). The DGID-capturing `console.info` interception is preserved untouched. Verified: the modified runtime string still bundles + imports cleanly via esbuild.

### [QUA-04] tsconfig could be stricter            Severity: Low — ✅ mostly resolved

- **File:** `tsconfig.base.json`
- **Finding:** `strict: true` and `noUncheckedIndexedAccess: true` are enabled (good). However, `noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`, and `exactOptionalPropertyTypes` are missing. Given the many `#private` class hierarchies and optional-heavy interfaces, these would add safety.
- **Impact:** Low — missed compile-time checks (unused symbols, forgotten `override` markers, switch fallthrough).
- **Recommendation:** Enable at least `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals`/`noUnusedParameters`. `exactOptionalPropertyTypes` likely needs small adjustments (the code uses `?:` + `?? undefined` patterns throughout) — introduce it separately.
- **✅ Resolution:** `tsconfig.base.json` now enables `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters` (build stays clean). `exactOptionalPropertyTypes` is intentionally deferred as recommended (the `?:` + `?? undefined` patterns need a separate pass).

### [QUA-05] Very large modules / runtime code embedded as a string            Severity: Medium — 🟡 mostly resolved

- **File:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (1181 lines, of which a ~850-line JS template lives as a string in `createVirtualRuntimeSource:200-1052`); `apps/bridge/src/main.ts` (612 lines)
- **Finding:** The most fragile part — the headless runtime bundled into the upstream backend — exists as a **string literal**: no type checking, no lint, no unit test on its contents. `main.ts` mixes config wiring, live dispatch, backfill, and shutdown into one function.
- **Impact:** Poor testability/maintainability exactly where the upstream coupling is most brittle; refactors of the runtime string are unprotected.
- **Recommendation:** Extract the runtime source into a real `.ts/.mts` file and bundle it as an esbuild entrypoint (instead of an inline string) → type checking + lint + unit tests become possible; decompose `main.ts` into bootstrap/wiring modules. (Architecture deep-dive in Pass 4.)
- **🟡 Mostly resolved:** The large (~1030-line) main runtime template is no longer an embedded string — it lives in a real file, `apps/bridge/src/threema/runtime/headless-backend-runtime.runtime.ts`, edited as ordinary `.ts` (no backtick/`${}` escaping footguns). `HeadlessBackendRuntimeLoader` (now 457 lines, down from 1463) reads it as text and feeds it to esbuild via the virtual entry plugin; a build-time placeholder splices in the factory runtime source, and an integrity check asserts the inlined export/factory names still match the loader's canonical constants. The file is excluded from the bridge `tsc`/eslint/prettier (it imports the vendor `~/common/*` graph, which only resolves inside the esbuild bundle) and is copied verbatim into `dist/` by `scripts/copy-runtime-source.mjs` (wired into `build`); the loader resolves it relative to `import.meta.url` (src in dev, dist in prod). The refactor was proven behaviour-preserving: the bundled runtime `.mjs` is **byte-for-byte identical** (sha256) before vs after. **Remaining (follow-up):** (a) the smaller factory runtime (`createHeadlessDesktopFactoryVirtualSource`, ~130 lines) is still an embedded string; (b) full *type-checking* of the runtime file against the vendor types is still not wired (would need the vendor tsconfig `~/*` path graph) — so this is editor/lint-friendly real code, but not yet type-checked; (c) `main.ts` decomposition is untouched.

### Positives / strengths (Maintainability & Quality)

- **Thoughtful test suite:** native Node test runner via `tsx`, 25 test files, 104/105 green. Particularly strong: targeted **contract/inventory tests against upstream drift** (`headless-backend-contract-inventory`, `headless-backend-factory-inventory`, `upstream-desktop-dependency-setup`) — they catch breaks of the vendor interface early.
- **Strict compiler baseline:** `strict: true` + `noUncheckedIndexedAccess`; Zod validation of the config; consistent `#private` fields and named error classes (`MatrixEventOwnershipError`, `DuplicatePortalError`, …).
- **Testable extractions:** `createMatrixAppServiceBridgeOptions` is tested separately (`matrix-appservice-runtime.test.ts:653`); pure helper functions (`formatGhostDisplayName`, `normalizeMimeType`, `mediaMsgtype`) are well isolated.
- **Almost no debt markers in the code:** practically no real `TODO`/`FIXME`/`HACK` (the three matches are `XXXXXXXX` placeholder text) — the backlog is deliberately kept in `PROJECTPLAN.md`.
- **CI in place:** `build:bridge` + `test:bridge` on every push/PR; image build only on tags (`.forgejo/workflows/docker.yml`).

---

## Pass 4 — Architecture & Design

### [ARC-01] The `ThreemaBridgeClient` contract offers no teardown            Severity: High — ✅ resolved

- **File:** `apps/bridge/src/threema/ThreemaBridgeClient.ts:1-8` (interface without `disconnect`/`dispose`/`stop`); `LoadedThreemaIdentity:57-70` exposes only send/backfill, no close handle. The connection created in the runtime (`Backend.createFromKeyStorage` → `backendEndpoint`/`connectionManager` in `HeadlessBackendRuntimeLoader.ts:818-825`) is never surfaced in a disposable form.
- **Finding:** The central abstraction has no notion of "close the connection". As a result **no** layer above it (`ThreemaDesktopAdapter`, `UserBridgeSession`, `BridgeSessionManager`) *can* disconnect cleanly.
- **Impact:** Design root cause of the "Duplicate connection" defect (**COR-01/02/07**). The no-op `stop()` is only the symptom — the root is the missing teardown in the contract.
- **Recommendation:** Extend the interface with `disconnect()` (or `[Symbol.asyncDispose]`); thread a real teardown handle from the headless runtime through `LoadedThreemaIdentity` → `ThreemaDesktopAdapter` → `UserBridgeSession.stop()`. This is the enabling refactor for COR-01. (Documented as a known limitation in `PROJECTPLAN.md:165-170`.)
- **✅ Resolution:** `ThreemaBridgeClient` now declares `disconnect(): Promise<void>` and `LoadedThreemaIdentity` carries an optional `disconnect` handle. The teardown is threaded runtime → `LoadedThreemaIdentity` → `ThreemaDesktopAdapter.disconnect()` (also clears the loaded identity) → `UserBridgeSession.stop()`. See COR-01 for the full chain.

### [ARC-02] Upstream coupling via runtime esbuild bundling is structurally fragile            Severity: Medium — 🟡 partially resolved

- **File:** `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (alias bundling, inline runtime), `apps/bridge/src/threema/DesktopBackendBuildWiring.ts:77-85` (hand-maintained ~7 alias paths into `apps/desktop/src`), `:30-74` (hand-mirrored `import.meta.env`)
- **Finding:** The backend is bundled from the vendor tree at runtime; the ~850-line inline runtime reaches deep into upstream internals (`handle.model.contacts`, `viewModel.conversation`, `message.controller.sender`, numeric `ReceiverType` constants `0`/`2`, `direction === 1`, notification `tag` formats). Any upstream refactor can break this **silently**.
- **Impact:** High maintenance cost on vendor bumps; the deep reach into private model APIs is the structural core risk of the project.
- **Recommendation:** Keep/extend the existing drift tripwires (inventory/contract tests, build-time guards that throw on unresolved aliases/`import.meta.env` keys — `HeadlessBackendRuntimeLoader.ts:139-144`); pin the vendor submodule commit explicitly and gate bumps on a green inventory run; extract the inline runtime out of the string (see **QUA-05**) so this layer is type-checked.
- **🟡 Partially resolved:** The vendor is now an explicitly **pinned git submodule** (`vendor/threema-desktop` @ `4a2bf30`, v2.0-beta61, tracked branch `stable` in `.gitmodules`), so bumps are deliberate commits gated by the existing inventory/contract tests + the unresolved-alias/`import.meta.env` build guards. The main inline runtime is now extracted to a real file (see **QUA-05**), removing the string-literal fragility. **Remaining (by design / follow-up):** the deep reach into private vendor model APIs (numeric `ReceiverType` constants, `direction === 1`, notification `tag` formats, `viewModel.conversation`) is the structural core risk and still relies on the drift tripwires rather than upstream-supported types; full type-checking of the extracted runtime against vendor types is deferred (QUA-05 remaining item b).

### [ARC-03] Ghost Matrix IDs are shared per Threema identity (one ghost per contact)            Severity: Low — accepted design

- **File:** `apps/bridge/src/storage/remote-users.ts:63-64` (`createGhostMatrixUserId(threemaIdentity, homeserverDomain)` without owner); global profile set in `apps/bridge/src/matrix/MatrixAppServiceRuntime.ts:285-288` (`ensureGhostProfile` → `intent.setDisplayName`); name source `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts:538` (`senderName = receiver.view.displayName`)
- **Observation:** The ghost localpart contains **only** the Threema identity, not the owner. Two Matrix owners who both talk to the same Threema contact share **one** ghost Matrix account, and its display name is set globally on that account.
- **Assessment — deliberate design, not a defect:** A Threema contact is **one global identity** (the 8-char ID); the same external person leaves the same trace regardless of which of the server's users talks to them, so mapping that identity to a single shared ghost is the correct model. This matches **mautrix bridges** (e.g. mautrix-signal): their ghost table is keyed by `(bridge_id, remote_user_id)` — global per remote user, not per login — with display name/avatar set globally on that shared ghost. Content stays isolated regardless (separate portals, owner-scoped PKs), and Matrix room membership is **not** cross-visible (owner A cannot see owner B's DM rooms).
- **Only caveat:** because `intent.setDisplayName` writes the **shared** account, the display name is last-writer-wins. The name comes from Threema's `view.displayName`, which is normally the contact's own broadcast nickname (global, like Signal's profile name → no collision) but **can** be a locally assigned first/last name if an owner renamed the contact in their Threema app — only then do two owners overwrite each other's name. Cosmetic for a self-host/trusted server; relevant only under hostile multi-tenant operation.
- **Recommendation:** Keep the shared-ghost model. To remove even the cosmetic last-writer-wins, prefer the contact's broadcast nickname over a locally assigned name when setting the global display name (as mautrix-signal leans on the Signal profile name). Per-owner ghost localpart namespacing (weave in a hash of `ownerMatrixUserId`/`loginId`; the `remote_users` table is already owner-keyed) is reserved for true hostile multi-tenant isolation only. (Known limitation, `PROJECTPLAN.md:158-159`.)

### [ARC-04] Schema management only via `CREATE TABLE IF NOT EXISTS`, no migrations/versioning            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/storage/schema.ts:3-58` (purely `IF NOT EXISTS` DDL); `SqliteBridgeDatabase.migrate` (`SqliteBridgeDatabase.ts:24-28`), `PostgresBridgeDatabase.migrate` (`PostgresBridgeDatabase.ts:28-32`)
- **Finding:** `migrate()` only runs `CREATE TABLE/INDEX IF NOT EXISTS`. There is no `schema_version`, no `ALTER` path. A new column on an existing deployment DB is **not** applied (`IF NOT EXISTS` is a no-op on the existing table).
- **Impact:** Future schema evolution requires manual DB intervention or risks data loss — delicate for a persistent multi-user store.
- **Recommendation:** Introduce a versioned, forward-only migration runner (a `schema_version` in the existing `bridge_state` table, or a dedicated `migrations` table). `SqlExecutor` is the clean seam for it.
- **✅ Resolution:** Added `apps/bridge/src/storage/migrations.ts` — a versioned, forward-only `MigrationRunner` behind the `SqlExecutor` seam, used by both backends' `migrate()`. Applied versions are tracked in a dedicated `schema_migrations` table; migration #1 (`baseline-schema`) replays the existing DDL so pre-existing databases are adopted non-destructively and fresh ones converge to the same v1. Each step runs in its own transaction. Covered by 7 tests in `apps/bridge/test/migrations.test.ts`. Developer process: `AGENTS.md` → "Schema Migrations" / "How to add a migration"; design: `ARCHITECTURE.md` → "Schema migrations".

### [ARC-05] DB layer without connection pool, auto-reconnect, and transactions            Severity: Low — ✅ resolved

- **File:** `apps/bridge/src/storage/PostgresBridgeDatabase.ts` (now `pg.Pool`); `apps/bridge/src/storage/sql.ts` (`SqlExecutor.transaction?`)
- **Finding:** Postgres ran over **one** `pg.Client`: all queries serialized on it, and a dropped connection had **no** auto-reconnect → DB operations failed until process restart. There was no transaction API for atomic multi-step writes.
- **Impact:** Throughput ceiling + single point of failure on the PG connection; non-atomic multi-step writes. Low at the current self-host scale.
- **✅ Resolved:** `PostgresBridgeDatabase` now runs over a `pg.Pool`, so a dropped connection is discarded and the next query transparently runs on a fresh one (no restart). Idle-client pool errors are surfaced via the injected Pino logger instead of crashing the process. The per-connection `search_path` is set once for every connection (incl. reconnects) via the libpq `options` startup parameter rather than a one-shot `SET`. `SqlExecutor` gains an optional `transaction(fn)`: Postgres checks out a single pool client and runs `BEGIN`/the callback/`COMMIT`-or-`ROLLBACK` on that **pinned** connection (releasing it in `finally`); SQLite drives `BEGIN`/`COMMIT`/`ROLLBACK` on its one handle. Migrations were moved onto the same pinned-connection mechanism (previously they relied on the single-`Client` assumption — see the updated `migrations.ts` note). Verified against a live Postgres 16: connect/`CREATE SCHEMA`/`search_path`, pinned migrations, CRUD across a close→reopen reconnect, `ON CONFLICT` dedup, and `transaction(fn)` commit/rollback all pass. *Note:* the existing check-then-insert paths (`createPortal`, `recordEvent`) are already guarded by the COR-04 per-conversation mutex and the COR-05/06 partial-unique indexes, so `transaction(fn)` is provided as infrastructure for future multi-step writes rather than retrofitted onto them.
- *Side fix:* the `BRIDGE_DB_URI`-gated Postgres persistence test never passed a `dialect` to `SqlBridgeEventStore`, so it emitted SQLite `INSERT OR IGNORE` against PG and had evidently never actually been run against a real Postgres; the test now threads the dialect (production wiring in `main.ts` was already correct).

### [ARC-06] TLS cert pinning disabled in the headless build            Severity: Medium — ✅ resolved

- **File:** `apps/bridge/src/threema/DesktopBackendBuildWiring.ts:65` (`TLS_CERTIFICATE_PINS: []`); resolved in `apps/bridge/src/threema/tls-pinning.ts`
- **Finding:** The headless wiring blanks the pin list that upstream Threema Desktop ships. The CSP chat layer does keep its static `CHAT_SERVER_KEY` (`:105-110`/`:122-127`, E2E authentication independent of TLS), but directory/blob/safe/rendezvous traffic over HTTPS/WSS relied only on system-CA TLS.
- **Impact:** A TLS MITM (rogue CA) could observe/redirect non-CSP traffic (directory lookups, blob fetches); chat payloads remain end-to-end encrypted and server-authenticated. Net: weakened transport hardening vs. upstream, mostly metadata exposure. Cross-reference **SEC-09**.
- **Key constraint found:** upstream's `TLS_CERTIFICATE_PINS` is enforced **only in the Electron main process** (`electron-utils.ts` / `electron-main.ts` via `setCertificateVerifyProc`); nothing reads it outside `/electron/`. In the headless Node build there is no Electron, so merely *populating* the array would be inert. Real pinning therefore had to be re-implemented at the Node TLS layer.
- **✅ Resolved:** `installThreemaTlsPinning()` (new `tls-pinning.ts`) patches `tls.connect` to add an SPKI (HPKP-style) check on top of normal certificate validation, scoped to the Threema server domains via `selectThreemaPinSet`. Because all Threema traffic funnels through `tls.connect` (undici `WebSocket`/`fetch` for mediator/directory, `node:https` for the blob fallback), this one hook covers every connection the runtime makes; non-Threema hosts (Matrix, Postgres) fall through to default validation untouched. The pins are the public upstream sha256/base64 SPKIs (`*.threema.ch`, `*.test.threema.ch`, `*.sfu.threema.ch`, `*.threema.com`), matching any certificate in the presented chain (the pins are CA SPKIs, so leaf rotation is tolerated). Installed once at worker startup; an operator kill-switch (`threema.tls_pinning: false` → `BRIDGE_THREEMA_TLS_PINNING=off`) exists in case Threema rotates to an unpinned key. **Verified live:** real `ds-apip.threema.ch` and `ds-apip.test.threema.ch` chains match the pins; a foreign valid certificate (example.com) is rejected for a Threema host; pinned hosts still connect end-to-end and non-pinned hosts are unaffected. Pure logic covered by `test/tls-pinning.test.ts`.

### [ARC-07] Group rooms with incomplete membership            Severity: Low

- **File:** `apps/bridge/src/matrix/ThreemaIncomingTextRouter.ts:371-385` (`#createGroupPortal` creates the room, no membership reconciliation)
- **Finding:** Group portals contain only owner + bot + ghosts of already-seen senders; joins/leaves, name and avatar sync are missing.
- **Impact:** Group rooms look incomplete in Matrix until each member has spoken once. Cosmetic/functional gap.
- **Recommendation:** Reconcile membership from the group model on portal creation (invite the ghosts of all members). Noted in `PROJECTPLAN.md:161` as a known limitation and planned on the roadmap.

### [ARC-08] Vendor headless runtime is one-backend-per-process → single-process multi-session is unviable            Severity: High — ✅ resolved

- **File:** `apps/bridge/src/session/BridgeSessionManager.ts` (holds N in-process `UserBridgeSession`s); `apps/bridge/src/threema/HeadlessBackendRuntimeLoader.ts` (`#importRuntime`, the inline runtime's `initializeWasmPackages` + `createEndpointService`)
- **Finding (live probe, 2026-06-04):** The vendored Threema headless runtime can host **exactly one backend per OS process**. Two hard, process-global vendor singletons enforce this: (1) libthreema WASM global logging/panic-hook may be initialized only once per process (PANIC "Cannot initialize logging multiple times"); (2) `createEndpointService` asserts **"Expect endpoint service to be created once"** — proven by an in-process double-load test (load #1 succeeds; load #2 throws). Caching the runtime module removes the WASM panic but then trips the endpoint-once assertion. The current design runs a single process whose `BridgeSessionManager` is meant to hold many sessions.
- **Impact:** The single process cannot serve more than one Threema identity, and cannot reconnect or pair in-process — this is the shared root cause of **COR-08** (duplicate connection right after pairing) and **COR-09** (panic on the 2nd load). It directly blocks the stated multi-user goal. High.
- **Recommendation / decision:** Adopt a **process-per-login** architecture: a parent supervisor (Matrix Application Service gateway + DB + routing) forks **one child worker process per active login**, each running exactly one Threema backend, communicating over IPC via the existing `ThreemaBridgeClient` seam. Per-child restart gives isolated reconnect and clean pairing; multiple children give multi-user. The single-process COR-08/COR-09 patches (branch `fix/pairing-wasm-reconnect`) were **discarded** as band-aids superseded by this architecture.
- **→ Resolved (WI-4–WI-9; verified live 2026-06-04):** implemented as designed — `ChildWorkerClient` (parent IPC proxy), `worker.ts` (child, load + pair modes), `ipc-protocol.ts` (`RpcEndpoint`), `ReconnectSupervisor` (process-restart reconnect), bounded shutdown teardown, and a prebuilt runtime artifact shared by children. `BridgeSessionManager`/routers/stores were unchanged (the `ThreemaBridgeClient` seam absorbed it). Live checkpoints passed: cp1 load+send+receive (text+image), cp2 crash self-heals via re-fork, cp3 pairing with **zero 4112**, cp5 clean bounded SIGTERM teardown. Multi-user is structurally ready (verified by unit tests + per-login `profileDir`/child); the live two-identity cp4 awaits a second device. Documented in `ARCHITECTURE.md` (Process Model). COR-08 and COR-09 resolved as a consequence.

### Positives / strengths (Architecture & Design)

- **Clean ports-and-adapters seam:** the `ThreemaBridgeClient` interface + `ThreemaDesktopAdapter` + `HeadlessThreemaBackendHost` + `HeadlessBackendRuntimeLoader` are clearly layered and injected; real in-memory test doubles (`InMemoryUserLoginStore`, `InMemoryRemoteUserStore`) prove the seams hold.
- **Tidy DB-dialect abstraction:** a single `SqlExecutor`, dialect-neutral `?` placeholders with PG translation (`toPostgresSql`), shared DDL; the stores depend only on `SqlExecutor` — lightweight and testable.
- **Solid multi-tenant foundation at the content layer:** an owner-/login-scoped data model with composite PKs isolates conversations correctly.
- **Strong upstream-drift defense:** build-time guards (throw on unresolved alias/`import.meta.env` key) plus the inventory/contract test suite as a tripwire.
- **Correctly threaded configuration:** `threema.environment` flows, verified, from the config through `HeadlessThreemaBackendHost` into the build wiring (`main.ts:154` → `DesktopBackendBuildWiring`), including environment-specific server URLs/keys.

---

## Prioritized fix backlog

Recommended ordering (review-only — implementation is a separate step). Grouped by effort/impact, not strictly by severity.

### Tier 0 — Blocks real use (found by the 2026-06-04 live-pairing probe) — ✅ done (process-per-login, ARC-08 / WI-4–WI-6)

0a. **COR-08** ✅ — pairing now runs in a transient pair-mode child that exits before the session child loads, so there is no second connection in one process. Verified live (checkpoint 3: `!threema pair` → no 4112, send/receive works). Commit `bb55a90`.
0b. **COR-09** ✅ — reconnect is a supervised process restart (`ReconnectSupervisor`, fresh single load per child), never an in-process reload, so the once-per-process WASM limit is never hit. Verified live (checkpoint 2: child crash self-heals). Commit `c87dc1f`.

### Tier 1 — Before production / multi-tenant operation (quick wins, high impact) — ✅ done (`fix/tier1-hardening`)

1. ✅ **SEC-01** — `allowed_users` fail-closed (empty/missing list → deny all).
2. ✅ **SEC-03** — `registration.yaml` `0640` + Synapse group (`matrix_threema_bridge_registration_group`).
3. 🟢 **SEC-02** — empty key-storage password refused at start (fail-fast). Per-login secret **deliberately not pursued** (operator decision 2026-06-06; shared-password residual risk accepted for the single-operator / small-trusted-group model).
4. ✅ **SEC-08** — version removed from unauthenticated `/health`.

### Tier 2 — Lifecycle refactor (fixes the dominant stability defect) — ✅ done (`feat/lifecycle-teardown`)

5. ✅ **ARC-01 + COR-01** — `disconnect()` added to the `ThreemaBridgeClient` contract and threaded from the runtime (`connectionManager.disconnectAndDisableAutoConnect()`) down to async `UserBridgeSession.stop()`; reconnect evicts + rebuilds a fresh client.
6. ✅ **COR-07** — graceful shutdown closes the Matrix HTTP listener (`bridge.close()`), then disconnects sessions, then closes the DB. *(Minor follow-up: bound in-flight backfill.)*
7. ✅ **COR-02** — the runtime's `unhandledRejection` handler is hoisted and deregistered on `disconnect()` — bounded to the live session, no accumulation.
8. ✅ **COR-03** — policy decided: non-fatal, `error`-level log, documented in code (does not kill all sessions for one stray rejection).

   *→ Items 5–8 together end the "Duplicate connection" flap loop.*

### Tier 3 — Correctness hardening (dedup & races) — ✅ done (`feat/dedup-races`)

9. ~~**COR-04** — defuse the first-contact race: catch `DuplicatePortalError` in `#ensureGhostAndPortal` + re-fetch (or per-conversation mutex); reserve the portal before room creation.~~ ✅ per-conversation mutex + `DuplicatePortalError` recovery.
10. ~~**COR-05 / COR-06** — idempotency via a unique index on `events(owner, login, threema_message_id, direction)`; dedup on the Matrix→Threema path too (`matrix_event_id`).~~ ✅ v2 migration (two partial unique indexes), insert-or-ignore `recordEvent`, atomic claim-before-send on the outbound path. *Built on ARC-04 (migration runner).*
11. ~~**SEC-07** — scope dedup/listing queries by owner (`hasEventForThreemaMessage`, `listEvents`).~~ ✅ owner/login-scoped dedup + owner-filtered `listEvents`.

### Tier 4 — Tooling, schema & structure (mid-term)

12. ~~**QUA-01** — ESLint (typed) + Prettier + a `lint` CI step.~~ ✅ flat-config typed ESLint + Prettier + CI Lint/Format-check steps. *(QUA-02 + QUA-03/SEC-05 + QUA-04 landed in the same pass — see below.)*
13. ✅ **ARC-04** — versioned, forward-only migration runner on `SqlExecutor` (`storage/migrations.ts`, `schema_migrations` table, per-step transactions, 7 tests).
14. ✅ **ARC-05** — `pg.Pool` with transparent reconnect + per-connection `search_path` via libpq `options`; `SqlExecutor.transaction(fn)` on a pinned pool client (migrations moved onto the same pinned mechanism). Verified against live Postgres 16.
15. 🟡 **QUA-05 / ARC-02** — ✅ main runtime extracted to a real file (`threema/runtime/headless-backend-runtime.runtime.ts`; loader 1463→457 lines; bundled `.mjs` byte-identical before/after), ✅ vendor commit pinned (submodule @ `4a2bf30`, bumps gated by inventory/contract tests + build guards). *Remaining:* factory runtime still embedded, full vendor type-checking of the extracted file deferred, `main.ts` decomposition untouched.
16. ~~**QUA-02** — remove or correctly wire the dead export `toMatrixTextMessageEvent`.~~ ✅ removed.
17. ~~**QUA-03 / SEC-05** — route runtime `console.*` logging through a Pino child (uniform redaction/levels/JSON).~~ ✅ QUA-03 done (logging unified through Pino children); ✅ SEC-05 done — value-level masking of DGID/device IDs/blob-URL params in the host-side log sink (`maskRuntimeLogSecrets`), tested.

### Tier 5 — Known limitations / hardening notes (deliberate, as needed)

18. **ARC-03** — *accepted design* (shared ghost per Threema identity, consistent with mautrix-signal). Optional: prefer the contact's broadcast nickname over a locally assigned name to remove the cosmetic last-writer-wins; per-owner namespacing only for hostile multi-tenant.
19. **ARC-07** — sync group membership. *(Known limitation, roadmap.)*
20. ✅ **SEC-04** — namespace regexes anchored to the homeserver domain + end (`@…:<domain>$`, domain regex-escaped); threaded via `homeserverDomain` option + Ansible `regex_escape`, guarded by a foreign-domain test.
21. ✅ **ARC-06 / SEC-09** — real SPKI pinning re-implemented at the Node TLS layer (`tls-pinning.ts`, `tls.connect` hook scoped to Threema domains; upstream pins were Electron-only and inert headless). Kill-switch `threema.tls_pinning`. Verified live against `ds-apip.threema.ch`/`.test.threema.ch` incl. foreign-cert rejection; SEC-09 blob fallback pinned as a consequence.
22. ✅ **SEC-06** — profile-path resolver now charset-validates the login id (`^[A-Za-z0-9_-]+$`) and enforces post-resolve containment (`path.relative`), fail-closed + tested. *(QUA-04 stricter tsconfig flags ✅ done in the Tier-4 tooling pass; `exactOptionalPropertyTypes` still deferred.)*

### Cross-check against `PROJECTPLAN.md` (known issues)

- **`stop()` no-op / "Duplicate connection"** → captured as **COR-01** (+ design root **ARC-01**), with the full causal chain incl. **COR-02/COR-07**.
- **Ghost IDs not namespaced per owner** → **ARC-03**.
- **Group rooms with incomplete membership** → **ARC-07**.
- Status/observability gaps are addressed implicitly in **COR-03** (error-handling policy) and the logging findings **SEC-05/QUA-03**.
