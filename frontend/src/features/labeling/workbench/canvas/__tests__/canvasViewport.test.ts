import { describe, expect, it } from 'vitest';
import { computeWheelZoom, MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM } from '../useCanvasViewport';

describe('canvas viewport zoom clamp', () => {
  it('uses the 25%-3200% design range', () => {
    expect(MIN_CANVAS_ZOOM).toBe(0.25);
    expect(MAX_CANVAS_ZOOM).toBe(32);
  });

  it('steps in and out around the wheel direction', () => {
    expect(computeWheelZoom(1, -100)).toBeCloseTo(1.12);
    expect(computeWheelZoom(1, 100)).toBeCloseTo(1 / 1.12);
  });

  it('allows zooming past the old 800% cap up to 3200%', () => {
    expect(computeWheelZoom(8, -100)).toBeGreaterThan(8);
    expect(computeWheelZoom(30, -100)).toBe(32);
    expect(computeWheelZoom(32, -100)).toBe(32);
  });

  it('clamps zoom-out at 25%', () => {
    expect(computeWheelZoom(0.26, 100)).toBe(0.25);
    expect(computeWheelZoom(0.25, 100)).toBe(0.25);
  });
});
