import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createDesktopBackendBuildWiring } from "../src/threema/DesktopBackendBuildWiring.js";
import type { BackfillMessageMedia } from "../src/threema/ThreemaBridgeClient.js";
import { jpegBytes } from "./_image-fixtures.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const vendorRoot = path.join(repoRoot, "vendor", "threema-desktop");
const desktopRoot = path.join(vendorRoot, "apps", "desktop");

type SendMedia = (target: string, media: BackfillMessageMedia) => Promise<{ messageId: string }>;
type UpstreamFile = Record<string, unknown>;

/**
 * The runtime is source text bundled against the vendor graph, and its send functions are closures
 * inside loadExistingIdentity. Cut out just the media send functions and give them a fake handle.
 */
function loadSendFunctions(
  onFile: (file: UpstreamFile) => Promise<void> | void
): Record<"direct" | "group", SendMedia> {
  const source = readFileSync(
    new URL("../src/threema/runtime/headless-backend-runtime.runtime.ts", import.meta.url),
    "utf8"
  );
  const start = source.indexOf("function toUpstreamFile(");
  const end = source.indexOf("// Resolve a conversation store from a bridge conversation tag");
  assert.ok(start !== -1 && end > start, "media send functions not found in the runtime source");

  const messages: unknown[] = [];
  const conversation = { get: () => ({ controller: { getAllMessages: () => ({ get: () => messages }) } }) };
  const viewModelController = {
    sendMessage: async ({ files }: { files: UpstreamFile[] }) => {
      for (const file of files) await onFile(file);
      const id = BigInt(messages.length + 1);
      messages.push({ get: () => ({ view: { id, direction: 1, createdAt: new Date() } }) });
    }
  };
  const handle = {
    model: {
      contacts: { getByIdentity: () => ({ type: 0, ctx: 1n }) },
      groups: { getByGroupIdAndCreator: () => ({ ctx: 2n }) },
      conversations: { getForReceiver: () => conversation }
    },
    viewModel: { conversation: () => ({ viewModelController }) }
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(
    "capturedHandle",
    "hexLeToU64",
    `${source.slice(start, end)}; return { direct: sendMediaMessage, group: sendGroupMediaMessage };`
  )(handle, () => 1n) as Record<"direct" | "group", SendMedia>;
}

const targets = { direct: "TESTID01", group: "group-TESTID01-0100000000000000" } as const;
const thumbnailBytes = jpegBytes(512, 341);
const image: BackfillMessageMedia = {
  type: "image",
  mimeType: "image/jpeg",
  fileName: "photo.jpg",
  bytes: jpegBytes(2400, 1600),
  thumbnail: { mimeType: "image/jpeg", bytes: thumbnailBytes },
  dimensions: { width: 2400, height: 1600 }
};

for (const kind of ["direct", "group"] as const) {
  void test(`${kind} media send hands thumbnail and dimensions to the upstream controller`, async () => {
    const files: UpstreamFile[] = [];
    const send = loadSendFunctions((file) => void files.push(file))[kind];

    await send(targets[kind], image);
    await send(targets[kind], { type: "file", mimeType: "application/pdf", bytes: Buffer.from("pdf") });

    assert.equal(files[0]?.["thumbnailBytes"], thumbnailBytes);
    assert.equal(files[0]?.["thumbnailMediaType"], "image/jpeg");
    assert.deepEqual(files[0]?.["dimensions"], { width: 2400, height: 1600 });
    assert.equal(files[0]?.["sendAsFile"], false);
    assert.equal(files[1]?.["thumbnailBytes"], undefined);
    assert.equal(files[1]?.["dimensions"], undefined);
  });
}

void test(
  "the upstream file message JSON contains the thumbnail and the dimensions for 1:1 and group sends",
  { skip: existsSync(path.join(vendorRoot, "node_modules")) ? false : "vendor dependencies not installed" },
  async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "threema-media-json-"));
    try {
      const upstream = await bundleUpstream(path.join(outDir, "upstream.mjs"));
      const stored: Uint8Array[] = [];
      const services = {
        crypto: { randomBytes: (buffer: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(buffer) },
        file: { store: (bytes: Uint8Array) => Promise.resolve(stored.push(bytes)) }
      };
      for (const kind of ["direct", "group"] as const) {
        stored.length = 0;
        let json: Record<string, unknown> = {};
        const send = loadSendFunctions(async (file) => {
          const [fragment] =
            await upstream.ConversationViewModelController.prototype._prepareFileBasedMessageInitFragments.call(
              { _services: services },
              [file]
            );
          assert.ok(fragment !== undefined);
          // The upload task assigns blob ids later: one per stored blob.
          json = upstream.getFileJsonData({
            type: fragment.type,
            view: {
              ...fragment,
              blobId: new Uint8Array(16),
              ...(fragment.thumbnailFileData !== undefined && { thumbnailBlobId: new Uint8Array(16).fill(1) })
            }
          });
        })[kind];
        await send(targets[kind], image);

        assert.ok(stored.some((bytes) => Buffer.compare(bytes, thumbnailBytes) === 0));
        assert.equal(json["t"], "01".repeat(16));
        assert.equal(json["p"], "image/jpeg");
        assert.equal(json["m"], "image/jpeg");
        assert.deepEqual(json["x"], { a: false, h: 1600, w: 2400 });
      }
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }
);

interface Fragment {
  readonly type: string;
  readonly thumbnailFileData?: unknown;
}

interface UpstreamModule {
  readonly ConversationViewModelController: {
    readonly prototype: {
      _prepareFileBasedMessageInitFragments(this: unknown, files: UpstreamFile[]): Promise<Fragment[]>;
    };
  };
  getFileJsonData(message: { readonly type: string; readonly view: unknown }): Record<string, unknown>;
}

async function bundleUpstream(outfile: string): Promise<UpstreamModule> {
  const resolveTs = (base: string) =>
    [`${base}.ts`, path.join(base, "index.ts")].find((candidate) => existsSync(candidate));
  await build({
    stdin: {
      contents: `
        export { ConversationViewModelController } from "~/common/viewmodel/conversation/main/controller";
        export { getFileJsonData } from "~/common/network/protocol/task/csp/common";
      `,
      resolveDir: desktopRoot
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
    define: { ...createDesktopBackendBuildWiring(vendorRoot, { environment: "sandbox" }).define },
    loader: { ".wasm": "empty", ".svg": "empty", ".node": "empty" },
    banner: {
      js: `import { createRequire as __createRequire } from "node:module"; const require = __createRequire(${JSON.stringify(path.join(desktopRoot, "package.json"))});`
    },
    plugins: [
      {
        name: "upstream-aliases",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^~\// }, (args) => {
            const resolved = resolveTs(path.join(desktopRoot, "src", args.path.slice(2)));
            return resolved === undefined ? undefined : { path: resolved };
          });
          // Not used on this path, and its WASM build output is absent in CI.
          pluginBuild.onResolve({ filter: /^@threema\/libthreema-wasm/ }, () => ({ path: "stub", namespace: "stub" }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = {};" }));
          pluginBuild.onResolve({ filter: /^@threema\// }, (args) => {
            const [, name = "", ...rest] = args.path.split("/");
            const resolved = resolveTs(path.join(vendorRoot, "packages", name, "src", ...rest).replace(/\.js$/, ""));
            return resolved === undefined ? undefined : { path: resolved };
          });
        }
      }
    ]
  });
  return (await import(pathToFileURL(outfile).href)) as UpstreamModule;
}
