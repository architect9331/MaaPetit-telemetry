import type { BrushMask } from '../../../../api/types';
import { decodeMaskBits } from '../draft';
import type { BitmapRect } from './brushRaster';
import { mergeBitmapRects } from './brushRaster';

/**
 * Live decoded brush bitmaps live here, outside React state / undo snapshot history.
 * Snapshot history only keeps immutable RLE strings; a stroke mutates this cache in place and
 * encodes to RLE once on pointerup.
 */
export interface BrushBitmapEntry {
  itemId: number;
  brushId: string;
  width: number;
  height: number;
  bits: Uint8Array;
  /** RLE string currently represented by `bits` (empty for a brand-new unsaved stroke). */
  sourceData: string;
  canvas: HTMLCanvasElement | null;
  canvasColorKey: string;
  canvasRgb: [number, number, number] | null;
  /** Pixels changed since the colored canvas was last synced. */
  dirtyRect: BitmapRect | null;
}

const cache = new Map<string, BrushBitmapEntry>();

function cacheKey(itemId: number, brushId: string): string {
  return `${itemId}:${brushId}`;
}

export function clearBrushBitmapCache(itemId?: number): void {
  if (itemId === undefined) {
    cache.clear();
    return;
  }
  const prefix = `${itemId}:`;
  for (const key of Array.from(cache.keys())) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

export function getBrushBitmapEntry(itemId: number, brush: BrushMask): BrushBitmapEntry {
  const brushId = brush.id || `__anon_${brush.mask.width}x${brush.mask.height}_${brush.mask.data.slice(0, 12)}`;
  const key = cacheKey(itemId, brushId);
  const cached = cache.get(key);
  if (
    cached &&
    cached.width === brush.mask.width &&
    cached.height === brush.mask.height &&
    cached.sourceData === brush.mask.data
  ) {
    return cached;
  }
  const bits = decodeMaskBits(brush.mask.data, brush.mask.width, brush.mask.height);
  const entry: BrushBitmapEntry = {
    itemId,
    brushId,
    width: brush.mask.width,
    height: brush.mask.height,
    bits,
    sourceData: brush.mask.data,
    canvas: null,
    canvasColorKey: '',
    canvasRgb: null,
    dirtyRect: null,
  };
  cache.set(key, entry);
  return entry;
}

export function getBrushBitmapEntryById(itemId: number, brushId: string): BrushBitmapEntry | undefined {
  return cache.get(cacheKey(itemId, brushId));
}

export function createEmptyBrushBitmapEntry(
  itemId: number,
  brushId: string,
  width: number,
  height: number,
): BrushBitmapEntry {
  const entry: BrushBitmapEntry = {
    itemId,
    brushId,
    width,
    height,
    bits: new Uint8Array(width * height),
    sourceData: '',
    canvas: null,
    canvasColorKey: '',
    canvasRgb: null,
    dirtyRect: null,
  };
  cache.set(cacheKey(itemId, brushId), entry);
  return entry;
}

export function removeBrushBitmapEntry(itemId: number, brushId: string): void {
  cache.delete(cacheKey(itemId, brushId));
}

/** Remove any cached bitmap for a brush id across items (used when deleting/cancelling a region). */
export function removeBrushBitmapEntryByBrushId(brushId: string): void {
  for (const [key, entry] of Array.from(cache.entries())) {
    if (entry.brushId === brushId) cache.delete(key);
  }
}

export function markBrushBitmapDirty(entry: BrushBitmapEntry, rect: BitmapRect | null): void {
  if (!rect) return;
  entry.dirtyRect = mergeBitmapRects(entry.dirtyRect, rect);
}

export function markBrushBitmapDataSynced(entry: BrushBitmapEntry, data: string): void {
  entry.sourceData = data;
}

function createCanvas(width: number, height: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    return { canvas, ctx };
  } catch {
    return null;
  }
}

function paintRectIntoCanvas(
  entry: BrushBitmapEntry,
  ctx: CanvasRenderingContext2D,
  rgb: [number, number, number],
  rect: BitmapRect,
): void {
  const x0 = Math.max(0, rect.x0);
  const y0 = Math.max(0, rect.y0);
  const x1 = Math.min(entry.width, rect.x1);
  const y1 = Math.min(entry.height, rect.y1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return;
  const image = ctx.createImageData(rw, rh);
  const data = image.data;
  for (let y = 0; y < rh; y++) {
    const srcRow = (y0 + y) * entry.width + x0;
    for (let x = 0; x < rw; x++) {
      const bit = entry.bits[srcRow + x];
      const off = (y * rw + x) * 4;
      data[off] = rgb[0];
      data[off + 1] = rgb[1];
      data[off + 2] = rgb[2];
      data[off + 3] = bit ? 255 : 0;
    }
  }
  ctx.putImageData(image, x0, y0);
}

/**
 * Return an offscreen canvas where foreground bits are opaque `rgb` and background pixels are
 * transparent. Updated incrementally from `dirtyRect`; rebuilt if the class color changes.
 */
export function getBrushColoredCanvas(
  entry: BrushBitmapEntry,
  rgb: [number, number, number],
): HTMLCanvasElement | null {
  const colorKey = `${rgb[0]},${rgb[1]},${rgb[2]}`;
  if (!entry.canvas || entry.canvasColorKey !== colorKey) {
    const built = createCanvas(entry.width, entry.height);
    if (!built) return null;
    entry.canvas = built.canvas;
    entry.canvasColorKey = colorKey;
    entry.canvasRgb = rgb;
    built.ctx.clearRect(0, 0, entry.width, entry.height);
    paintRectIntoCanvas(entry, built.ctx, rgb, {
      x0: 0,
      y0: 0,
      x1: entry.width,
      y1: entry.height,
    });
    entry.dirtyRect = null;
    return entry.canvas;
  }
  if (entry.dirtyRect && entry.canvasRgb) {
    const ctx = entry.canvas.getContext('2d');
    if (ctx) paintRectIntoCanvas(entry, ctx, entry.canvasRgb, entry.dirtyRect);
    entry.dirtyRect = null;
  }
  return entry.canvas;
}
