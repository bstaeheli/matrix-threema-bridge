import assert from "node:assert/strict";
import { test } from "node:test";
import { createPairingQrCode } from "../src/threema/pairingQrCode.js";

void test("creates terminal and SVG QR representations for pairing payloads", async () => {
  const qrCode = await createPairingQrCode("threema://join-fixture");

  assert.equal(qrCode.payload, "threema://join-fixture");
  assert.match(qrCode.svg, /<svg/);
  assert.match(qrCode.svg, /path/);
  assert.equal(typeof qrCode.terminal, "string");
  assert.ok(qrCode.terminal.length > 0);
});
