import { useEffect } from 'react';
import type { DatasetItem } from '../../../../api/types';
import type { WorkbenchState } from '../session';
import type { DraftRuntime } from './runtime';
import { draftFromItem } from './state';

/**
 * Sync the active item payload into the draft layer without losing viewport when the same item
 * updates cleanly. Canvas selection/viewport resets are owned by `canvas/useCanvasStateSync`.
 */
export function useDraftSync({
  state,
  runtime,
  activeItem,
  isDirty,
}: {
  state: Pick<
    WorkbenchState,
    'setDraft' | 'setUndoStack' | 'setRedoStack' | 'setIsDirty'
  >;
  runtime: DraftRuntime;
  activeItem: DatasetItem | undefined;
  isDirty: boolean;
}) {
  const { setDraft, setUndoStack, setRedoStack, setIsDirty } = state;
  const {
    draftRef,
    loadedItemRef,
    loadedVersionRef,
    editSeqRef,
    savedSeqRef,
    ackedSeqRef,
  } = runtime;

  useEffect(() => {
    if (!activeItem) return;
    const prev = loadedItemRef.current;
    const activeVersion = activeItem.annotation_version || 0;
    const isNewItem = !prev || prev.id !== activeItem.id;
    const versionChanged = Boolean(prev && prev.id === activeItem.id && prev.ver !== activeVersion);

    if (!isNewItem && prev && prev.ver > activeVersion) {
      // A save/claim/heartbeat already advanced the local version cursor past a cache payload
      // that has not been refetched yet; do not regress the base version (which would cause a
      // phantom 409 on the next save) just because isDirty or another dependency changed.
      return;
    }

    if (isNewItem) {
      loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
      loadedVersionRef.current = activeItem.annotation_version || 0;
      const nextDraft = draftFromItem(activeItem);
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      setUndoStack([]);
      setRedoStack([]);
      editSeqRef.current = 0;
      savedSeqRef.current = 0;
      ackedSeqRef.current = 0;
      setIsDirty(false);
    } else if (versionChanged && !isDirty && !runtime.strokeActiveRef.current) {
      loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
      loadedVersionRef.current = activeItem.annotation_version || 0;
      const nextDraft = draftFromItem(activeItem);
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      // The external refresh replaces the draft wholesale; prior edit snapshots can no longer be
      // applied safely (undoing them would resurrect stale server geometry).
      setUndoStack([]);
      setRedoStack([]);
    } else if (versionChanged && !runtime.strokeActiveRef.current) {
      loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
    }
  }, [
    activeItem,
    isDirty,
    ackedSeqRef,
    draftRef,
    editSeqRef,
    loadedItemRef,
    loadedVersionRef,
    runtime,
    savedSeqRef,
    setDraft,
    setIsDirty,
    setRedoStack,
    setUndoStack,
  ]);
}
