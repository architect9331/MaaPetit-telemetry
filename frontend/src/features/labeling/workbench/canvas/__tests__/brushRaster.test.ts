import { describe, expect, it } from 'vitest';
import {
  clampBrushSize,
  mergeBitmapRects,
  paintBrushDisk,
  paintBrushLine,
} from '../brushRaster';

function bits(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height);
}

function owned(b: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < b.length; i++) if (b[i]) out.push(i);
  return out;
}

describe('brush rasterization', () => {
  it('merges dirty rectangles and clamps invalid brush sizes', () => {
    expect(mergeBitmapRects(null, { x0: 1, y0: 2, x1: 3, y1: 4 })).toEqual({
      x0: 1,
      y0: 2,
      x1: 3,
      y1: 4,
    });
    expect(
      mergeBitmapRects({ x0: 2, y0: 5, x1: 8, y1: 9 }, { x0: 4, y0: 1, x1: 6, y1: 12 }),
    ).toEqual({ x0: 2, y0: 1, x1: 8, y1: 12 });
    expect(clampBrushSize(Number.NaN)).toBe(20);
    expect(clampBrushSize(0)).toBe(1);
    expect(clampBrushSize(1000)).toBe(100);
    expect(clampBrushSize(20.4)).toBe(20);
    expect(clampBrushSize(20.6)).toBe(21);
  });

  it('paints a round dab, reports dirty bounds and ignores no-op writes', () => {
    const b = bits(12, 12);
    const rect = paintBrushDisk(b, 12, 12, 6, 6, 4, 1);
    expect(rect).not.toBeNull();
    expect(rect!.x0).toBeGreaterThanOrEqual(0);
    expect(rect!.y0).toBeGreaterThanOrEqual(0);
    expect(rect!.x1).toBeLessThanOrEqual(12);
    expect(rect!.y1).toBeLessThanOrEqual(12);
    expect(b[6 * 12 + 6]).toBe(1);
    expect(owned(b).length).toBeGreaterThan(4);

    // Re-painting the same value is a no-op and returns null.
    expect(paintBrushDisk(b, 12, 12, 6, 6, 4, 1)).toBeNull();

    const eraseRect = paintBrushDisk(b, 12, 12, 6, 6, 4, 0);
    expect(eraseRect).not.toBeNull();
    expect(owned(b)).toEqual([]);
  });

  it('always paints at least the pointer pixel even for tiny/clamped edge dabs', () => {
    const b = bits(5, 5);
    expect(paintBrushDisk(b, 5, 5, 0.2, 0.2, 1, 1)).not.toBeNull();
    expect(b[0]).toBe(1);

    const edge = bits(5, 5);
    expect(paintBrushDisk(edge, 5, 5, 4.9, 4.9, 1, 1)).not.toBeNull();
    expect(edge[4 * 5 + 4]).toBe(1);

    const outOfRange = bits(5, 5);
    expect(paintBrushDisk(outOfRange, 5, 5, 20, 20, 2, 1)).toBeNull();
  });

  it('interpolates round dabs along a line without gaps and supports erasing', () => {
    const b = bits(30, 12);
    const rect = paintBrushLine(b, 30, 12, 3, 5, 27, 5, 3, 1);
    expect(rect).not.toBeNull();
    expect(rect!.x0).toBeLessThanOrEqual(2);
    expect(rect!.x1).toBeGreaterThanOrEqual(28);
    for (let x = 3; x <= 27; x++) {
      expect(b[5 * 30 + x], `x=${x}`).toBe(1);
    }
    expect(b[0]).toBe(0);

    const erase = paintBrushLine(b, 30, 12, 3, 5, 27, 5, 3, 0);
    expect(erase).not.toBeNull();
    expect(owned(b)).toEqual([]);
  });

  it('rejects mismatched bit buffers', () => {
    expect(paintBrushDisk(bits(2, 2), 3, 3, 1, 1, 2, 1)).toBeNull();
    expect(paintBrushLine(bits(2, 2), 3, 3, 0, 0, 2, 2, 2, 1)).toBeNull();
  });
});
