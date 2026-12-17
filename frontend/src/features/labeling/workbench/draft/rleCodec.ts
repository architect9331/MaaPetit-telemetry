import type { BrushMask, BrushMaskRle } from '../../../../api/types';

/**
 * Pure TypeScript mirror of the backend brush-mask codec
 * (`backend/app/services/imaging.py`):
 *  - base64 of unsigned LEB128 alternating run lengths, starting with background (0)
 *  - run lengths sum to width * height
 *  - strictly canonical base64/varints and hard payload limits
 */
export const MAX_BRUSH_MASKS = 200;
export const MAX_BRUSH_DIMENSION = 65535;
export const MAX_BRUSH_PIXELS_PER_MASK = 40_000_000;
export const MAX_BRUSH_RUNS_PER_MASK = 100_000;
export const MAX_BRUSH_ENCODED_BYTES_PER_MASK = 1_000_000;

export interface DecodeRleOptions {
  maxRuns?: number;
  maxEncodedBytes?: number;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

function base64ToBytes(data: string, maxBytes: number): Uint8Array {
  if (typeof data !== 'string' || data.length === 0) {
    throw new Error('rle data must be a non-empty base64 string');
  }
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  if (data.length > maxChars) throw new Error('rle data too large');
  if (data.length % 4 !== 0) throw new Error('rle data must be canonical base64');
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const contentLen = data.length - pad;
  for (let i = 0; i < contentLen; i++) {
    const code = data.charCodeAt(i);
    if (code >= 128 || B64_LOOKUP[code] < 0) {
      throw new Error('rle data must be canonical base64');
    }
  }
  for (let i = contentLen; i < data.length; i++) {
    if (data.charCodeAt(i) !== 61 /* '=' */) {
      throw new Error('rle data must be canonical base64');
    }
  }
  // Padding can only be present in the final quantum.
  for (let i = 0; i < contentLen; i++) {
    if (data.charCodeAt(i) === 61) throw new Error('rle data must be canonical base64');
  }

  const outLen = (data.length / 4) * 3 - pad;
  if (outLen <= 0) throw new Error('rle data must not be empty');
  if (outLen > maxBytes) throw new Error('rle data too large');
  const bytes = new Uint8Array(outLen);
  let oi = 0;
  for (let i = 0; i < data.length; i += 4) {
    const c0 = B64_LOOKUP[data.charCodeAt(i)];
    const c1 = B64_LOOKUP[data.charCodeAt(i + 1)];
    const c2 = data.charAt(i + 2) === '=' ? 0 : B64_LOOKUP[data.charCodeAt(i + 2)];
    const c3 = data.charAt(i + 3) === '=' ? 0 : B64_LOOKUP[data.charCodeAt(i + 3)];
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (oi < outLen) bytes[oi++] = (triple >> 16) & 0xff;
    if (oi < outLen) bytes[oi++] = (triple >> 8) & 0xff;
    if (oi < outLen) bytes[oi++] = triple & 0xff;
  }
  // Reject non-canonical padding bits / overlong forms.
  if (bytesToBase64(bytes) !== data) {
    throw new Error('rle data must be canonical base64');
  }
  return bytes;
}

function validateDimension(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_BRUSH_DIMENSION) {
    throw new Error(`${label} out of range (1..${MAX_BRUSH_DIMENSION})`);
  }
  return value;
}

export function encodeRleRuns(runs: readonly number[]): string {
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error('rle runs must be a non-empty list');
  }
  const bytes: number[] = [];
  for (const run of runs) {
    if (!Number.isSafeInteger(run) || run < 0) {
      throw new Error('rle run lengths must be non-negative integers');
    }
    let value = run;
    while (true) {
      const byte = value % 128;
      value = Math.floor(value / 128);
      if (value > 0) bytes.push(byte | 0x80);
      else {
        bytes.push(byte);
        break;
      }
    }
  }
  return bytesToBase64(Uint8Array.from(bytes));
}

export function decodeRleRuns(
  data: string,
  width: number,
  height: number,
  opts: DecodeRleOptions = {},
): number[] {
  const w = validateDimension(width, 'mask width');
  const h = validateDimension(height, 'mask height');
  const totalPixels = w * h;
  if (totalPixels > MAX_BRUSH_PIXELS_PER_MASK) {
    throw new Error(`brush mask too large (max ${MAX_BRUSH_PIXELS_PER_MASK} pixels)`);
  }
  const maxRuns = opts.maxRuns ?? MAX_BRUSH_RUNS_PER_MASK;
  const maxEncodedBytes = opts.maxEncodedBytes ?? MAX_BRUSH_ENCODED_BYTES_PER_MASK;
  const raw = base64ToBytes(data, maxEncodedBytes);
  const runs: number[] = [];
  let total = 0;
  let i = 0;
  while (i < raw.length) {
    if (runs.length >= maxRuns) {
      throw new Error(`too many rle runs (max ${maxRuns})`);
    }
    const start = i;
    let shift = 0;
    let value = 0;
    while (true) {
      if (shift > 28) throw new Error('rle varint is too long');
      if (i >= raw.length) throw new Error('truncated rle varint');
      const byte = raw[i++];
      // Use arithmetic rather than 32-bit bitwise ops: the 5th LEB128 byte sits at shift 28.
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) break;
      shift += 7;
    }
    // Canonical LEB128 uses the fewest bytes; an overlong encoding ends in 0.
    if (i - start > 1 && raw[i - 1] === 0) {
      throw new Error('non-canonical rle varint');
    }
    if (value > totalPixels) throw new Error('rle run exceeds total pixel count');
    total += value;
    if (total > totalPixels) throw new Error('rle runs exceed width*height');
    runs.push(value);
  }
  if (total !== totalPixels) throw new Error('rle runs must sum to width*height');
  return runs;
}

/** Convert alternating RLE runs to a 0/1 bitmap (odd runs are foreground). */
export function runsToMaskBits(
  runs: readonly number[],
  width: number,
  height: number,
): Uint8Array {
  const total = width * height;
  const bits = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (i % 2 === 1 && run > 0) bits.fill(1, pos, Math.min(total, pos + run));
    pos += run;
  }
  return bits;
}

export function decodeMaskBits(
  data: string,
  width: number,
  height: number,
  opts?: DecodeRleOptions,
): Uint8Array {
  return runsToMaskBits(decodeRleRuns(data, width, height, opts), width, height);
}

/** Encode a 0/1 bitmap as alternating runs starting with background (0). */
export function encodeMaskBitsToRle(bits: Uint8Array, width: number, height: number): string {
  const w = validateDimension(width, 'mask width');
  const h = validateDimension(height, 'mask height');
  const total = w * h;
  if (bits.length !== total) {
    throw new Error('mask bits length must equal width*height');
  }
  if (total > MAX_BRUSH_PIXELS_PER_MASK) {
    throw new Error(`brush mask too large (max ${MAX_BRUSH_PIXELS_PER_MASK} pixels)`);
  }
  const runs: number[] = [];
  let expected = 0;
  let count = 0;
  for (let i = 0; i < total; i++) {
    const bit = bits[i] ? 1 : 0;
    if (bit === expected) {
      count += 1;
    } else {
      runs.push(count);
      count = 1;
      expected = bit;
    }
  }
  runs.push(count);
  if (runs.length > MAX_BRUSH_RUNS_PER_MASK) {
    throw new Error(`too many rle runs (max ${MAX_BRUSH_RUNS_PER_MASK})`);
  }
  const data = encodeRleRuns(runs);
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const rawBytes = (data.length / 4) * 3 - pad;
  if (rawBytes > MAX_BRUSH_ENCODED_BYTES_PER_MASK) {
    throw new Error('rle data too large');
  }
  return data;
}

export function verifyRleMask(
  mask: BrushMaskRle,
  opts: DecodeRleOptions & { expectedWidth?: number; expectedHeight?: number } = {},
): number[] {
  if (!mask || typeof mask !== 'object') throw new Error('mask must be an object');
  if (mask.format !== 'rle') throw new Error("mask format must be 'rle'");
  const width = validateDimension(mask.width, 'mask width');
  const height = validateDimension(mask.height, 'mask height');
  if (opts.expectedWidth !== undefined && width !== opts.expectedWidth) {
    throw new Error('mask width does not match item width');
  }
  if (opts.expectedHeight !== undefined && height !== opts.expectedHeight) {
    throw new Error('mask height does not match item height');
  }
  return decodeRleRuns(mask.data, width, height, opts);
}

export function validateBrushMaskClassIds(
  brushMasks: readonly BrushMask[],
  validClassIds: ReadonlySet<number>,
): void {
  if (!Array.isArray(brushMasks)) throw new Error('brush_masks must be a list');
  if (brushMasks.length > MAX_BRUSH_MASKS) {
    throw new Error(`too many brush masks (max ${MAX_BRUSH_MASKS})`);
  }
  for (const brush of brushMasks) {
    if (!Number.isInteger(brush.cls) || !validClassIds.has(brush.cls)) {
      throw new Error(`unknown class id ${String(brush.cls)}`);
    }
    verifyRleMask(brush.mask);
  }
}

/** Count foreground pixels without materializing a full-size bitmap. */
export function countRlePaintedPixels(data: string, width: number, height: number): number {
  const runs = decodeRleRuns(data, width, height);
  let count = 0;
  for (let i = 1; i < runs.length; i += 2) count += runs[i];
  return count;
}
