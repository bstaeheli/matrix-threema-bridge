// Copies the headless runtime *source text* into dist/ after the TypeScript build.
//
// The runtime source (src/threema/runtime/*.runtime.ts) is excluded from the bridge TS program
// (it imports the vendor "~/common/*" graph and is bundled by esbuild, not compiled by tsc), so
// `tsc` never emits it. At runtime HeadlessBackendRuntimeLoader resolves it relative to its own
// module URL — which is dist/threema/HeadlessBackendRuntimeLoader.js in prod — so the file must
// exist under dist/threema/runtime/. This script mirrors it there verbatim.
import { cp, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bridgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(bridgeRoot, "src", "threema", "runtime");
const distDir = path.join(bridgeRoot, "dist", "threema", "runtime");

await mkdir(distDir, { recursive: true });
const entries = await readdir(srcDir);
let copied = 0;
for (const entry of entries) {
  if (!entry.endsWith(".runtime.ts")) continue;
  await cp(path.join(srcDir, entry), path.join(distDir, entry));
  copied += 1;
}
if (copied === 0) {
  throw new Error(`No *.runtime.ts files found in ${srcDir} to copy into dist.`);
}
console.log(`Copied ${copied} runtime source file(s) into ${path.relative(bridgeRoot, distDir)}/`);
