/**
 * #1713: tiny, structurally valid image fixtures built as bytes in the test,
 * so visual evidence tests compare real PNG/JPEG data, never text named .png.
 */

import { crc32, deflateSync } from 'node:zlib';

/** One PNG chunk (length, type, data, CRC) with a correct CRC. */
export function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, crc]);
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** An RGB, 8-bit IHDR chunk body for the given dimensions. */
export function pngHeader(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return ihdr;
}

/** A complete 1x1 RGB PNG of one colour, with correct chunk CRCs. */
export function tinyPng(r = 0, g = 0, b = 0): Buffer {
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', pngHeader(1, 1)),
    pngChunk('IDAT', deflateSync(Buffer.from([0, r, g, b]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * A complete 1x1 greyscale baseline JPEG: SOI, DQT, SOF0, one-code DC/AC
 * Huffman tables, a scan holding one DC-only block, EOI. `quant` changes the
 * quantisation table, so two fixtures can differ in bytes while both valid.
 */
export function tinyJpeg(quant = 1): Buffer {
  const segment = (marker: number, body: number[]): number[] =>
    [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
  const oneCodeTable = (tableClassAndId: number): number[] =>
    [tableClassAndId, 1, ...new Array(15).fill(0), 0x00];
  return Buffer.from([
    0xff, 0xd8,
    ...segment(0xdb, [0x00, ...new Array(64).fill(quant)]),
    ...segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
    ...segment(0xc4, oneCodeTable(0x00)),
    ...segment(0xc4, oneCodeTable(0x10)),
    ...segment(0xda, [1, 1, 0x00, 0, 63, 0]),
    0x3f,
    0xff, 0xd9,
  ]);
}

/**
 * #1710: a complete width x height RGB PNG; `paint(x, y)` gives each pixel's
 * colour (default: black). Decodable by pngjs, so pixel diffs can be measured.
 */
export function rgbPng(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number] = () => [0, 0, 0]
): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1); // filter byte 0 (none) leads each row
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', pngHeader(width, height)),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
