# G3 Linux Handoff: Headless Threema Identity Loading

This document is the detailed handoff for continuing the Matrix-Threema bridge implementation from a
fresh Copilot instance on Linux.

The current project focus is **Gate G3: load an existing Threema identity headlessly** by reusing the
official Threema Desktop backend. Do not start broad Matrix message bridging before G3 and then G4 are
proven.

## Hard Constraints

- Keep bridge code isolated under `apps/bridge`.
- Do not run Electron headlessly.
- Do not use Playwright, Puppeteer, screenshots, DOM control, or other UI automation.
- Do not reimplement Threema pairing, cryptography, transport, local storage, or synchronization.
- Keep all direct Threema Desktop internals behind bridge-owned adapter/loader boundaries.
- Multi-user isolation is mandatory: one Matrix user owns one Threema secondary-device session.
- Do not route one user's Matrix events through another user's Threema profile.
- Keep upstream Threema Desktop files unmodified unless a tiny export/build hook becomes unavoidable.
- Prefer running Threema Desktop dependencies from the vendored upstream dependency context instead of
  duplicating native/WASM packages in the bridge package.

## Current Gate Status

| Gate | Status | Notes |
|---|---|---|
| G1 | Pass | `apps/bridge` starts as a headless Node app without Electron. |
| G2 | Pass | `ThreemaDesktopAdapter.hasIdentity(profileDir)` checks current and deprecated Desktop key-storage files. |
| G3 | In progress | Backend worker/factory source transforms headlessly; real factory import is blocked by upstream runtime dependencies/toolchain. |
| G4+ | Not started | Do not start pairing/message work until G3 is proven. |

## Repository Shape

Important top-level files added or changed:

- `apps/bridge/` - new bridge TypeScript app.
- `vendor/threema-desktop/` - sparse checkout of `threema-ch/threema-desktop` branch `stable`.
- `.gitmodules` - tracks `vendor/threema-desktop`.
- `.devcontainer/bridge-dev/` - project-owned Linux devcontainer for bridge work.
- `dev/scripts/install-threema-upstream-deps.mjs` - controlled vendored Desktop dependency installer.
- `README.md`, `ARCHITECTURE.md`, `PROJECTPLAN.md` - project docs.

The sparse upstream checkout currently includes:

- `apps/desktop/src/common`
- `apps/desktop/src/worker/backend`
- `apps/desktop/src/cli`
- `apps/desktop/config`
- `apps/desktop/tools`
- `apps/desktop/package.json`
- `packages`
- `package.json`
- `pnpm-workspace.yaml`
- `pnpm-lock.yaml`
- `.npmrc`
- `.nvmrc`
- `tsconfig.base.json`

## Bridge Implementation Status

### App skeleton

`apps/bridge` contains:

- `src/main.ts` - CLI entrypoint and diagnostic flags.
- `src/config.ts` - YAML config loading/validation.
- `src/storage/*` - database-neutral user-login metadata model and in-memory test store.
- `src/threema/*` - Threema Desktop adapter, G3 host, runtime loaders, contract inventories, and
  headless primitives.
- `test/**/*.test.ts` - current unit/contract tests.

Root scripts:

```sh
npx --yes pnpm@9.15.4 install
npx --yes pnpm@9.15.4 run build:bridge
npx --yes pnpm@9.15.4 run test:bridge
npx --yes pnpm@9.15.4 run dev:bridge
npx --yes pnpm@9.15.4 run check:threema-upstream-deps
npx --yes pnpm@9.15.4 run install:threema-upstream-deps
```

Use `npx --yes pnpm@9.15.4 ...` because pnpm may not be globally installed.

### CLI diagnostics

Useful bridge CLI flags:

```sh
npx --yes pnpm@9.15.4 run dev:bridge -- --check-identity-for=@alice:localhost
npx --yes pnpm@9.15.4 run dev:bridge -- --check-threema-backend-host
npx --yes pnpm@9.15.4 run dev:bridge -- --check-threema-backend-host --check-identity-for=@alice:localhost
npx --yes pnpm@9.15.4 run dev:bridge -- --load-existing-identity-for=@alice:localhost
```

Expected right now:

- `--check-identity-for` works for file presence.
- `--check-threema-backend-host` exits non-zero while G3 is blocked, but emits structured diagnostics.
- `--load-existing-identity-for` still fails intentionally with a `ThreemaBackendIntegrationBlockedError`.

## Current G3 Technical Findings

### Upstream API exists

Relevant upstream files:

- `vendor/threema-desktop/apps/desktop/src/common/dom/backend/index.ts`
- `vendor/threema-desktop/apps/desktop/src/worker/backend/backend-worker.ts`
- `vendor/threema-desktop/apps/desktop/src/common/backend.ts`
- `vendor/threema-desktop/apps/desktop/src/worker/backend/electron/index.ts`
- `vendor/threema-desktop/apps/desktop/src/cli/services.ts`

Findings:

- `Backend.createFromKeyStorage()` exists.
- It is exposed through the Desktop backend worker.
- The Desktop CLI does not currently expose a complete standalone headless `loadExistingIdentity()`.
- A full headless load requires:
  - Desktop `~/...` alias resolution.
  - Desktop `import.meta.env` replacement.
  - `BackendInit` endpoints.
  - `ServicesForBackendController` frontend services.
  - Loading-state tracking.
  - Certificate-pin recovery handling.
  - `FactoriesForBackend` storage/compression/database factories.

### Build wiring is solved for transform

Bridge files:

- `apps/bridge/src/threema/DesktopBackendBuildWiring.ts`
- `apps/bridge/src/threema/DesktopBackendRuntimeLoader.ts`

Status:

- Desktop `~/...` aliases are modeled for esbuild probes.
- `import.meta.env` definitions are modeled, including nested keys such as
  `import.meta.env.LOG_PATH.BACKEND_WORKER`.
- Comment-stripping prevents esbuild define comments from being mistaken for unresolved env usage.
- `.js` and `.mjs` upstream import specifiers can resolve to TypeScript source fallbacks.
- Directory paths are not accepted as alias targets, preventing Windows `Incorrect function` read errors.
- Backend worker and Electron factory wiring entrypoints transform headlessly.

### Contract readiness is explicit

Bridge files:

- `apps/bridge/src/threema/HeadlessBackendContractInventory.ts`
- `apps/bridge/src/threema/HeadlessBackendServiceReadiness.ts`
- `apps/bridge/src/threema/HeadlessBackendEndpointPrimitives.ts`
- `apps/bridge/src/threema/HeadlessLoadingStateTracker.ts`
- `apps/bridge/src/threema/HeadlessLoggerFactory.ts`
- `apps/bridge/src/threema/HeadlessSystemInfo.ts`
- `apps/bridge/src/threema/HeadlessCertificatePinning.ts`

Status:

- Preflight reports covered/pending contract members.
- Safe headless primitives exist for:
  - loading-state tracking,
  - logging,
  - deterministic system info,
  - endpoint tokens,
  - explicit-failure proxies for UI-only frontend services,
  - certificate-pin recovery that fails loudly instead of silently accepting.
- Preflight currently reports most contract members covered, with G3 still blocked by factory/runtime
  importability and remaining backend service wiring.

### Factory adapter boundary exists

Bridge files:

- `apps/bridge/src/threema/HeadlessBackendFactoryInventory.ts`
- `apps/bridge/src/threema/HeadlessBackendFactoryAdapter.ts`
- `apps/bridge/src/threema/HeadlessBackendFactoryRuntimeLoader.ts`

Status:

- Upstream Desktop factory sources are located:
  - `common/node/compressor.ts`
  - `common/node/db/sqlite.ts`
  - `common/node/file-storage/system-file-storage.ts`
  - `common/node/file-storage/temp-system-file-storage.ts`
  - `common/node/key-storage/index.ts`
  - `common/node/key-storage/helpers.ts`
- `HeadlessBackendFactoryAdapter` creates a profile-scoped plan for all `FactoriesForBackend` members.
- It verifies generated factory paths stay inside the owning login profile directory.
- It rejects unsafe relative/escaping path segments.
- It keeps direct upstream internal usage behind bridge-owned boundaries.

### Executable factory module is transform-ready

`HeadlessBackendFactoryRuntimeLoader` builds a bridge-owned virtual module that imports upstream
factory classes without executing the Electron backend worker bootstrap.

Status against real `vendor/threema-desktop` source:

- `canTransformFactoryModule: true`
- `unresolvedAliasSpecifiers: []`
- `remainingImportMetaEnvKeys: []`
- `canImportFactoryModule: false`

The blocker is no longer alias/env transformation. It is missing upstream runtime dependencies.

Expected missing external dependencies include packages such as:

- `@badrap/valita`
- `@bufbuild/protobuf/wire`
- `@mattiasbuelens/web-streams-adapter`
- `@threema/libthreema-wasm`
- `argon2`
- `better-sqlcipher`
- `emojibase-data/meta/hexcodes.json`
- `fast-sha256`
- `long`
- `mediabunny`
- `protobufjs/minimal`
- `synchronous-promise`
- `ts-sql-query/*`
- `web-streams-polyfill/es2018`

The loader also reports structured dependency status:

- package name,
- resolved from bridge/upstream,
- upstream dependency section/range,
- pnpm catalog version,
- workspace package path,
- runtime kind (`javascript`, `node-native`, `wasm`),
- build-sensitive flag,
- notes.

Important decision: **do not add these dependencies blindly to `apps/bridge/package.json`**. The loader
now imports transformed probes from a temporary file below `vendor/threema-desktop`, so bare package
imports can resolve from upstream `node_modules` once installed.

## Linux Environment Path

Native Windows is fine for editing and quick bridge tests, but not for proving the upstream native/WASM
dependency path. Continue G3 in Linux.

Recommended options:

1. Use the project-owned bridge devcontainer.
2. Use a Linux VM with equivalent tooling.

Required tooling:

- Node.js `22.17.0` because upstream `.nvmrc` and engine-strict expect it.
- `npx` or pnpm runner support.
- `pnpm@10.23.0` for the upstream Threema Desktop install.
- Rust/Cargo.
- `wasm-bindgen`.
- `wasm-opt` from Binaryen.
- usual native build tools (`build-essential`, `python3`, `pkg-config`, OpenSSL dev libs, protobuf compiler).

Project-owned devcontainer:

- `.devcontainer/bridge-dev/Dockerfile`
- `.devcontainer/bridge-dev/docker-compose.yml`

The Dockerfile uses:

- `node:22.17.0-bookworm`
- Rust stable with `wasm32-unknown-unknown`
- `wasm-bindgen-cli`
- Binaryen (`wasm-opt`)
- build tools and protobuf compiler

The upstream maintainer `.devcontainer/` is intentionally not modified.

## Exact Continuation Steps on Linux

From a fresh Linux clone/session:

1. Ensure submodule/vendor content is present.

   ```sh
   git submodule update --init --recursive
   git -C vendor/threema-desktop sparse-checkout add .npmrc .nvmrc pnpm-lock.yaml
   ```

2. Install bridge workspace dependencies.

   ```sh
   npx --yes pnpm@9.15.4 install
   ```

3. Check upstream dependency prerequisites.

   ```sh
   npx --yes pnpm@9.15.4 run check:threema-upstream-deps
   ```

   This must pass before installing upstream dependencies. If it fails, fix the environment, not the
   bridge package manifest.

4. Install vendored Threema Desktop dependencies in the upstream context.

   ```sh
   npx --yes pnpm@9.15.4 run install:threema-upstream-deps
   ```

   The script will run the controlled command:

   ```sh
   npx --yes pnpm@10.23.0 install --dir vendor/threema-desktop --frozen-lockfile
   ```

5. Validate bridge code.

   ```sh
   npx --yes pnpm@9.15.4 run build:bridge
   npx --yes pnpm@9.15.4 run test:bridge
   ```

6. Re-run the G3 backend-host preflight.

   ```sh
   npx --yes pnpm@9.15.4 run dev:bridge -- --check-threema-backend-host --check-identity-for=@alice:localhost
   ```

7. Inspect `factoryExecutable` in the JSON log line.

   Desired next improvement:

   ```json
   {
     "canTransformFactoryModule": true,
     "canImportFactoryModule": true,
     "unresolvedAliasSpecifiers": [],
     "remainingImportMetaEnvKeys": [],
     "missingExternalDependencySpecifiers": []
   }
   ```

8. If `canImportFactoryModule` is still false:

   - read `factoryExecutable.diagnostics`,
   - inspect `factoryExecutable.externalDependencyStatuses`,
   - resolve missing upstream dependency/toolchain issues in `vendor/threema-desktop`,
   - do not copy Threema protocol/storage code into the bridge.

## Current Windows Host Status

The latest Windows-host validation passed:

- bridge dependency install via `npx --yes pnpm@9.15.4 install`,
- bridge TypeScript build,
- 41 bridge tests,
- backend-host preflight produces expected G3 blockers,
- `install-threema-upstream-deps.mjs --check` fails as expected on Windows because the host has
  Node.js `26.2.0` instead of upstream `22.17.0` and lacks Rust/Cargo.

The container itself was not built on this Windows host because the available Docker command did not
support the Compose plugin syntax (`docker compose -f ...`).

## Files Most Relevant for the Next Copilot Instance

Read these first:

1. `README.md`
2. `ARCHITECTURE.md`
3. `PROJECTPLAN.md`
4. `docs/G3-LINUX-HANDOFF.md`
5. `apps/bridge/src/threema/HeadlessThreemaBackendHost.ts`
6. `apps/bridge/src/threema/HeadlessBackendFactoryRuntimeLoader.ts`
7. `apps/bridge/src/threema/UpstreamDesktopDependencySetup.ts`
8. `apps/bridge/src/threema/HeadlessBackendFactoryAdapter.ts`
9. `apps/bridge/test/headless-backend-factory-runtime-loader.test.ts`
10. `apps/bridge/test/upstream-desktop-dependency-setup.test.ts`

Important upstream files:

1. `vendor/threema-desktop/apps/desktop/src/common/dom/backend/index.ts`
2. `vendor/threema-desktop/apps/desktop/src/worker/backend/backend-worker.ts`
3. `vendor/threema-desktop/apps/desktop/src/worker/backend/electron/index.ts`
4. `vendor/threema-desktop/apps/desktop/src/common/backend.ts`
5. `vendor/threema-desktop/apps/desktop/src/cli/services.ts`
6. `vendor/threema-desktop/apps/desktop/package.json`
7. `vendor/threema-desktop/package.json`
8. `vendor/threema-desktop/pnpm-workspace.yaml`
9. `vendor/threema-desktop/packages/libthreema-wasm/package.json`
10. `vendor/threema-desktop/packages/libthreema-wasm/scripts/build.mjs`

## Validation Baseline

Before this handoff, the following commands were run successfully on Windows:

```powershell
npx --yes pnpm@9.15.4 install
npx --yes pnpm@9.15.4 run build:bridge
npx --yes pnpm@9.15.4 run test:bridge
npx --yes pnpm@9.15.4 run dev:bridge -- --check-threema-backend-host --check-identity-for=@alice:localhost
```

Test count at handoff: **41 passing tests**.

The generated artifacts `node_modules`, `apps/bridge/node_modules`, and `apps/bridge/dist` were removed
after validation.

## Immediate Next Engineering Task

Continue in Linux and make this transition:

```text
factoryExecutable.canTransformFactoryModule: true
factoryExecutable.canImportFactoryModule: false
```

to:

```text
factoryExecutable.canTransformFactoryModule: true
factoryExecutable.canImportFactoryModule: true
```

Do that by installing/building the vendored Threema Desktop dependency context in Linux, not by
duplicating dependencies in `apps/bridge`.

Once the executable factory module imports, wire `HeadlessThreemaBackendHost.loadExistingIdentity()` to
the real `Backend.createFromKeyStorage()` path with the bridge-owned headless `BackendInit`,
`ServicesForBackendController`, loading state, certificate-pin handling, and factory adapter.

Only after G3 passes with an existing profile should the project move to G4 headless pairing.

## Do Not Do Next

- Do not implement Matrix message bridging yet.
- Do not implement media, groups, receipts, reactions, edits, deletions, typing, backfill, or E2EE.
- Do not run Electron or automate the Electron UI.
- Do not add `better-sqlcipher`, `argon2`, `@threema/libthreema-wasm`, or other upstream dependencies
  directly to `apps/bridge/package.json` unless a later investigation proves the upstream-context
  approach cannot work.
- Do not make broad upstream modifications.
- Do not swallow errors with broad `try/catch` fallbacks; keep blockers explicit and testable.
