import { useEffect, useRef } from 'react';
import type { WorkbenchState } from '../session';

/**
 * Canvas-owned side effects: reset interaction/viewport state when the active item changes, and
 * keep cursor/pending gestures read-only while editing is blocked.
 */
export function useCanvasStateSync({
  state,
  activeItemId,
  interactionBlocked,
}: {
  state: WorkbenchState;
  activeItemId: number | null;
  interactionBlocked: boolean;
}) {
  const {
    tool,
    setSelectedTarget,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
    setHiddenKeys,
    setLockedKeys,
    setTwoClickAnchor,
    setDrawingPoly,
    setLabelPicker,
    setZoom,
    setPan,
    setCanvasCursor,
  } = state;
  const prevItemIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (activeItemId === null) return;
    const prev = prevItemIdRef.current;
    prevItemIdRef.current = activeItemId;
    if (prev === activeItemId) return;
    setSelectedTarget(null);
    setHoverTarget(null);
    setHoverHandle(null);
    setHoverVertex(null);
    setHoverEdge(null);
    setHiddenKeys(new Set());
    setLockedKeys(new Set());
    setTwoClickAnchor(null);
    setDrawingPoly([]);
    setLabelPicker(null);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [
    activeItemId,
    setDrawingPoly,
    setHiddenKeys,
    setHoverEdge,
    setHoverHandle,
    setHoverTarget,
    setHoverVertex,
    setLabelPicker,
    setLockedKeys,
    setPan,
    setSelectedTarget,
    setTwoClickAnchor,
    setZoom,
  ]);

  useEffect(() => {
    if (interactionBlocked) {
      setTwoClickAnchor(null);
      setDrawingPoly([]);
      setHoverTarget(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setHoverEdge(null);
      setLabelPicker(null);
      setCanvasCursor('default');
    } else if (tool === 'draw') {
      setCanvasCursor('crosshair');
    } else if (tool === 'brush' || tool === 'eraser') {
      setCanvasCursor('none');
    } else {
      setCanvasCursor('default');
    }
  }, [
    interactionBlocked,
    tool,
    setCanvasCursor,
    setDrawingPoly,
    setHoverEdge,
    setHoverHandle,
    setHoverTarget,
    setHoverVertex,
    setLabelPicker,
    setTwoClickAnchor,
  ]);
}
