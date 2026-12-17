import { describe, expect, it } from 'vitest';
import type { BrushMask, SegPolygon } from '../../../../../api/types';
import {
  BrushMaskValidationError,
  MAX_BRUSH_DIMENSION,
  MAX_BRUSH_ENCODED_BYTES_PER_MASK,
  MAX_BRUSH_MASKS,
  MAX_BRUSH_PIXELS_PER_MASK,
  MAX_BRUSH_RUNS_PER_MASK,
  MAX_TOTAL_BRUSH_ENCODED_BYTES,
  MAX_TOTAL_BRUSH_PIXELS,
  MAX_TOTAL_BRUSH_RUNS,
  assertBrushMaskAggregateLimits,
  countRlePaintedPixels,
  decodeMaskBits,
  decodeRleRuns,
  encodeMaskBitsToRle,
  encodeRleRuns,
  runsToMaskBits,
  translateRleError,
  validateBrushMaskClassIds,
  validateBrushMasksForSave,
  validateRegionIds,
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

describe('RLE aggregate brush-mask limits', () => {
  it('mirrors the backend aggregate limit constants', () => {
    expect(MAX_TOTAL_BRUSH_PIXELS).toBe(100_000_000);
    expect(MAX_TOTAL_BRUSH_RUNS).toBe(500_000);
    expect(MAX_TOTAL_BRUSH_ENCODED_BYTES).toBe(2_000_000);
  });

  it('accepts masks within limits and reports aggregate totals', () => {
    const mask = {
      format: 'rle' as const,
      width: 4,
      height: 1,
      data: encodeRleRuns([0, 2, 2]),
    };
    const brushes: BrushMask[] = [
      { id: 'b1', cls: 0, mask },
      { id: 'b2', cls: 1, mask: { ...mask, data: encodeRleRuns([0, 4]) } },
    ];
    const totals = validateBrushMasksForSave(brushes);
    expect(totals.totalPixels).toBe(8);
    expect(totals.totalRuns).toBe(5);
    expect(totals.totalEncodedBytes).toBeGreaterThan(0);
  });

  it('rejects total mask pixels above 100MP before decoding later masks', () => {
    const width = 65535;
    const height = 610;
    const pixels = width * height;
    expect(pixels).toBeLessThanOrEqual(MAX_BRUSH_PIXELS_PER_MASK);
    const data = encodeRleRuns([0, pixels]);
    const brushes: BrushMask[] = Array.from({ length: 3 }, (_, i) => ({
      id: `b${i}`,
      cls: 0,
      mask: { format: 'rle', width, height, data },
    }));
    let caught: unknown;
    try {
      validateBrushMasksForSave(brushes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrushMaskValidationError);
    expect((caught as Error).message).toContain('像素过多');
    // Two such masks (≈80MP) are still allowed.
    expect(() => validateBrushMasksForSave(brushes.slice(0, 2))).not.toThrow();
  });

  it('rejects total RLE runs above 500k across masks', () => {
    const data = encodeRleRuns(new Array(MAX_BRUSH_RUNS_PER_MASK).fill(1));
    const mask = { format: 'rle' as const, width: 100, height: 1000, data };
    const brushes: BrushMask[] = Array.from({ length: 6 }, (_, i) => ({
      id: `b${i}`,
      cls: 0,
      mask,
    }));
    let caught: unknown;
    try {
      validateBrushMasksForSave(brushes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrushMaskValidationError);
    expect((caught as Error).message).toContain('游程总数过多');
  });

  it('rejects total encoded bytes above the limit and translates backend errors', () => {
    // The 2MB aggregate byte ceiling is tested directly since other limits dominate live payloads.
    expect(() =>
      assertBrushMaskAggregateLimits({
        totalPixels: 0,
        totalRuns: 0,
        totalEncodedBytes: MAX_TOTAL_BRUSH_ENCODED_BYTES + 1,
      }),
    ).toThrow(/编码数据总大小/);

    const mask = { format: 'rle' as const, width: 4, height: 1, data: encodeRleRuns([0, 2, 2]) };
    const brushes: BrushMask[] = [
      { id: 'b1', cls: 0, mask },
      { id: 'b2', cls: 0, mask },
    ];
    expect(() =>
      validateBrushMasksForSave(brushes, { maxTotalEncodedBytes: 3 }),
    ).toThrow(/编码数据总大小/);
    expect(translateRleError('too many total brush mask runs (max 500000)')).toContain('500000');
    expect(translateRleError('brush masks cover too many pixels (max 100000000)')).toContain(
      '100000000',
    );
    expect(translateRleError('brush mask data too large (max 2000000 bytes)')).toContain(
      '2000000',
    );
  });

  it('throws readable Chinese errors for invalid per-mask RLE payloads', () => {
    const bad: BrushMask = {
      id: 'b1',
      cls: 0,
      mask: { format: 'rle', width: 4, height: 1, data: '!!!!' },
    };
    let caught: unknown;
    try {
      validateBrushMasksForSave([bad]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BrushMaskValidationError);
    expect((caught as Error).message).toContain('Base64');
  });
});

describe('RLE brush-mask backend parity preflight', () => {
  function maskFor(width: number, height: number) {
    return {
      format: 'rle' as const,
      width,
      height,
      data: encodeRleRuns([0, width * height]),
    };
  }

  const baseBrush: BrushMask = { id: 'b1', cls: 0, mask: maskFor(4, 1) };

  function poly(id?: unknown): SegPolygon {
    const item: Record<string, unknown> = {
      cls: 0,
      points: [
        [0.1, 0.1],
        [0.9, 0.1],
        [0.9, 0.9],
      ],
    };
    if (id !== undefined) item.id = id;
    return item as unknown as SegPolygon;
  }

  it('requires strict integer class ids in 0..255 even without a class set', () => {
    expect(() => validateBrushMasksForSave([{ ...baseBrush, cls: 0 }])).not.toThrow();
    expect(() => validateBrushMasksForSave([{ ...baseBrush, cls: 255 }])).not.toThrow();
    for (const bad of [-1, 256, 1.5, NaN, Infinity, '0', true, null, undefined]) {
      expect(() =>
        validateBrushMasksForSave([{ ...baseBrush, cls: bad as never }]),
        String(bad),
      ).toThrow(BrushMaskValidationError);
    }
    expect(() =>
      validateBrushMasksForSave([{ ...baseBrush, cls: 300 }]),
    ).toThrow(/超出范围/);
    expect(() =>
      validateBrushMasksForSave([{ ...baseBrush, cls: 2 }], { validClassIds: new Set([1]) }),
    ).toThrow(/未知标签 ID 2/);
  });

  it('requires all masks to share the same dimensions', () => {
    const same = [
      { ...baseBrush, id: 'b1', mask: maskFor(4, 1) },
      { ...baseBrush, id: 'b2', mask: maskFor(4, 1) },
    ];
    expect(() => validateBrushMasksForSave(same)).not.toThrow();
    expect(() =>
      validateBrushMasksForSave([
        { ...baseBrush, id: 'b1', mask: maskFor(4, 1) },
        { ...baseBrush, id: 'b2', mask: maskFor(5, 1) },
      ]),
    ).toThrow(/相同的宽高/);
    expect(() =>
      validateBrushMasksForSave([
        { ...baseBrush, id: 'b1', mask: maskFor(4, 1) },
        { ...baseBrush, id: 'b2', mask: maskFor(4, 2) },
      ]),
    ).toThrow(/相同的宽高/);
  });

  it('validates stable region ids and uniqueness across polygons and brushes', () => {
    expect(() =>
      validateBrushMasksForSave([
        { ...baseBrush, id: 'region-A_1' },
        { ...baseBrush, id: 'a'.repeat(64) },
      ]),
    ).not.toThrow();
    // Legacy records with missing or null ids remain valid, including duplicates of "no id".
    expect(() =>
      validateBrushMasksForSave([
        { ...baseBrush, id: undefined },
        { ...baseBrush, id: undefined },
        { ...baseBrush, id: null as unknown as string },
      ]),
    ).not.toThrow();
    expect(() => validateRegionIds([poly(), poly()], [{ ...baseBrush, id: undefined }])).not.toThrow();

    for (const badId of ['', 'bad id', 'x/y', 'a'.repeat(65), 12, true, false]) {
      expect(() =>
        validateBrushMasksForSave([{ ...baseBrush, id: badId as never }]),
        String(badId),
      ).toThrow(/ID 无效/);
    }

    expect(() =>
      validateBrushMasksForSave([
        { ...baseBrush, id: 'dup' },
        { ...baseBrush, id: 'dup' },
      ]),
    ).toThrow(/重复/);
    expect(() =>
      validateBrushMasksForSave([{ ...baseBrush, id: 'shared' }], {
        polygons: [poly('shared')],
      }),
    ).toThrow(/重复/);
    expect(() =>
      validateBrushMasksForSave([{ ...baseBrush, id: 'b1' }], {
        polygons: [poly('dup'), poly('dup')],
      }),
    ).toThrow(/重复/);
    expect(() =>
      validateBrushMasksForSave([{ ...baseBrush, id: 'b1' }], {
        polygons: [poly('bad id')],
      }),
    ).toThrow(/多边形\[0\] ID 无效/);
    expect(() =>
      validateRegionIds([poly('shared')], [{ ...baseBrush, id: 'shared' }]),
    ).toThrow(/重复/);
    expect(() =>
      validateBrushMasksForSave([{ ...baseBrush, id: 'b1' }], {
        polygons: [poly('poly-1')],
      }),
    ).not.toThrow();
  });

  it('validates optional conf values on brush masks', () => {
    expect(() => validateBrushMasksForSave([{ ...baseBrush, conf: 0 }])).not.toThrow();
    expect(() => validateBrushMasksForSave([{ ...baseBrush, conf: 1 }])).not.toThrow();
    expect(() => validateBrushMasksForSave([{ ...baseBrush, conf: 0.5 }])).not.toThrow();
    for (const bad of [-0.1, 1.1, NaN, Infinity, '0.5', true]) {
      expect(() =>
        validateBrushMasksForSave([{ ...baseBrush, conf: bad as never }]),
        String(bad),
      ).toThrow(/置信度/);
    }
  });

  it('translates prefixed backend validation errors into readable Chinese', () => {
    const cases: Array<[string, string]> = [
      ['brush_mask[0] mask width out of range (1..65535)', '宽度超出范围'],
      ['brush_mask[0] mask height out of range (1..65535)', '高度超出范围'],
      ['brush_mask[0] class id 300 out of range', '300'],
      ['polygon[0] class id 999 out of range', '999'],
      ['brush_mask[0] invalid class id', '标签 ID 无效'],
      ['polygon[0] invalid class id', '标签 ID 无效'],
      ['brush_mask[0] missing class id', '缺少标签 ID'],
      ['brush_mask[0] conf must be in [0,1]', '置信度'],
      ['polygon[0] conf must be in [0,1]', '置信度'],
      ['brush_mask[0] conf must be numeric', '置信度'],
      ['brush_mask[0] conf must be finite', '置信度'],
      ['brush_mask[0] id must match [A-Za-z0-9_-]{1,64}', '区域 ID'],
      ['polygon[0] id must match [A-Za-z0-9_-]{1,64}', '区域 ID'],
      ["brush_mask[0] duplicate region id 'dup'", '重复'],
      ["polygon[0] duplicate region id 'dup'", '重复'],
      ['brush_mask[0] mask width must be a positive integer', '正整数'],
      ['polygon[0] unknown class id 3', '多边形使用了未知标签 ID 3'],
      ['brush_mask[0] unknown class id 3', '画笔区域使用了未知标签 ID 3'],
    ];
    for (const [raw, expected] of cases) {
      const translated = translateRleError(raw);
      expect(translated, raw).not.toBeNull();
      expect(translated, raw).toContain(expected);
      expect(translated, raw).toMatch(/[\u4e00-\u9fff]/);
      expect(translated, raw).not.toMatch(
        /out of range|must be|unknown class|duplicate region|invalid class/i,
      );
    }
    expect(translateRleError('some unrelated backend failure')).toBeNull();
  });
});
