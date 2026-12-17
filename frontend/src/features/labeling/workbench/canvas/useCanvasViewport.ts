import { useEffect } from 'react';
import type { RefObject } from 'react';
import type { WorkbenchState } from '../session';
import { computeTransform } from './geometry';

export const MIN_CANVAS_ZOOM = 0.25;
export const MAX_CANVAS_ZOOM = 32;
const WHEEL_ZOOM_FACTOR = 1.12;

/** Pure wheel-zoom step shared with tests; clamped to the 25%–3200% design range. */
export function computeWheelZoom(zoom: number, deltaY: number): number {
  const factor = deltaY < 0 ? WHEEL_ZOOM_FACTOR : 1 / WHEEL_ZOOM_FACTOR;
  return Math.max(MIN_CANVAS_ZOOM, Math.min(MAX_CANVAS_ZOOM, zoom * factor));
}

/** Wheel zoom anchored to the pointer (non-passive so scroll doesn't bubble). */
export function useCanvasViewport({
  state,
  canvasRef,
  imgRef,
  activeItemId,
}: {
  state: WorkbenchState;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  imgRef: RefObject<HTMLImageElement | null>;
  activeItemId: number | null;
}) {
  const { zoom, pan, setZoom, setPan } = state;

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const img = imgRef.current;
      if (!img) return;
      const rect = cvs.getBoundingClientRect();
      const nextZoom = computeWheelZoom(zoom, e.deltaY);
      if (nextZoom === zoom) return;

      const tfOld = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const tfBase = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, nextZoom, { x: 0, y: 0 });
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;
      const nx = (lx - tfOld.ox) / Math.max(1, tfOld.drawW);
      const ny = (ly - tfOld.oy) / Math.max(1, tfOld.drawH);

      setZoom(nextZoom);
      setPan({
        x: lx - nx * tfBase.drawW - tfBase.ox,
        y: ly - ny * tfBase.drawH - tfBase.oy,
      });
    };
    cvs.addEventListener('wheel', onWheel, { passive: false });
    return () => cvs.removeEventListener('wheel', onWheel);
  }, [activeItemId, canvasRef, imgRef, pan, setPan, setZoom, zoom]);
}
