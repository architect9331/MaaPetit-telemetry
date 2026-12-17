// @vitest-environment jsdom
import { useRef } from 'react';
import type { MutableRefObject } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatasetItem, YoloBox } from '../../../../../api/types';
import { useWorkbenchState } from '../../session';
import type { WorkbenchState } from '../../session';
import { useDraftRuntime, useDraftSync } from '..';

function makeItem(version: number, box: YoloBox): DatasetItem {
  return {
    id: 7,
    dataset_id: 'ds1',
    token: 't',
    image_token: 'img',
    mask_token: '',
    name: 'a.png',
    split: 'train',
    width: 100,
    height: 100,
    status: 'pending',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [box],
    box_count: 1,
    polygons: [],
    polygon_count: 0,
    annotation_version: version,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
  };
}

interface Handle {
  state: WorkbenchState;
}

function Harness({
  item,
  handleRef,
}: {
  item: DatasetItem;
  handleRef: MutableRefObject<Handle | null>;
}) {
  const state = useWorkbenchState(item.id);
  const runtime = useDraftRuntime('sid');
  useDraftSync({ state, runtime, activeItem: item, isDirty: state.isDirty });
  handleRef.current = { state };
  return null;
}

describe('useDraftSync external version refresh', () => {
  afterEach(() => cleanup());

  it('clears undo/redo snapshots when a clean external refresh replaces the draft', async () => {
    const v1 = makeItem(1, { cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 });
    const v2 = makeItem(2, { cls: 0, cx: 0.25, cy: 0.25, w: 0.1, h: 0.1 });
    const handleRef = { current: null as Handle | null };
    const { rerender } = render(<Harness item={v1} handleRef={handleRef} />);
    await waitFor(() => expect(handleRef.current?.state.draft.boxes).toHaveLength(1));

    const stale = { boxes: [], polygons: [], brush_masks: [] };
    act(() => {
      handleRef.current!.state.setUndoStack([stale]);
      handleRef.current!.state.setRedoStack([stale]);
    });

    rerender(<Harness item={v2} handleRef={handleRef} />);
    await waitFor(() => expect(handleRef.current?.state.draft.boxes[0]?.cx).toBe(0.25));
    expect(handleRef.current!.state.undoStack).toEqual([]);
    expect(handleRef.current!.state.redoStack).toEqual([]);
  });

  it('keeps local draft and undo history when the draft is dirty', async () => {
    const v1 = makeItem(1, { cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 });
    const v2 = makeItem(2, { cls: 0, cx: 0.25, cy: 0.25, w: 0.1, h: 0.1 });
    const handleRef = { current: null as Handle | null };
    const { rerender } = render(<Harness item={v1} handleRef={handleRef} />);
    await waitFor(() => expect(handleRef.current?.state.draft.boxes).toHaveLength(1));

    const local = { boxes: [{ cls: 1, cx: 0.7, cy: 0.7, w: 0.1, h: 0.1 }], polygons: [], brush_masks: [] };
    act(() => {
      handleRef.current!.state.setUndoStack([local]);
      handleRef.current!.state.setIsDirty(true);
    });

    rerender(<Harness item={v2} handleRef={handleRef} />);
    await waitFor(() => expect(handleRef.current?.state.undoStack).toHaveLength(1));
    expect(handleRef.current!.state.draft.boxes[0]?.cx).toBe(0.5);
  });
});
