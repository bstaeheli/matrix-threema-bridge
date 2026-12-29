import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { openDatabase } from "../src/bootstrap.js";
import type { BridgeConfig } from "../src/config.js";
import { databaseConnectionError, listenError } from "../src/startup/StartupError.js";

const bridgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(bridgeRoot, "..", "..");
const productionExample = path.join(workspaceRoot, "docker", "config.production.yaml.example");

/** Runs the real entry point in a new directory with a config based on the production example. */
async function withBridge(
  tokens: { readonly as_token: string; readonly hs_token: string },
  run: (context: {
    readonly dir: string;
    readonly configPath: string;
    readonly registrationPath: string;
    readonly start: (
      args?: readonly string[],
      env?: NodeJS.ProcessEnv
    ) => { readonly status: number | null; readonly output: string };
  }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-startup-"));
  const configPath = path.join(dir, "config.yaml");
  const registrationPath = path.join(dir, "registration.yaml");
  try {
    const example = await readFile(productionExample, "utf8");
    await writeFile(
      configPath,
      example
        .replace("as_token: GENERATE_ME", `as_token: ${tokens.as_token}`)
        .replace("hs_token: GENERATE_ME", `hs_token: ${tokens.hs_token}`)
        .replace("/data/config/registration.yaml", registrationPath)
    );
    await run({
      dir,
      configPath,
      registrationPath,
      start: (args = [], env = {}) => {
        // Without a key-storage password, a start that accepts the config ends before the database.
        const result = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
          cwd: bridgeRoot,
          env: { PATH: process.env.PATH, BRIDGE_CONFIG: configPath, ...env },
          encoding: "utf8"
        });
        return { status: result.status, output: result.stdout + result.stderr };
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const REAL_TOKENS = { as_token: "real-as-token-value", hs_token: "real-hs-token-value" };

async function modeOf(file: string): Promise<string> {
  return ((await stat(file)).mode & 0o777).toString(8);
}

for (const [field, tokens] of [
  ["as_token", { ...REAL_TOKENS, as_token: "GENERATE_ME" }],
  ["hs_token", { ...REAL_TOKENS, hs_token: "REPLACE_WITH_RANDOM_TOKEN" }]
] as const) {
  void test(`a placeholder in ${field} stops the start and the registration`, async () => {
    await withBridge(tokens, async ({ registrationPath, start }) => {
      for (const args of [[], ["--generate-registration"]]) {
        const { status, output } = start(args);
        assert.equal(status, 1);
        assert.match(output, new RegExp(`appservice\\.${field}`));
        assert.match(output, /openssl rand -hex 32/);
        for (const token of Object.values(tokens)) assert.ok(!output.includes(token), "token value in the log");
        await assert.rejects(stat(registrationPath), { code: "ENOENT" });
      }
    });
  });
}

void test("a new registration.yaml is readable only by its owner, whatever the umask", async () => {
  await withBridge(REAL_TOKENS, async ({ registrationPath, start }) => {
    const previousUmask = process.umask(0);
    try {
      const { status, output } = start(["--generate-registration"]);
      assert.equal(status, 0, output);
      for (const token of Object.values(REAL_TOKENS)) assert.ok(!output.includes(token), "token value in the log");
    } finally {
      process.umask(previousUmask);
    }
    assert.equal(await modeOf(registrationPath), "600");
    assert.match(await readFile(registrationPath, "utf8"), /real-as-token-value/);
  });
});

void test("an existing registration.yaml keeps its mode", async () => {
  await withBridge(REAL_TOKENS, async ({ registrationPath, start }) => {
    await writeFile(registrationPath, "old");
    await chmod(registrationPath, 0o640);
    assert.equal(start(["--generate-registration"]).status, 0);
    assert.equal(await modeOf(registrationPath), "640");
    assert.match(await readFile(registrationPath, "utf8"), /real-as-token-value/);

    // A normal start does not touch the file either.
    assert.match(start().output, /THREEMA_KEY_STORAGE_PASSWORD is not set/);
    assert.equal(await modeOf(registrationPath), "640");
  });
});

void test("a missing config file is reported with its path and the template that fits", async () => {
  await withBridge(REAL_TOKENS, async ({ dir, start }) => {
    const missing = path.join(dir, "missing.yaml");

    const fromSource = start([], { BRIDGE_CONFIG: missing });
    assert.equal(fromSource.status, 1);
    assert.match(fromSource.output, /config file not found/);
    assert.ok(fromSource.output.includes(missing));
    assert.match(fromSource.output, /dev\/config\/bridge\.dev\.yaml\.example/);

    const inImage = start([], { BRIDGE_CONFIG: missing, BRIDGE_PREBUILT_RUNTIME: "1" });
    assert.equal(inImage.status, 1);
    assert.ok(inImage.output.includes(missing));
    assert.match(inImage.output, /docker\/config\.production\.yaml\.example/);
    assert.doesNotMatch(inImage.output, /bridge\.dev\.yaml/);
  });
});

void test("another missing path is not reported as a missing config file", async () => {
  await withBridge(REAL_TOKENS, async ({ dir, configPath, registrationPath, start }) => {
    const elsewhere = path.join(dir, "missing-dir", "registration.yaml");
    await writeFile(configPath, (await readFile(configPath, "utf8")).replace(registrationPath, elsewhere));

    const { status, output } = start(["--generate-registration"]);
    assert.equal(status, 1);
    assert.doesNotMatch(output, /config file not found/i);
    assert.ok(output.includes(elsewhere));
  });
});

void test("a YAML error in the config names the position, but does not quote the file", async () => {
  await withBridge(REAL_TOKENS, async ({ configPath, start }) => {
    const valid = await readFile(configPath, "utf8");
    const line = valid.split("\n").findIndex((text) => text.includes("as_token:")) + 1;
    for (const broken of [`${REAL_TOKENS.as_token}: x`, `"${REAL_TOKENS.as_token}" x`, `*${REAL_TOKENS.as_token}`]) {
      await writeFile(configPath, valid.replace(`as_token: ${REAL_TOKENS.as_token}`, `as_token: ${broken}`));
      const { status, output } = start();
      assert.equal(status, 1);
      assert.match(output, /not valid YAML/);
      if (!broken.startsWith("*")) assert.match(output, new RegExp(`line ${line}\\b`));
      for (const token of Object.values(REAL_TOKENS)) assert.ok(!output.includes(token), "token value in the log");
    }

    await writeFile(configPath, valid.replace("as_token: ", "as_token: !unknown-tag "));
    assert.ok(!start().output.includes(REAL_TOKENS.as_token), "token value in a parser warning");
  });
});

void test("a config in which nobody may use the bridge gives a warning", async () => {
  await withBridge(REAL_TOKENS, async ({ configPath, start }) => {
    assert.doesNotMatch(start().output, /allowed_user/);
    const valid = await readFile(configPath, "utf8");
    await writeFile(configPath, valid.replace("allowed_users:", "allowed_user:"));
    const { output } = start();
    assert.match(output, /Unknown keys in the config, check the spelling: bridge\.allowed_user\. The bridge ignores/);
    assert.match(output, /bridge\.allowed_users is missing or empty in the config, so nobody may use the bridge/);
  });
});

void test("a database that cannot be used is reported in one line, without the URL", async () => {
  await withBridge(REAL_TOKENS, async ({ dir, configPath, start }) => {
    for (const [uri, reason] of [
      ["postgresql://user:se#cret@127.0.0.1:1/db", /it is not a valid URL/],
      ["postgresql://user:se%c3cret@127.0.0.1:1/db", /it is not a valid URL/],
      ["postgresql://user:secret@127.0.0.1:1/db", /connection refused \(ECONNREFUSED\)/],
      ["postgresql://user:x@se.cret.invalid:1/db", /host name not found/]
    ] as const) {
      const { status, output } = start([], { THREEMA_KEY_STORAGE_PASSWORD: "x", BRIDGE_DB_URI: uri });
      assert.equal(status, 1, output);
      const errors = output.split("\n").filter((line) => line.includes('"level":50'));
      assert.equal(errors.length, 1, output);
      assert.match(errors[0]!, reason);
      assert.match(errors[0]!, /Cannot connect to the database \(database\.uri\).*must be URL-encoded/);
      assert.doesNotMatch(output, /postgresql:|cret|\bat /);
    }

    await writeFile(configPath, (await readFile(configPath, "utf8")).replace("type: postgres", "type: sqlite"));
    const sqlite = start([], { THREEMA_KEY_STORAGE_PASSWORD: "x", BRIDGE_DB_URI: dir });
    assert.equal(sqlite.status, 1);
    assert.match(sqlite.output, /Cannot open the database file \(database\.uri\)/);
  });
});

void test("a database port on which something else accepts connections does not block the start for ever", async (t) => {
  const sockets: Socket[] = [];
  const silent = createServer((socket) => void sockets.push(socket.on("error", () => {})));
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    silent.close();
  });
  const uri = `postgresql://user:secret@127.0.0.1:${(silent.address() as AddressInfo).port}/db`;
  const config = { database: { type: "postgres", uri } } as BridgeConfig;
  await assert.rejects(openDatabase(config, pino({ level: "silent" }), 50), {
    name: "StartupError",
    message: /^Cannot connect to the database \(database\.uri\): no answer in time\./
  });
});

void test("other database answers and a port that is not free name the setting", async (t) => {
  const reason = (code: string, message = "secret-host") =>
    databaseConnectionError(Object.assign(new Error(message), { code })).message;
  assert.match(reason("28P01"), /the user name or the password is wrong/);
  assert.match(reason("3D000"), /this database does not exist/);
  assert.match(reason("ENOTFOUND"), /host name not found \(ENOTFOUND\)/);
  assert.match(reason("57P03"), /it is still starting or shutting down \(57P03\)/);
  assert.match(reason("55000"), /it refused the connection \(55000\)/);
  for (const code of ["57P03", "53300", "42501", "55000"]) assert.doesNotMatch(reason(code), /secret/);

  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => other.close());
  const { port } = other.address() as AddressInfo;
  const listenOn = async (hostname: string) =>
    await new Promise((resolve) => void createServer().once("error", resolve).listen(port, hostname));
  const inUse = listenError(await listenOn("127.0.0.1"), { hostname: "127.0.0.1", port });
  assert.match(inUse?.message ?? "", new RegExp(`^Port ${port} \\(appservice\\.port\\) is already in use`));
  const noHost = listenError(await listenOn("no-such-host.invalid"), { hostname: "no-such-host.invalid", port });
  assert.match(noHost?.message ?? "", /appservice\.hostname, appservice\.port\): (ENOTFOUND|EAI_AGAIN)/);
  assert.equal(listenError(new Error("something else"), { hostname: "x", port }), undefined);
});
