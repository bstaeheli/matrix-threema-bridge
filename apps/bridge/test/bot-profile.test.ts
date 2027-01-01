import assert from "node:assert/strict";
import { test } from "node:test";
import type { createDeferredIntentProvider } from "../src/matrix/createDeferredIntentProvider.js";
import { ensureBotProfile } from "../src/startup/bootSideEffects.js";

for (const [name, error, expected] of [
  ["gets the standard profile if it has none", { statusCode: 404, errcode: "M_NOT_FOUND" }, ["name", "avatar"]],
  ["keeps its profile if a proxy answers with 404", { statusCode: 404 }, []]
] as const) {
  void test(`the bot ${name}`, async () => {
    const written: string[] = [];
    const intent = {
      register: () => Promise.resolve(),
      getProfileInfo: () => Promise.reject(Object.assign(new Error("404"), error)),
      setDisplayName: () => Promise.resolve(void written.push("name")),
      uploadContent: () => Promise.resolve({ content_uri: "mxc://localhost/1" }),
      setAvatarUrl: () => Promise.resolve(void written.push("avatar"))
    };
    await ensureBotProfile({
      intentProvider: { getIntent: () => intent } as unknown as ReturnType<typeof createDeferredIntentProvider>,
      config: { appservice: {} } as Parameters<typeof ensureBotProfile>[0]["config"],
      botUserId: "@bot:localhost",
      logger: { info: () => {}, warn: () => {} } as unknown as Parameters<typeof ensureBotProfile>[0]["logger"]
    });
    assert.deepEqual(written, expected);
  });
}
