import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const bridgeScript = fileURLToPath(new URL("./_bridge-with-worker.ts", import.meta.url));

/** Stands in for the Threema runtime in the worker. The interval keeps the process running, like an open connection. */
const fakeRuntime = `
import { appendFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
const step = (name) => appendFileSync(process.env.FAKE_STEPS, name + " " + process.pid + "\\n");
setInterval(() => {}, 1000);
export async function loadExistingIdentityWithHeadlessBackend() {
  step("loading");
  if (process.env.FAKE_LOAD === "hang") await new Promise(() => {});
  step("loaded");
  return { disconnect: async () => {
    step("disconnecting");
    await delay(Number(process.env.FAKE_DISCONNECT_MS ?? 0));
    step("disconnected");
  } };
}
export async function startPairingWithHeadlessBackend({ profileDir }) {
  writeFileSync(profileDir + "/new", "");
  step("pairing");
  if (process.env.FAKE_PAIRING === "hang") await new Promise(() => {});
}
`;

async function startBridge(t: TestContext, action: "load" | "pair" | "exit-at-once", env: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "orphaned-worker-"));
  const profileDir = path.join(dir, "profile");
  const stepsFile = path.join(dir, "steps");
  await mkdir(path.join(profileDir, "data"), { recursive: true });
  await writeFile(path.join(profileDir, "data", "keystorage.bin"), "old");
  await writeFile(path.join(dir, "runtime.mjs"), fakeRuntime);
  await writeFile(stepsFile, "");

  const running = new Set<ChildProcess>();
  let output = "";
  const run = (runAction: string, runEnv: NodeJS.ProcessEnv) => {
    const bridge = spawn(process.execPath, [...process.execArgv, bridgeScript, runAction, profileDir], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        BRIDGE_PREBUILT_RUNTIME: "1",
        BRIDGE_RUNTIME_ARTIFACT: path.join(dir, "runtime.mjs"),
        BRIDGE_LOG_LEVEL: "info",
        FAKE_STEPS: stepsFile,
        ...runEnv
      }
    });
    running.add(bridge);
    bridge.on("close", () => running.delete(bridge));
    bridge.stdout.on("data", (chunk) => (output += chunk));
    bridge.stderr.on("data", (chunk) => (output += chunk));
    return bridge;
  };
  const steps = async () => (await readFile(stepsFile, "utf8")).split("\n").filter(Boolean);

  t.after(async () => {
    // Only after a failure. Otherwise all have ended, and their process ids can belong to other programs.
    if (running.size > 0) {
      for (const bridge of running) bridge.kill("SIGKILL");
      for (const pid of new Set((await steps()).map((line) => Number(line.split(" ")[1])))) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  const bridge = run(action, env);
  return {
    bridge,
    profileDir,
    run,
    output: () => output,
    steps: async () => (await steps()).map((line) => line.split(" ")[0]),
    reached: async (step: string) => {
      while (!(await steps()).some((line) => line.startsWith(`${step} `))) {
        assert.equal(bridge.exitCode, null, output);
        await delay(20);
      }
    }
  };
}

/** The worker inherits the output of the bridge, so "close" comes only when both have ended. */
async function bothEnd(bridge: ChildProcess): Promise<void> {
  await once(bridge, "close", { signal: AbortSignal.timeout(15_000) });
}

const lostBridge = /Lost the connection to the bridge/;

void describe("worker without its bridge process", { concurrency: 4, timeout: 60_000 }, () => {
  for (const [name, signal] of [
    ["is killed", "SIGKILL"],
    ["ends itself after an unexpected error", "SIGHUP"]
  ] as const) {
    void test(`an idle worker ends if the bridge ${name}`, async (t) => {
      const { bridge, reached, output } = await startBridge(t, "load");
      await reached("loaded");
      bridge.kill(signal);
      await bothEnd(bridge);
      assert.match(output(), lostBridge);
      assert.doesNotMatch(output(), /Channel closed|Uncaught/);
    });
  }

  void test("a worker that is still loading ends if the bridge is killed", async (t) => {
    const { bridge, reached, output } = await startBridge(t, "load", { FAKE_LOAD: "hang" });
    await reached("loading");
    bridge.kill("SIGKILL");
    await bothEnd(bridge);
    assert.match(output(), lostBridge);
  });

  void test("a worker ends if the bridge is gone before the worker has started", async (t) => {
    // The preloaded module gives the worker time to notice the end before it can listen for it.
    const slowStart = "data:text/javascript,await(new(Promise)(r=>setTimeout(r,500)))";
    const { bridge, output, steps } = await startBridge(t, "exit-at-once", { NODE_OPTIONS: `--import=${slowStart}` });
    await bothEnd(bridge);
    assert.match(output(), lostBridge);
    assert.deepEqual(await steps(), []);
  });

  void test("a pairing worker ends if the bridge is killed, and the next pairing works", async (t) => {
    const { bridge, reached, output, profileDir, run } = await startBridge(t, "pair", { FAKE_PAIRING: "hang" });
    await reached("pairing");
    bridge.kill("SIGKILL");
    await bothEnd(bridge);
    assert.match(output(), lostBridge);
    assert.equal(await readFile(path.join(profileDir, "data", "keystorage.bin"), "utf8"), "old");

    const next = run("pair", {});
    await bothEnd(next);
    assert.equal(next.exitCode, 0, output());
    assert.equal(await readFile(path.join(profileDir, "new"), "utf8"), "");
  });

  void test("a normal stop lets the worker disconnect first", async (t) => {
    const { bridge, reached, output, steps } = await startBridge(t, "load", { FAKE_DISCONNECT_MS: "300" });
    await reached("loaded");
    bridge.kill("SIGTERM");
    await bothEnd(bridge);
    assert.equal(bridge.exitCode, 0);
    assert.deepEqual(await steps(), ["loading", "loaded", "disconnecting", "disconnected"]);
    assert.doesNotMatch(output(), lostBridge);
  });

  for (const [name, ms, last] of [
    ["finishes a shutdown that has begun", 500, "disconnected"],
    ["does not wait forever for a shutdown that hangs", 60_000, "disconnecting"]
  ] as const) {
    void test(`a worker ${name} if the bridge is killed meanwhile`, async (t) => {
      const { bridge, reached, output, steps } = await startBridge(t, "load", { FAKE_DISCONNECT_MS: String(ms) });
      await reached("loaded");
      bridge.kill("SIGTERM");
      await reached("disconnecting");
      bridge.kill("SIGKILL");
      await bothEnd(bridge);
      assert.equal((await steps()).at(-1), last);
      assert.doesNotMatch(output(), /Lost the connection|Channel closed|Uncaught/);
    });
  }
});
