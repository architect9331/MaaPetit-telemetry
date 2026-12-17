export interface BitmapRect {
  x0: number;
  y0: number;
  x1: number; // exclusive
  y1: number; // exclusive
}

export function mergeBitmapRects(a: BitmapRect | null, b: BitmapRect | null): BitmapRect | null {
  if (!a) return b;
  if (!b) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(v)));
}

/**
 * Stamp a round brush dab (diameter in natural pixels) into a 0/1 bitmap.
 * Coordinates are continuous natural-image coordinates; pixel centers are at (x+0.5, y+0.5).
 */
export function paintBrushDisk(
  bits: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  diameter: number,
  value: 0 | 1,
): BitmapRect | null {
  if (width <= 0 || height <= 0 || bits.length < width * height) return null;
  const radius = Math.max(0.5, diameter / 2);
  const minX = Math.max(0, Math.floor(cx - radius - 0.5));
  const maxX = Math.min(width - 1, Math.ceil(cx + radius + 0.5));
  const minY = Math.max(0, Math.floor(cy - radius - 0.5));
  const maxY = Math.min(height - 1, Math.ceil(cy + radius + 0.5));
  if (minX > maxX || minY > maxY) return null;

  const r2 = radius * radius;
  let changed = false;
  let bx0 = width;
  let by0 = height;
  let bx1 = 0;
  let by1 = 0;
  for (let y = minY; y <= maxY; y++) {
    const dy = y + 0.5 - cy;
    for (let x = minX; x <= maxX; x++) {
      const dx = x + 0.5 - cx;
      if (dx * dx + dy * dy > r2) continue;
      const idx = y * width + x;
      if (bits[idx] !== value) {
        bits[idx] = value;
        changed = true;
        if (x < bx0) bx0 = x;
        if (y < by0) by0 = y;
        if (x >= bx1) bx1 = x + 1;
        if (y >= by1) by1 = y + 1;
      }
    }
  }
  // For 1px dabs near edges the geometric circle can miss every pixel center; always include
  // the pointer's own pixel so a click/drag never silently paints nothing.
  const tx = clampInt(Math.floor(cx), 0, width - 1);
  const ty = clampInt(Math.floor(cy), 0, height - 1);
  const tidx = ty * width + tx;
  if (bits[tidx] !== value) {
    bits[tidx] = value;
    changed = true;
    if (tx < bx0) bx0 = tx;
    if (ty < by0) by0 = ty;
    if (tx >= bx1) bx1 = tx + 1;
    if (ty >= by1) by1 = ty + 1;
  }
  return changed ? { x0: bx0, y0: by0, x1: bx1, y1: by1 } : null;
}

/** Interpolate a move segment with overlapping round dabs; returns the union dirty rect. */
export function paintBrushLine(
  bits: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  diameter: number,
  value: 0 | 1,
): BitmapRect | null {
  const radius = Math.max(0.5, diameter / 2);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  const spacing = Math.max(0.5, radius * 0.5);
  const steps = Math.max(1, Math.ceil(dist / spacing));
  let dirty: BitmapRect | null = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const rect = paintBrushDisk(bits, width, height, x0 + dx * t, y0 + dy * t, diameter, value);
    dirty = mergeBitmapRects(dirty, rect);
  }
  return dirty;
}

export function clampBrushSize(size: number): number {
  if (!Number.isFinite(size)) return 20;
  return Math.max(1, Math.min(100, Math.round(size)));
}
