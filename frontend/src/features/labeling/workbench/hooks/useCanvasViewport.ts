import { useEffect } from 'react';
import type { RefObject } from 'react';
import { computeTransform } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

/** Wheel zoom anchored to the pointer (non-passive so scroll doesn't bubble). */
export function useCanvasViewport({
  state,
  refs,
  imgRef,
  activeItemId,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  imgRef: RefObject<HTMLImageElement | null>;
  activeItemId: number | null;
}) {
  const { canvasRef } = refs;
  const { zoom, pan, setZoom, setPan } = state;

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const img = imgRef.current;
      if (!img) return;
      const rect = cvs.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nextZoom = Math.max(0.25, Math.min(8, zoom * factor));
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
