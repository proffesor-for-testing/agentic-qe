/**
 * Agentic QE v3 - Image artifact validation (#1713)
 *
 * A file that exists is not yet a screenshot. Before a capture path, decoded
 * base64 or a pair of byte buffers can count as visual evidence, the bytes
 * must be a structurally complete PNG or JPEG of bounded size. This is a
 * structural check, not a pixel decoder: it walks the container format
 * (PNG chunks with CRCs, JPEG markers and segments) so empty files, text
 * renamed to .png and truncated or partially written images are rejected
 * with a reason instead of being compared as "identical".
 */

import { crc32 } from 'node:zlib';

/** Largest image file accepted as evidence (64 MiB). */
export const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

/** Largest width or height accepted as evidence, in pixels. */
export const MAX_IMAGE_DIMENSION = 32_768;

/** Largest total pixel count accepted as evidence (width x height). */
export const MAX_IMAGE_PIXELS = 268_435_456;

export type ImageFormat = 'png' | 'jpeg';

export interface ValidImage {
  readonly valid: true;
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
}

export interface InvalidImage {
  readonly valid: false;
  readonly reason: string;
}

export type ImageValidation = ValidImage | InvalidImage;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const invalid = (reason: string): InvalidImage => ({ valid: false, reason });

/**
 * Check that `bytes` hold one complete, supported image of bounded size.
 * Returns the format and dimensions, or the reason the bytes are not an image.
 */
export function validateImageBytes(bytes: Buffer): ImageValidation {
  if (bytes.length === 0) return invalid('the image file is empty (0 bytes)');
  if (bytes.length > MAX_IMAGE_BYTES) {
    return invalid(`the image is ${bytes.length} bytes, over the ${MAX_IMAGE_BYTES}-byte limit`);
  }
  if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return validatePng(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return validateJpeg(bytes);
  }
  return invalid('the bytes are not a PNG or JPEG image (unsupported or unrecognised format)');
}

function checkDimensions(format: ImageFormat, width: number, height: number): ImageValidation {
  if (width === 0 || height === 0) return invalid(`the ${format.toUpperCase()} has a zero dimension (${width}x${height})`);
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
    return invalid(`the ${format.toUpperCase()} is ${width}x${height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS}-pixel limit`);
  }
  return { valid: true, format, width, height };
}

/** Bit depths allowed for each PNG colour type (PNG spec, table 11.1). */
const PNG_BIT_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/** Walk every PNG chunk: lengths in bounds, CRCs correct, IHDR first, IDAT present, IEND last. */
function validatePng(bytes: Buffer): ImageValidation {
  let offset = PNG_SIGNATURE.length;
  let header: { width: number; height: number } | null = null;
  let sawIdat = false;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return invalid(`the PNG is truncated inside a chunk header at byte ${offset}`);
    const length = bytes.readUInt32BE(offset);
    if (length > 0x7fffffff) return invalid(`the PNG has an invalid chunk length at byte ${offset}`);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > bytes.length) return invalid(`the PNG is truncated: chunk ${type} needs ${length} bytes past byte ${offset + 8}`);
    if (!/^[A-Za-z]{4}$/.test(type)) return invalid(`the PNG has a malformed chunk type at byte ${offset + 4}`);

    const expectedCrc = bytes.readUInt32BE(offset + 8 + length);
    if ((crc32(bytes.subarray(offset + 4, offset + 8 + length)) >>> 0) !== expectedCrc) {
      return invalid(`the PNG chunk ${type} at byte ${offset} fails its CRC check (corrupt data)`);
    }

    if (header === null && type !== 'IHDR') return invalid('the PNG does not start with an IHDR chunk');
    if (type === 'IHDR') {
      if (header !== null) return invalid('the PNG has more than one IHDR chunk');
      if (length !== 13) return invalid(`the PNG IHDR chunk is ${length} bytes, not 13`);
      const data = offset + 8;
      const bitDepth = bytes[data + 8];
      const colourType = bytes[data + 9];
      if (!PNG_BIT_DEPTHS[colourType]?.includes(bitDepth)) {
        return invalid(`the PNG IHDR has an invalid colour type ${colourType} / bit depth ${bitDepth}`);
      }
      header = { width: bytes.readUInt32BE(data), height: bytes.readUInt32BE(data + 4) };
    } else if (type === 'IDAT') {
      sawIdat = true;
    } else if (type === 'IEND') {
      if (!sawIdat || header === null) return invalid('the PNG has no IDAT image data');
      if (end !== bytes.length) return invalid(`the PNG has ${bytes.length - end} unexpected bytes after IEND`);
      return checkDimensions('png', header.width, header.height);
    }
    offset = end;
  }
  return invalid('the PNG is truncated: no IEND chunk');
}

/** SOFn markers that carry frame dimensions (C4 DHT, C8 JPG, CC DAC are not frames). */
const isStartOfFrame = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** Markers with no length field: TEM and RST0-RST7. */
const isStandalone = (marker: number): boolean => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);

/** Walk JPEG markers from SOI: segment lengths in bounds, a SOF with dimensions before SOS, EOI at the end. */
function validateJpeg(bytes: Buffer): ImageValidation {
  let offset = 2;
  let frame: { width: number; height: number } | null = null;
  let sawScan = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return invalid(`the JPEG has no marker at byte ${offset} (corrupt data)`);
    while (offset < bytes.length && bytes[offset] === 0xff) offset++; // fill bytes
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];

    if (marker === 0xd9) {
      if (!frame) return invalid('the JPEG has no SOF frame header');
      if (!sawScan) return invalid('the JPEG has no SOS scan data');
      return checkDimensions('jpeg', frame.width, frame.height);
    }
    if (marker === 0xd8 || marker === 0x00) return invalid(`the JPEG has an unexpected marker 0xFF${marker.toString(16).padStart(2, '0')} at byte ${offset - 1}`);
    if (isStandalone(marker)) continue;

    if (offset + 2 > bytes.length) return invalid('the JPEG is truncated inside a segment length');
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) {
      return invalid(`the JPEG is truncated: segment 0xFF${marker.toString(16)} needs ${length} bytes at byte ${offset}`);
    }

    if (isStartOfFrame(marker)) {
      if (length < 8) return invalid('the JPEG SOF segment is too short');
      frame = { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
    }
    offset += length;

    if (marker === 0xda) {
      if (!frame) return invalid('the JPEG has scan data before its SOF frame header');
      sawScan = true;
      offset = skipEntropyCodedData(bytes, offset);
    }
  }
  return invalid('the JPEG is truncated: no EOI marker');
}

/** Skip entropy-coded scan data up to the next real marker (0xFF not followed by 0x00 or RSTn). */
function skipEntropyCodedData(bytes: Buffer, start: number): number {
  let offset = start;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] === 0xff) {
      const next = bytes[offset + 1];
      if (next !== 0x00 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return offset;
    }
    offset++;
  }
  return bytes.length;
}
