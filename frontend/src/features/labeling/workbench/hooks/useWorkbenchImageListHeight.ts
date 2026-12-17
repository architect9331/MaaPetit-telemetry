import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, RefObject } from 'react';
import { DEFAULT_IMAGE_LIST_HEIGHT_RATIO } from '../workbenchUtils';

const STORAGE_PREFIX = 'labeling-workbench:image-list-height:';
const SEPARATOR_HEIGHT = 8;
const MIN_PANEL_HEIGHT = 160;
const DEFAULT_RATIO = DEFAULT_IMAGE_LIST_HEIGHT_RATIO;
const MIN_RATIO = 0.2;
const MAX_RATIO = 0.75;
const KEYBOARD_STEP = 16;

function readStoredHeight(datasetId: string): number | null {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${datasetId}`);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeStoredHeight(datasetId: string, height: number): void {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${datasetId}`, String(Math.round(height)));
  } catch {
    // Storage may be unavailable (private mode / quota); keep the in-memory height.
  }
}

function imageListHeightBounds(containerHeight: number): { min: number; max: number } {
  const usable = Math.max(0, containerHeight - SEPARATOR_HEIGHT);
  if (usable <= 0) return { min: 0, max: 0 };
  const ratioMin = usable * MIN_RATIO;
  const ratioMax = usable * MAX_RATIO;
  const min = Math.max(ratioMin, MIN_PANEL_HEIGHT);
  const max = Math.min(ratioMax, usable - MIN_PANEL_HEIGHT);
  return min <= max ? { min, max } : { min: ratioMin, max: ratioMax };
}

function clampImageListHeight(height: number, containerHeight: number): number {
  const { min, max } = imageListHeightBounds(containerHeight);
  if (max <= 0) return 0;
  const usable = Math.max(0, containerHeight - SEPARATOR_HEIGHT);
  const safe = Number.isFinite(height) ? height : usable * DEFAULT_RATIO;
  return Math.round(Math.min(max, Math.max(min, safe)));
}

interface DragSession {
  pointerId: number;
  startY: number;
  startHeight: number;
}

export interface WorkbenchImageListHeight {
  containerRef: RefObject<HTMLElement | null>;
  height: number | null;
  dragging: boolean;
  separatorProps: {
    role: 'separator';
    tabIndex: number;
    'aria-orientation': 'horizontal';
    'aria-label': string;
    'aria-valuemin': number;
    'aria-valuemax': number;
    'aria-valuenow': number;
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  };
}

/** Per-dataset image list height with pointer drag, keyboard resize and localStorage persistence. */
export function useWorkbenchImageListHeight(datasetId: string): WorkbenchImageListHeight {
  const containerRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const lastHeightRef = useRef(0);
  const [containerHeight, setContainerHeight] = useState(0);
  const [desiredHeight, setDesiredHeight] = useState<number | null>(() => readStoredHeight(datasetId));
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    setDesiredHeight(readStoredHeight(datasetId));
    setDragging(false);
    dragRef.current = null;
  }, [datasetId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const next = el.getBoundingClientRect().height;
      setContainerHeight((prev) => (Math.abs(prev - next) < 0.5 ? prev : next));
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const height = useMemo(() => {
    if (containerHeight <= 0) return null;
    return clampImageListHeight(
      desiredHeight ?? containerHeight * DEFAULT_RATIO,
      containerHeight,
    );
  }, [containerHeight, desiredHeight]);

  useEffect(() => {
    lastHeightRef.current = height ?? 0;
  }, [height]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (containerHeight <= 0) return;
      const startHeight = clampImageListHeight(
        desiredHeight ?? containerHeight * DEFAULT_RATIO,
        containerHeight,
      );
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startHeight,
      };
      lastHeightRef.current = startHeight;
      setDesiredHeight(startHeight);
      setDragging(true);
    },
    [containerHeight, desiredHeight],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      const next = clampImageListHeight(
        drag.startHeight - (event.clientY - drag.startY),
        containerHeight,
      );
      lastHeightRef.current = next;
      setDesiredHeight(next);
    },
    [containerHeight],
  );

  const endDrag = useCallback((event: PointerEvent<HTMLDivElement>): DragSession | null => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
    return drag;
  }, []);

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = endDrag(event);
      if (!drag) return;
      writeStoredHeight(datasetId, lastHeightRef.current);
    },
    [datasetId, endDrag],
  );

  const onPointerCancel = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = endDrag(event);
      if (!drag) return;
      // Cancelled drags roll back to the starting height and must not be persisted.
      lastHeightRef.current = drag.startHeight;
      setDesiredHeight(drag.startHeight);
    },
    [endDrag],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      if (containerHeight <= 0) return;
      const current = clampImageListHeight(
        desiredHeight ?? containerHeight * DEFAULT_RATIO,
        containerHeight,
      );
      const next = clampImageListHeight(
        current + (event.key === 'ArrowUp' ? KEYBOARD_STEP : -KEYBOARD_STEP),
        containerHeight,
      );
      setDesiredHeight(next);
      lastHeightRef.current = next;
      writeStoredHeight(datasetId, next);
    },
    [containerHeight, datasetId, desiredHeight],
  );

  const separatorProps = useMemo(
    () => ({
      role: 'separator' as const,
      tabIndex: 0,
      'aria-orientation': 'horizontal' as const,
      'aria-label': '调整图片列表高度',
      'aria-valuemin': Math.round(imageListHeightBounds(containerHeight).min),
      'aria-valuemax': Math.round(imageListHeightBounds(containerHeight).max),
      'aria-valuenow': Math.round(height ?? 0),
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onKeyDown,
    }),
    [containerHeight, height, onKeyDown, onPointerCancel, onPointerDown, onPointerMove, onPointerUp],
  );

  return { containerRef, height, dragging, separatorProps };
}
