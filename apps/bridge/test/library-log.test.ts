import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { AppServiceRegistration, Bridge, Logger as LibraryLogger } from "matrix-appservice-bridge";
import { describeError } from "../src/matrix/homeserverErrors.js";
import { forwardLibraryLog } from "../src/matrix/libraryLog.js";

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
  assert.doesNotMatch(refused, /\n\s+at /, "without the stack of the library");
  assert.deepEqual(describeError(thrown), { reason: "ECONNREFUSED" });
  const bug = new TypeError("x is undefined");
  assert.deepEqual(describeError(bug), { err: bug }, "other errors keep their stack");

  new LibraryLogger("bridge").warn("Rejected an edit", { room: "!room:x" });
  new LibraryLogger("bridge").error("Failed to handle ephemeral activity", new Error("the reason"));
  assert.match(log.pop()!.text, /^Failed to handle ephemeral activity the reason/);
  assert.deepEqual(log.at(-1), { level: "warn", module: "bridge", text: 'Rejected an edit {"room":"!room:x"}' });
});
