import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectHeifType,
  detectImageType,
  isClearlyNotAnImage,
  positiveSize,
  readImageSize
} from "../src/matrix/imageContent.js";
import { avifBytes, gifBytes, heicBytes, jpegBytes, pngBytes, webpBytes } from "./_image-fixtures.js";

void test("detects JPEG, PNG, GIF and WebP from their magic bytes only", () => {
  assert.equal(detectImageType(jpegBytes(1, 1))?.mimeType, "image/jpeg");
  assert.equal(detectImageType(pngBytes(1, 1))?.mimeType, "image/png");
  assert.equal(detectImageType(gifBytes)?.mimeType, "image/gif");
  assert.equal(detectImageType(webpBytes)?.mimeType, "image/webp");
  assert.equal(detectImageType(heicBytes), undefined);
  assert.equal(detectImageType(Buffer.from("RIFF\x10\x00\x00\x00WAVEfmt ", "latin1")), undefined);
  assert.equal(detectImageType(Buffer.alloc(0)), undefined);
});

void test("reads the size from JPEG and PNG headers", () => {
  assert.deepEqual(readImageSize(jpegBytes(2400, 1600)), { width: 2400, height: 1600 });
  assert.deepEqual(readImageSize(pngBytes(800, 533)), { width: 800, height: 533 });
});

void test("returns no size for truncated, malformed or zero-sized images", () => {
  const jpeg = jpegBytes(2400, 1600);
  for (let length = 0; length < 29; length += 1) {
    assert.equal(readImageSize(jpeg.subarray(0, length)), undefined);
  }
  assert.equal(readImageSize(pngBytes(800, 533).subarray(0, 20)), undefined);
  assert.equal(readImageSize(jpegBytes(0, 10)), undefined);
  // Segment length 0 must not loop forever.
  assert.equal(readImageSize(Buffer.concat([Buffer.from("ffd8ffe00000", "hex"), Buffer.alloc(64)])), undefined);
  assert.equal(readImageSize(webpBytes), undefined);
});

void test("recognises HTML, JSON and empty content as clearly not an image", () => {
  for (const text of [
    "",
    "<html><body>404</body></html>",
    "\ufeff\n <!DOCTYPE html>\n<html>",
    '<?xml version="1.0"?><!DOCTYPE html PUBLIC "x"><html>',
    "<!-- error --><html lang='en'><svg></svg>",
    '{"errcode":"M_NOT_FOUND"}'
  ]) {
    assert.equal(isClearlyNotAnImage(Buffer.from(text)), true, text);
  }
});

void test("leaves SVG, HEIC and unknown binary content alone", () => {
  for (const bytes of [
    Buffer.from('<?xml version="1.0"?><!DOCTYPE svg><svg><foreignObject><html></html></foreignObject></svg>'),
    Buffer.from("<svg/>"),
    heicBytes,
    Buffer.from("img")
  ]) {
    assert.equal(isClearlyNotAnImage(bytes), false);
  }
});

void test("tells HEIC and AVIF apart by their ftyp brands", () => {
  assert.equal(detectHeifType(heicBytes), "image/heic");
  assert.equal(detectHeifType(avifBytes), "image/avif");
  assert.equal(detectHeifType(Buffer.from("\0\0\0\x14ftypisom\0\0\0\0mp42", "latin1")), undefined);
  assert.equal(detectHeifType(heicBytes.subarray(0, 8)), undefined);
  assert.equal(detectHeifType(jpegBytes(1, 1)), undefined);
});

void test("accepts only positive integer sizes up to the JPEG limit", () => {
  assert.deepEqual(positiveSize(65535, 1), { width: 65535, height: 1 });
  assert.equal(positiveSize(65536, 1), undefined);
  assert.equal(positiveSize(1, Number.MAX_SAFE_INTEGER), undefined);
});
