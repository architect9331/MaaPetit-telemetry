import { useRef } from 'react';
import type { DragStateOrNull } from '../types';

/** Canvas DOM + pointer-drag refs owned by the canvas module. */
export function useCanvasRefs() {
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<DragStateOrNull>(null);
  return { canvasWrapRef, canvasRef, dragRef };
}

export type CanvasRefs = ReturnType<typeof useCanvasRefs>;
