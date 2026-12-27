import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadMatrixThumbnail } from "../src/matrix/matrixThumbnail.js";

void test("requests a 512x512 scaled thumbnail from the authenticated media endpoint", async () => {
  const calls: unknown[][] = [];
  const bytes = await downloadMatrixThumbnail(
    {
      doRequest: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({ body: Buffer.from("thumb") });
      }
    },
    "mxc://example.org:8448/a%2Fb",
    1234
  );

  assert.equal(bytes.toString(), "thumb");
  assert.deepEqual(calls, [
    [
      "GET",
      "/_matrix/client/v1/media/thumbnail/example.org%3A8448/a%252Fb",
      { width: 512, height: 512, method: "scale" },
      null,
      1234,
      true,
      undefined,
      true
    ]
  ]);
});

void test("rejects malformed mxc URLs without a request", async () => {
  const client = { doRequest: () => assert.fail("must not be called") };
  for (const url of ["https://example.org/x", "mxc://example.org", "mxc://example.org/a/b"]) {
    await assert.rejects(downloadMatrixThumbnail(client, url, 1000), /Invalid mxc URL/);
  }
});

void test("reports a raw HTTP error response as a status, not as its content", async () => {
  // The SDK rejects with the bare response object when the error body is not Matrix JSON.
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  const client = { doRequest: () => Promise.reject({ statusCode: 502, body: Buffer.from("secret") }) };
  await assert.rejects(downloadMatrixThumbnail(client, "mxc://example.org/x", 1000), { message: "HTTP 502" });
});
