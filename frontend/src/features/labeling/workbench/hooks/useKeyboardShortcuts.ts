import { useEffect } from 'react';
import type { DatasetClassSpec } from '../../../../api/types';
import type { WorkbenchState } from './useWorkbenchState';
import type { ShapeEditing } from './useShapeEditing';

/** Global LabelImg keyboard shortcuts (shared by YOLO and Seg modes). */
export function useKeyboardShortcuts({
  state,
  classes,
  isSeg,
  lockedByOther,
  canvasReady,
  editing,
  navigation,
}: {
  state: WorkbenchState;
  classes: DatasetClassSpec[] | undefined;
  isSeg: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
  editing: ShapeEditing;
  navigation: {
    saveDraftNow: () => Promise<boolean>;
    goPrev: () => void;
    goNext: () => void;
    claimNextAndSelect: () => Promise<void>;
    verifyAndNext: () => Promise<void>;
  };
}) {
  const {
    pendingSwitchId,
    shortcutsOpen,
    historyOpen,
    classesModalOpen,
    conflictModal,
    labelPicker,
    tool,
    selectedIdx,
    drawingPoly,
    twoClickAnchor,
    defaultClass,
    setTool,
    setHoverHandle,
    setHoverVertex,
    setTwoClickAnchor,
    setDrawingPoly,
    setSelectedIdx,
    setDefaultClass,
    setZoom,
    setPan,
    setShowMaskOverlay,
  } = state;
  const { undo, redo, assignShapeClass, cancelNewPicker, duplicateShape, deleteShape, finishPolygon } = editing;
  const { saveDraftNow, goPrev, goNext, claimNextAndSelect, verifyAndNext } = navigation;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.target instanceof HTMLElement && e.target.closest('[role="separator"]')) return;
      if (
        e.target instanceof HTMLButtonElement &&
        (e.key === ' ' || e.key === 'Enter')
      ) return;
      if (pendingSwitchId !== null || shortcutsOpen || historyOpen || classesModalOpen || conflictModal !== null) return;

      const lower = e.key.toLowerCase();
      const editingBlocked = lockedByOther || !canvasReady;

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
            assignShapeClass(labelPicker.idx, cls.id, true);
            return;
          }
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          assignShapeClass(labelPicker.idx, defaultClass, true);
          return;
        }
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
        if (selectedIdx !== null) duplicateShape(selectedIdx);
      } else if (!editingBlocked && !e.ctrlKey && !e.metaKey && !e.altKey && lower === 'w') {
        e.preventDefault();
        setTool('draw');
        setHoverHandle(null);
        setHoverVertex(null);
      } else if (!editingBlocked && !e.ctrlKey && !e.metaKey && !e.altKey && lower === 'e') {
        e.preventDefault();
        setTool('edit');
        setTwoClickAnchor(null);
        setDrawingPoly([]);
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
        void verifyAndNext();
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
          setSelectedIdx(null);
        }
      } else if (!editingBlocked && (e.key === 'Backspace' || e.key === 'Delete')) {
        if (drawingPoly.length > 0 && e.key === 'Backspace') {
          e.preventDefault();
          setDrawingPoly((p) => p.slice(0, -1));
        } else if (selectedIdx !== null) {
          e.preventDefault();
          deleteShape(selectedIdx);
        }
      } else if (!editingBlocked && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && classes) {
        const cls = classes[Number(e.key) - 1];
        if (cls) {
          e.preventDefault();
          setDefaultClass(cls.id);
          if (selectedIdx !== null && tool === 'edit') {
            assignShapeClass(selectedIdx, cls.id, false);
          }
        }
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setZoom((z) => Math.min(8, Number((z * 1.2).toFixed(2))));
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
    selectedIdx,
    setDefaultClass,
    setDrawingPoly,
    setHoverHandle,
    setHoverVertex,
    setPan,
    setSelectedIdx,
    setShowMaskOverlay,
    setTool,
    setTwoClickAnchor,
    setZoom,
    shortcutsOpen,
    tool,
    twoClickAnchor,
    undo,
    verifyAndNext,
  ]);
}
