import { useEffect, useState } from 'react';
import type { HandleKind } from '../../labelHelpers';
import type {
  ConflictModalState,
  ImgLoadState,
  LabelPickerState,
  LabelState,
  LockState,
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

  // Annotation state + undo/redo + visibility
  const [draft, setDraft] = useState<LabelState>({ boxes: [], polygons: [] });
  const [undoStack, setUndoStack] = useState<LabelState[]>([]);
  const [redoStack, setRedoStack] = useState<LabelState[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverHandle, setHoverHandle] = useState<{ idx: number; kind: HandleKind } | null>(null);
  const [hoverVertex, setHoverVertex] = useState<{ polyIdx: number; ptIdx: number } | null>(null);
  const [hiddenSet, setHiddenSet] = useState<Set<number>>(new Set());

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
  const [lockState, setLockState] = useState<LockState | null>(null);
  // Item id whose retained off-page snapshot passed the server lease verification (claimItem).
  // Retained snapshots are read-only until they appear here; cleared on release / failed verify.
  const [retainedLeaseVerifiedId, setRetainedLeaseVerifiedId] = useState<number | null>(null);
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
    selectedIdx,
    setSelectedIdx,
    hoverIdx,
    setHoverIdx,
    hoverHandle,
    setHoverHandle,
    hoverVertex,
    setHoverVertex,
    hiddenSet,
    setHiddenSet,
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
    lockState,
    setLockState,
    retainedLeaseVerifiedId,
    setRetainedLeaseVerifiedId,
    conflictModal,
    setConflictModal,
  };
}

export type WorkbenchState = ReturnType<typeof useWorkbenchState>;
