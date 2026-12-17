import { useEffect } from 'react';
import type { DatasetClassSpec } from '../../../../api/types';
import type { ShapeEditing } from '../canvas';
import type { WorkbenchState } from '../session';

/** Command interface consumed by keyboard shortcuts; keeps the hook decoupled from flow owners. */
export interface WorkbenchShortcutCommands {
  saveDraftNow: () => Promise<boolean>;
  goPrev: () => void;
  goNext: () => void;
  claimNextAndSelect: () => Promise<void>;
  verifyAndNext: () => Promise<void>;
  actualSize?: () => void;
}

function clampBrushSize(size: number): number {
  return Math.max(1, Math.min(100, Math.round(size)));
}

/** Global LabelImg keyboard shortcuts (shared by YOLO and Seg modes). */
export function useKeyboardShortcuts({
  state,
  classes,
  isSeg,
  lockedByOther,
  verifyBlocked = false,
  canvasReady,
  editing,
  commands,
}: {
  state: Pick<
    WorkbenchState,
    | 'pendingSwitchId'
    | 'shortcutsOpen'
    | 'historyOpen'
    | 'classesModalOpen'
    | 'conflictModal'
    | 'labelPicker'
    | 'tool'
    | 'selectedTarget'
    | 'drawingPoly'
    | 'twoClickAnchor'
    | 'defaultClass'
    | 'brushSize'
    | 'setTool'
    | 'setBrushSize'
    | 'setHoverTarget'
    | 'setHoverHandle'
    | 'setHoverVertex'
    | 'setHoverEdge'
    | 'setHiddenKeys'
    | 'setLockedKeys'
    | 'setTwoClickAnchor'
    | 'setDrawingPoly'
    | 'setSelectedTarget'
    | 'setDefaultClass'
    | 'setZoom'
    | 'setPan'
    | 'setShowMaskOverlay'
  >;
  classes: DatasetClassSpec[] | undefined;
  isSeg: boolean;
  /** Annotation editing unavailable (locked/other-tab/status read-only/canvas not ready). */
  lockedByOther: boolean;
  /** Review/verify action blocked; separate from annotation `lockedByOther`. */
  verifyBlocked?: boolean;
  canvasReady: boolean;
  editing: ShapeEditing;
  commands: WorkbenchShortcutCommands;
}) {
  const {
    pendingSwitchId,
    shortcutsOpen,
    historyOpen,
    classesModalOpen,
    conflictModal,
    labelPicker,
    tool,
    selectedTarget,
    drawingPoly,
    twoClickAnchor,
    defaultClass,
    setTool,
    setBrushSize,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
    setHiddenKeys,
    setLockedKeys,
    setTwoClickAnchor,
    setDrawingPoly,
    setSelectedTarget,
    setDefaultClass,
    setZoom,
    setPan,
    setShowMaskOverlay,
  } = state;
  const { undo, redo, assignShapeClass, cancelNewPicker, duplicateShape, deleteShape, finishPolygon } = editing;
  const { saveDraftNow, goPrev, goNext, claimNextAndSelect, verifyAndNext, actualSize } = commands;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
        return;
      }
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest('[contenteditable="true"]'))
      ) {
        return;
      }
      if (target instanceof Element && target.closest('[role="separator"]')) return;
      // Region-list options own Enter/Space activation and Delete/Backspace deletion; never let
      // those keys reach canvas shortcuts (e.g. Space approving and advancing the sample).
      if (
        target instanceof Element &&
        target.closest('[role="option"]') &&
        (e.key === 'Enter' || e.key === ' ' || e.key === 'Delete' || e.key === 'Backspace')
      ) {
        return;
      }
      if (target instanceof Element && target.closest('button')) {
        if (e.key === ' ' || e.key === 'Enter') return;
        // Single-key shortcuts should not fire while a toolbar/list button has focus.
        if (!(e.ctrlKey || e.metaKey)) return;
      }
      if (pendingSwitchId !== null || shortcutsOpen || historyOpen || classesModalOpen || conflictModal !== null) return;

      const lower = e.key.toLowerCase();
      const editingBlocked = lockedByOther || !canvasReady;
      const clearHover = () => {
        setHoverTarget(null);
        setHoverHandle(null);
        setHoverVertex(null);
        setHoverEdge(null);
      };
      const selectedKey = selectedTarget
        ? selectedTarget.kind === 'box'
          ? `box:${selectedTarget.idx}`
          : `${selectedTarget.kind}:${selectedTarget.id}`
        : null;

      // Label Picker shortcuts (1-9, Enter, Esc)
      if (labelPicker) {
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelNewPicker();
          return;
        }
        if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && classes) {
          const cls = classes[Number(e.key) - 1];
          if (cls) {
            e.preventDefault();
            assignShapeClass(labelPicker.target, cls.id, true);
            return;
          }
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          assignShapeClass(labelPicker.target, defaultClass, true);
          return;
        }
      }

      // View-state shortcuts (available even in read-only/blocked editing)
      if (e.altKey && !e.ctrlKey && !e.metaKey && lower === 'h' && selectedKey) {
        e.preventDefault();
        setHiddenKeys((prev) => {
          const next = new Set(prev);
          if (next.has(selectedKey)) next.delete(selectedKey);
          else next.add(selectedKey);
          return next;
        });
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && lower === 'l' && selectedKey) {
        e.preventDefault();
        setLockedKeys((prev) => {
          const next = new Set(prev);
          if (next.has(selectedKey)) next.delete(selectedKey);
          else next.add(selectedKey);
          return next;
        });
        return;
      }

      if ((e.ctrlKey || e.metaKey) && lower === 'z') {
        e.preventDefault();
        if (!editingBlocked) {
          if (e.shiftKey) redo();
          else undo();
        }
      } else if ((e.ctrlKey || e.metaKey) && lower === 'y') {
        e.preventDefault();
        if (!editingBlocked) redo();
      } else if ((e.ctrlKey || e.metaKey) && lower === 's') {
        e.preventDefault();
        void saveDraftNow();
      } else if ((e.ctrlKey || e.metaKey) && lower === 'd') {
        e.preventDefault();
        if (selectedTarget !== null) duplicateShape(selectedTarget);
      } else if (
        !editingBlocked &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        lower === 'w'
      ) {
        e.preventDefault();
        setTool('draw');
        clearHover();
      } else if (
        !editingBlocked &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        lower === 'e'
      ) {
        e.preventDefault();
        if (e.shiftKey && isSeg) {
          setTool('eraser');
          setTwoClickAnchor(null);
          setDrawingPoly([]);
          clearHover();
        } else {
          setTool('edit');
          setTwoClickAnchor(null);
          setDrawingPoly([]);
          clearHover();
        }
      } else if (
        !editingBlocked &&
        isSeg &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        lower === 'b'
      ) {
        e.preventDefault();
        setTool('brush');
        setTwoClickAnchor(null);
        setDrawingPoly([]);
        clearHover();
      } else if (
        !editingBlocked &&
        isSeg &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        lower === 'x'
      ) {
        e.preventDefault();
        setTool('eraser');
        setTwoClickAnchor(null);
        setDrawingPoly([]);
        clearHover();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && isSeg && e.key === '[') {
        e.preventDefault();
        setBrushSize((s) => clampBrushSize(s - 2));
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && isSeg && e.key === ']') {
        e.preventDefault();
        setBrushSize((s) => clampBrushSize(s + 2));
      } else if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.shiftKey &&
        (e.code === 'Digit1' || e.key === '!')
      ) {
        e.preventDefault();
        actualSize?.();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (lower === 'a' || e.key === 'ArrowLeft')) {
        e.preventDefault();
        goPrev();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (lower === 'd' || e.key === 'ArrowRight')) {
        e.preventDefault();
        goNext();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && lower === 'n') {
        e.preventDefault();
        void claimNextAndSelect();
      } else if (e.key === ' ') {
        e.preventDefault();
        if (!verifyBlocked) void verifyAndNext();
      } else if (!editingBlocked && e.key === 'Enter' && drawingPoly.length >= 3) {
        e.preventDefault();
        finishPolygon();
      } else if (e.key === 'Escape') {
        if (twoClickAnchor) {
          setTwoClickAnchor(null);
        } else if (drawingPoly.length > 0) {
          setDrawingPoly([]);
        } else if (tool === 'draw') {
          setTool('edit');
        } else {
          setSelectedTarget(null);
          clearHover();
        }
      } else if (!editingBlocked && (e.key === 'Backspace' || e.key === 'Delete')) {
        if (drawingPoly.length > 0 && e.key === 'Backspace') {
          e.preventDefault();
          setDrawingPoly((p) => p.slice(0, -1));
        } else if (selectedTarget !== null) {
          e.preventDefault();
          deleteShape(selectedTarget);
        }
      } else if (!editingBlocked && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && classes) {
        const cls = classes[Number(e.key) - 1];
        if (cls) {
          e.preventDefault();
          setDefaultClass(cls.id);
          if (selectedTarget !== null && tool === 'edit') {
            assignShapeClass(selectedTarget, cls.id, false);
          }
        }
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setZoom((z) => Math.min(32, Number((z * 1.2).toFixed(2))));
      } else if (e.key === '-') {
        e.preventDefault();
        setZoom((z) => Math.max(0.25, Number((z / 1.2).toFixed(2))));
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (lower === 'f' || e.key === '0')) {
        e.preventDefault();
        setZoom(1);
        setPan({ x: 0, y: 0 });
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && lower === 'm' && isSeg) {
        e.preventDefault();
        setShowMaskOverlay((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    actualSize,
    assignShapeClass,
    cancelNewPicker,
    canvasReady,
    claimNextAndSelect,
    classes,
    classesModalOpen,
    conflictModal,
    defaultClass,
    deleteShape,
    drawingPoly.length,
    duplicateShape,
    finishPolygon,
    goNext,
    goPrev,
    historyOpen,
    isSeg,
    labelPicker,
    lockedByOther,
    pendingSwitchId,
    redo,
    saveDraftNow,
    selectedTarget,
    setBrushSize,
    setDefaultClass,
    setDrawingPoly,
    setHiddenKeys,
    setHoverEdge,
    setHoverHandle,
    setHoverTarget,
    setHoverVertex,
    setLockedKeys,
    setPan,
    setSelectedTarget,
    setShowMaskOverlay,
    setTool,
    setTwoClickAnchor,
    setZoom,
    shortcutsOpen,
    tool,
    twoClickAnchor,
    undo,
    verifyAndNext,
    verifyBlocked,
  ]);
}
