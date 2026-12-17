// @vitest-environment jsdom
import { useCallback, useState } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DatasetInfo, DatasetItem } from '../../../../../api/types';
import type { WorkbenchLease, WorkbenchState } from '../../session';
import type { ConflictModalState } from '../../types';
import { useConflictResolution } from '../useConflictResolution';
import { useDraftRuntime } from '../runtime';

const DATASET: DatasetInfo = {
  id: 'ds1',
  name: 'Conflict dataset',
  description: '',
  task_type: 'yolo',
  classes: [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }],
  total_items: 2,
  status_counts: {},
  zip_filename: '',
  zip_size_bytes: 0,
  zip_sha256: '',
};

const EMPTY_DRAFT = { boxes: [], polygons: [], brush_masks: [] };

function makeItem(id: number, version: number): DatasetItem {
  return {
    id,
    dataset_id: 'ds1',
    token: `t${id}`,
    image_token: `img${id}`,
    mask_token: '',
    name: `${id}.png`,
    split: 'train',
    width: 100,
    height: 100,
    status: 'pending',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    annotation_version: version,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
  };
}

function useHarness(item: DatasetItem) {
  const runtime = useDraftRuntime('sid');
  runtime.syncRenderSnapshot({
    activeItem: item,
    dataset: DATASET,
    draft: EMPTY_DRAFT,
    isDirty: true,
    autoSave: true,
    lockedByOther: false,
    datasetId: 'ds1',
  });
  const [conflictModal, setConflictModal] = useState<ConflictModalState | null>(() => ({
    baseVersion: 1,
    serverVersion: 2,
    serverItem: makeItem(item.id, 2),
    intent: 'draft',
    activationEpoch: runtime.activationEpochRef.current,
  }));
  const noop = useCallback(() => {}, []);
  const state = {
    conflictModal,
    setConflictModal,
    draft: EMPTY_DRAFT,
    setDraft: noop,
    setUndoStack: noop,
    setRedoStack: noop,
    setIsDirty: noop,
    setSelectedTarget: noop,
    setHoverTarget: noop,
    setHoverHandle: noop,
    setHoverVertex: noop,
    setHoverEdge: noop,
    setHiddenKeys: noop,
    setLockedKeys: noop,
    setLabelPicker: noop,
  } as unknown as WorkbenchState;
  const session = {
    adoptLease: noop,
    clearLease: noop,
    markLockedByOther: noop,
    isActiveItem: (id: number) => item.id === id,
    isCurrentItem: (id: number) => item.id === id,
    isLeaseHeldFor: (id: number) => item.id === id,
    isMounted: () => true,
  } as unknown as WorkbenchLease;

  const resolution = useConflictResolution({
    state,
    runtime,
    session,
    isSeg: false,
    clientSessionId: 'sid',
    qc: new QueryClient(),
    submitMut: { mutateAsync: vi.fn() } as never,
    handleSubmitError: vi.fn(() => false),
    notify: vi.fn(),
  });
  return { conflictModal, resolution, runtime };
}

describe('useConflictResolution activation-scoped modal cleanup', () => {
  it('closes a stale conflict modal after switching items (A->B) and notifies nothing', () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 5);
    const { result, rerender } = renderHook(({ item }) => useHarness(item), {
      initialProps: { item: item1 },
    });

    expect(result.current.conflictModal).not.toBeNull();
    expect(result.current.conflictModal?.serverItem.id).toBe(1);

    act(() => {
      rerender({ item: item2 });
    });
    expect(result.current.conflictModal).toBeNull();

    // Returning to the original item (A->B->A) must not resurrect the old modal.
    act(() => {
      rerender({ item: item1 });
    });
    expect(result.current.conflictModal).toBeNull();
  });
});
