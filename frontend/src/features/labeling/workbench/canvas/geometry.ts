import type { CanvasTransform } from '../../labelHelpers';

export function computeTransform(
  rectWidth: number,
  rectHeight: number,
  natWidth: number,
  natHeight: number,
  zoom: number,
  pan: { x: number; y: number },
): CanvasTransform {
  const baseScale = Math.min(
    (rectWidth - 48) / Math.max(1, natWidth),
    (rectHeight - 48) / Math.max(1, natHeight),
  );
  const scale = baseScale * zoom;
  const drawW = natWidth * scale;
  const drawH = natHeight * scale;
  const ox = (rectWidth - drawW) / 2 + pan.x;
  const oy = (rectHeight - drawH) / 2 + pan.y;
  return { ox, oy, drawW, drawH };
}
