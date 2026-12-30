import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { AppServiceRegistration } from "matrix-appservice-bridge";
import { createMatrixAppServiceRegistration } from "../src/matrix/MatrixAppServiceRegistration.js";
import { checkBridgeReachable, isTokenAccepted } from "../src/startup/registrationCheck.js";

const BOT = "@threemabot:example.com";

/** Runs both checks against a homeserver that gives these answers. */
async function check(
  t: TestContext,
  answers: Record<string, readonly [number, object | string][]>,
  { domain = "example.com", bot = BOT } = {}
) {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    const list = answers[request.url ?? ""] ?? [];
    const [status, body] = (list.length > 1 ? (list as unknown[]).shift() : list[0]) as [number, object | string];
    response.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const errors: string[] = [];
  const options = {
    homeserverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    homeserverDomain: domain,
    registration: AppServiceRegistration.fromObject(
      createMatrixAppServiceRegistration({
        id: "threema bridge",
        homeserverToken: "secret-hs",
        appserviceToken: "secret-as",
        senderLocalpart: "threemabot",
        homeserverDomain: "example.com",
        url: "http://user:secret-url@bridge:9000"
      }) as unknown as Parameters<typeof AppServiceRegistration.fromObject>[0]
    ),
    botUserId: bot,
    logger: { error: (text: string) => void errors.push(text), debug: () => {} } as never,
    retryMs: 1
  };
  const accepted = await isTokenAccepted(options);
  if (accepted) await checkBridgeReachable(options);
  assert.doesNotMatch(errors.join(), /secret/);
  assert.ok(requests.every(({ headers }) => headers.authorization === "Bearer secret-as"));
  return { accepted, errors, requests: requests.length };
}

const WHOAMI = "/_matrix/client/v3/account/whoami";
const PING = "/_matrix/client/v1/appservice/threema%20bridge/ping";
const ACCEPTED = { [WHOAMI]: [[200, { user_id: BOT }]] } as const;

void test("a registration that works is not reported", async (t) => {
  const answers = { ...ACCEPTED, [PING]: [[200, { duration_ms: 1 }]] } as const;
  assert.deepEqual(await check(t, answers), { accepted: true, errors: [], requests: 2 });
});

void test("a refused as_token is reported in one line, and nothing else is tried", async (t) => {
  const answers = { [WHOAMI]: [[401, { errcode: "M_UNKNOWN_TOKEN", error: "Unrecognised access token" }]] } as const;
  assert.deepEqual(await check(t, answers), {
    accepted: false,
    errors: [
      "The homeserver does not accept the bridge's as_token. Register the current registration.yaml with it and " +
        "restart it, then restart the bridge (docs/DEPLOYMENT.md, Step 5)."
    ],
    requests: 1
  });
});

void test("a homeserver that does not know the bot yet is not reported (Conduit before the first registration)", async (t) => {
  const { accepted, errors } = await check(t, { [WHOAMI]: [[403, { errcode: "M_FORBIDDEN" }]], [PING]: [[200, {}]] });
  assert.deepEqual([accepted, errors], [true, []]);
});

void test("another bot user on the homeserver is reported, and the start goes on", async (t) => {
  const answers = { [WHOAMI]: [[200, { user_id: "@otherbot:example.com" }]], [PING]: [[200, {}]] } as const;
  const { accepted, errors } = await check(t, answers);
  assert.equal(accepted, true);
  assert.deepEqual(errors, [
    "The homeserver has another bot user (@otherbot:example.com) for the bridge than registration.yaml " +
      `(${BOT}). Register the current registration.yaml with it and restart it, then restart the bridge (docs/DEPLOYMENT.md, Step 5).`
  ]);
});

void test("a registration.yaml of another domain or bot is reported, and the start goes on", async (t) => {
  for (const options of [{ domain: "example.org", bot: "@threemabot:example.org" }, { bot: "@otherbot:example.com" }]) {
    const { accepted, errors, requests } = await check(t, { [PING]: [[200, {}]] }, options);
    assert.deepEqual([accepted, errors.length, requests], [true, 1, 1]);
    assert.match(errors[0]!, /^registration\.yaml does not fit homeserver\.domain or appservice\.sender_localpart/);
  }
});

void test("a bot other than the sender is fine if registration.yaml has it as a user", async (t) => {
  const answers = { [WHOAMI]: [[200, { user_id: BOT }]], [PING]: [[200, {}]] } as const;
  assert.deepEqual((await check(t, answers, { bot: "@threema_bot:example.com" })).errors, []);
});

for (const [body, reason] of [
  [{ errcode: "M_BAD_STATUS", status: 403 }, "it uses another hs_token than the bridge"],
  [{ errcode: "M_BAD_STATUS", status: 404 }, "something else answers there (HTTP 404)"],
  [{ errcode: "M_CONNECTION_TIMEOUT" }, "no answer in time"],
  [{ errcode: "M_CONNECTION_FAILED", error: "Connection was refused by other side: 111" }, "connection refused"],
  [{ errcode: "M_CONNECTION_FAILED", error: "DNS lookup failed: secret-host" }, "host name not found"],
  [{ errcode: "M_CONNECTION_FAILED", error: "secret" }, "connection failed"],
  [{ errcode: "M_URL_NOT_SET" }, "its copy of registration.yaml has no url"]
] as const) {
  void test(`a homeserver that cannot reach the bridge is reported: ${reason}`, async (t) => {
    const { errors, requests } = await check(t, { ...ACCEPTED, [PING]: [[502, body]] });
    assert.deepEqual(errors, [
      `The homeserver cannot reach the bridge at http://bridge:9000 (appservice.address): ${reason}. ` +
        "The bot cannot answer until this is fixed. See docs/DEPLOYMENT.md, Step 3 and Step 5."
    ]);
    assert.equal(requests, 3, "tried twice");
  });
}

void test("no message if the second ping works, or if the homeserver has no ping", async (t) => {
  for (const answers of [
    [
      [502, { errcode: "M_CONNECTION_FAILED" }],
      [200, {}]
    ],
    // Synapse, while it sends waiting messages again: the bridge did answer the ping.
    [[502, { errcode: "M_CONNECTION_FAILED", error: "AlreadyCalled: Tried to cancel an already-called event." }]],
    [[404, { errcode: "M_UNRECOGNIZED" }]],
    [[404, "<html>not found</html>"]],
    [[405, {}]]
  ] as const) {
    assert.deepEqual((await check(t, { ...ACCEPTED, [PING]: [...answers] })).errors, []);
  }
  // Without a Matrix answer, the requests that follow report the problem.
  const proxy = await check(t, { [WHOAMI]: [[500, "oops"]], [PING]: [[500, "oops"]] });
  assert.deepEqual([proxy.accepted, proxy.errors], [true, []]);
});
