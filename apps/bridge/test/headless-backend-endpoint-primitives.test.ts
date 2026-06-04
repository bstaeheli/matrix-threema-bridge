import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createHeadlessBackendInit,
  HeadlessEndpointRegistry
} from "../src/threema/HeadlessBackendEndpointPrimitives.js";
import { HeadlessBackendUnsupportedOperationError } from "../src/threema/HeadlessBackendPrimitives.js";

void test("creates message-port-like endpoint pairs", () => {
  const registry = new HeadlessEndpointRegistry();
  const pair = registry.createPair("electron");
  const received: unknown[] = [];

  pair.remote.addEventListener("message", (event) => received.push(event.data));
  pair.local.postMessage({ type: "ping" });

  assert.deepEqual(received, [{ type: "ping" }]);
  assert.deepEqual(pair.local.sentMessages, [{ type: "ping" }]);
});

void test("supports once listeners and endpoint closing", () => {
  const registry = new HeadlessEndpointRegistry();
  const pair = registry.createPair("media");
  const received: unknown[] = [];

  pair.remote.addEventListener("message", (event) => received.push(event.data), { once: true });
  pair.local.postMessage("first");
  pair.local.postMessage("second");
  pair.local.close();

  assert.deepEqual(received, ["first"]);
  assert.throws(() => pair.local.postMessage("third"), /closed headless endpoint/);
});

void test("creates BackendInit endpoint tokens with headless system info", () => {
  const registry = new HeadlessEndpointRegistry();
  const init = createHeadlessBackendInit(registry, {
    arch: "x64",
    isSafeStorageAvailable: false,
    locale: "de-CH",
    os: "windows"
  });

  assert.equal(registry.pairs.length, 5);
  assert.equal(init.electronEndpoint.label, "electron");
  assert.equal(init.mediaEndpoint.label, "media");
  assert.equal(init.notificationEndpoint.label, "notification");
  assert.equal(init.systemDialogEndpoint.label, "systemDialog");
  assert.equal(init.webRtcEndpoint.label, "webRtc");
  assert.equal(init.systemInfo.locale, "de-CH");
});

void test("wraps frontend endpoints as explicit failures until real adapters exist", () => {
  const registry = new HeadlessEndpointRegistry();
  const pair = registry.createPair("systemDialog");
  const wrapped = registry.wrap<{ readonly open: () => void }>("systemDialog", pair.remote);

  assert.throws(() => wrapped.open(), {
    name: HeadlessBackendUnsupportedOperationError.name,
    message: /systemDialog\.open/
  });
});
