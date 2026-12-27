/** Minimal image headers: enough for type and size detection, not decodable pictures. */

export function jpegBytes(width: number, height: number): Buffer {
  const app0 = Buffer.from("ffe000104a46494600010100000100010000", "hex");
  const sof0 = Buffer.from("ffc0001108000000000301220002110103110100", "hex");
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from("ffd8", "hex"), app0, sof0, Buffer.from("ffd9", "hex")]);
}

export function pngBytes(width: number, height: number): Buffer {
  const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000000000000008060000000000000000", "hex");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

export const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
export const webpBytes = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1");
export const heicBytes = ftypBytes("heic", "mif1", "heic");
export const avifBytes = ftypBytes("mif1", "miaf", "avif");

function ftypBytes(majorBrand: string, ...compatibleBrands: string[]): Buffer {
  const box = Buffer.from(`\0\0\0\0ftyp${majorBrand}\0\0\0\0${compatibleBrands.join("")}`, "latin1");
  box.writeUInt32BE(box.length, 0);
  return box;
}
