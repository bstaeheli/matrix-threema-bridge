import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluatePinnedChain, selectThreemaPinSet } from "../src/threema/tls-pinning.js";

function aPinFor(hostname: string): string {
  const set = selectThreemaPinSet(hostname);
  assert.ok(set, `expected a pin set for ${hostname}`);
  const [first] = [...set.spkis];
  assert.ok(first);
  return first;
}

void test("selectThreemaPinSet matches Threema domains (incl. subdomains) and nothing else", () => {
  assert.equal(selectThreemaPinSet("ds-apip.threema.ch")?.base, "threema.ch");
  assert.equal(selectThreemaPinSet("blob-mirror-a.threema.ch")?.base, "threema.ch");
  assert.equal(selectThreemaPinSet("threema.ch")?.base, "threema.ch");
  assert.equal(selectThreemaPinSet("x.sfu.threema.ch")?.base, "sfu.threema.ch");

  // Not Threema infrastructure -> not pinned (default TLS validation applies).
  assert.equal(selectThreemaPinSet("matrix.example.org"), undefined);
  assert.equal(selectThreemaPinSet("example.com"), undefined);
  // Suffix must be on a label boundary: "notthreema.ch" must not match "threema.ch".
  assert.equal(selectThreemaPinSet("notthreema.ch"), undefined);
});

void test("selectThreemaPinSet prefers the most specific domain for the sandbox", () => {
  const set = selectThreemaPinSet("ds-apip.test.threema.ch");
  assert.equal(set?.base, "test.threema.ch");
});

void test("evaluatePinnedChain accepts a chain that contains a pinned SPKI", () => {
  const pin = aPinFor("ds-apip.threema.ch");
  assert.equal(evaluatePinnedChain("ds-apip.threema.ch", ["unrelated-spki", pin]), undefined);
});

void test("evaluatePinnedChain rejects a pinned host whose chain has no pinned SPKI", () => {
  const error = evaluatePinnedChain("ds-apip.threema.ch", ["spki-a", "spki-b"]);
  assert.ok(error instanceof Error);
  assert.match(error.message, /pinning failure for ds-apip\.threema\.ch/);
});

void test("evaluatePinnedChain passes through hosts that are not pinned", () => {
  // No pin set -> always OK, even with an empty chain.
  assert.equal(evaluatePinnedChain("matrix.example.org", []), undefined);
});

void test("a live (threema.ch) pin does not satisfy a sandbox (test.threema.ch) host", () => {
  // The sandbox host selects the test pin set, so a production pin must not be accepted for it.
  const livePin = aPinFor("ds-apip.threema.ch");
  const error = evaluatePinnedChain("ds-apip.test.threema.ch", [livePin]);
  assert.ok(error instanceof Error, "a live pin must not satisfy a sandbox host");
});
