import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { inspect } from "node:util";
import { AppServiceRegistration, Bridge, Logger as LibraryLogger } from "matrix-appservice-bridge";
import { describeError } from "../src/matrix/homeserverErrors.js";
import { forwardLibraryLog } from "../src/matrix/libraryLog.js";
import { PostgresBridgeDatabase } from "../src/storage/PostgresBridgeDatabase.js";

void test("only real problems of the Matrix library get into the log of the bridge", async (t) => {
  const log: { level: string; module: string; text: string }[] = [];
  const write =
    (level: string) =>
    ({ module }: { module: string }, text: string) =>
      void log.push({ level, module, text });
  let reachable = true;
  forwardLibraryLog({
    logger: { warn: write("warn"), error: write("error") } as never,
    secrets: ["secret-token", undefined],
    isHomeserverReachable: () => reachable
  });
  t.after(() => server.close());
  t.after(() => LibraryLogger.root.configureLogging({ console: "warn" }));

  let answer: [number, string] = [200, "{}"];
  const server = createServer((_request, response) => response.writeHead(answer[0]).end(answer[1]));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bridge = new Bridge({
    homeserverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    domain: "x",
    registration: AppServiceRegistration.fromObject({
      id: "test",
      url: "http://localhost",
      as_token: "secret-token",
      hs_token: "hs",
      sender_localpart: "bot"
    }),
    controller: { onEvent: () => {} },
    disableStores: true
  });
  await bridge.initialise();
  t.after(() => bridge.close());
  const client = bridge.getIntent().matrixClient;
  let thrown: unknown;
  /** Lines that one request gives. */
  const request = async (status: number, body: object | string) => {
    answer = [status, typeof body === "string" ? body : JSON.stringify(body)];
    log.length = 0;
    await client.getEvent("!room:x", "$event").catch((err: unknown) => (thrown = err));
    return log.map(({ level, module, text }) => `${level} ${module} ${text}`).join("\n");
  };

  assert.equal(await request(200, {}), "", "requests that work are not logged");
  assert.equal(await request(404, { errcode: "M_NOT_FOUND", error: "Event not found." }), "");
  assert.equal(await request(400, { errcode: "M_USER_IN_USE", error: "User ID already taken." }), "");
  assert.match(
    await request(401, { errcode: "M_UNKNOWN_TOKEN", error: "x" }),
    /^error MatrixHttpClient .*M_UNKNOWN_TOKEN/
  );
  assert.ok("err" in describeError(thrown), "a Matrix answer keeps its details");
  assert.match(await request(502, "Bad Gateway secret-token"), /Bad Gateway <redacted>/);
  assert.deepEqual(describeError(thrown), { reason: "HTTP 502" });

  // At the start, whenHomeserverReachable reports the connection, but a Matrix answer stays visible.
  reachable = false;
  assert.equal(await request(502, "Bad Gateway"), "");
  assert.match(await request(401, { errcode: "M_UNKNOWN_TOKEN", error: "x" }), /M_UNKNOWN_TOKEN/);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await request(0, ""), "");
  reachable = true;
  const refused = await request(0, "");
  assert.match(refused, /ECONNREFUSED/);
  assert.match(
    refused,
    /^error MatrixHttpClient \(REQ-\d+\) Error: connect ECONNREFUSED \S+:\d+$/,
    "one line, no fields"
  );
  assert.match((describeError(thrown) as { reason: string }).reason, /^connect ECONNREFUSED \S+:\d+$/);
  const parts = [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")];
  const both = Object.assign(new AggregateError(parts), { code: "ECONNREFUSED" });
  assert.deepEqual(describeError(both), { reason: "connect ECONNREFUSED ::1:5432" });
  const closed = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  assert.deepEqual(describeError(closed), { reason: "UND_ERR_SOCKET: other side closed" });
  assert.deepEqual(describeError({ code: "ECONNRESET" }), { reason: "ECONNRESET" });
  const bug = new TypeError("x is undefined");
  assert.deepEqual(describeError(bug), { err: bug }, "other errors keep their stack");

  log.length = 0;
  // Node.js gives such an error for a name with several addresses.
  new LibraryLogger("MatrixHttpClient").error(`(REQ-9) ${inspect(both)}`);
  assert.match(log.pop()!.text, /^\(REQ-9\) AggregateError.* connect ECONNREFUSED ::1:5432$/);
  new LibraryLogger("MatrixHttpClient").error(`(REQ-9) <html>\n  <p>secret-token</p>\n${"x".repeat(1000)}</html>`);
  const page = log.pop()!.text;
  assert.match(page, /^\(REQ-9\) <html> <p><redacted><\/p> x+…$/);
  assert.ok(page.length <= 301);
  new LibraryLogger("Appservice").error("Error registering user: User ID is in use");
  new LibraryLogger("Appservice").error("BodyReadable {\n  _events: {}\n}"); // its body is in the line before
  assert.deepEqual(log, [], "these say nothing");

  new LibraryLogger("bridge").warn("Rejected an edit", { room: "!room:x" });
  new LibraryLogger("bridge").error("Failed to handle ephemeral activity", new Error("the reason"));
  assert.match(log.pop()!.text, /^Failed to handle ephemeral activity the reason/);
  assert.deepEqual(log.at(-1), { level: "warn", module: "bridge", text: 'Rejected an edit {"room":"!room:x"}' });
});

void test("a database that is away is named by its address only", async () => {
  for (const host of ["127.0.0.1", "localhost"]) {
    const connectionString = `postgresql://someuser:somepassword@${host}:1/somedatabase`;
    const database = await PostgresBridgeDatabase.connect({ connectionString });
    const error: unknown = await database.get("SELECT 1").catch((err: unknown) => err);
    await database.close();
    assert.match((describeError(error) as { reason: string }).reason, /^connect ECONNREFUSED \S+:1$/);
    assert.doesNotMatch(JSON.stringify(describeError(error)), /some/);
  }
});
