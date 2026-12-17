import { useCallback, useMemo, useRef } from 'react';
import type { MutableRefObject } from 'react';
import type { DatasetInfo, DatasetItem } from '../../../../api/types';
import type { WorkbenchLease } from '../session';
import type { InFlightSave, LabelState, SaveSnapshot } from '../types';

/** Narrow draft access handed to the canvas/editing layer (no raw ref bag exposure). */
export interface DraftAccess {
  read: () => LabelState;
  write: (next: LabelState) => void;
  bumpEditSeq: () => void;
  getEditSeq: () => number;
}

export interface DraftRenderSnapshot {
  activeItem: DatasetItem | undefined;
  dataset: DatasetInfo | undefined;
  draft: LabelState;
  isDirty: boolean;
  autoSave: boolean;
  /** Actual lock held by another user/tab (not merely annotation read-only). */
  lockedByOther: boolean;
  /** Whether draft writes are blocked for this snapshot (defaults to lockedByOther). */
  saveBlocked?: boolean;
  /** Lease is awaiting guarded revalidation after a transient heartbeat failure. */
  needsRevalidation?: boolean;
  /** Whether this tab currently owns the item lease; defaults to true for legacy callers. */
  leaseHeld?: boolean;
  datasetId: string;
}

export interface DraftRuntime {
  draftRef: MutableRefObject<LabelState>;
  loadedItemRef: MutableRefObject<{ id: number; ver: number } | null>;
  loadedVersionRef: MutableRefObject<number>;
  editSeqRef: MutableRefObject<number>;
  savedSeqRef: MutableRefObject<number>;
  ackedSeqRef: MutableRefObject<number>;
  inFlightSaveRef: MutableRefObject<InFlightSave | null>;
  unloadKeepaliveSentRef: MutableRefObject<boolean>;
  pendingNoticeRef: MutableRefObject<string | null>;
  latestSaveRef: MutableRefObject<SaveSnapshot>;
  /** True between brush pointerdown and pointerup; autosave pauses while a stroke is live. */
  strokeActiveRef: MutableRefObject<boolean>;
  /** Monotonic activation generation; bumped whenever the active dataset/item key changes. */
  activationEpochRef: MutableRefObject<number>;
  access: DraftAccess;
  /** Keep render-derived values in refs for detached saves and event handlers. */
  syncRenderSnapshot: (snapshot: DraftRenderSnapshot) => void;
  /** Adopt a server-side annotation version reported by claim/lease flows. */
  noteServerVersion: (itemId: number, version: number, mode: 'max' | 'set') => void;
}

/**
 * Whether an async draft/mutation result still belongs to the currently active item. Checks the
 * render-synchronized save snapshot, the loaded draft cursor, and the lease/session active item so
 * a late response from a previous item (or a previous activation of the same item) cannot mutate
 * the new item's dirty/seq/version/lease state.
 */
export function isDraftItemActive(
  runtime: Pick<DraftRuntime, 'latestSaveRef' | 'loadedItemRef'> & {
    activationEpochRef?: MutableRefObject<number>;
  },
  session: Partial<Pick<WorkbenchLease, 'isActiveItem' | 'isCurrentItem'>>,
  itemId: number,
  ctx?: { datasetId?: string; clientSessionId?: string; epoch?: number },
): boolean {
  if (
    ctx?.epoch !== undefined &&
    runtime.activationEpochRef &&
    runtime.activationEpochRef.current !== ctx.epoch
  ) {
    return false;
  }
  const live = runtime.latestSaveRef.current;
  if (live.itemId !== itemId) return false;
  if (ctx?.datasetId !== undefined && live.datasetId !== ctx.datasetId) return false;
  if (ctx?.clientSessionId !== undefined && live.clientSessionId !== ctx.clientSessionId) return false;
  const loaded = runtime.loadedItemRef.current;
  if (loaded && loaded.id !== itemId) return false;
  if (typeof session.isActiveItem === 'function' && !session.isActiveItem(itemId)) return false;
  if (typeof session.isCurrentItem === 'function' && !session.isCurrentItem(itemId)) return false;
  return true;
}

/**
 * Owns every draft/autosave/version ref. Only the draft module reads these refs directly; canvas
 * receives `access`, and other modules go through session commands or narrow callbacks.
 */
export function useDraftRuntime(clientSessionId: string): DraftRuntime {
  const draftRef = useRef<LabelState>({ boxes: [], polygons: [], brush_masks: [] });
  const loadedItemRef = useRef<{ id: number; ver: number } | null>(null);
  const loadedVersionRef = useRef<number>(0);
  const editSeqRef = useRef(0);
  const savedSeqRef = useRef(0);
  // Highest edit sequence the server has confirmed (mutation or detached save).
  const ackedSeqRef = useRef(0);
  const inFlightSaveRef = useRef<InFlightSave | null>(null);
  // Dedupe keepalive saves fired by pagehide + beforeunload for the same unload.
  const unloadKeepaliveSentRef = useRef(false);
  // Queued by background saves that finished while the tab was hidden; shown once it is visible.
  const pendingNoticeRef = useRef<string | null>(null);
  const strokeActiveRef = useRef(false);
  const activationKeyRef = useRef('');
  const activationEpochRef = useRef(0);
  const latestSaveRef = useRef<SaveSnapshot>({
    itemId: null,
    taskType: undefined,
    boxes: [],
    polygons: [],
    brush_masks: [],
    baseVersion: 0,
    clientSessionId,
    isDirty: false,
    autoSave: true,
    lockedByOther: false,
    saveBlocked: false,
    needsRevalidation: false,
    leaseHeld: false,
    datasetId: '',
    status: '',
  });

  const access = useMemo<DraftAccess>(
    () => ({
      read: () => draftRef.current,
      write: (next) => {
        draftRef.current = next;
      },
      bumpEditSeq: () => {
        editSeqRef.current += 1;
      },
      getEditSeq: () => editSeqRef.current,
    }),
    [],
  );

  const syncRenderSnapshot = useCallback(
    (snapshot: DraftRenderSnapshot) => {
      const activeId = snapshot.activeItem?.id ?? null;
      const activationKey = `${snapshot.datasetId}\u0000${activeId ?? ''}`;
      if (activationKeyRef.current !== activationKey) {
        activationKeyRef.current = activationKey;
        activationEpochRef.current += 1;
      }
      draftRef.current = snapshot.draft;
      latestSaveRef.current = {
        itemId: activeId,
        taskType: snapshot.dataset?.task_type,
        boxes: snapshot.draft.boxes,
        polygons: snapshot.draft.polygons,
        brush_masks: snapshot.draft.brush_masks,
        baseVersion: loadedVersionRef.current,
        clientSessionId,
        isDirty: snapshot.isDirty,
        autoSave: snapshot.autoSave,
        lockedByOther: snapshot.lockedByOther,
        saveBlocked: snapshot.saveBlocked ?? snapshot.lockedByOther,
        needsRevalidation: snapshot.needsRevalidation ?? false,
        leaseHeld: snapshot.leaseHeld ?? true,
        datasetId: snapshot.datasetId,
        status: snapshot.activeItem?.status || '',
      };
    },
    [clientSessionId],
  );

  const noteServerVersion = useCallback((itemId: number, version: number, mode: 'max' | 'set') => {
    const currentId = loadedItemRef.current?.id ?? null;
    if (currentId !== null && currentId !== itemId) return;
    if (mode === 'max') {
      loadedVersionRef.current = Math.max(loadedVersionRef.current, version);
    } else {
      // Header takeover sets the base version directly; leaving loadedItemRef at its previous
      // version lets the draft sync effect notice the server version change and refresh the
      // canvas draft from the newly patched item when the editor is clean.
      loadedVersionRef.current = version;
    }
  }, []);

  return {
    draftRef,
    loadedItemRef,
    loadedVersionRef,
    editSeqRef,
    savedSeqRef,
    ackedSeqRef,
    inFlightSaveRef,
    unloadKeepaliveSentRef,
    pendingNoticeRef,
    latestSaveRef,
    strokeActiveRef,
    activationEpochRef,
    access,
    syncRenderSnapshot,
    noteServerVersion,
  };
}
