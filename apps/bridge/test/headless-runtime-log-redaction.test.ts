import assert from "node:assert/strict";
import { test } from "node:test";
import { maskErrorSecrets, maskRuntimeLogSecrets } from "../src/threema/HeadlessBackendRuntimeLoader.js";

// SEC-05: the runtime embeds device/identity material in free-text log messages, which
// Pino's path-based `redact` cannot reach. maskRuntimeLogSecrets is the chokepoint that
// strips them before they hit Pino.

const dgid = "a".repeat(6) + "b".repeat(58); // 64-char hex
const deviceIdHex = "00112233aabbccdd";

void test("masks the deviceId/deviceGroupId query params of a blob-mirror URL", () => {
  const url = `https://blob-mirror-a.threema.ch/aa/1234?deviceId=${deviceIdHex}&deviceGroupId=${dgid}&scope=public`;
  const masked = maskRuntimeLogSecrets(`[headless] directBlobDownload: fetching ${url}`);

  assert.ok(!masked.includes(deviceIdHex), "device id must not appear in cleartext");
  assert.ok(!masked.includes(dgid), "DGID must not appear in cleartext");
  assert.match(masked, /deviceId=<redacted>/);
  assert.match(masked, /deviceGroupId=<redacted>/);
  // Non-sensitive parts of the URL are preserved.
  assert.match(masked, /blob-mirror-a\.threema\.ch/);
  assert.match(masked, /scope=public/);
});

void test("masks a standalone 64-char hex DGID but keeps a short correlation prefix", () => {
  const masked = maskRuntimeLogSecrets(`Backend created, DGID = ${dgid}`);

  assert.ok(!masked.includes(dgid), "full DGID must not appear");
  assert.match(masked, /DGID = aaaaaa…<redacted>/);
});

void test("leaves ordinary log text and short hex untouched", () => {
  const line = "[headless] observer dispatching inbound: tag=abc123 media: true bytes: 42 id: deadbeef";
  assert.equal(maskRuntimeLogSecrets(line), line);
});

void test("does not mangle a 65+ char hex run (only exact 64-hex DGIDs are masked)", () => {
  const longHex = "c".repeat(65);
  assert.equal(maskRuntimeLogSecrets(longHex), longHex);
});

void test("masks the rendezvous path and pairing data in an error, its stack and its cause", () => {
  const cause = new Error(`connect failed: wss://rendezvous-0a.threema.ch/0a/${dgid}`);
  const error = new TypeError(`Could not connect: ${cause.stack} (path ${dgid})`, { cause });
  const masked = maskErrorSecrets(error);

  assert.equal(masked.name, "TypeError");
  for (const text of [masked.message, masked.stack ?? ""]) {
    assert.ok(!text.includes(dgid), text);
    assert.match(text, /wss:\/\/rendezvous-0a\.threema\.ch\/<redacted>/);
  }
  assert.equal(masked.cause, undefined);
});
