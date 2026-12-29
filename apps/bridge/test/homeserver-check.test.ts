import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { whenHomeserverReachable } from "../src/startup/homeserverCheck.js";

async function listen(t: TestContext, answer: RequestListener, port = 0): Promise<string> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** An address on which nothing listens. */
async function closedAddress(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `127.0.0.1:${port}`;
}

async function check(address: string, options: { inContainer?: boolean; retryMs?: number } = {}) {
  const log: { level: string; args: unknown[] }[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      void log.push({ level, args });
  let runs = 0;
  await whenHomeserverReachable({
    address,
    inContainer: options.inContainer ?? false,
    logger: { error: record("error"), info: record("info") },
    run: () => Promise.resolve(void runs++),
    timeoutMs: 200,
    retryMs: options.retryMs ?? 60_000
  });
  return { log, runs: () => runs, message: () => String(log[0]?.args.at(-1)) };
}

void test("a homeserver that answers, even with an error, is reachable", async (t) => {
  const refusal = JSON.stringify({ errcode: "M_NOT_FOUND" });
  for (const [status, body] of [
    [200, ""],
    [404, refusal],
    [500, refusal]
  ] as const) {
    const { log, runs } = await check(`http://${await listen(t, (_req, res) => res.writeHead(status).end(body))}`);
    assert.deepEqual(log, []);
    assert.equal(runs(), 1);
  }
});

void test("a proxy without its homeserver is not reachable, and checked again", async (t) => {
  for (const [status, body] of [
    [404, "404 page not found\n"], // Traefik without a route
    [403, "{}"],
    [502, "<html>Bad Gateway</html>"]
  ] as const) {
    let isAway = true;
    const address = await listen(t, (_req, res) =>
      isAway ? res.writeHead(status).end(body) : res.end('{"versions":["v1.11"]}')
    );
    const { log, runs, message } = await check(`http://${address}`, { retryMs: 10 });
    assert.ok(message().includes(`: HTTP ${status}, probably from a proxy in front of it. The bridge keeps trying.`));
    await delay(50);
    assert.equal(runs(), 0, "still away");
    isAway = false;
    while (runs() === 0) await delay(5);
    await delay(50);
    assert.equal(runs(), 1);
    assert.deepEqual(
      log.map(({ level }) => level),
      ["error", "info"]
    );
  }
});

void test("an unreachable homeserver is reported once, with its address and the reason", async (t) => {
  const closed = await closedAddress();
  const silent = await listen(t, () => {});
  const plain = await listen(t, (_req, res) => res.end());
  for (const [address, reason] of [
    [`http://${closed}`, /connection refused \(ECONNREFUSED\)/],
    ["http://no-such-host.invalid:8008", /host name not found \((ENOTFOUND|EAI_AGAIN)\)/],
    [`http://${silent}`, /no answer in time/],
    [`https://${plain}`, /TLS error \(ERR_SSL_/]
  ] as const) {
    const { log, runs, message } = await check(address);
    assert.equal(log.length, 1);
    assert.equal(log[0]!.level, "error");
    assert.ok(message().startsWith(`Cannot connect to the homeserver at ${address}: `), message());
    assert.match(message(), reason);
    assert.doesNotMatch(JSON.stringify(log), /container|stack|\n/);
    assert.equal(runs(), 0);
  }
});

void test("in a container, a loopback address is explained", async () => {
  const closed = await closedAddress();
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const { message } = await check(`http://${closed.replace("127.0.0.1", host)}`, { inContainer: true });
    assert.ok(message().includes(`${host} normally is the container itself`), message());
    assert.match(message(), /docs\/DEPLOYMENT\.md, "Step 3: Networking"/);
  }
  const other = await check("http://no-such-host.invalid:8008", { inContainer: true });
  assert.doesNotMatch(other.message(), /container itself/);
});

void test("credentials in the address do not reach the log", async () => {
  const { log } = await check(`http://user:secret@${await closedAddress()}`);
  assert.equal(log.length, 1);
  assert.doesNotMatch(JSON.stringify(log), /user|secret/);
});

void test("the work is done once the homeserver is up", async (t) => {
  const address = await closedAddress();
  const { log, runs } = await check(`http://${address}`, { retryMs: 10 });
  await delay(50);
  assert.equal(runs(), 0);
  assert.equal(log.length, 1);

  await listen(t, (_req, res) => res.end(), Number(address.split(":")[1]));
  while (runs() === 0) await delay(5);
  await delay(50);
  assert.equal(runs(), 1);
  assert.deepEqual(log.slice(1), [{ level: "info", args: ["The homeserver is reachable now"] }]);
});
