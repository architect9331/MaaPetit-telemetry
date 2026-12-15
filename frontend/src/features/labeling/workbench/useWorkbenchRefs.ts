import { useRef } from 'react';
import type { DatasetItem } from '../../../api/types';
import type { DragStateOrNull, InFlightSave, LabelState, SaveSnapshot } from './types';

export function useWorkbenchRefs(clientSessionId: string) {
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draftRef = useRef<LabelState>({ boxes: [], polygons: [] });
  const mountedRef = useRef(true);
  const currentItemIdRef = useRef<number | null>(null);
  const clientSessionIdRef = useRef(clientSessionId);
  const inFlightSaveRef = useRef<InFlightSave | null>(null);
  // Items whose lease was intentionally released (submit / reject / rollback): the polling sync
  // must not immediately re-claim them just because lock_owner became empty.
  const intentionallyReleasedRef = useRef<Set<number>>(new Set());
  // Dedupe keepalive saves fired by pagehide + beforeunload for the same unload.
  const unloadKeepaliveSentRef = useRef(false);
  const pickerInputRef = useRef<HTMLInputElement | null>(null);
  const fileBtnRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const loadedItemRef = useRef<{ id: number; ver: number } | null>(null);
  const loadedVersionRef = useRef<number>(0);
  const hasLeaseRef = useRef(false);
  const claimedItemIdRef = useRef<number | null>(null);
  const reclaimInFlightRef = useRef(false);
  const editSeqRef = useRef(0);
  const savedSeqRef = useRef(0);
  // Highest edit sequence the server has confirmed (mutation or detached save).
  const ackedSeqRef = useRef(0);
  // Queued by background saves that finished while the tab was hidden; shown once it is visible.
  const pendingNoticeRef = useRef<string | null>(null);
  // Which row to select after a page change: the last one when stepping back, else the first.
  const pendingPageSelectRef = useRef<'first' | 'last' | null>(null);
  // Mirrors of the item page, read by the deep-link search without retriggering it on each poll.
  const pageIdsRef = useRef<Set<number>>(new Set());
  const totalMatchedRef = useRef(0);
  const latestSaveRef = useRef<SaveSnapshot>({
    itemId: null,
    taskType: undefined,
    boxes: [],
    polygons: [],
    baseVersion: 0,
    clientSessionId: '',
    hasLease: false,
    isDirty: false,
    autoSave: true,
    lockedByOther: false,
    datasetId: '',
    status: '',
  });
  const dragRef = useRef<DragStateOrNull>(null);
  const patchItemInCacheRef = useRef<(item: DatasetItem) => void>(() => {});

  return {
    canvasWrapRef,
    canvasRef,
    draftRef,
    mountedRef,
    currentItemIdRef,
    clientSessionIdRef,
    inFlightSaveRef,
    intentionallyReleasedRef,
    unloadKeepaliveSentRef,
    pickerInputRef,
    fileBtnRefs,
    loadedItemRef,
    loadedVersionRef,
    hasLeaseRef,
    claimedItemIdRef,
    reclaimInFlightRef,
    editSeqRef,
    savedSeqRef,
    ackedSeqRef,
    pendingNoticeRef,
    pendingPageSelectRef,
    pageIdsRef,
    totalMatchedRef,
    latestSaveRef,
    dragRef,
    patchItemInCacheRef,
  };
}

export type WorkbenchRefs = ReturnType<typeof useWorkbenchRefs>;
