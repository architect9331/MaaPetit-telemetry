import { useEffect, useRef, useState } from 'react';
import type { HandleKind } from '../../labelHelpers';
import type {
  ConflictModalState,
  HoverEdge,
  HoverVertex,
  ImgLoadState,
  LabelPickerState,
  LabelState,
  LiveBrushPreview,
  ShapeTarget,
  ToolMode,
} from '../types';

export function useWorkbenchState(initialItemId: number | null) {
  // Filters & active item
  const [statusFilter, setStatusFilter] = useState('');
  const [pageOffset, setPageOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<number | null>(initialItemId);
  // Item that must be shown but may live on another page; drives the page-locate search below.
  const [pendingLocateId, setPendingLocateId] = useState<number | null>(initialItemId);
  const [pendingSwitchId, setPendingSwitchId] = useState<number | null>(null);

  // LabelImg mode & preferences
  const [tool, setTool] = useState<ToolMode>('draw');
  // Brush diameter in natural image pixels; clamped to 1..100 by the shortcut/toolbar actions.
  const [brushSize, setBrushSize] = useState(20);
  const [useDefaultLabel, setUseDefaultLabel] = useState(true);
  const [defaultClass, setDefaultClass] = useState<number>(0);
  const [autoSave, setAutoSave] = useState(true);
  const [showMaskOverlay, setShowMaskOverlay] = useState(true);

  // Viewport
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  // Image decode state lives in useImageLoader (it owns imgRes / imgLoadState / canvasTick).
  const [imgRes, setImgRes] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [imgLoadState, setImgLoadState] = useState<ImgLoadState>('idle');
  const [imgReloadKey, setImgReloadKey] = useState(0);
  const [canvasTick, setCanvasTick] = useState(0);

  // Annotation state + undo/redo + visibility/lock view state.
  // Hidden/locked keys are intentionally NOT part of undo/redo snapshots.
  const [draft, setDraft] = useState<LabelState>({ boxes: [], polygons: [], brush_masks: [] });
  const [undoStack, setUndoStack] = useState<LabelState[]>([]);
  const [redoStack, setRedoStack] = useState<LabelState[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<ShapeTarget | null>(null);
  const [hoverTarget, setHoverTarget] = useState<ShapeTarget | null>(null);
  const [hoverHandle, setHoverHandle] = useState<{ idx: number; kind: HandleKind } | null>(null);
  const [hoverVertex, setHoverVertex] = useState<HoverVertex | null>(null);
  const [hoverEdge, setHoverEdge] = useState<HoverEdge | null>(null);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());
  const [lockedKeys, setLockedKeys] = useState<Set<string>>(new Set());
  // Live new-brush preview lives in a ref (not React state) so pointermove never re-renders the
  // whole page; the canvas draw loop reads it directly.
  const liveBrushRef = useRef<LiveBrushPreview | null>(null);

  // In-progress drawing state
  const [twoClickAnchor, setTwoClickAnchor] = useState<[number, number] | null>(null);
  const [drawingPoly, setDrawingPoly] = useState<Array<[number, number]>>([]);
  const [cursorNorm, setCursorNorm] = useState<[number, number] | null>(null);
  const [cursorLocal, setCursorLocal] = useState<{ x: number; y: number } | null>(null);
  const [canvasCursor, setCanvasCursor] = useState<string>('crosshair');
  const [labelPicker, setLabelPicker] = useState<LabelPickerState | null>(null);
  const [pickerInput, setPickerInput] = useState('');

  // Drawers & modals
  const [historyOpen, setHistoryOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [classesModalOpen, setClassesModalOpen] = useState(false);
  const [newClassInput, setNewClassInput] = useState('');
  const [classEdits, setClassEdits] = useState<Record<number, string>>({});
  const [classError, setClassError] = useState('');
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [conflictModal, setConflictModal] = useState<ConflictModalState | null>(null);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 2200);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  return {
    statusFilter,
    setStatusFilter,
    pageOffset,
    setPageOffset,
    selectedId,
    setSelectedId,
    pendingLocateId,
    setPendingLocateId,
    pendingSwitchId,
    setPendingSwitchId,
    tool,
    setTool,
    brushSize,
    setBrushSize,
    useDefaultLabel,
    setUseDefaultLabel,
    defaultClass,
    setDefaultClass,
    autoSave,
    setAutoSave,
    showMaskOverlay,
    setShowMaskOverlay,
    zoom,
    setZoom,
    pan,
    setPan,
    imgRes,
    setImgRes,
    imgLoadState,
    setImgLoadState,
    imgReloadKey,
    setImgReloadKey,
    canvasTick,
    setCanvasTick,
    draft,
    setDraft,
    undoStack,
    setUndoStack,
    redoStack,
    setRedoStack,
    isDirty,
    setIsDirty,
    selectedTarget,
    setSelectedTarget,
    hoverTarget,
    setHoverTarget,
    hoverHandle,
    setHoverHandle,
    hoverVertex,
    setHoverVertex,
    hoverEdge,
    setHoverEdge,
    hiddenKeys,
    setHiddenKeys,
    lockedKeys,
    setLockedKeys,
    liveBrushRef,
    twoClickAnchor,
    setTwoClickAnchor,
    drawingPoly,
    setDrawingPoly,
    cursorNorm,
    setCursorNorm,
    cursorLocal,
    setCursorLocal,
    canvasCursor,
    setCanvasCursor,
    labelPicker,
    setLabelPicker,
    pickerInput,
    setPickerInput,
    historyOpen,
    setHistoryOpen,
    shortcutsOpen,
    setShortcutsOpen,
    classesModalOpen,
    setClassesModalOpen,
    newClassInput,
    setNewClassInput,
    classEdits,
    setClassEdits,
    classError,
    setClassError,
    toastMsg,
    setToastMsg,
    conflictModal,
    setConflictModal,
  };
}

export type WorkbenchState = ReturnType<typeof useWorkbenchState>;
