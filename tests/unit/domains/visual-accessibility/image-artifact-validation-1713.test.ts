/**
 * #1713: structural PNG/JPEG validation. Each negative case is paired with
 * the valid fixture it was cut from, so the check rejects what is broken and
 * nothing else.
 */

import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  validateImageBytes,
} from '../../../../src/domains/visual-accessibility/services/image-artifact-validation';
import { PNG_SIGNATURE, pngChunk, pngHeader, tinyJpeg, tinyPng } from './image-fixtures';

const idat = pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0])));
const iend = pngChunk('IEND', Buffer.alloc(0));
const png = (...chunks: Buffer[]): Buffer => Buffer.concat([PNG_SIGNATURE, ...chunks]);

/** tinyJpeg() with its SOF0 frame dimensions replaced. */
function jpegWithSize(width: number, height: number): Buffer {
  const bytes = Buffer.from(tinyJpeg());
  const sof = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  bytes.writeUInt16BE(height, sof + 5);
  bytes.writeUInt16BE(width, sof + 7);
  return bytes;
}

/** tinyJpeg() without the segment that starts with `marker`. */
function jpegWithout(marker: number): Buffer {
  const bytes = tinyJpeg();
  const at = bytes.indexOf(Buffer.from([0xff, marker]));
  const length = bytes.readUInt16BE(at + 2);
  return Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + 2 + length)]);
}

describe('validateImageBytes (#1713)', () => {
  describe('positive controls', () => {
    it('accepts a complete PNG and reports its format and size', () => {
      expect(validateImageBytes(tinyPng(1, 2, 3))).toEqual({ valid: true, format: 'png', width: 1, height: 1 });
    });

    it('accepts a complete JPEG and reports its format and size', () => {
      expect(validateImageBytes(tinyJpeg())).toEqual({ valid: true, format: 'jpeg', width: 1, height: 1 });
    });

    it('accepts a larger PNG header within the bounds', () => {
      expect(validateImageBytes(png(pngChunk('IHDR', pngHeader(1920, 1080)), idat, iend)))
        .toMatchObject({ valid: true, width: 1920, height: 1080 });
    });

    it('accepts a JPEG with fill bytes before EOI', () => {
      const bytes = tinyJpeg();
      const withFill = Buffer.concat([bytes.subarray(0, -2), Buffer.from([0xff, 0xff, 0xd9])]);
      expect(validateImageBytes(withFill).valid).toBe(true);
    });
  });

  describe('not an image', () => {
    it.each([
      ['empty bytes', Buffer.alloc(0), /empty/],
      ['text', Buffer.from('hello'), /not a PNG or JPEG/],
      ['a GIF', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'), /not a PNG or JPEG/],
      ['only a PNG signature', PNG_SIGNATURE, /no IEND/],
    ])('rejects %s', (_name, bytes, reason) => {
      const result = validateImageBytes(bytes);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.reason).toMatch(reason);
    });
  });

  describe('PNG structure', () => {
    it.each([20, 33, 40, 60])('rejects a PNG truncated to %i bytes', (length) => {
      const result = validateImageBytes(tinyPng().subarray(0, length));
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.reason).toMatch(/truncated/);
    });

    it('rejects a PNG whose chunk data was altered (CRC mismatch)', () => {
      const bytes = Buffer.from(tinyPng());
      bytes[PNG_SIGNATURE.length + 8] ^= 0xff; // first byte of IHDR data
      const result = validateImageBytes(bytes);
      expect(!result.valid && result.reason).toMatch(/IHDR .* fails its CRC check/);
    });

    it.each([
      ['IHDR is not first', png(idat, pngChunk('IHDR', pngHeader(1, 1)), iend), /does not start with an IHDR/],
      ['IHDR has the wrong length', png(pngChunk('IHDR', Buffer.alloc(12)), idat, iend), /IHDR chunk is 12 bytes/],
      ['two IHDR chunks', png(pngChunk('IHDR', pngHeader(1, 1)), pngChunk('IHDR', pngHeader(1, 1)), idat, iend), /more than one IHDR/],
      ['no IDAT', png(pngChunk('IHDR', pngHeader(1, 1)), iend), /no IDAT/],
      ['bytes after IEND', Buffer.concat([tinyPng(), Buffer.from('junk')]), /unexpected bytes after IEND/],
      ['a zero width', png(pngChunk('IHDR', pngHeader(0, 1)), idat, iend), /zero dimension/],
      ['an invalid colour type', png(pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 5, 0, 0, 0])), idat, iend), /invalid colour type/],
    ])('rejects a PNG where %s', (_name, bytes, reason) => {
      const result = validateImageBytes(bytes);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.reason).toMatch(reason);
    });

    it('rejects a PNG wider than the dimension bound', () => {
      const result = validateImageBytes(png(pngChunk('IHDR', pngHeader(MAX_IMAGE_DIMENSION + 1, 1)), idat, iend));
      expect(!result.valid && result.reason).toMatch(/over the .*limit/);
    });

    it('rejects a PNG over the pixel-count bound even when each side is in bounds', () => {
      const result = validateImageBytes(png(pngChunk('IHDR', pngHeader(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION)), idat, iend));
      expect(!result.valid && result.reason).toMatch(/over the .*limit/);
    });
  });

  describe('JPEG structure', () => {
    it.each([3, 50, 100, 139])('rejects a JPEG truncated to %i bytes', (length) => {
      const result = validateImageBytes(tinyJpeg().subarray(0, length));
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.reason).toMatch(/truncated|no SOS/);
    });

    it.each([
      ['no SOF frame', jpegWithout(0xc0), /SOF/],
      ['a zero height', jpegWithSize(1, 0), /zero dimension/],
      ['a width over the bound', jpegWithSize(MAX_IMAGE_DIMENSION + 1, 1), /over the .*limit/],
      ['garbage between segments', Buffer.concat([Buffer.from([0xff, 0xd8, 0x12]), tinyJpeg().subarray(2)]), /no marker/],
      ['a second SOI', Buffer.concat([Buffer.from([0xff, 0xd8]), tinyJpeg()]), /unexpected marker 0xFFd8/],
    ])('rejects a JPEG with %s', (_name, bytes, reason) => {
      const result = validateImageBytes(bytes);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.reason).toMatch(reason);
    });

    it('rejects a JPEG with no SOS scan before EOI', () => {
      const bytes = tinyJpeg();
      const sos = bytes.indexOf(Buffer.from([0xff, 0xda]));
      const result = validateImageBytes(Buffer.concat([bytes.subarray(0, sos), Buffer.from([0xff, 0xd9])]));
      expect(!result.valid && result.reason).toMatch(/no SOS/);
    });
  });

  it('rejects bytes over the file-size bound before parsing', () => {
    const huge = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    PNG_SIGNATURE.copy(huge);
    const result = validateImageBytes(huge);
    expect(!result.valid && result.reason).toMatch(/over the .*-byte limit/);
  });
});
