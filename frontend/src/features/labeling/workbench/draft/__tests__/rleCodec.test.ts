import { describe, expect, it } from 'vitest';
import type { BrushMask } from '../../../../../api/types';
import {
  MAX_BRUSH_DIMENSION,
  MAX_BRUSH_ENCODED_BYTES_PER_MASK,
  MAX_BRUSH_MASKS,
  MAX_BRUSH_PIXELS_PER_MASK,
  MAX_BRUSH_RUNS_PER_MASK,
  countRlePaintedPixels,
  decodeMaskBits,
  decodeRleRuns,
  encodeMaskBitsToRle,
  encodeRleRuns,
  runsToMaskBits,
  validateBrushMaskClassIds,
  verifyRleMask,
} from '../rleCodec';

function b64(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes));
}

function roundTripBits(bits: number[], width: number, height: number): Uint8Array {
  const encoded = encodeMaskBitsToRle(Uint8Array.from(bits), width, height);
  return decodeMaskBits(encoded, width, height);
}

describe('RLE brush mask codec', () => {
  it('matches the backend reference vector and round-trips multi-run masks', () => {
    expect(encodeRleRuns([0, 2, 1, 1, 2])).toBe('AAIBAQI=');
    expect(decodeRleRuns('AAIBAQI=', 3, 2)).toEqual([0, 2, 1, 1, 2]);

    const runs = [0, 3, 2, 1, 4, 2];
    const width = 6;
    const height = 2;
    const encoded = encodeRleRuns(runs);
    expect(decodeRleRuns(encoded, width, height)).toEqual(runs);
    const bits = runsToMaskBits(runs, width, height);
    expect(Array.from(bits)).toEqual([1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1]);
    expect(encodeMaskBitsToRle(bits, width, height)).toBe(encoded);
  });

  it('supports all-background, all-foreground, leading and trailing zero runs', () => {
    const allBg = roundTripBits([0, 0, 0, 0, 0, 0], 3, 2);
    expect(Array.from(allBg)).toEqual([0, 0, 0, 0, 0, 0]);

    const allFg = roundTripBits([1, 1, 1, 1, 1, 1], 3, 2);
    expect(Array.from(allFg)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(encodeMaskBitsToRle(Uint8Array.from([1, 1, 1, 1]), 2, 2)).toBe(encodeRleRuns([0, 4]));

    // Foreground starts at pixel 0 and ends before the last pixel: [0, 2, 3].
    const leadingTrailing = encodeMaskBitsToRle(Uint8Array.from([1, 1, 0, 0, 0]), 5, 1);
    expect(leadingTrailing).toBe('AAID');
    expect(decodeRleRuns('AAID', 5, 1)).toEqual([0, 2, 3]);
    expect(Array.from(decodeMaskBits('AAID', 5, 1))).toEqual([1, 1, 0, 0, 0]);
    expect(countRlePaintedPixels('AAID', 5, 1)).toBe(2);
  });

  it('supports multi-byte varints', () => {
    const runs = [0, 130, 16384, 4];
    const total = 0 + 130 + 16384 + 4;
    const data = encodeRleRuns(runs);
    expect(decodeRleRuns(data, total, 1)).toEqual(runs);
    const bits = decodeMaskBits(data, total, 1);
    expect(bits[0]).toBe(1);
    expect(bits[129]).toBe(1);
    expect(bits[130 + 16384]).toBe(1);
    expect(bits[total - 1]).toBe(1);
  });

  it('rejects malformed base64, non-canonical varints and invalid run totals', () => {
    const malformed = [
      '',
      '!!!!',
      'AA',
      'AAIBAQI',
      'AB==',
      'AAAAé',
      'gA==',
      b64([0x80, 0x00]),
      b64(Array.from({ length: 6 }, () => 0x80)),
    ];
    for (const data of malformed) {
      expect(() => decodeRleRuns(data, 1, 1), data).toThrow();
    }

    // Run sum mismatches and overruns.
    expect(() => decodeRleRuns(encodeRleRuns([0, 2]), 4, 1)).toThrow();
    expect(() => decodeRleRuns(encodeRleRuns([5]), 2, 2)).toThrow();
    expect(() => decodeRleRuns(encodeRleRuns([0, 3]), 2, 2)).toThrow();
  });

  it('enforces dimensions, pixel, run and encoded-byte limits', () => {
    expect(() => decodeRleRuns('AA==', 0, 1)).toThrow();
    expect(() => decodeRleRuns('AA==', 1, -1)).toThrow();
    expect(() => decodeRleRuns('AA==', 1.5, 1)).toThrow();
    expect(() => decodeRleRuns('AA==', MAX_BRUSH_DIMENSION + 1, 1)).toThrow();
    expect(() => decodeRleRuns(encodeRleRuns([MAX_BRUSH_PIXELS_PER_MASK + 1]), 1, 1)).toThrow();

    // 65535 * 900 exceeds 40 MP even though each dimension alone is valid.
    expect(() => decodeRleRuns(b64([0]), MAX_BRUSH_DIMENSION, 900)).toThrow();

    const fiveRuns = encodeRleRuns([1, 1, 1, 1, 1]);
    expect(() => decodeRleRuns(fiveRuns, 5, 1, { maxRuns: 4 })).toThrow();
    expect(() => decodeRleRuns(encodeRleRuns([0, 4]), 2, 2, { maxEncodedBytes: 1 })).toThrow();

    // Encoding enforces the per-mask 100k run cap.
    const manyRunsBits = new Uint8Array(MAX_BRUSH_RUNS_PER_MASK + 1);
    for (let i = 1; i < manyRunsBits.length; i += 2) manyRunsBits[i] = 1;
    expect(() => encodeMaskBitsToRle(manyRunsBits, manyRunsBits.length, 1)).toThrow();
  });

  it('rejects invalid encode inputs and oversized bitsets', () => {
    expect(() => encodeRleRuns([])).toThrow();
    expect(() => encodeRleRuns([-1])).toThrow();
    expect(() => encodeRleRuns([1.5])).toThrow();
    expect(() => encodeMaskBitsToRle(new Uint8Array(3), 2, 2)).toThrow();
    expect(() => encodeMaskBitsToRle(new Uint8Array(4), 0, 1)).toThrow();
    expect(() => countRlePaintedPixels('AAID', 4, 1)).toThrow();
    expect(MAX_BRUSH_ENCODED_BYTES_PER_MASK).toBe(1_000_000);
  });

  it('verifies mask objects and validates class ids / mask count', () => {
    const mask = {
      format: 'rle',
      width: 2,
      height: 2,
      data: encodeRleRuns([0, 4]),
    } as const;
    expect(verifyRleMask(mask, { expectedWidth: 2, expectedHeight: 2 })).toEqual([0, 4]);
    expect(() => verifyRleMask(mask, { expectedWidth: 3 })).toThrow();
    expect(() => verifyRleMask({ ...mask, format: 'png' } as never)).toThrow();

    const brush: BrushMask = { id: 'b1', cls: 2, mask };
    expect(() => validateBrushMaskClassIds([brush], new Set([2]))).not.toThrow();
    expect(() => validateBrushMaskClassIds([brush], new Set([1]))).toThrow();
    const tooMany = Array.from({ length: MAX_BRUSH_MASKS + 1 }, () => brush);
    expect(() => validateBrushMaskClassIds(tooMany, new Set([2]))).toThrow();
  });
});
