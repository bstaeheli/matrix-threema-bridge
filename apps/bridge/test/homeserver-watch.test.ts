import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import { askHomeserver, HomeserverWatch, type HomeserverAnswer } from "../src/matrix/HomeserverWatch.js";

function watch(answers: HomeserverAnswer[], askMs = 0) {
  const state = { asked: 0, returns: 0, lines: [] as string[] };
  const homeserver = new HomeserverWatch({
    ask: async () => {
      state.asked++;
      await delay(askMs);
      return answers.length > 1 ? answers.shift()! : answers[0]!;
    },
    logger: pino({ level: "info" }, { write: (line: string) => void state.lines.push(line) }),
    intervalMs: 5
  });
  homeserver.onReturn(() => void state.returns++);
  return { homeserver, state };
}

void test("a homeserver that answers is not asked again", async () => {
  for (const answer of ["ok", "refused"] as const) {
    const { homeserver, state } = watch([answer]);
    assert.equal(await homeserver.isUp(), answer === "ok");
    await delay(30);
    assert.deepEqual([homeserver.isAway, state.asked, state.returns, state.lines], [false, 1, 0, []]);
  }
});

void test("a homeserver that is away is asked by one request at a time until it answers, whoever wants to know", async () => {
  const { homeserver, state } = watch(["none", "none", "none", "none", "ok"], 5);
  const answers = await Promise.all(Array.from({ length: 20 }, () => homeserver.isUp()));
  assert.ok(answers.every((isUp) => !isUp));
  assert.equal(state.asked, 1);
  assert.equal(homeserver.isAway, true);
  assert.equal(await homeserver.isUp(), false);
  assert.equal(state.asked, 1, "no request of its own while it is asked regularly");
  while (homeserver.isAway) await delay(2);
  await delay(30);
  assert.deepEqual([state.asked, state.returns], [5, 1]);
  assert.equal(state.lines.length, 2, "one line when it goes, one when it returns");
});

void test("a refusal is an answer too, and the next outage is noticed as well", async () => {
  const { homeserver, state } = watch(["none", "refused", "none", "ok"]);
  for (const returns of [1, 2]) {
    assert.equal(await homeserver.isUp(), false);
    while (homeserver.isAway) await delay(2);
    assert.equal(state.returns, returns);
  }
});

async function serve(t: TestContext, answer: (res: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    answer(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const json = (status: number, body: unknown) => (res: ServerResponse) =>
  void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const html = (status: number) => (res: ServerResponse) => void res.writeHead(status).end("<html>nginx</html>");

for (const [name, answer, expected] of [
  ["whoami", json(200, { user_id: "@bot:localhost" }), "ok"],
  ["an unknown token", json(401, { errcode: "M_UNKNOWN_TOKEN" }), "refused"],
  ["a rate limit", json(429, { errcode: "M_LIMIT_EXCEEDED" }), "refused"],
  ["an error of the homeserver itself", json(500, { errcode: "M_UNKNOWN" }), "refused"],
  ["a proxy with 502", html(502), "none"],
  ["a proxy with 404", html(404), "none"],
  ["a proxy with a page", html(200), "none"],
  ["a proxy with JSON", json(503, { message: "no server is available" }), "none"],
  ["a proxy with JSON and 200", json(200, { status: "maintenance" }), "none"],
  ["a proxy with null", json(200, null), "none"],
  ["a redirect", (res: ServerResponse) => void res.writeHead(302, { location: "/login" }).end(), "none"],
  ["a connection that is cut", (res: ServerResponse) => void res.destroy(), "none"],
  ["no answer in time", () => {}, "none"]
] as const) {
  void test(`what counts as an answer of the homeserver: ${name}`, async (t) => {
    const { address, requests } = await serve(t, answer);
    assert.equal(await askHomeserver(`${address}/`, "secret", 200), expected);
    assert.deepEqual(requests, ["GET /_matrix/client/v3/account/whoami Bearer secret"]);
  });
}

void test("a homeserver that is not there does not answer, and an address with a login works", async (t) => {
  const { address } = await serve(t, json(200, { user_id: "@bot:localhost" }));
  assert.equal(await askHomeserver(address.replace("//", "//user:pass@"), "secret"), "ok");
  assert.equal(await askHomeserver("http://127.0.0.1:9", "secret"), "none");
});
