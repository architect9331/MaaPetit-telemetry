import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, api, fmtEpoch } from '../../api/client';
import type { DatasetClassSpec, DatasetItem, MeResponse, SegPolygon, YoloBox } from '../../api/types';
import { AppIcon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { SlideOver } from '../../components/SlideOver';
import {
  applyBoxResize,
  getBoxHandles,
  getClassColor,
  getSourceLabel,
  getStatusMeta,
  getTabSessionId,
  HANDLE_CURSOR,
  hitTestBoxBody,
  hitTestBoxHandle,
  hitTestPolygonBody,
  hitTestPolyVertex,
  mergeBoxes,
  mergePolygons,
  type CanvasTransform,
  type HandleKind,
} from './labelHelpers';

interface LabelState {
  boxes: YoloBox[];
  polygons: SegPolygon[];
}

/**
 * Browsers cap `fetch(..., { keepalive: true })` request bodies at 64KiB and drop anything larger
 * silently. Complex segmentation polygons blow past that easily, so stay a little under the cap.
 */
const KEEPALIVE_BODY_LIMIT = 60 * 1024;

/** Items fetched per request in the workbench list (the API caps `limit` at 120). */
const PAGE_SIZE = 60;

type ToolMode = 'draw' | 'edit';

interface LabelPickerState {
  idx: number;
  x: number;
  y: number;
  isNew: boolean;
  canEditActions: boolean;
}

function cloneDraft(d: LabelState): LabelState {
  return {
    boxes: d.boxes.map((b) => ({ ...b })),
    polygons: d.polygons.map((p) => ({ ...p, points: p.points.map(([x, y]) => [x, y] as [number, number]) })),
  };
}

function computeTransform(
  rectWidth: number,
  rectHeight: number,
  natWidth: number,
  natHeight: number,
  zoom: number,
  pan: { x: number; y: number },
): CanvasTransform {
  const baseScale = Math.min((rectWidth - 48) / Math.max(1, natWidth), (rectHeight - 48) / Math.max(1, natHeight));
  const scale = baseScale * zoom;
  const drawW = natWidth * scale;
  const drawH = natHeight * scale;
  const ox = (rectWidth - drawW) / 2 + pan.x;
  const oy = (rectHeight - drawH) / 2 + pan.y;
  return { ox, oy, drawW, drawH };
}

function RailButton({
  icon,
  label,
  shortcut,
  active = false,
  accent = false,
  badgeDot = false,
  disabled = false,
  onClick,
}: {
  icon: Parameters<typeof AppIcon>[0]['name'];
  label: string;
  shortcut?: string;
  active?: boolean;
  accent?: boolean;
  badgeDot?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const tip = shortcut ? `${label} (${shortcut})` : label;
  return (
    <button
      type="button"
      disabled={disabled}
      title={tip}
      aria-label={tip}
      onClick={onClick}
      className={`relative w-[60px] py-1.5 px-1 rounded-[8px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
        active
          ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
          : accent
            ? 'text-[var(--ok)] hover:bg-[var(--ok-soft)]'
            : 'text-[var(--text-2)] hover:bg-[var(--surface)] hover:text-[var(--text)]'
      }`}
    >
      <AppIcon name={icon} color={active ? 'var(--accent-text)' : accent ? 'var(--ok)' : 'currentColor'} />
      <span className="leading-tight truncate max-w-full">{label}</span>
      {badgeDot && (
        <span
          className="absolute top-1.5 right-2 w-1.5 h-1.5 rounded-full bg-[var(--accent)]"
          aria-hidden="true"
        />
      )}
    </button>
  );
}

export function LabelingWorkbenchPage({ me }: { me: MeResponse }) {
  const { datasetId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  // Filters & active item
  const [statusFilter, setStatusFilter] = useState('');
  const [pageOffset, setPageOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<number | null>(() => {
    const raw = Number(searchParams.get('item'));
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  });
  // Item that must be shown but may live on another page; drives the page-locate search below.
  const [pendingLocateId, setPendingLocateId] = useState<number | null>(() => {
    const raw = Number(searchParams.get('item'));
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  });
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
  const [imgRes, setImgRes] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [imgLoadState, setImgLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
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
  const [lockState, setLockState] = useState<{
    owner: string;
    sameUserOtherTab: boolean;
    expiresAt: number;
  } | null>(null);
  const [conflictModal, setConflictModal] = useState<{
    baseVersion: number;
    serverVersion: number;
    serverItem: DatasetItem;
    intent: 'draft' | 'review' | 'approve';
  } | null>(null);

  const clientSessionId = useMemo(() => getTabSessionId(), []);

  // Refs
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draftRef = useRef<LabelState>({ boxes: [], polygons: [] });
  const imgRef = useRef<HTMLImageElement | null>(null);
  const maskImgRef = useRef<HTMLImageElement | null>(null);
  const mountedRef = useRef(true);
  const currentItemIdRef = useRef<number | null>(null);
  const clientSessionIdRef = useRef(clientSessionId);
  clientSessionIdRef.current = clientSessionId;
  const inFlightSaveRef = useRef<{ itemId: number; seq: number; unloadSafe: boolean } | null>(null);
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
  const latestSaveRef = useRef<{
    itemId: number | null;
    taskType: 'yolo' | 'seg' | undefined;
    boxes: YoloBox[];
    polygons: SegPolygon[];
    baseVersion: number;
    clientSessionId: string;
    hasLease: boolean;
    isDirty: boolean;
    autoSave: boolean;
    lockedByOther: boolean;
    datasetId: string;
  }>({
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
  });

  const dragRef = useRef<
    | { kind: 'create-box'; start: [number, number]; cur: [number, number]; startClient: { x: number; y: number }; moved: boolean }
    | { kind: 'move-box'; idx: number; start: [number, number]; orig: YoloBox; origDraft: LabelState; moved: boolean }
    | { kind: 'resize-box'; idx: number; handle: HandleKind; orig: YoloBox; origDraft: LabelState; moved: boolean }
    | { kind: 'move-vertex'; polyIdx: number; ptIdx: number; origDraft: LabelState; moved: boolean }
    | { kind: 'move-poly'; polyIdx: number; start: [number, number]; origPoly: SegPolygon; origDraft: LabelState; moved: boolean }
    | { kind: 'pan'; startX: number; startY: number; origPan: { x: number; y: number } }
    | null
  >(null);

  const notify = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 2200);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const itemsQ = useQuery({
    queryKey: ['dataset-items', datasetId, statusFilter, pageOffset],
    queryFn: ({ signal }) => api.datasetItems(datasetId, '', statusFilter, '', pageOffset, PAGE_SIZE, signal),
    enabled: Boolean(datasetId),
    refetchInterval: 6000,
    refetchIntervalInBackground: false,
  });

  const dataset = itemsQ.data?.dataset;
  const items = itemsQ.data?.items || [];
  const isSeg = dataset?.task_type === 'seg';
  const totalMatched = itemsQ.data?.total_matched ?? 0;
  const hasItemsPage = Boolean(itemsQ.data);

  // Kept in refs so the page-locate search below does not restart on every 6s poll.
  pageIdsRef.current = new Set(items.map((i) => i.id));
  totalMatchedRef.current = totalMatched;

  /**
   * Target item that must be shown but is not on the current page (a `?item=<id>` deep link past
   * page 1, or an item handed over by "claim next"). The API tops out at 120 items per request, so
   * the page holding it is located with a binary search over the list positions (ordered by id) and
   * we jump there, instead of silently falling back to the first row.
   *
   * While a locate is in flight, the auto-selection below holds off — otherwise it would bookmark
   * the first row of whatever page happened to be loaded.
   */
  useEffect(() => {
    if (pendingLocateId === null || !hasItemsPage) return;
    if (pageIdsRef.current.has(pendingLocateId)) {
      setSelectedId(pendingLocateId);
      setPendingLocateId(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      let lo = 0;
      let hi = Math.max(0, totalMatchedRef.current - 1);
      let found = -1;
      while (lo <= hi && !cancelled) {
        const mid = Math.floor((lo + hi) / 2);
        const res = await api.datasetItems(datasetId, '', statusFilter, '', mid, 1).catch(() => null);
        if (cancelled) return;
        if (!res || res.items.length === 0) break;
        const probeId = res.items[0].id;
        if (probeId === pendingLocateId) {
          found = mid;
          break;
        }
        if (probeId < pendingLocateId) lo = mid + 1;
        else hi = mid - 1;
      }
      if (cancelled) return;
      const targetOffset = found >= 0 ? Math.floor(found / PAGE_SIZE) * PAGE_SIZE : -1;
      if (targetOffset >= 0 && targetOffset !== pageOffset) {
        setPageOffset(targetOffset);
        return;
      }
      if (targetOffset >= 0) {
        // Already on the page that should hold it — give up and drop the target.
        setPendingLocateId(null);
        return;
      }
      // Not in the *filtered* list at all. `claim-next` hands over a rejected / ai_draft / pending
      // / annotating sample, so a view filtered to e.g. `approved` or `in_review` can never show
      // it: dropping the target here would leave the server lease held by an invisible item and
      // the page stuck on someone else's row. Clear the filter and let the locate run again.
      if (statusFilter) {
        setStatusFilter('');
        return;
      }
      setPendingLocateId(null);
      notify('已锁定的样本不在当前列表中，请刷新后重试');
    })();
    return () => {
      cancelled = true;
    };
  }, [datasetId, hasItemsPage, items.length, notify, pageOffset, pendingLocateId, statusFilter]);

  useEffect(() => {
    // Hold the selection while a target item is still being located.
    if (pendingLocateId !== null) return;
    if (items.length > 0 && (selectedId === null || !items.some((i) => i.id === selectedId))) {
      const want = pendingPageSelectRef.current;
      pendingPageSelectRef.current = null;
      setSelectedId(want === 'last' ? items[items.length - 1].id : items[0].id);
    }
  }, [items, selectedId, pendingLocateId]);

  // A page can shrink (items deleted / triaged elsewhere) while it is open.
  useEffect(() => {
    if (!hasItemsPage || pageOffset === 0) return;
    if (items.length === 0 && totalMatched > 0) {
      setPageOffset(Math.max(0, Math.floor((totalMatched - 1) / PAGE_SIZE) * PAGE_SIZE));
    }
  }, [hasItemsPage, items.length, pageOffset, totalMatched]);

  const currentIdx = useMemo(() => items.findIndex((i) => i.id === selectedId), [items, selectedId]);
  const activeItem: DatasetItem | undefined = currentIdx >= 0 ? items[currentIdx] : undefined;

  const lockedByOther = Boolean(
    lockState ||
      (activeItem?.lock_owner &&
        (activeItem.lock_owner !== me.login || (activeItem.lock_session_id && activeItem.lock_session_id !== clientSessionId))),
  );
  const lockOwnerDisplay = lockState?.owner || activeItem?.lock_owner || '';
  const isSameUserOtherTab = Boolean(
    lockState?.sameUserOtherTab ||
      (activeItem?.lock_owner === me.login && activeItem?.lock_session_id && activeItem.lock_session_id !== clientSessionId),
  );
  const canvasReady = imgLoadState === 'ready';
  const editBlocked = lockedByOther || (activeItem !== undefined && !canvasReady);

  useEffect(() => {
    if (lockedByOther) {
      setTwoClickAnchor(null);
      setDrawingPoly([]);
      setHoverHandle(null);
      setHoverVertex(null);
      setLabelPicker(null);
      setCanvasCursor('default');
    } else {
      setCanvasCursor(tool === 'draw' ? 'crosshair' : 'default');
    }
  }, [lockedByOther, tool]);

  // Scroll active file row into view smoothly
  useEffect(() => {
    if (selectedId === null) return;
    fileBtnRefs.current[selectedId]?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  useEffect(() => {
    if (dataset?.classes && dataset.classes.length > 0) {
      if (!dataset.classes.some((c) => c.id === defaultClass)) {
        setDefaultClass(dataset.classes[0].id);
      }
    }
  }, [dataset, defaultClass]);

  // Sync item payload into workbench without losing viewport when same item updates cleanly
  useEffect(() => {
    if (!activeItem) return;
    const prev = loadedItemRef.current;
    const isNewItem = !prev || prev.id !== activeItem.id;
    const versionChanged = Boolean(prev && prev.id === activeItem.id && prev.ver !== activeItem.annotation_version);

    if (isNewItem) {
      loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
      loadedVersionRef.current = activeItem.annotation_version || 0;
      setDraft({
        boxes: activeItem.boxes.map((b) => ({ ...b })),
        polygons: activeItem.polygons.map((p) => ({ ...p, points: p.points.map(([x, y]) => [x, y]) })),
      });
      setUndoStack([]);
      setRedoStack([]);
      editSeqRef.current = 0;
      savedSeqRef.current = 0;
      ackedSeqRef.current = 0;
      setIsDirty(false);
      setSelectedIdx(null);
      setHoverIdx(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setHiddenSet(new Set());
      setTwoClickAnchor(null);
      setDrawingPoly([]);
      setLabelPicker(null);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else if (versionChanged && !isDirty) {
      loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
      loadedVersionRef.current = activeItem.annotation_version || 0;
      setDraft({
        boxes: activeItem.boxes.map((b) => ({ ...b })),
        polygons: activeItem.polygons.map((p) => ({ ...p, points: p.points.map(([x, y]) => [x, y]) })),
      });
    } else if (versionChanged) {
      loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
    }
  }, [activeItem, isDirty]);

  const patchItemInCache = useCallback(
    (item: DatasetItem) => {
      qc.setQueryData(['dataset-items', datasetId, statusFilter, pageOffset], (old: any) =>
        old
          ? {
              ...old,
              items: (old.items || []).map((it: DatasetItem) => (it.id === item.id ? item : it)),
            }
          : old,
      );
    },
    [datasetId, pageOffset, qc, statusFilter],
  );

  const patchItemInCacheRef = useRef(patchItemInCache);
  patchItemInCacheRef.current = patchItemInCache;

  // Auto-claim lease on selecting an image & detect external locks
  const activeItemId = activeItem?.id ?? null;
  useEffect(() => {
    if (!activeItemId) return;
    const itemId = activeItemId;
    intentionallyReleasedRef.current.delete(itemId);
    let cancelled = false;
    void api
      .claimItem(itemId, clientSessionId)
      .then((res) => {
        if (cancelled) {
          // The effect re-ran (or the item unmounted) before the claim resolved. If we are still
          // on this item with the same session, adopt the just-granted lease; otherwise release it
          // so it is not stranded for the full 180s TTL.
          const stillCurrent =
            mountedRef.current &&
            currentItemIdRef.current === itemId &&
            clientSessionIdRef.current === clientSessionId;
          const alreadyLeased = hasLeaseRef.current && claimedItemIdRef.current === itemId;
          if (!alreadyLeased) {
            if (stillCurrent && !intentionallyReleasedRef.current.has(itemId)) {
              hasLeaseRef.current = true;
              claimedItemIdRef.current = itemId;
              setLockState((prev) => (prev === null ? prev : null));
              if (res.item) {
                if (!latestSaveRef.current.isDirty) {
                  loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
                }
                patchItemInCacheRef.current(res.item);
              }
            } else {
              void api.releaseItem(itemId, clientSessionId).catch(() => {});
            }
          }
          return;
        }
        hasLeaseRef.current = true;
        claimedItemIdRef.current = itemId;
        setLockState((prev) => (prev === null ? prev : null));
        if (res.item) {
          if (!latestSaveRef.current.isDirty) {
            loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
          }
          patchItemInCacheRef.current(res.item);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
          hasLeaseRef.current = false;
          claimedItemIdRef.current = null;
          setLockState({
            owner: String(err.data?.lock_owner || ''),
            sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
            expiresAt: Number(err.data?.lock_expires_at || 0),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeItemId, clientSessionId]);

  // Sync external lock changes detected during 6s polling (without infinite setState loops)
  const activeLockOwner = activeItem?.lock_owner || '';
  const activeLockSid = activeItem?.lock_session_id || '';
  const activeLockExp = activeItem?.lock_expires_at || 0;
  const activeStatus = activeItem?.status || '';
  useEffect(() => {
    if (activeItemId === null) return;
    const itemId = activeItemId;
    const owner = activeLockOwner;
    const sid = activeLockSid;
    const otherLocked = Boolean(owner && (owner !== me.login || (sid && sid !== clientSessionId)));
    if (otherLocked) {
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      const sameOther = owner === me.login;
      const exp = activeLockExp;
      setLockState((prev) =>
        prev && prev.owner === owner && prev.sameUserOtherTab === sameOther && prev.expiresAt === exp
          ? prev
          : { owner, sameUserOtherTab: sameOther, expiresAt: exp },
      );
      return;
    }

    setLockState((prev) => (prev === null ? prev : null));
    // Never auto-reclaim an item whose lease we deliberately released (submit / reject /
    // rollback) or one that is awaiting review/approved — otherwise polling re-locks it right
    // after the user handed it off.
    const autoClaimAllowed =
      activeStatus !== 'in_review' &&
      activeStatus !== 'approved' &&
      !intentionallyReleasedRef.current.has(itemId);
    if (!owner && !hasLeaseRef.current && !reclaimInFlightRef.current && autoClaimAllowed) {
      let cancelled = false;
      reclaimInFlightRef.current = true;
      void api
        .claimItem(itemId, clientSessionId)
        .then((res) => {
          if (cancelled) {
            // A poll updating lock fields (e.g. it already seeing our claim) re-ran this effect
            // while the claim was in flight. Adopt the lease if we are still on the same item and
            // session; otherwise release the just-acquired lock instead of leaking it for 180s.
            const stillCurrent =
              mountedRef.current &&
              currentItemIdRef.current === itemId &&
              clientSessionIdRef.current === clientSessionId;
            const alreadyLeased = hasLeaseRef.current && claimedItemIdRef.current === itemId;
            if (!alreadyLeased) {
              if (stillCurrent && !intentionallyReleasedRef.current.has(itemId)) {
                hasLeaseRef.current = true;
                claimedItemIdRef.current = itemId;
                setLockState((prev) => (prev === null ? prev : null));
                if (res.item) {
                  if (!latestSaveRef.current.isDirty) {
                    loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
                  }
                  patchItemInCacheRef.current(res.item);
                }
              } else {
                void api.releaseItem(itemId, clientSessionId).catch(() => {});
              }
            }
            return;
          }
          hasLeaseRef.current = true;
          claimedItemIdRef.current = itemId;
          if (res.item) {
            if (!latestSaveRef.current.isDirty) {
              loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
            }
            patchItemInCacheRef.current(res.item);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
            hasLeaseRef.current = false;
            claimedItemIdRef.current = null;
            setLockState({
              owner: String(err.data?.lock_owner || ''),
              sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
              expiresAt: Number(err.data?.lock_expires_at || 0),
            });
          }
        })
        .finally(() => {
          reclaimInFlightRef.current = false;
        });
      return () => {
        cancelled = true;
      };
    }
  }, [activeItemId, activeLockOwner, activeLockSid, activeLockExp, activeStatus, clientSessionId, me.login]);

  // 60-second heartbeat to renew active 180s lease while tab is visible
  useEffect(() => {
    if (!activeItemId) return;
    const timer = window.setInterval(() => {
      if (!hasLeaseRef.current || document.visibilityState !== 'visible') return;
      void api
        .claimItem(activeItemId, clientSessionId)
        .then(() => {
          hasLeaseRef.current = true;
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
            hasLeaseRef.current = false;
            setLockState({
              owner: String(err.data?.lock_owner || ''),
              sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
              expiresAt: Number(err.data?.lock_expires_at || 0),
            });
          }
        });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [activeItemId, clientSessionId]);

  const historyQ = useQuery({
    queryKey: ['item-history', activeItem?.id],
    queryFn: () => api.annotationHistory(activeItem!.id),
    enabled: historyOpen && Boolean(activeItem),
  });

  const releaseMut = useMutation({
    mutationFn: (opts: { id: number; force?: boolean }) =>
      api.releaseItem(opts.id, clientSessionId, Boolean(opts.force)),
    onSuccess: () => {
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      notify('已解锁样本');
    },
  });

  const submitMut = useMutation({
    mutationFn: (opts: {
      itemId?: number;
      boxes?: YoloBox[];
      polygons?: SegPolygon[];
      asDraft?: boolean;
      autoApprove?: boolean;
      keepLock?: boolean;
      baseVersion?: number | null;
      forceOverwrite?: boolean;
      seq?: number;
    }) =>
      api.submitAnnotation(opts.itemId ?? activeItem!.id, {
        boxes: opts.boxes ?? (dataset?.task_type === 'yolo' ? draft.boxes : []),
        polygons: opts.polygons ?? (dataset?.task_type === 'seg' ? draft.polygons : []),
        as_draft: opts.asDraft,
        auto_approve: opts.autoApprove,
        base_version: opts.baseVersion === undefined ? loadedVersionRef.current : (opts.baseVersion ?? undefined),
        client_session_id: clientSessionId,
        keep_lock: Boolean(opts.keepLock),
        force_overwrite: Boolean(opts.forceOverwrite),
      }),
    onSuccess: (res, vars) => {
      savedSeqRef.current = Math.max(savedSeqRef.current, vars.seq ?? editSeqRef.current);
      ackedSeqRef.current = Math.max(ackedSeqRef.current, savedSeqRef.current);
      if (editSeqRef.current <= savedSeqRef.current) setIsDirty(false);
      loadedVersionRef.current = res.version;
      if (loadedItemRef.current && res.item) {
        loadedItemRef.current = { id: res.item.id, ver: res.item.annotation_version };
      }
      if (vars.asDraft && vars.keepLock) {
        hasLeaseRef.current = true;
        claimedItemIdRef.current = res.item?.id ?? vars.itemId ?? activeItem?.id ?? null;
      } else {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
        const releasedId = res.item?.id ?? vars.itemId ?? activeItem?.id;
        if (releasedId !== undefined) intentionallyReleasedRef.current.add(releasedId);
      }
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['item-history', vars.itemId ?? activeItem?.id] });
    },
  });

  const reviewMut = useMutation({
    mutationFn: (opts: { itemId?: number; decision: 'approved' | 'rejected' }) =>
      api.reviewItem(opts.itemId ?? activeItem!.id, opts.decision, '', clientSessionId),
    onSuccess: (_res, vars) => {
      savedSeqRef.current = editSeqRef.current;
      ackedSeqRef.current = editSeqRef.current;
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      const releasedId = vars.itemId ?? activeItem?.id;
      if (releasedId !== undefined) intentionallyReleasedRef.current.add(releasedId);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['item-history', releasedId] });
    },
  });

  useEffect(() => {
    if (labelPicker) {
      window.setTimeout(() => pickerInputRef.current?.focus(), 16);
    }
  }, [labelPicker]);

  useEffect(() => {
    if (classesModalOpen && dataset) {
      const next: Record<number, string> = {};
      dataset.classes.forEach((c) => {
        next[c.id] = c.label || c.name;
      });
      setClassEdits(next);
      setClassError('');
      setNewClassInput('');
    }
  }, [classesModalOpen, dataset]);

  const rollbackMut = useMutation({
    mutationFn: (ver: number) => api.rollbackAnnotation(activeItem!.id, ver, clientSessionId),
    onSuccess: (res) => {
      setHistoryOpen(false);
      editSeqRef.current = 0;
      savedSeqRef.current = 0;
      ackedSeqRef.current = 0;
      setIsDirty(false);
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      if (activeItem?.id !== undefined) intentionallyReleasedRef.current.add(activeItem.id);
      if (res.item) {
        loadedVersionRef.current = res.item.annotation_version;
        loadedItemRef.current = { id: res.item.id, ver: res.item.annotation_version };
      }
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      notify('已回滚至所选版本');
    },
    onError: (err: any) => {
      notify(err?.message ? `回滚失败：${err.message}` : '回滚失败');
    },
  });

  const updateClassesMut = useMutation({
    mutationFn: (opts: { classes: DatasetClassSpec[]; baseClassesVersion?: number }) =>
      api.updateDatasetClasses(datasetId, opts.classes, opts.baseClassesVersion),
    onSuccess: (res) => {
      setClassError('');
      qc.setQueryData(['dataset-items', datasetId, statusFilter, pageOffset], (old: any) =>
        old ? { ...old, dataset: { ...old.dataset, classes: res.dataset.classes, classes_version: res.dataset.classes_version } } : old,
      );
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['datasets'] });
    },
    onError: (err: any) => {
      const msg = String(err?.message || '');
      if (msg.includes('class_in_use')) {
        setClassError('该标签已被标注使用，请先修改或删除对应标注');
      } else if (msg.includes('classes_version_conflict')) {
        setClassError('标签列表刚被他人更新，已自动刷新，请重新操作');
        qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      } else {
        setClassError(msg || '更新标签失败');
      }
    },
  });

  const createOrFindClass = useCallback(
    async (rawLabel: string): Promise<number | null> => {
      const trimmed = rawLabel.trim();
      if (!trimmed || !dataset) return null;
      const tryList = async (clsList: DatasetClassSpec[], baseVer?: number): Promise<number> => {
        const existing = clsList.find(
          (c) =>
            (c.label || '').trim().toLowerCase() === trimmed.toLowerCase() ||
            (c.name || '').trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (existing) return existing.id;
        const ids = clsList.map((c) => c.id);
        const nextId = isSeg ? Math.max(0, ...ids) + 1 : Math.max(-1, ...ids) + 1;
        const newCls: DatasetClassSpec = {
          id: nextId,
          name: trimmed,
          label: trimmed,
          color: [0, 113, 227, 160],
        };
        await updateClassesMut.mutateAsync({ classes: [...clsList, newCls], baseClassesVersion: baseVer });
        notify(`已新建标签「${trimmed}」`);
        return nextId;
      };

      try {
        return await tryList(dataset.classes, dataset.classes_version);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.data?.error === 'classes_version_conflict' && err.data?.dataset) {
          return await tryList(err.data.dataset.classes, err.data.classes_version);
        }
        throw err;
      }
    },
    [dataset, isSeg, notify, updateClassesMut],
  );

  const commitDraft = useCallback(
    (next: LabelState, prevOverride?: LabelState) => {
      // Read the latest draft from a ref (not the render closure) so a fast pointerup never
      // commits a stale draft and snaps the last drag movement back.
      const base = prevOverride ?? draftRef.current;
      setUndoStack((u) => [...u.slice(-29), cloneDraft(base)]);
      setRedoStack([]);
      draftRef.current = next;
      setDraft(next);
      editSeqRef.current += 1;
      setIsDirty(true);
    },
    [],
  );

  const undo = useCallback(() => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, cloneDraft(draft)]);
    setDraft(prev);
    setSelectedIdx(null);
    setLabelPicker(null);
    editSeqRef.current += 1;
    setIsDirty(true);
  }, [draft, undoStack]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, cloneDraft(draft)]);
    setDraft(next);
    setSelectedIdx(null);
    setLabelPicker(null);
    editSeqRef.current += 1;
    setIsDirty(true);
  }, [draft, redoStack]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Load image & mask. Depend on the token strings (not the polled item object) so a 6s poll that
  // returns the same item does not recreate/decode the image. Clear the previous image before the
  // new one starts loading so a failed load can never leave the old picture on the canvas.
  const activeItemIdForImage = activeItem?.id ?? null;
  const activeImageToken = activeItem?.image_token ?? null;
  const activeMaskToken = activeItem?.mask_token ?? null;
  useEffect(() => {
    imgRef.current = null;
    maskImgRef.current = null;
    const cvs = canvasRef.current;
    if (cvs) {
      const ctx = cvs.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, cvs.width, cvs.height);
    }
    if (activeItemIdForImage === null || !activeImageToken) {
      setImgRes({ w: 0, h: 0 });
      setImgLoadState('idle');
      setCanvasTick((v) => v + 1);
      return;
    }
    setImgRes({ w: 0, h: 0 });
    setImgLoadState('loading');
    setCanvasTick((v) => v + 1);

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'use-credentials';
    img.onload = () => {
      if (cancelled) return;
      imgRef.current = img;
      setImgRes({ w: img.naturalWidth, h: img.naturalHeight });
      setImgLoadState('ready');
      setCanvasTick((v) => v + 1);
    };
    img.onerror = () => {
      if (cancelled) return;
      imgRef.current = null;
      setImgRes({ w: 0, h: 0 });
      setImgLoadState('error');
      setCanvasTick((v) => v + 1);
    };
    img.src = `/api/datasets/file/${encodeURIComponent(activeImageToken)}`;

    if (activeMaskToken) {
      const mimg = new Image();
      mimg.crossOrigin = 'use-credentials';
      mimg.onload = () => {
        if (cancelled) return;
        maskImgRef.current = mimg;
        setCanvasTick((v) => v + 1);
      };
      mimg.onerror = () => {
        if (cancelled) return;
        maskImgRef.current = null;
        setCanvasTick((v) => v + 1);
      };
      mimg.src = `/api/datasets/file/${encodeURIComponent(activeMaskToken)}`;
    }
    return () => {
      cancelled = true;
    };
  }, [activeImageToken, activeMaskToken, activeItemIdForImage, imgReloadKey]);

  // Keep canvas sized sharply on container resize
  useEffect(() => {
    const wrap = canvasWrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => setCanvasTick((t) => t + 1));
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  // Wheel zoom anchored to pointer (non-passive so scroll doesn't bubble)
  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const img = imgRef.current;
      if (!img) return;
      const rect = cvs.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nextZoom = Math.max(0.25, Math.min(8, zoom * factor));
      if (nextZoom === zoom) return;

      const tfOld = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const tfBase = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, nextZoom, { x: 0, y: 0 });
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;
      const nx = (lx - tfOld.ox) / Math.max(1, tfOld.drawW);
      const ny = (ly - tfOld.oy) / Math.max(1, tfOld.drawH);

      setZoom(nextZoom);
      setPan({
        x: lx - nx * tfBase.drawW - tfBase.ox,
        y: ly - ny * tfBase.drawH - tfBase.oy,
      });
    };
    cvs.addEventListener('wheel', onWheel, { passive: false });
    return () => cvs.removeEventListener('wheel', onWheel);
  }, [pan, zoom]);

  const clsLabelOf = useCallback(
    (id: number) => {
      const c = dataset?.classes.find((x) => x.id === id);
      return c?.label || c?.name || `类别 ${id}`;
    },
    [dataset],
  );

  // Canvas draw loop
  const drawCanvas = useCallback(() => {
    const cvs = canvasRef.current;
    const img = imgRef.current;
    if (!cvs || !img) return;
    const rect = cvs.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (cvs.width !== targetW || cvs.height !== targetH) {
      cvs.width = targetW;
      cvs.height = targetH;
    }
    const ctx = cvs.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);

    // Subtle crisp border around image
    ctx.drawImage(img, tf.ox, tf.oy, tf.drawW, tf.drawH);
    ctx.strokeStyle = 'rgba(128, 134, 148, 0.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(tf.ox, tf.oy, tf.drawW, tf.drawH);

    // Optional server-rasterized mask overlay
    if (showMaskOverlay && maskImgRef.current && isSeg) {
      ctx.save();
      ctx.globalAlpha = 0.35;
      ctx.drawImage(maskImgRef.current, tf.ox, tf.oy, tf.drawW, tf.drawH);
      ctx.restore();
    }

    // Draw YOLO boxes
    draft.boxes.forEach((b, i) => {
      if (hiddenSet.has(i)) return;
      const col = getClassColor(b.cls);
      const bx = tf.ox + (b.cx - b.w / 2) * tf.drawW;
      const by = tf.oy + (b.cy - b.h / 2) * tf.drawH;
      const bw = b.w * tf.drawW;
      const bh = b.h * tf.drawH;
      const isSel = i === selectedIdx;
      const isHover = i === hoverIdx;

      ctx.fillStyle = isSel || isHover ? col.fillActive : col.fill;
      ctx.fillRect(bx, by, bw, bh);

      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = isSel ? 2.5 : isHover ? 2.2 : 1.75;
      ctx.strokeRect(bx, by, bw, bh);

      // Class pill tag
      const labelTxt = b.conf !== undefined ? `${clsLabelOf(b.cls)} ${(b.conf * 100).toFixed(0)}%` : clsLabelOf(b.cls);
      ctx.font = '500 12px "Geist Variable", sans-serif';
      const tw = ctx.measureText(labelTxt).width + 10;
      const tagY = by - 20 >= tf.oy ? by - 20 : by;
      ctx.fillStyle = col.tagBg;
      ctx.fillRect(bx, tagY, tw, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(labelTxt, bx + 5, tagY + 14);

      // LabelImg 8 resize handles when selected or hovered in edit mode
      if (!lockedByOther && (isSel || (isHover && tool === 'edit'))) {
        const handles = getBoxHandles(b, tf);
        const draggingHandle =
          dragRef.current?.kind === 'resize-box' && dragRef.current.idx === i ? dragRef.current.handle : null;
        handles.forEach((h) => {
          const isActiveHandle =
            draggingHandle === h.kind || (hoverHandle?.idx === i && hoverHandle?.kind === h.kind);
          if (isActiveHandle) {
            ctx.fillStyle = col.fillActive;
            ctx.fillRect(h.sx - 9, h.sy - 9, 18, 18);
            ctx.fillStyle = col.stroke;
            ctx.fillRect(h.sx - 6, h.sy - 6, 12, 12);
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.strokeRect(h.sx - 6, h.sy - 6, 12, 12);
          } else {
            ctx.fillStyle = '#FFFFFF';
            ctx.strokeStyle = col.stroke;
            ctx.lineWidth = 1.75;
            ctx.fillRect(h.sx - 4, h.sy - 4, 8, 8);
            ctx.strokeRect(h.sx - 4, h.sy - 4, 8, 8);
          }
        });
      }
    });

    // Draw live creating box (either drag-to-draw or LabelImg 2-click preview)
    const activeDrag = dragRef.current?.kind === 'create-box' ? dragRef.current : null;
    const previewStart = activeDrag?.start ?? twoClickAnchor;
    const previewCur = activeDrag?.cur ?? (twoClickAnchor ? cursorNorm : null);
    if (previewStart && previewCur) {
      const rx = tf.ox + Math.min(previewStart[0], previewCur[0]) * tf.drawW;
      const ry = tf.oy + Math.min(previewStart[1], previewCur[1]) * tf.drawH;
      const rw = Math.abs(previewCur[0] - previewStart[0]) * tf.drawW;
      const rh = Math.abs(previewCur[1] - previewStart[1]) * tf.drawH;
      const col = getClassColor(defaultClass);
      ctx.fillStyle = col.fillActive;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);

      // Live pixel dimensions pill
      const pw = Math.round(Math.abs(previewCur[0] - previewStart[0]) * img.naturalWidth);
      const ph = Math.round(Math.abs(previewCur[1] - previewStart[1]) * img.naturalHeight);
      if (pw > 2 || ph > 2) {
        const dimTxt = `${pw}×${ph}`;
        ctx.font = '500 11px "Geist Mono Variable", monospace';
        const dtw = ctx.measureText(dimTxt).width + 10;
        const dy = Math.max(8, ry - 20);
        ctx.fillStyle = '#181818';
        ctx.fillRect(rx, dy, dtw, 18);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(dimTxt, rx + 5, dy + 13);
      }
    }

    // Draw Seg polygons
    draft.polygons.forEach((poly, i) => {
      if (hiddenSet.has(i) || poly.points.length < 3) return;
      const col = getClassColor(poly.cls);
      const isSel = i === selectedIdx;
      const isHover = i === hoverIdx;

      ctx.beginPath();
      poly.points.forEach(([px, py], pi) => {
        const sx = tf.ox + px * tf.drawW;
        const sy = tf.oy + py * tf.drawH;
        if (pi === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.closePath();
      ctx.fillStyle = isSel || isHover ? col.fillActive : col.fill;
      ctx.fill();
      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = isSel ? 2.5 : isHover ? 2.2 : 1.75;
      ctx.stroke();

      // Label pill at first vertex
      const [fx, fy] = poly.points[0];
      const tagX = tf.ox + fx * tf.drawW;
      const tagY = Math.max(tf.oy, tf.oy + fy * tf.drawH - 22);
      ctx.font = '500 12px "Geist Variable", sans-serif';
      const txt = clsLabelOf(poly.cls);
      const tw = ctx.measureText(txt).width + 10;
      ctx.fillStyle = col.tagBg;
      ctx.fillRect(tagX, tagY, tw, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(txt, tagX + 5, tagY + 14);

      const draggingPtIdx =
        dragRef.current?.kind === 'move-vertex' && dragRef.current.polyIdx === i ? dragRef.current.ptIdx : -1;
      const activePtIdx = draggingPtIdx >= 0 ? draggingPtIdx : hoverVertex?.polyIdx === i ? hoverVertex.ptIdx : -1;

      if (activePtIdx >= 0 && poly.points.length >= 3) {
        const prevIdx = (activePtIdx - 1 + poly.points.length) % poly.points.length;
        const nextIdx = (activePtIdx + 1) % poly.points.length;
        const [apx, apy] = poly.points[activePtIdx];
        const [ppx, ppy] = poly.points[prevIdx];
        const [npx, npy] = poly.points[nextIdx];
        ctx.beginPath();
        ctx.moveTo(tf.ox + ppx * tf.drawW, tf.oy + ppy * tf.drawH);
        ctx.lineTo(tf.ox + apx * tf.drawW, tf.oy + apy * tf.drawH);
        ctx.lineTo(tf.ox + npx * tf.drawW, tf.oy + npy * tf.drawH);
        ctx.strokeStyle = col.stroke;
        ctx.lineWidth = 3.5;
        ctx.stroke();
      }

      if (!lockedByOther && (isSel || isHover || activePtIdx >= 0)) {
        poly.points.forEach(([px, py], pi) => {
          const sx = tf.ox + px * tf.drawW;
          const sy = tf.oy + py * tf.drawH;
          if (pi === activePtIdx) {
            ctx.beginPath();
            ctx.arc(sx, sy, 13, 0, Math.PI * 2);
            ctx.fillStyle = col.fillActive;
            ctx.fill();

            ctx.beginPath();
            ctx.arc(sx, sy, 8, 0, Math.PI * 2);
            ctx.fillStyle = col.stroke;
            ctx.fill();
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2.2;
            ctx.stroke();

            if (draggingPtIdx === pi) {
              const coordTxt = `${Math.round(px * img.naturalWidth)}, ${Math.round(py * img.naturalHeight)}`;
              ctx.font = '500 11px "Geist Mono Variable", monospace';
              const ctw = ctx.measureText(coordTxt).width + 10;
              ctx.fillStyle = '#181818';
              ctx.fillRect(sx + 12, sy - 20, ctw, 18);
              ctx.fillStyle = '#FFFFFF';
              ctx.fillText(coordTxt, sx + 17, sy - 7);
            }
          } else {
            ctx.beginPath();
            ctx.arc(sx, sy, isSel ? 5 : 4, 0, Math.PI * 2);
            ctx.fillStyle = '#FFFFFF';
            ctx.fill();
            ctx.strokeStyle = col.stroke;
            ctx.lineWidth = 1.75;
            ctx.stroke();
          }
        });
      }
    });

    // Draw in-progress Seg polygon + rubber-band segment + start snap indicator
    if (drawingPoly.length > 0) {
      const col = getClassColor(defaultClass);
      ctx.beginPath();
      drawingPoly.forEach(([px, py], pi) => {
        const sx = tf.ox + px * tf.drawW;
        const sy = tf.oy + py * tf.drawH;
        if (pi === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.strokeStyle = col.stroke;
      ctx.lineWidth = 2;
      ctx.stroke();

      if (cursorNorm) {
        const last = drawingPoly[drawingPoly.length - 1];
        ctx.beginPath();
        ctx.moveTo(tf.ox + last[0] * tf.drawW, tf.oy + last[1] * tf.drawH);
        ctx.lineTo(tf.ox + cursorNorm[0] * tf.drawW, tf.oy + cursorNorm[1] * tf.drawH);
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = col.stroke;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      drawingPoly.forEach(([px, py], pi) => {
        const sx = tf.ox + px * tf.drawW;
        const sy = tf.oy + py * tf.drawH;
        const snapClose =
          pi === 0 &&
          drawingPoly.length >= 3 &&
          cursorLocal !== null &&
          Math.hypot(cursorLocal.x - sx, cursorLocal.y - sy) <= 12;
        ctx.beginPath();
        ctx.arc(sx, sy, snapClose ? 7 : 4, 0, Math.PI * 2);
        ctx.fillStyle = snapClose ? '#FFFFFF' : col.stroke;
        ctx.fill();
        if (snapClose) {
          ctx.strokeStyle = col.stroke;
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      });
    }

    // LabelImg full-canvas crosshair guides in Draw mode
    if (!lockedByOther && tool === 'draw' && cursorLocal && !labelPicker && dragRef.current?.kind !== 'pan') {
      ctx.save();
      ctx.strokeStyle = 'rgba(59, 130, 246, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(cursorLocal.x, 0);
      ctx.lineTo(cursorLocal.x, rect.height);
      ctx.moveTo(0, cursorLocal.y);
      ctx.lineTo(rect.width, cursorLocal.y);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }, [
    clsLabelOf,
    cursorLocal,
    cursorNorm,
    defaultClass,
    draft.boxes,
    draft.polygons,
    drawingPoly,
    hiddenSet,
    hoverHandle,
    hoverIdx,
    hoverVertex,
    isSeg,
    labelPicker,
    lockedByOther,
    pan,
    selectedIdx,
    showMaskOverlay,
    tool,
    twoClickAnchor,
    zoom,
  ]);

  useEffect(() => {
    drawCanvas();
  }, [drawCanvas, canvasTick]);

  const getLocalAndTransform = useCallback(
    (clientX: number, clientY: number) => {
      const cvs = canvasRef.current;
      const img = imgRef.current;
      if (!cvs || !img) return null;
      const rect = cvs.getBoundingClientRect();
      const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const lx = clientX - rect.left;
      const ly = clientY - rect.top;
      const nx = Math.max(0, Math.min(1, (lx - tf.ox) / Math.max(1, tf.drawW)));
      const ny = Math.max(0, Math.min(1, (ly - tf.oy) / Math.max(1, tf.drawH)));
      return { rect, tf, lx, ly, norm: [nx, ny] as [number, number] };
    },
    [pan, zoom],
  );

  const openPickerForShape = useCallback(
    (idx: number, clientX: number, clientY: number, isNew: boolean, canEditActions: boolean) => {
      const clampedX = Math.min(Math.max(12, clientX + 8), Math.max(12, window.innerWidth - 260));
      const clampedY = Math.min(Math.max(12, clientY + 8), Math.max(12, window.innerHeight - 340));
      setPickerInput('');
      setLabelPicker({ idx, x: clampedX, y: clampedY, isNew, canEditActions });
    },
    [],
  );

  const openPickerNearNorm = useCallback(
    (idx: number, normX: number, normY: number, isNew: boolean) => {
      const cvs = canvasRef.current;
      const img = imgRef.current;
      if (!cvs || !img) return;
      const rect = cvs.getBoundingClientRect();
      const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const sx = rect.left + tf.ox + normX * tf.drawW;
      const sy = rect.top + tf.oy + normY * tf.drawH;
      openPickerForShape(idx, sx, sy, isNew, false);
    },
    [openPickerForShape, pan, zoom],
  );

  const finalizeNewBox = useCallback(
    (p1: [number, number], p2: [number, number]) => {
      const w = Math.abs(p2[0] - p1[0]);
      const h = Math.abs(p2[1] - p1[1]);
      if (w < 0.008 || h < 0.008) return;
      const cx = (p1[0] + p2[0]) / 2;
      const cy = (p1[1] + p2[1]) / 2;
      const newBox: YoloBox = { cls: defaultClass, cx, cy, w, h };
      const current = draftRef.current;
      const nextIdx = current.boxes.length;
      commitDraft({ ...current, boxes: [...current.boxes, newBox] });
      setSelectedIdx(nextIdx);
      if (!useDefaultLabel) {
        openPickerNearNorm(nextIdx, cx + w / 2, cy - h / 2, true);
      }
    },
    [commitDraft, defaultClass, draft, openPickerNearNorm, useDefaultLabel],
  );

  const finishPolygon = useCallback(
    (pts?: Array<[number, number]>) => {
      // A double-click to close adds the click position twice; drop the duplicate vertex so the
      // polygon does not carry a zero-length edge (which breaks mask rasterization and IoU).
      const raw = pts ?? drawingPoly;
      const polyPts = raw.filter((pt, i) => {
        if (i === 0) return true;
        const prev = raw[i - 1];
        return Math.abs(pt[0] - prev[0]) > 1e-6 || Math.abs(pt[1] - prev[1]) > 1e-6;
      });
      if (polyPts.length < 3) {
        setDrawingPoly([]);
        return;
      }
      const current = draftRef.current;
      const nextIdx = current.polygons.length;
      commitDraft({
        ...current,
        polygons: [...current.polygons, { cls: defaultClass, points: polyPts }],
      });
      setDrawingPoly([]);
      setSelectedIdx(nextIdx);
      if (!useDefaultLabel) {
        openPickerNearNorm(nextIdx, polyPts[0][0], polyPts[0][1], true);
      }
    },
    [commitDraft, defaultClass, draft, drawingPoly, openPickerNearNorm, useDefaultLabel],
  );

  const deleteShape = useCallback(
    (idx: number) => {
      if (lockedByOther || !canvasReady) return;
      if (isSeg) {
        commitDraft({ ...draft, polygons: draft.polygons.filter((_, i) => i !== idx) });
      } else {
        commitDraft({ ...draft, boxes: draft.boxes.filter((_, i) => i !== idx) });
      }
      // Deleting shifts every later shape down by one, so the visibility set has to follow —
      // otherwise the wrong shape ends up hidden.
      setHiddenSet((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set<number>();
        prev.forEach((i) => {
          if (i < idx) next.add(i);
          else if (i > idx) next.add(i - 1);
        });
        return next;
      });
      setSelectedIdx(null);
      setLabelPicker(null);
    },
    [canvasReady, commitDraft, draft, isSeg, lockedByOther],
  );

  const duplicateShape = useCallback(
    (idx: number) => {
      if (lockedByOther || !canvasReady) return;
      if (isSeg) {
        const src = draft.polygons[idx];
        if (!src) return;
        const cloned: SegPolygon = {
          cls: src.cls,
          points: src.points.map(([x, y]) => [Math.min(0.99, x + 0.015), Math.min(0.99, y + 0.015)]),
        };
        const nextIdx = draft.polygons.length;
        commitDraft({ ...draft, polygons: [...draft.polygons, cloned] });
        setSelectedIdx(nextIdx);
      } else {
        const src = draft.boxes[idx];
        if (!src) return;
        const cloned: YoloBox = {
          cls: src.cls,
          cx: Math.min(1 - src.w / 2, src.cx + 0.015),
          cy: Math.min(1 - src.h / 2, src.cy + 0.015),
          w: src.w,
          h: src.h,
        };
        const nextIdx = draft.boxes.length;
        commitDraft({ ...draft, boxes: [...draft.boxes, cloned] });
        setSelectedIdx(nextIdx);
      }
      setLabelPicker(null);
    },
    [canvasReady, commitDraft, draft, isSeg, lockedByOther],
  );

  const assignShapeClass = useCallback(
    (idx: number, clsId: number, replacePrev = true) => {
      if (lockedByOther || !canvasReady) return;
      if (isSeg) {
        const next = {
          ...draft,
          polygons: draft.polygons.map((p, i) => (i === idx ? { ...p, cls: clsId } : p)),
        };
        if (replacePrev && labelPicker?.isNew) {
          setDraft(next);
          editSeqRef.current += 1;
          setIsDirty(true);
        } else {
          commitDraft(next);
        }
      } else {
        const next = {
          ...draft,
          boxes: draft.boxes.map((b, i) => (i === idx ? { ...b, cls: clsId } : b)),
        };
        if (replacePrev && labelPicker?.isNew) {
          setDraft(next);
          editSeqRef.current += 1;
          setIsDirty(true);
        } else {
          commitDraft(next);
        }
      }
      setDefaultClass(clsId);
      setLabelPicker(null);
    },
    [canvasReady, commitDraft, draft, isSeg, labelPicker?.isNew, lockedByOther],
  );

  const cancelNewPicker = useCallback(() => {
    if (!labelPicker) return;
    if (labelPicker.isNew) {
      // Revert the newly drawn shape cleanly without leaving a ghost entry in undoStack
      if (undoStack.length > 0) {
        const prev = undoStack[undoStack.length - 1];
        setUndoStack((u) => u.slice(0, -1));
        setDraft(prev);
        setIsDirty(undoStack.length > 1);
      } else {
        deleteShape(labelPicker.idx);
      }
      setSelectedIdx(null);
    }
    setLabelPicker(null);
  }, [deleteShape, labelPicker, undoStack]);

  draftRef.current = draft;
  currentItemIdRef.current = activeItem?.id ?? null;

  latestSaveRef.current = {
    itemId: activeItem?.id ?? null,
    taskType: dataset?.task_type,
    boxes: draft.boxes,
    polygons: draft.polygons,
    baseVersion: loadedVersionRef.current,
    clientSessionId,
    hasLease: hasLeaseRef.current,
    isDirty,
    autoSave,
    lockedByOther,
    datasetId,
  };

  const releaseKeepalive = useCallback((itemId: number, sid: string) => {
    hasLeaseRef.current = false;
    claimedItemIdRef.current = null;
    fetch(`/api/datasets/items/${itemId}/release`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ client_session_id: sid }),
    }).catch(() => {});
  }, []);

  const buildDraftBody = useCallback((keepLock: boolean) => {
    const s = latestSaveRef.current;
    return JSON.stringify({
      boxes: s.taskType === 'yolo' ? s.boxes : [],
      polygons: s.taskType === 'seg' ? s.polygons : [],
      as_draft: true,
      auto_approve: false,
      keep_lock: keepLock,
      base_version: s.baseVersion,
      client_session_id: s.clientSessionId,
    });
  }, []);

  /**
   * Detached save used outside the normal mutation flow.
   *  - `keepalive: false` (tab hidden / unmount): a regular fetch — no body limit, and the response
   *    is still usable, so the loaded version advances and the lease stays in place. This is what
   *    keeps the next edit from tripping a phantom 409 version_conflict.
   *  - `keepalive: true` (pagehide / beforeunload): the request must outlive the document, but
   *    browsers cap keepalive bodies at 64KiB and drop oversized ones silently, so anything over
   *    the limit is refused up front instead of clearing isDirty and losing the annotation.
   *  - `onlyIfUnacked`: ignore the optimistic saved-seq and save whenever the server has not yet
   *    confirmed the current edit sequence — used on unload to cover a plain fetch that the browser
   *    may kill half-way.
   */
  const saveDraftDetached = useCallback(
    (opts: { keepalive: boolean; keepLock: boolean; onlyIfUnacked?: boolean; fallbackOnTooLarge?: boolean }): boolean => {
      const s = latestSaveRef.current;
      if (!s.itemId || s.lockedByOther || !s.autoSave) return false;
      const seq = editSeqRef.current;
      // A request for this exact save is already in flight (e.g. flushOnHide fired a keepalive
      // save just before unload). Do not send a second request with the same base_version; report
      // handled so the caller does not also release the lease underneath it.
      if (
        opts.onlyIfUnacked &&
        inFlightSaveRef.current &&
        inFlightSaveRef.current.itemId === s.itemId &&
        seq <= inFlightSaveRef.current.seq
      ) {
        return true;
      }
      const needsSave = opts.onlyIfUnacked
        ? seq > ackedSeqRef.current
        : s.isDirty && seq > savedSeqRef.current;
      if (!needsSave) return false;

      const itemId = s.itemId;
      const body = buildDraftBody(opts.keepLock);
      let useKeepalive = opts.keepalive;
      if (useKeepalive && body.length > KEEPALIVE_BODY_LIMIT) {
        if (!opts.fallbackOnTooLarge) {
          // Leave isDirty / savedSeq untouched so the draft stays marked as unsaved.
          return false;
        }
        useKeepalive = false;
      }

      const flight = { itemId, seq, unloadSafe: useKeepalive };
      inFlightSaveRef.current = flight;
      savedSeqRef.current = Math.max(savedSeqRef.current, seq);
      if (opts.keepLock) {
        hasLeaseRef.current = true;
      } else {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
      }

      void fetch(`/api/datasets/items/${itemId}/annotations`, {
        method: 'POST',
        credentials: 'include',
        keepalive: useKeepalive,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body,
      })
        .then(async (res) => {
          if (!res.ok) {
            if (savedSeqRef.current === seq) savedSeqRef.current = seq - 1;
            if (useKeepalive) return;
            const msg =
              res.status === 409
                ? '后台保存出现版本冲突，请确认后再继续编辑'
                : '后台自动保存失败，请手动保存 (Ctrl/Cmd+S)';
            // The notice is normally drained when the tab becomes visible again. This response can
            // also land *after* that event (the user came back before the fetch settled), and then
            // no further visibilitychange would ever flush it — surface it right away instead of
            // leaving it parked until the next tab switch.
            if (document.visibilityState === 'visible') {
              notify(msg);
            } else {
              pendingNoticeRef.current = msg;
            }
            return;
          }
          ackedSeqRef.current = Math.max(ackedSeqRef.current, seq);
          const data = await res.json().catch(() => null);
          const serverVersion = Number(data?.version ?? data?.item?.annotation_version ?? 0);
          if (serverVersion > 0 && loadedItemRef.current?.id === itemId) {
            loadedVersionRef.current = Math.max(loadedVersionRef.current, serverVersion);
            loadedItemRef.current = { id: itemId, ver: serverVersion };
          }
          if (editSeqRef.current <= savedSeqRef.current) setIsDirty(false);
          // Even a keepalive save can complete normally if the user cancelled the unload; advance
          // the known version above so the next save does not hit a phantom 409.
          if (useKeepalive) return;
          qc.invalidateQueries({ queryKey: ['dataset-items', s.datasetId] });
        })
        .catch(() => {
          if (savedSeqRef.current === seq) savedSeqRef.current = seq - 1;
        })
        .finally(() => {
          if (inFlightSaveRef.current === flight) inFlightSaveRef.current = null;
        });
      return true;
    },
    [buildDraftBody, notify, qc],
  );

  // Tab hidden: save with a regular fetch (no keepalive cap) and keep the lease + version in sync.
  const flushOnHide = useCallback(() => {
    // Prefer a keepalive request so a subsequent unload cannot kill it mid-flight; saveDraftDetached
    // falls back to a regular fetch when the body exceeds the 64KiB keepalive limit.
    if (saveDraftDetached({ keepalive: true, keepLock: true, fallbackOnTooLarge: true })) return;
    const s = latestSaveRef.current;
    // Nothing dirty to push — release the lease so other tabs can pick the item up. A dirty draft
    // that could not be flushed (auto-save off, or the detached save is still in flight) keeps the
    // lease: releasing it here would hand the item to another tab while our edits are unsaved.
    if (s.itemId && !s.lockedByOther && s.hasLease && !s.isDirty) {
      releaseKeepalive(s.itemId, s.clientSessionId);
    }
  }, [releaseKeepalive, saveDraftDetached]);

  // Page unload / component teardown: fire-and-forget, must survive the document.
  const flushKeepalive = useCallback(
    (opts: { onlyIfUnacked?: boolean } = {}) => {
      if (opts.onlyIfUnacked && unloadKeepaliveSentRef.current) return;
      const markSent = () => {
        if (!opts.onlyIfUnacked) return;
        // pagehide and beforeunload both fire for one unload; remember we already flushed so the
        // second event does not send a duplicate keepalive with the same base_version.
        unloadKeepaliveSentRef.current = true;
        window.setTimeout(() => {
          unloadKeepaliveSentRef.current = false;
        }, 1500);
      };
      if (saveDraftDetached({ keepalive: true, keepLock: false, onlyIfUnacked: opts.onlyIfUnacked })) {
        markSent();
        return;
      }
      const s = latestSaveRef.current;
      if (s.itemId && !s.lockedByOther && s.hasLease) {
        markSent();
        releaseKeepalive(s.itemId, s.clientSessionId);
      }
    },
    [releaseKeepalive, saveDraftDetached],
  );

  // Route leave: the page lives on, so a regular fetch is both unlimited and reliable — the
  // draft must not be silently dropped just because a polygon set is bigger than 64KiB.
  const flushOnLeave = useCallback(() => {
    if (saveDraftDetached({ keepalive: false, keepLock: false })) return;
    const s = latestSaveRef.current;
    if (s.itemId && !s.lockedByOther && s.hasLease) {
      releaseKeepalive(s.itemId, s.clientSessionId);
    }
  }, [releaseKeepalive, saveDraftDetached]);

  /**
   * Coming back to a visible tab: re-read the item so the version + lease state match the server
   * after whatever happened while it was in the background.
   */
  const resyncActiveItem = useCallback(async () => {
    const s = latestSaveRef.current;
    if (!s.itemId) return;
    await qc.invalidateQueries({ queryKey: ['dataset-items', s.datasetId] });
    const res = await api.claimItem(s.itemId, s.clientSessionId).catch((err) => {
      if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
        setLockState({
          owner: String(err.data?.lock_owner || ''),
          sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
          expiresAt: Number(err.data?.lock_expires_at || 0),
        });
      }
      return null;
    });
    if (!res) return;
    hasLeaseRef.current = true;
    claimedItemIdRef.current = s.itemId;
    setLockState(null);
    if (res.item) {
      if (!latestSaveRef.current.isDirty) {
        loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
        loadedItemRef.current = { id: res.item.id, ver: res.item.annotation_version };
      }
      patchItemInCache(res.item);
    }
  }, [patchItemInCache, qc]);

  // Route leave / component unmount: the page is still alive, so use a normal fetch.
  useEffect(() => () => flushOnLeave(), [flushOnLeave]);

  // Flush dirty draft when hiding tab, navigating away, or closing/reloading page
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        flushOnHide();
        return;
      }
      unloadKeepaliveSentRef.current = false;
      if (pendingNoticeRef.current) {
        notify(pendingNoticeRef.current);
        pendingNoticeRef.current = null;
      }
      void resyncActiveItem();
    };
    const onPageShow = () => {
      unloadKeepaliveSentRef.current = false;
    };
    const onPageHide = () => flushKeepalive({ onlyIfUnacked: true });
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const s = latestSaveRef.current;
      if (s.lockedByOther) return;
      // A keepalive body above the browser cap would be dropped silently — warn instead.
      const unsaveable =
        s.autoSave && s.isDirty && buildDraftBody(false).length > KEEPALIVE_BODY_LIMIT;
      if (s.isDirty && (!s.autoSave || unsaveable)) {
        e.preventDefault();
        e.returnValue = '';
        return;
      }
      flushKeepalive({ onlyIfUnacked: true });
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [buildDraftBody, flushKeepalive, flushOnHide, notify, resyncActiveItem]);

  const handleSubmitError = useCallback(
    (err: unknown, intent: 'draft' | 'review' | 'approve'): boolean => {
      if (err instanceof ApiError && err.status === 409) {
        if (err.data?.error === 'version_conflict' && err.data?.item) {
          setConflictModal({
            baseVersion: loadedVersionRef.current,
            serverVersion: Number(err.data.server_version ?? err.data.item.annotation_version ?? 0),
            serverItem: err.data.item as DatasetItem,
            intent,
          });
          return true;
        }
        if (err.data?.error === 'item_locked') {
          hasLeaseRef.current = false;
          claimedItemIdRef.current = null;
          setLockState({
            owner: String(err.data?.lock_owner || ''),
            sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
            expiresAt: Number(err.data?.lock_expires_at || 0),
          });
          notify(err.data?.same_user_other_tab ? '你已在另一标签页编辑此图' : `正由 @${err.data?.lock_owner} 编辑中`);
          return true;
        }
      }
      return false;
    },
    [notify],
  );

  // Save & Image Navigation (LabelImg Auto Save + Unsaved Prompt + Lease Release)
  const saveDraftNow = useCallback(
    async (keepLock = true): Promise<boolean> => {
      // Saving a draft does not depend on the canvas being ready; blocking here would trap a
      // dirty draft whenever the image is still loading or failed.
      if (!activeItem || lockedByOther || submitMut.isPending) return false;
      try {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: true,
          autoApprove: false,
          keepLock,
          seq: editSeqRef.current,
        });
        notify('已保存');
        return true;
      } catch (err) {
        if (!handleSubmitError(err, 'draft')) notify('保存失败');
        return false;
      }
    },
    [activeItem, handleSubmitError, lockedByOther, notify, submitMut],
  );

  const releaseCurrentIfClean = useCallback(
    async (itemId: number) => {
      if (hasLeaseRef.current) {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
        await api.releaseItem(itemId, clientSessionId).catch(() => {});
      }
    },
    [clientSessionId],
  );

  const switchToItem = useCallback(
    async (targetId: number) => {
      if (targetId === selectedId) return;
      if (isDirty && activeItem && !lockedByOther) {
        if (autoSave) {
          const ok = await saveDraftNow(false);
          if (!ok) return;
          setSelectedId(targetId);
          return;
        }
        setPendingSwitchId(targetId);
        return;
      }
      if (activeItem) await releaseCurrentIfClean(activeItem.id);
      setSelectedId(targetId);
    },
    [activeItem, autoSave, isDirty, lockedByOther, releaseCurrentIfClean, saveDraftNow, selectedId],
  );

  const handleStatusFilterChange = useCallback(
    async (nextFilter: string) => {
      if (nextFilter === statusFilter) return;
      if (isDirty && autoSave && activeItem && !lockedByOther) {
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else if (activeItem) {
        await releaseCurrentIfClean(activeItem.id);
      }
      setPageOffset(0);
      setStatusFilter(nextFilter);
    },
    [activeItem, autoSave, isDirty, lockedByOther, releaseCurrentIfClean, saveDraftNow, statusFilter],
  );

  /** Move between pages of the item list, refusing to abandon unsaved work. */
  const changePage = useCallback(
    async (nextOffset: number, select: 'first' | 'last') => {
      if (nextOffset === pageOffset || nextOffset < 0) return;
      if (isDirty && activeItem && !lockedByOther) {
        if (!autoSave) {
          notify('当前有未保存修改，请先保存或放弃后再翻页');
          return;
        }
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else if (activeItem) {
        await releaseCurrentIfClean(activeItem.id);
      }
      pendingPageSelectRef.current = select;
      setPageOffset(nextOffset);
    },
    [activeItem, autoSave, isDirty, lockedByOther, notify, pageOffset, releaseCurrentIfClean, saveDraftNow],
  );

  const claimNextAndSelect = useCallback(async () => {
    if (!datasetId) return;
    if (isDirty && activeItem && !lockedByOther) {
      if (autoSave) {
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else {
        notify('当前有未保存修改，请先保存或放弃后再领取下一张');
        return;
      }
    } else if (activeItem) {
      await releaseCurrentIfClean(activeItem.id);
    }
    let res;
    try {
      res = await api.claimNextItem(datasetId, clientSessionId, activeItem?.id);
    } catch (err) {
      notify(err instanceof Error && err.message ? `领取空闲样本失败：${err.message}` : '领取空闲样本失败');
      return;
    }
    if (res.empty || !res.item) {
      notify('暂无空闲待标图片');
      return;
    }
    intentionallyReleasedRef.current.delete(res.item.id);
    hasLeaseRef.current = true;
    claimedItemIdRef.current = res.item.id;
    setLockState(null);
    await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
    // The handed-over item may live on another page — locate it instead of stranding it.
    setPendingLocateId(res.item.id);
    notify(`已锁定空闲样本：${res.item.name}`);
  }, [activeItem, autoSave, clientSessionId, datasetId, isDirty, lockedByOther, notify, qc, releaseCurrentIfClean, saveDraftNow]);

  const hasPrevPage = pageOffset > 0;
  const hasNextPage = pageOffset + items.length < totalMatched;

  const goPrev = useCallback(() => {
    if (currentIdx > 0) {
      void switchToItem(items[currentIdx - 1].id);
      return;
    }
    if (hasPrevPage) void changePage(Math.max(0, pageOffset - PAGE_SIZE), 'last');
  }, [changePage, currentIdx, hasPrevPage, items, pageOffset, switchToItem]);

  const goNext = useCallback(() => {
    if (currentIdx >= 0 && currentIdx < items.length - 1) {
      void switchToItem(items[currentIdx + 1].id);
      return;
    }
    if (hasNextPage) void changePage(pageOffset + PAGE_SIZE, 'first');
  }, [changePage, currentIdx, hasNextPage, items, pageOffset, switchToItem]);

  const verifyAndNext = useCallback(async () => {
    if (!activeItem || lockedByOther || !canvasReady || submitMut.isPending || reviewMut.isPending) return;
    try {
      if (activeItem.status === 'in_review' && !isDirty) {
        await reviewMut.mutateAsync({ itemId: activeItem.id, decision: 'approved' });
      } else {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: false,
          autoApprove: true,
          keepLock: false,
          seq: editSeqRef.current,
        });
      }
      notify('已通过审核');
      const nextRes = await api.claimNextItem(datasetId, clientSessionId, activeItem.id).catch(() => null);
      if (nextRes && !nextRes.empty && nextRes.item) {
        hasLeaseRef.current = true;
        claimedItemIdRef.current = nextRes.item.id;
        setLockState(null);
        setPendingLocateId(nextRes.item.id);
      } else if (currentIdx >= 0 && currentIdx < items.length - 1) {
        setSelectedId(items[currentIdx + 1].id);
      } else if (hasNextPage) {
        // Last row of this page: carry on to the next page instead of dead-ending.
        pendingPageSelectRef.current = 'first';
        setPageOffset(pageOffset + PAGE_SIZE);
      }
    } catch (err) {
      if (!handleSubmitError(err, 'approve')) notify('提交失败');
    }
  }, [
    activeItem,
    canvasReady,
    clientSessionId,
    currentIdx,
    datasetId,
    handleSubmitError,
    hasNextPage,
    isDirty,
    items,
    lockedByOther,
    notify,
    pageOffset,
    reviewMut,
    submitMut,
  ]);

  // Global LabelImg keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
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
        if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && dataset?.classes) {
          const cls = dataset.classes[Number(e.key) - 1];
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
      } else if (!editingBlocked && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && dataset?.classes) {
        const cls = dataset.classes[Number(e.key) - 1];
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
    classesModalOpen,
    conflictModal,
    dataset?.classes,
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
    shortcutsOpen,
    tool,
    twoClickAnchor,
    undo,
    verifyAndNext,
  ]);

  // Canvas pointer events
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (labelPicker) {
      cancelNewPicker();
      return;
    }
    if (!canvasReady) return;

    /**
     * Capture the pointer for every drag so the matching pointerup is still delivered to the
     * canvas when the button is released outside of it. Without this the drag state in
     * `dragRef` is never cleared and the canvas stays stuck mid-gesture.
     */
    const capturePointer = () => {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore: capture is best-effort (e.g. pointer already released)
      }
    };

    // Middle-click or Alt+drag pans in any mode
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      e.preventDefault();
      capturePointer();
      dragRef.current = { kind: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } };
      setCanvasCursor('grabbing');
      return;
    }
    if (e.button !== 0 || lockedByOther) return;

    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (!info) return;

    if (tool === 'draw') {
      if (isSeg) {
        // Magnetic close on vertex 0
        if (drawingPoly.length >= 3) {
          const sx0 = info.tf.ox + drawingPoly[0][0] * info.tf.drawW;
          const sy0 = info.tf.oy + drawingPoly[0][1] * info.tf.drawH;
          if (Math.hypot(info.lx - sx0, info.ly - sy0) <= 12) {
            finishPolygon();
            return;
          }
        }
        setDrawingPoly((prev) => [...prev, info.norm]);
        return;
      }

      // YOLO Draw: check if completing a 2-click box
      if (twoClickAnchor) {
        const anchor = twoClickAnchor;
        setTwoClickAnchor(null);
        finalizeNewBox(anchor, info.norm);
        return;
      }
      setSelectedIdx(null);
      capturePointer();
      dragRef.current = {
        kind: 'create-box',
        start: info.norm,
        cur: info.norm,
        startClient: { x: e.clientX, y: e.clientY },
        moved: false,
      };
      return;
    }

    // Edit Mode: check handles / vertices first (selected first, then any visible shape), then shape bodies
    if (!isSeg) {
      let handleHit: { idx: number; kind: HandleKind } | null = null;
      if (selectedIdx !== null && draft.boxes[selectedIdx] && !hiddenSet.has(selectedIdx)) {
        const h = hitTestBoxHandle(draft.boxes[selectedIdx], info.lx, info.ly, info.tf, 9);
        if (h) handleHit = { idx: selectedIdx, kind: h };
      }
      if (!handleHit) {
        for (let i = draft.boxes.length - 1; i >= 0; i--) {
          if (hiddenSet.has(i)) continue;
          const h = hitTestBoxHandle(draft.boxes[i], info.lx, info.ly, info.tf, 9);
          if (h) {
            handleHit = { idx: i, kind: h };
            break;
          }
        }
      }
      if (handleHit) {
        setSelectedIdx(handleHit.idx);
        capturePointer();
        dragRef.current = {
          kind: 'resize-box',
          idx: handleHit.idx,
          handle: handleHit.kind,
          orig: { ...draft.boxes[handleHit.idx] },
          origDraft: cloneDraft(draft),
          moved: false,
        };
        return;
      }
      const hitIdx = hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      if (hitIdx >= 0) {
        setSelectedIdx(hitIdx);
        capturePointer();
        dragRef.current = {
          kind: 'move-box',
          idx: hitIdx,
          start: info.norm,
          orig: { ...draft.boxes[hitIdx] },
          origDraft: cloneDraft(draft),
          moved: false,
        };
        return;
      }
      setSelectedIdx(null);
      return;
    }

    // Seg Edit Mode
    let vertexHit: { polyIdx: number; ptIdx: number } | null = null;
    if (selectedIdx !== null && draft.polygons[selectedIdx] && !hiddenSet.has(selectedIdx)) {
      const vIdx = hitTestPolyVertex(draft.polygons[selectedIdx], info.lx, info.ly, info.tf, 11);
      if (vIdx >= 0) vertexHit = { polyIdx: selectedIdx, ptIdx: vIdx };
    }
    if (!vertexHit) {
      for (let i = draft.polygons.length - 1; i >= 0; i--) {
        if (hiddenSet.has(i)) continue;
        const vIdx = hitTestPolyVertex(draft.polygons[i], info.lx, info.ly, info.tf, 11);
        if (vIdx >= 0) {
          vertexHit = { polyIdx: i, ptIdx: vIdx };
          break;
        }
      }
    }
    if (vertexHit) {
      setSelectedIdx(vertexHit.polyIdx);
      setCanvasCursor('crosshair');
      capturePointer();
      dragRef.current = {
        kind: 'move-vertex',
        polyIdx: vertexHit.polyIdx,
        ptIdx: vertexHit.ptIdx,
        origDraft: cloneDraft(draft),
        moved: false,
      };
      return;
    }
    const polyHit = hitTestPolygonBody(draft.polygons, hiddenSet, info.norm);
    if (polyHit >= 0) {
      setSelectedIdx(polyHit);
      capturePointer();
      dragRef.current = {
        kind: 'move-poly',
        polyIdx: polyHit,
        start: info.norm,
        origPoly: { ...draft.polygons[polyHit], points: draft.polygons[polyHit].points.map(([x, y]) => [x, y]) },
        origDraft: cloneDraft(draft),
        moved: false,
      };
      return;
    }
    setSelectedIdx(null);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (info) {
      setCursorLocal({ x: info.lx, y: info.ly });
      setCursorNorm(info.norm);
    }

    const d = dragRef.current;
    if (d) {
      if (d.kind === 'pan') {
        setPan({ x: d.origPan.x + (e.clientX - d.startX), y: d.origPan.y + (e.clientY - d.startY) });
        return;
      }
      if (!info) return;
      if (d.kind === 'create-box') {
        d.cur = info.norm;
        if (Math.hypot(e.clientX - d.startClient.x, e.clientY - d.startClient.y) >= 6) {
          d.moved = true;
        }
        drawCanvas();
      } else if (d.kind === 'move-box') {
        const dx = info.norm[0] - d.start[0];
        const dy = info.norm[1] - d.start[1];
        d.moved = true;
        const prev = draftRef.current;
        const next = {
          ...prev,
          boxes: prev.boxes.map((b, i) =>
            i === d.idx
              ? {
                  ...b,
                  cx: Math.max(b.w / 2, Math.min(1 - b.w / 2, d.orig.cx + dx)),
                  cy: Math.max(b.h / 2, Math.min(1 - b.h / 2, d.orig.cy + dy)),
                }
              : b,
          ),
        };
        draftRef.current = next;
        setDraft(next);
      } else if (d.kind === 'resize-box') {
        d.moved = true;
        const resized = applyBoxResize(d.orig, d.handle, info.norm);
        const prev = draftRef.current;
        const next = {
          ...prev,
          boxes: prev.boxes.map((b, i) => (i === d.idx ? resized : b)),
        };
        draftRef.current = next;
        setDraft(next);
      } else if (d.kind === 'move-vertex') {
        d.moved = true;
        const prev = draftRef.current;
        const next = {
          ...prev,
          polygons: prev.polygons.map((p, i) =>
            i === d.polyIdx
              ? { ...p, points: p.points.map((pt, vi) => (vi === d.ptIdx ? info.norm : pt)) }
              : p,
          ),
        };
        draftRef.current = next;
        setDraft(next);
      } else if (d.kind === 'move-poly') {
        const dx = info.norm[0] - d.start[0];
        const dy = info.norm[1] - d.start[1];
        d.moved = true;
        const prev = draftRef.current;
        const next = {
          ...prev,
          polygons: prev.polygons.map((p, i) =>
            i === d.polyIdx
              ? {
                  ...p,
                  points: d.origPoly.points.map(([px, py]) => [
                    Math.max(0, Math.min(1, px + dx)),
                    Math.max(0, Math.min(1, py + dy)),
                  ] as [number, number]),
                }
              : p,
          ),
        };
        draftRef.current = next;
        setDraft(next);
      }
      return;
    }

    // Hover feedback when not dragging
    if (!info) return;
    if (lockedByOther) {
      setHoverHandle(null);
      setHoverVertex(null);
      const hit = isSeg
        ? hitTestPolygonBody(draft.polygons, hiddenSet, info.norm)
        : hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      setHoverIdx(hit >= 0 ? hit : null);
      setCanvasCursor('default');
      return;
    }
    if (tool === 'draw') {
      setHoverIdx(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setCanvasCursor('crosshair');
      return;
    }

    if (!isSeg) {
      let handleHit: { idx: number; kind: HandleKind } | null = null;
      if (selectedIdx !== null && draft.boxes[selectedIdx] && !hiddenSet.has(selectedIdx)) {
        const h = hitTestBoxHandle(draft.boxes[selectedIdx], info.lx, info.ly, info.tf, 9);
        if (h) handleHit = { idx: selectedIdx, kind: h };
      }
      if (!handleHit) {
        for (let i = draft.boxes.length - 1; i >= 0; i--) {
          if (hiddenSet.has(i)) continue;
          const h = hitTestBoxHandle(draft.boxes[i], info.lx, info.ly, info.tf, 9);
          if (h) {
            handleHit = { idx: i, kind: h };
            break;
          }
        }
      }
      if (handleHit) {
        setHoverIdx(handleHit.idx);
        setHoverHandle(handleHit);
        setHoverVertex(null);
        setCanvasCursor(HANDLE_CURSOR[handleHit.kind]);
        return;
      }
      setHoverHandle(null);
      setHoverVertex(null);
      const hit = hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      setHoverIdx(hit >= 0 ? hit : null);
      setCanvasCursor(hit >= 0 ? 'move' : 'default');
    } else {
      let vertexHit: { polyIdx: number; ptIdx: number } | null = null;
      if (selectedIdx !== null && draft.polygons[selectedIdx] && !hiddenSet.has(selectedIdx)) {
        const v = hitTestPolyVertex(draft.polygons[selectedIdx], info.lx, info.ly, info.tf, 11);
        if (v >= 0) vertexHit = { polyIdx: selectedIdx, ptIdx: v };
      }
      if (!vertexHit) {
        for (let i = draft.polygons.length - 1; i >= 0; i--) {
          if (hiddenSet.has(i)) continue;
          const v = hitTestPolyVertex(draft.polygons[i], info.lx, info.ly, info.tf, 11);
          if (v >= 0) {
            vertexHit = { polyIdx: i, ptIdx: v };
            break;
          }
        }
      }
      if (vertexHit) {
        setHoverIdx(vertexHit.polyIdx);
        setHoverVertex(vertexHit);
        setHoverHandle(null);
        setCanvasCursor('move');
        return;
      }
      setHoverHandle(null);
      setHoverVertex(null);
      const hit = hitTestPolygonBody(draft.polygons, hiddenSet, info.norm);
      setHoverIdx(hit >= 0 ? hit : null);
      setCanvasCursor(hit >= 0 ? 'move' : 'default');
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;

    if (d.kind === 'pan') {
      setCanvasCursor(tool === 'draw' ? 'crosshair' : 'default');
      return;
    }

    if (d.kind === 'create-box') {
      if (d.moved) {
        finalizeNewBox(d.start, d.cur);
      } else {
        // LabelImg 2-click box mode: lock first corner
        setTwoClickAnchor(d.start);
        drawCanvas();
      }
      return;
    }

    if (d.kind === 'move-vertex') {
      setCanvasCursor('move');
    }
    if (d.kind === 'move-box' || d.kind === 'resize-box' || d.kind === 'move-vertex' || d.kind === 'move-poly') {
      if (d.moved) {
        commitDraft(draftRef.current, d.origDraft);
      }
    }
    void e;
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (lockedByOther || !canvasReady) return;
    if (twoClickAnchor) {
      setTwoClickAnchor(null);
      return;
    }
    if (drawingPoly.length > 0) {
      setDrawingPoly([]);
      return;
    }
    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (!info) return;
    const hit = isSeg
      ? hitTestPolygonBody(draft.polygons, hiddenSet, info.norm)
      : hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
    if (hit >= 0) {
      setSelectedIdx(hit);
      openPickerForShape(hit, e.clientX, e.clientY, false, true);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isSeg && drawingPoly.length >= 3) {
      finishPolygon();
      return;
    }
    if (tool === 'edit' && !lockedByOther && canvasReady) {
      const info = getLocalAndTransform(e.clientX, e.clientY);
      if (!info) return;
      const hit = isSeg
        ? hitTestPolygonBody(draft.polygons, hiddenSet, info.norm)
        : hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      if (hit >= 0) {
        setSelectedIdx(hit);
        openPickerForShape(hit, e.clientX, e.clientY, false, true);
      }
    }
  };

  const shapesCount = isSeg ? draft.polygons.length : draft.boxes.length;
  const allHidden = shapesCount > 0 && hiddenSet.size >= shapesCount;
  const statusMeta = getStatusMeta(activeItem?.status);
  const selectedBox = !isSeg && selectedIdx !== null ? draft.boxes[selectedIdx] : undefined;

  const toggleHideAll = () => {
    if (allHidden) {
      setHiddenSet(new Set());
    } else {
      setHiddenSet(new Set(Array.from({ length: shapesCount }, (_, i) => i)));
    }
  };

  const modeHint = lockedByOther
    ? isSameUserOtherTab
      ? '只读模式：当前图片已在另一标签页编辑，点击上方「在此标签页接管」即可编辑 · Alt+拖拽可平移画布'
      : `只读模式：当前图片正由 @${lockOwnerDisplay} 编辑，点击上方「领下一张空闲图」继续标注`
    : isSeg
      ? tool === 'draw'
        ? '画区域模式：左键逐点描边，点起点或双击/Enter 闭合 · Backspace 退一点 · E 切换编辑'
        : '编辑模式：拖拽顶点调整轮廓或中心移动 · 右键/双击改标签 · W 继续画区域'
      : tool === 'draw'
        ? '画框模式：按住拖拽或两次点击画框 · E 切换编辑 · A/D 切图 · Space 通过'
        : '编辑模式：拖拽框体移动或拖拽 8 个角边点缩放 · 右键/双击改标签 · W 继续画框';

  return (
    <div className="mp-workbench h-[calc(100vh-var(--topbar-h))] flex flex-col bg-[var(--bg-deep)] select-none">
      {/* 1. Slim Top Header */}
      <header className="h-12 shrink-0 flex items-center justify-between gap-3 px-4 border-b border-[var(--border)] bg-[var(--bg-deep)]">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            className="mp-btn h-8 px-2.5 shrink-0"
            onClick={async () => {
              if (isDirty && autoSave && activeItem && !lockedByOther) {
                const ok = await saveDraftNow(false);
                if (!ok) return;
              } else if (activeItem) {
                await releaseCurrentIfClean(activeItem.id);
              }
              navigate('/datasets');
            }}
            aria-label="返回数据集列表"
          >
            <AppIcon name="arrowLeft" />
            <span className="hidden sm:inline">返回</span>
          </button>

          <button
            type="button"
            className="mp-btn h-8 px-2.5 shrink-0"
            onClick={async () => {
              if (isDirty && autoSave && activeItem && !lockedByOther) {
                const ok = await saveDraftNow(false);
                if (!ok) return;
              } else if (activeItem) {
                await releaseCurrentIfClean(activeItem.id);
              }
              navigate(`/datasets/${encodeURIComponent(datasetId)}/organize`);
            }}
            title="整理样本 Split / 批量审核与导出"
          >
            <AppIcon name="sliders" />
            <span className="hidden sm:inline">整理与导出</span>
          </button>

          <span className="text-[14px] font-medium text-[var(--text)] truncate">
            {dataset?.name || datasetId}
          </span>

          {activeItem && (
            <>
              <span className="mp-meta truncate">
                {pageOffset + currentIdx + 1}/{totalMatched || items.length} · {activeItem.name}
              </span>
              <span
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-[8px] text-[12px] font-medium shrink-0"
                style={{ background: statusMeta.bg, color: statusMeta.text }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusMeta.dot }} />
                {statusMeta.label}
              </span>
              <span className="text-[12px] shrink-0" style={{ color: isDirty ? 'var(--warn)' : 'var(--text-3)' }}>
                {submitMut.isPending ? '保存中...' : isDirty ? '● 未保存' : '已保存'}
              </span>
            </>
          )}

          {toastMsg && (
            <span className="mp-tag mp-tag-accent shrink-0">
              {toastMsg}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {lockedByOther && activeItem && (
            <div className="flex items-center gap-2 px-2.5 py-1 rounded-[8px] bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] font-medium">
              <span>
                {isSameUserOtherTab
                  ? '你已在另一标签页编辑此图（只读）'
                  : `正由 @${lockOwnerDisplay} 标注中（只读）`}
              </span>
              {isSameUserOtherTab ? (
                <button
                  type="button"
                  className="underline cursor-pointer"
                  onClick={async () => {
                    try {
                      const res = await api.claimItem(activeItem.id, clientSessionId, true);
                      intentionallyReleasedRef.current.delete(activeItem.id);
                      hasLeaseRef.current = true;
                      claimedItemIdRef.current = activeItem.id;
                      if (res.item) {
                        if (!isDirty) {
                          loadedVersionRef.current = res.item.annotation_version;
                        }
                        patchItemInCache(res.item);
                      }
                      setLockState(null);
                      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
                      notify('已在当前标签页接管编辑权');
                    } catch {
                      notify('接管失败');
                    }
                  }}
                >
                  在此标签页接管
                </button>
              ) : (
                <>
                  <button type="button" className="underline cursor-pointer" onClick={() => void claimNextAndSelect()}>
                    领下一张空闲图
                  </button>
                  {me.permissions.force_unlock && (
                    <button
                      type="button"
                      className="underline cursor-pointer text-[var(--danger-text)]"
                      onClick={async () => {
                        try {
                          await releaseMut.mutateAsync({ id: activeItem.id, force: true });
                        } catch (err) {
                          notify(err instanceof Error && err.message ? `强制接管失败：${err.message}` : '强制接管失败');
                          return;
                        }
                        let res: Awaited<ReturnType<typeof api.claimItem>> | null = null;
                        try {
                          res = await api.claimItem(activeItem.id, clientSessionId);
                        } catch (err) {
                          hasLeaseRef.current = false;
                          claimedItemIdRef.current = null;
                          if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
                            setLockState({
                              owner: String(err.data?.lock_owner || ''),
                              sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
                              expiresAt: Number(err.data?.lock_expires_at || 0),
                            });
                          }
                          notify(err instanceof Error && err.message ? `强制接管失败：${err.message}` : '强制接管失败');
                          return;
                        }
                        if (!res) {
                          notify('强制接管失败');
                          return;
                        }
                        intentionallyReleasedRef.current.delete(activeItem.id);
                        hasLeaseRef.current = true;
                        claimedItemIdRef.current = activeItem.id;
                        if (res.item) {
                          if (!isDirty) {
                            loadedVersionRef.current = res.item.annotation_version;
                          }
                          patchItemInCache(res.item);
                        }
                        setLockState(null);
                        qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
                      }}
                    >
                      强制接管
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          <button
            type="button"
            className="mp-btn h-8 px-2"
            onClick={undo}
            disabled={undoStack.length === 0 || editBlocked}
            title="撤销 (Ctrl+Z)"
            aria-label="撤销"
          >
            <AppIcon name="undo" />
          </button>
          <button
            type="button"
            className="mp-btn h-8 px-2"
            onClick={redo}
            disabled={redoStack.length === 0 || editBlocked}
            title="重做 (Ctrl+Shift+Z)"
            aria-label="重做"
          >
            <AppIcon name="redo" />
          </button>

          {activeItem && activeItem.status !== 'in_review' && (
            <button
              type="button"
              className="mp-btn h-8 px-3"
              disabled={editBlocked || submitMut.isPending}
              onClick={async () => {
                try {
                  await submitMut.mutateAsync({ asDraft: false, autoApprove: false, keepLock: false, seq: editSeqRef.current });
                  notify('已提交审核');
                } catch (err) {
                  if (!handleSubmitError(err, 'review')) notify('提交审核失败');
                }
              }}
            >
              提交审核
            </button>
          )}

          {activeItem && activeItem.status === 'in_review' && (
            <button
              type="button"
              className="mp-btn mp-btn-danger h-8 px-3"
              disabled={editBlocked || reviewMut.isPending}
              onClick={async () => {
                try {
                  await reviewMut.mutateAsync({ decision: 'rejected' });
                  notify('已标记为需修改');
                } catch (err) {
                  if (!handleSubmitError(err, 'review')) notify('标记需修改失败');
                }
              }}
            >
              需修改
            </button>
          )}

          {activeItem && (
            <button type="button" className="mp-btn h-8 px-3" onClick={() => setHistoryOpen(true)}>
              版本历史
            </button>
          )}

          <button
            type="button"
            className="mp-btn h-8 px-3"
            onClick={() => setShortcutsOpen(true)}
            title="查看快捷键"
          >
            <AppIcon name="code" />
            <span className="hidden lg:inline">快捷键</span>
          </button>
        </div>
      </header>

      {/* 2. Classic LabelImg 3-Pane Body */}
      <div className="flex-1 min-h-0 flex">
        {/* Left Vertical LabelImg Tool Rail */}
        <aside
          className="w-[76px] shrink-0 border-r border-[var(--border)] bg-[var(--bg-deep)] py-2.5 flex flex-col items-center gap-1 overflow-y-auto no-scrollbar"
          aria-label="标注工具栏"
        >
          <RailButton
            icon="chevronLeft"
            label="上一张"
            shortcut="A"
            disabled={currentIdx <= 0 && !hasPrevPage}
            onClick={goPrev}
          />
          <RailButton
            icon="chevronRight"
            label="下一张"
            shortcut="D"
            disabled={currentIdx < 0 || (currentIdx >= items.length - 1 && !hasNextPage)}
            onClick={goNext}
          />
          <RailButton icon="lock" label="领空闲图" shortcut="N" onClick={() => void claimNextAndSelect()} />

          <div className="w-10 h-px bg-[var(--line)] my-1" />

          <RailButton
            icon={isSeg ? 'shapes' : 'box'}
            label={isSeg ? '画区域' : '画框'}
            shortcut="W"
            disabled={editBlocked}
            active={!editBlocked && tool === 'draw'}
            onClick={() => {
              setTool('draw');
              setHoverHandle(null);
              setHoverVertex(null);
            }}
          />
          <RailButton
            icon="pen"
            label="编辑"
            shortcut="E"
            disabled={editBlocked}
            active={!editBlocked && tool === 'edit'}
            onClick={() => {
              setTool('edit');
              setTwoClickAnchor(null);
              setDrawingPoly([]);
            }}
          />

          <div className="w-10 h-px bg-[var(--line)] my-1" />

          <RailButton
            icon="file"
            label="保存"
            shortcut="Ctrl+S"
            badgeDot={isDirty}
            disabled={!activeItem || editBlocked || submitMut.isPending}
            onClick={() => void saveDraftNow()}
          />
          <RailButton
            icon="check"
            label="通过"
            shortcut="Space"
            accent
            disabled={!activeItem || editBlocked || submitMut.isPending || reviewMut.isPending}
            onClick={() => void verifyAndNext()}
          />

          <div className="w-10 h-px bg-[var(--line)] my-1" />

          <RailButton
            icon="copy"
            label="复制"
            shortcut="Ctrl+D"
            disabled={selectedIdx === null || editBlocked}
            onClick={() => selectedIdx !== null && duplicateShape(selectedIdx)}
          />
          <RailButton
            icon="trash"
            label="删除"
            shortcut="Del"
            disabled={selectedIdx === null || editBlocked}
            onClick={() => selectedIdx !== null && deleteShape(selectedIdx)}
          />

          <div className="w-10 h-px bg-[var(--line)] my-1" />

          <RailButton
            icon="zoomIn"
            label="放大"
            shortcut="+"
            onClick={() => setZoom((z) => Math.min(8, Number((z * 1.2).toFixed(2))))}
          />
          <RailButton
            icon="zoomOut"
            label="缩小"
            shortcut="-"
            onClick={() => setZoom((z) => Math.max(0.25, Number((z / 1.2).toFixed(2))))}
          />
          <RailButton
            icon="sliders"
            label="适屏"
            shortcut="F"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
          />

          {isSeg && (
            <>
              <div className="w-10 h-px bg-[var(--line)] my-1" />
              <RailButton
                icon={showMaskOverlay ? 'eye' : 'eyeOff'}
                label="掩码"
                shortcut="M"
                active={showMaskOverlay}
                onClick={() => setShowMaskOverlay((v) => !v)}
              />
            </>
          )}
        </aside>

        {/* Center Canvas + Bottom Micro Status Bar */}
        <div className="flex-1 min-w-0 flex flex-col bg-[var(--canvas-bg)]">
          <div ref={canvasWrapRef} className="flex-1 min-h-0 relative">
            {activeItem ? (
              <>
                <canvas
                  ref={canvasRef}
                  className="w-full h-full block"
                  style={{ cursor: canvasReady ? canvasCursor : 'default' }}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  onPointerLeave={() => {
                    setCursorLocal(null);
                    setCursorNorm(null);
                    setHoverHandle(null);
                    setHoverVertex(null);
                  }}
                  onDoubleClick={handleDoubleClick}
                  onContextMenu={handleContextMenu}
                />
                {imgLoadState === 'loading' && (
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-[14px] text-[var(--ink-muted)]">
                    图片加载中…
                  </div>
                )}
                {imgLoadState === 'error' && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[var(--canvas-bg)] text-[14px] text-[var(--danger-text)]">
                    <span>图片加载失败，无法标注，请切换样本或重试</span>
                    <button
                      type="button"
                      className="mp-btn h-8 px-3"
                      onClick={() => setImgReloadKey((k) => k + 1)}
                    >
                      重试加载
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="h-full flex items-center justify-center text-[14px] text-[var(--ink-muted)]">
                当前筛选下暂无图片
              </div>
            )}

            {/* Floating Seg Polygon Quick Actions */}
            {isSeg && drawingPoly.length >= 3 && (
              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-2 px-3 py-1.5 rounded-[8px] bg-[var(--surface)] border border-[var(--border)]">
                <span className="text-[12px] text-[var(--text-2)]">已点 {drawingPoly.length} 个顶点</span>
                <button type="button" className="mp-btn mp-btn-primary h-7 px-3 text-[12px]" onClick={() => finishPolygon()}>
                  完成闭合 (Enter)
                </button>
                <button type="button" className="mp-btn h-7 px-2.5 text-[12px]" onClick={() => setDrawingPoly([])}>
                  取消
                </button>
              </div>
            )}
          </div>

          {/* Bottom Micro Status Bar */}
          <div className="h-8 shrink-0 px-4 border-t border-[var(--border)] bg-[var(--bg-deep)] flex items-center justify-between gap-4 text-[12px] text-[var(--text-2)]">
            <span className="truncate">{modeHint}</span>
            <div className="flex items-center gap-4 shrink-0 mono num">
              {imgRes.w > 0 && (
                <span>
                  {imgRes.w}×{imgRes.h}
                </span>
              )}
              {cursorNorm && imgRes.w > 0 && (
                <span>
                  X {Math.round(cursorNorm[0] * imgRes.w)}, Y {Math.round(cursorNorm[1] * imgRes.h)}
                </span>
              )}
              {selectedBox && imgRes.w > 0 && (
                <span className="text-[var(--accent-text)] font-medium">
                  选框 {Math.round(selectedBox.w * imgRes.w)}×{Math.round(selectedBox.h * imgRes.h)}
                </span>
              )}
              <button
                type="button"
                className="hover:text-[var(--text)] cursor-pointer"
                title="点击重置为适应屏幕 (F)"
                onClick={() => {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
              >
                {Math.round(zoom * 100)}%
              </button>
            </div>
          </div>
        </div>

        {/* Right Dock: Top Annotation List + Bottom File List */}
        <aside className="w-72 shrink-0 border-l border-[var(--border)] bg-[var(--bg-deep)] flex flex-col min-h-0">
          {/* Top Section: LabelImg Settings + Shape List */}
          <div className="flex-1 min-h-0 flex flex-col border-b border-[var(--border)]">
            <div className="p-3 border-b border-[var(--border)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-[13px] text-[var(--text)] cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    className="accent-[var(--accent-solid)]"
                    checked={useDefaultLabel}
                    onChange={(e) => setUseDefaultLabel(e.target.checked)}
                  />
                  <span>默认标签</span>
                </label>

                {dataset && (
                  <div className="flex items-center gap-1.5 flex-1 min-w-0">
                    <Select
                      className="h-8 text-[13px] flex-1 min-w-0"
                      value={String(defaultClass)}
                      onChange={(v) => setDefaultClass(Number(v))}
                      ariaLabel="默认标注类别"
                      options={dataset.classes.map((c, idx) => ({
                        value: String(c.id),
                        label: `${idx + 1}. ${c.label || c.name}`,
                      }))}
                    />
                    <button
                      type="button"
                      className="mp-btn h-8 w-8 px-0 shrink-0"
                      title="添加或编辑标签类别"
                      aria-label="管理标签"
                      onClick={() => setClassesModalOpen(true)}
                    >
                      <AppIcon name="add" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-[13px] text-[var(--text)] cursor-pointer">
                  <input
                    type="checkbox"
                    className="accent-[var(--accent-solid)]"
                    checked={autoSave}
                    onChange={(e) => setAutoSave(e.target.checked)}
                  />
                  <span>自动保存</span>
                </label>
                <span className="text-[12px] text-[var(--text-3)]">
                  {autoSave ? '离开当前图自动保存' : '手动 Ctrl+S'}
                </span>
              </div>
            </div>

            <div className="px-3 py-2 border-b border-[var(--border)] flex items-center justify-between">
              <span className="text-[13px] font-medium text-[var(--text)]">标注列表 ({shapesCount})</span>
              {shapesCount > 0 && (
                <button
                  type="button"
                  className="text-[12px] text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer"
                  onClick={toggleHideAll}
                >
                  {allHidden ? '全部显示' : '全部隐藏'}
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {shapesCount === 0 ? (
                <div className="py-8 text-center text-[13px] text-[var(--ink-muted)]">
                  {isSeg ? '在画布单击即可描绘多边形区域' : '在画布拖拽即可绘制目标框'}
                </div>
              ) : isSeg ? (
                draft.polygons.map((p, i) => {
                  const col = getClassColor(p.cls);
                  const isHidden = hiddenSet.has(i);
                  const isSel = selectedIdx === i;
                  return (
                    <div
                      key={i}
                      data-active={isSel ? 'true' : undefined}
                      onClick={() => {
                        if (!lockedByOther) setTool('edit');
                        setSelectedIdx(i);
                      }}
                      onDoubleClick={(e) => {
                        if (lockedByOther) return;
                        setTool('edit');
                        setSelectedIdx(i);
                        openPickerForShape(i, e.clientX, e.clientY, false, true);
                      }}
                      className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer ${
                        isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                      } ${isHidden ? 'opacity-45' : ''}`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <button
                          type="button"
                          className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                          title={isHidden ? '显示' : '隐藏'}
                          onClick={(e) => {
                            e.stopPropagation();
                            setHiddenSet((s) => {
                              const next = new Set(s);
                              if (next.has(i)) next.delete(i);
                              else next.add(i);
                              return next;
                            });
                          }}
                        >
                          <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                        </button>
                        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                        <span className="truncate font-medium">
                          #{i + 1} {clsLabelOf(p.cls)} ({p.points.length}点)
                        </span>
                      </div>

                      <div className="intent-actions flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={lockedByOther}
                          className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                          title={lockedByOther ? '只读模式，请先接管编辑权' : '修改标签'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lockedByOther) return;
                            setTool('edit');
                            setSelectedIdx(i);
                            openPickerForShape(i, e.clientX, e.clientY, false, false);
                          }}
                        >
                          <AppIcon name="pen" />
                        </button>
                        <button
                          type="button"
                          disabled={lockedByOther}
                          className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                          title={lockedByOther ? '只读模式，请先接管编辑权' : '复制'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lockedByOther) return;
                            duplicateShape(i);
                          }}
                        >
                          <AppIcon name="copy" />
                        </button>
                        <button
                          type="button"
                          disabled={lockedByOther}
                          className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                          title={lockedByOther ? '只读模式，请先接管编辑权' : '删除'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lockedByOther) return;
                            deleteShape(i);
                          }}
                        >
                          <AppIcon name="trash" />
                        </button>
                      </div>
                    </div>
                  );
                })
              ) : (
                draft.boxes.map((b, i) => {
                  const col = getClassColor(b.cls);
                  const isHidden = hiddenSet.has(i);
                  const isSel = selectedIdx === i;
                  return (
                    <div
                      key={i}
                      data-active={isSel ? 'true' : undefined}
                      onClick={() => {
                        if (!lockedByOther) setTool('edit');
                        setSelectedIdx(i);
                      }}
                      onDoubleClick={(e) => {
                        if (lockedByOther) return;
                        setTool('edit');
                        setSelectedIdx(i);
                        openPickerForShape(i, e.clientX, e.clientY, false, true);
                      }}
                      className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer ${
                        isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                      } ${isHidden ? 'opacity-45' : ''}`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <button
                          type="button"
                          className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                          title={isHidden ? '显示' : '隐藏'}
                          onClick={(e) => {
                            e.stopPropagation();
                            setHiddenSet((s) => {
                              const next = new Set(s);
                              if (next.has(i)) next.delete(i);
                              else next.add(i);
                              return next;
                            });
                          }}
                        >
                          <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                        </button>
                        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                        <span className="truncate font-medium">
                          #{i + 1} {clsLabelOf(b.cls)}
                          {b.conf !== undefined ? ` ${(b.conf * 100).toFixed(0)}%` : ''}
                        </span>
                      </div>

                      <div className="intent-actions flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={lockedByOther}
                          className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                          title={lockedByOther ? '只读模式，请先接管编辑权' : '修改标签'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lockedByOther) return;
                            setTool('edit');
                            setSelectedIdx(i);
                            openPickerForShape(i, e.clientX, e.clientY, false, false);
                          }}
                        >
                          <AppIcon name="pen" />
                        </button>
                        <button
                          type="button"
                          disabled={lockedByOther}
                          className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                          title={lockedByOther ? '只读模式，请先接管编辑权' : '复制'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lockedByOther) return;
                            duplicateShape(i);
                          }}
                        >
                          <AppIcon name="copy" />
                        </button>
                        <button
                          type="button"
                          disabled={lockedByOther}
                          className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                          title={lockedByOther ? '只读模式，请先接管编辑权' : '删除'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (lockedByOther) return;
                            deleteShape(i);
                          }}
                        >
                          <AppIcon name="trash" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Bottom Section: Image File List + Friendly Chinese Status Filter */}
          <div className="h-[42%] min-h-[210px] flex flex-col">
            <div className="p-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-[var(--text)] shrink-0">
                图片列表 (
                {items.length > 0 && currentIdx >= 0
                  ? `${pageOffset + currentIdx + 1}/${totalMatched || items.length}`
                  : items.length}
                )
              </span>
              <Select
                className="h-8 text-[12px] min-w-[108px]"
                value={statusFilter}
                onChange={(v) => void handleStatusFilterChange(v)}
                ariaLabel="按状态筛选图片"
                options={[
                  { value: '', label: '全部状态' },
                  { value: 'pending', label: '未标注' },
                  { value: 'annotating', label: '标注中' },
                  { value: 'ai_draft', label: 'AI 预标注' },
                  { value: 'in_review', label: '待审核' },
                  { value: 'approved', label: '已通过' },
                  { value: 'rejected', label: '需修改' },
                ]}
              />
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {items.map((it, idx) => {
                const active = it.id === selectedId;
                const sm = getStatusMeta(it.status);
                const owner = it.lock_owner || '';
                const sid = it.lock_session_id || '';
                const lockedOtherUser = Boolean(owner && owner !== me.login);
                const lockedOtherTab = Boolean(owner === me.login && sid && sid !== clientSessionId);
                return (
                  <button
                    key={it.id}
                    ref={(el) => {
                      fileBtnRefs.current[it.id] = el;
                    }}
                    type="button"
                    onClick={() => void switchToItem(it.id)}
                    className={`w-full text-left px-2.5 py-2 rounded-[8px] text-[13px] flex items-center justify-between gap-2 cursor-pointer ${
                      active
                        ? 'bg-[var(--surface)] font-medium text-[var(--text)]'
                        : 'text-[var(--text-2)] hover:bg-[var(--surface)]'
                    }`}
                  >
                    <span className="truncate">
                      <span className="num text-[11px] opacity-60 mr-1.5">{idx + 1}.</span>
                      {it.name}
                    </span>
                    <span className="inline-flex items-center gap-1 shrink-0">
                      {(lockedOtherUser || lockedOtherTab) && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[6px] text-[10px] font-medium bg-[var(--warn-soft)] text-[var(--warn)]">
                          <AppIcon name="lock" className="w-3 h-3" color="var(--warning)" />
                          <span>{lockedOtherTab ? '他页' : `@${owner}`}</span>
                        </span>
                      )}
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[6px] text-[11px] font-medium"
                        style={{ background: sm.bg, color: sm.text }}
                      >
                        <span className="w-1.5 h-1.5 rounded-full" style={{ background: sm.dot }} />
                        {sm.label}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            {(hasPrevPage || hasNextPage) && (
              <div className="px-3 py-2 border-t border-[var(--border)] flex items-center justify-between gap-2 text-[12px] text-[var(--text-2)]">
                <button
                  type="button"
                  className="mp-btn h-7 px-2.5 text-[12px]"
                  disabled={!hasPrevPage}
                  onClick={() => void changePage(Math.max(0, pageOffset - PAGE_SIZE), 'last')}
                >
                  上一页
                </button>
                <span className="mono num shrink-0">
                  {totalMatched > 0
                    ? `${Math.floor(pageOffset / PAGE_SIZE) + 1} / ${Math.max(1, Math.ceil(totalMatched / PAGE_SIZE))}`
                    : '1 / 1'}
                </span>
                <button
                  type="button"
                  className="mp-btn h-7 px-2.5 text-[12px]"
                  disabled={!hasNextPage}
                  onClick={() => void changePage(pageOffset + PAGE_SIZE, 'first')}
                >
                  下一页
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* LabelImg Floating Class Picker / Right-Click Context Popover */}
      {labelPicker &&
        dataset &&
        (() => {
          const q = pickerInput.trim().toLowerCase();
          const filteredClasses = q
            ? dataset.classes.filter(
                (c) =>
                  (c.label || '').toLowerCase().includes(q) ||
                  (c.name || '').toLowerCase().includes(q) ||
                  String(c.id) === q,
              )
            : dataset.classes;
          const exactMatch =
            q.length > 0 &&
            dataset.classes.some(
              (c) => (c.label || '').trim().toLowerCase() === q || (c.name || '').trim().toLowerCase() === q,
            );
          const confirmPickerInput = async () => {
            const raw = pickerInput.trim();
            if (raw) {
              try {
                const cid = await createOrFindClass(raw);
                if (cid !== null) assignShapeClass(labelPicker.idx, cid, true);
              } catch (err) {
                notify(err instanceof Error && err.message ? `标签操作失败：${err.message}` : '标签操作失败');
              }
              return;
            }
            if (filteredClasses.length > 0) {
              assignShapeClass(labelPicker.idx, filteredClasses[0].id, true);
            } else {
              assignShapeClass(labelPicker.idx, defaultClass, true);
            }
          };

          return (
            <div
              className="fixed inset-0 z-50"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) cancelNewPicker();
              }}
            >
              <div
                className="mp-popover-menu fixed z-50 w-[248px]"
                style={{ left: labelPicker.x, top: labelPicker.y }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <div className="px-2.5 py-1.5 text-[12px] font-semibold text-[var(--ink-muted)] flex items-center justify-between">
                  <span>{labelPicker.isNew ? '选择标签 (按 1-9)' : '修改标签'}</span>
                  <button
                    type="button"
                    className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer"
                    onClick={cancelNewPicker}
                    aria-label="关闭"
                  >
                    <AppIcon name="x" />
                  </button>
                </div>

                <div className="px-1.5 pb-2">
                  <input
                    ref={pickerInputRef}
                    type="text"
                    className="mp-input w-full h-8 text-[13px]"
                    placeholder="输入新标签或筛选，回车确认"
                    value={pickerInput}
                    onChange={(e) => setPickerInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void confirmPickerInput();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelNewPicker();
                      }
                    }}
                  />
                </div>

                {pickerInput.trim() && !exactMatch && (
                  <button
                    type="button"
                    disabled={updateClassesMut.isPending}
                    onClick={() => void confirmPickerInput()}
                    className="flex items-center gap-1.5 w-full px-2.5 py-2 mb-1 rounded-[8px] text-[13px] font-medium text-[var(--accent-text)] bg-[var(--accent-soft)] text-left cursor-pointer"
                  >
                    <AppIcon name="add" color="var(--accent-text)" />
                    <span className="truncate">新建标签「{pickerInput.trim()}」并应用</span>
                  </button>
                )}

                <div className="flex flex-col gap-0.5 max-h-[190px] overflow-y-auto">
                  {filteredClasses.map((c) => {
                    const origIdx = dataset.classes.indexOf(c);
                    const col = getClassColor(c.id);
                    const curCls = isSeg
                      ? draft.polygons[labelPicker.idx]?.cls
                      : draft.boxes[labelPicker.idx]?.cls;
                    const isSel = curCls === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => assignShapeClass(labelPicker.idx, c.id, true)}
                        className={`flex items-center justify-between gap-2 w-full px-2.5 py-2 rounded-[8px] text-[13px] text-left cursor-pointer ${
                          isSel ? 'bg-[var(--surface-2)] font-medium text-[var(--text)]' : 'text-[var(--text)] hover:bg-[var(--surface-2)]'
                        }`}
                      >
                        <span className="inline-flex items-center gap-2 truncate">
                          <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                          <span className="truncate">{c.label || c.name}</span>
                        </span>
                        <span className="mono text-[11px] text-[var(--ink-muted)] shrink-0">
                          {origIdx >= 0 && origIdx < 9 ? origIdx + 1 : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {labelPicker.canEditActions && (
                  <div className="mt-1.5 pt-1.5 border-t border-[var(--line)] flex flex-col gap-0.5">
                    <button
                      type="button"
                      onClick={() => duplicateShape(labelPicker.idx)}
                      className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[8px] text-[13px] text-[var(--text)] hover:bg-[var(--surface-2)] cursor-pointer"
                    >
                      <AppIcon name="copy" />
                      <span>复制标注</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteShape(labelPicker.idx)}
                      className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[8px] text-[13px] text-[var(--danger-text)] hover:bg-[var(--danger-soft)] cursor-pointer"
                    >
                      <AppIcon name="trash" />
                      <span>删除标注</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })()}

      {/* Version History Slide-Over */}
      <SlideOver open={historyOpen} onClose={() => setHistoryOpen(false)} title="标注版本历史">
        <div className="space-y-3">
          {(historyQ.data?.history || []).length === 0 ? (
            <div className="py-10 text-center text-[14px] text-[var(--ink-muted)]">暂无历史记录</div>
          ) : (
            (historyQ.data?.history || []).map((h: any) => (
              <div
                key={h.id}
                className="intent-host flex items-center justify-between gap-4 py-3 border-b border-[var(--line)]"
              >
                <div>
                  <div className="text-[14px] font-semibold">
                    v{h.version} · {getSourceLabel(h.source)} · @{h.author}
                  </div>
                  <div className="text-[13px] text-[var(--ink-muted)] num">{fmtEpoch(h.created_at)}</div>
                </div>
                <div className="intent-actions">
                  <button
                    type="button"
                    className="mp-btn"
                    disabled={lockedByOther}
                    onClick={() => rollbackMut.mutate(h.version)}
                  >
                    恢复此版本
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </SlideOver>

      {/* Keyboard Shortcuts Reference Modal */}
      <Modal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} title="标注快捷键 (LabelImg)">
        <div className="grid grid-cols-2 gap-x-8 gap-y-3 text-[14px]">
          {[
            ['W', isSeg ? '切换至画区域模式' : '切换至画框模式'],
            ['E', '切换至编辑模式（移动 / 缩放）'],
            ['A / ←', '上一张图片'],
            ['D / →', '下一张图片'],
            ['N', '领取下一张空闲图片'],
            ['Space', '通过审核并进入下一张'],
            ['Ctrl + S', '保存当前草稿'],
            ['Ctrl + D', '复制选中标注'],
            ['Delete / Backspace', '删除选中标注'],
            ['Ctrl + Z / Ctrl + Y', '撤销 / 重做'],
            ['1 - 9', '切换类别 / 修改选中标注类别'],
            ['+ / - / 滚轮', '放大 / 缩小画布'],
            ['F / 0', '恢复适应屏幕比例'],
            ['Alt + 拖拽 / 中键', '平移画布'],
            ['Esc', '取消当前绘制 / 返回编辑模式'],
          ].map(([k, desc]) => (
            <div key={k} className="flex items-center justify-between gap-3 py-1.5 border-b border-[var(--line)]">
              <span className="text-[var(--ink-muted)]">{desc}</span>
              <kbd className="mono text-[12px] px-2 py-0.5 rounded-[6px] bg-[var(--surface)] text-[var(--text)] shrink-0">
                {k}
              </kbd>
            </div>
          ))}
        </div>
      </Modal>

      {/* Class Management Modal */}
      <Modal open={classesModalOpen} onClose={() => setClassesModalOpen(false)} title="标签类别管理">
        {dataset && (
          <div className="space-y-6">
            {classError && (
              <div className="px-3 py-2 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
                {classError}
              </div>
            )}

            <form
              className="flex items-center gap-3"
              onSubmit={async (e) => {
                e.preventDefault();
                const name = newClassInput.trim();
                if (!name) return;
                try {
                  const cid = await createOrFindClass(name);
                  if (cid !== null) {
                    setDefaultClass(cid);
                    setNewClassInput('');
                  }
                } catch (err) {
                  notify(err instanceof Error && err.message ? `添加标签失败：${err.message}` : '添加标签失败');
                }
              }}
            >
              <input
                type="text"
                className="mp-input flex-1"
                placeholder="输入新标签名称，如：礁石、浮标"
                value={newClassInput}
                onChange={(e) => setNewClassInput(e.target.value)}
              />
              <button
                type="submit"
                className="mp-btn mp-btn-primary"
                disabled={!newClassInput.trim() || updateClassesMut.isPending}
              >
                添加标签
              </button>
            </form>

            <div className="space-y-2 max-h-[320px] overflow-y-auto">
              {dataset.classes.map((c) => {
                const col = getClassColor(c.id);
                const editedVal = classEdits[c.id] ?? c.label ?? c.name;
                const changed = editedVal.trim().length > 0 && editedVal.trim() !== (c.label || c.name);
                return (
                  <div
                    key={c.id}
                    className="flex items-center gap-3 py-2 border-b border-[var(--line)]"
                  >
                    <span className="w-3 h-3 rounded-full shrink-0" style={{ background: col.tagBg }} />
                    <span className="mono text-[12px] text-[var(--ink-muted)] w-8 shrink-0">#{c.id}</span>
                    <input
                      type="text"
                      className="mp-input flex-1 h-8 text-[13px]"
                      value={editedVal}
                      onChange={(e) => setClassEdits((prev) => ({ ...prev, [c.id]: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="mp-btn h-8 px-3 text-[13px]"
                      disabled={!changed || updateClassesMut.isPending}
                      onClick={() => {
                        const nextLabel = editedVal.trim();
                        if (!nextLabel) return;
                        const next = dataset.classes.map((x) =>
                          x.id === c.id ? { ...x, label: nextLabel, name: nextLabel } : x,
                        );
                        void updateClassesMut
                          .mutateAsync({ classes: next, baseClassesVersion: dataset.classes_version })
                          .then(() => notify('已更新标签名称'))
                          .catch(() => {});
                      }}
                    >
                      保存名称
                    </button>
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger h-8 w-8 px-0 shrink-0"
                      title={dataset.classes.length <= 1 ? '至少保留一个标签' : '删除标签'}
                      aria-label={`删除标签 ${c.label || c.name}`}
                      disabled={dataset.classes.length <= 1 || updateClassesMut.isPending}
                      onClick={() => {
                        const next = dataset.classes.filter((x) => x.id !== c.id);
                        void updateClassesMut
                          .mutateAsync({ classes: next, baseClassesVersion: dataset.classes_version })
                          .then(() => {
                          if (defaultClass === c.id && next.length > 0) {
                            setDefaultClass(next[0].id);
                          }
                          notify(`已删除标签「${c.label || c.name}」`);
                        }).catch(() => {});
                      }}
                    >
                      <AppIcon name="trash" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Modal>

      {/* Version Conflict Resolution Modal (409 version_conflict) */}
      <Modal
        open={conflictModal !== null}
        onClose={() => setConflictModal(null)}
        title="检测到并发版本冲突"
      >
        {conflictModal && (
          <div className="space-y-6">
            <div className="p-4 rounded-[8px] bg-[var(--warn-soft)] text-[var(--warn)] text-[13.5px] space-y-1">
              <div className="font-medium">
                服务器已有更新版本 v{conflictModal.serverVersion}（由 @{conflictModal.serverItem.annotation_author || '协作者'} 保存）
              </div>
              <div>
                你当前的编辑基于旧版本 v{conflictModal.baseVersion}。你的本地草稿完整保留，请选择处理方式：
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 text-[13px]">
              <div className="p-3 rounded-[8px] bg-[var(--surface)]">
                <div className="text-[var(--text-2)] mb-1">服务端最新版 (v{conflictModal.serverVersion})</div>
                <div className="font-medium text-[var(--text)]">
                  {isSeg
                    ? `${conflictModal.serverItem.polygons.length} 个多边形`
                    : `${conflictModal.serverItem.boxes.length} 个目标框`}
                </div>
              </div>
              <div className="p-3 rounded-[8px] bg-[var(--accent-soft)]">
                <div className="text-[var(--accent-text)] mb-1">你的本地改动</div>
                <div className="font-medium text-[var(--text)]">
                  {isSeg ? `${draft.polygons.length} 个多边形` : `${draft.boxes.length} 个目标框`}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-3">
              <button
                type="button"
                className="mp-btn"
                onClick={() => {
                  const srv = conflictModal.serverItem;
                  setDraft({
                    boxes: srv.boxes.map((b) => ({ ...b })),
                    polygons: srv.polygons.map((p) => ({ ...p, points: p.points.map(([x, y]) => [x, y]) })),
                  });
                  loadedVersionRef.current = conflictModal.serverVersion;
                  setUndoStack([]);
                  setRedoStack([]);
                  editSeqRef.current = 0;
                  savedSeqRef.current = 0;
                  ackedSeqRef.current = 0;
                  setIsDirty(false);
                  setConflictModal(null);
                  qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
                  notify(`已切换为服务端最新版本 v${conflictModal.serverVersion}`);
                }}
              >
                采用最新版本
              </button>

              <button
                type="button"
                className="mp-btn mp-btn-primary"
                disabled={submitMut.isPending}
                onClick={async () => {
                  const srv = conflictModal.serverItem;
                  const mergedBoxes = isSeg ? [] : mergeBoxes(srv.boxes, draft.boxes);
                  const mergedPolys = isSeg ? mergePolygons(srv.polygons, draft.polygons) : [];
                  if (conflictModal.intent === 'approve') {
                    // Never auto-approve a machine merge: load the union into the canvas so a
                    // human can inspect it and confirm with the normal "通过" action.
                    const mergedDraft = { boxes: mergedBoxes, polygons: mergedPolys };
                    draftRef.current = mergedDraft;
                    setDraft(mergedDraft);
                    loadedVersionRef.current = conflictModal.serverVersion;
                    loadedItemRef.current = { id: srv.id, ver: srv.annotation_version ?? conflictModal.serverVersion };
                    setUndoStack([]);
                    setRedoStack([]);
                    editSeqRef.current = 1;
                    savedSeqRef.current = 0;
                    ackedSeqRef.current = 0;
                    setIsDirty(true);
                    setConflictModal(null);
                    qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
                    // Re-acquire our lease so the follow-up "通过" submit does not fail with
                    // item_locked because the conflict left the item owned by another session.
                    try {
                      const claimed = await api.claimItem(srv.id, clientSessionId);
                      hasLeaseRef.current = true;
                      claimedItemIdRef.current = srv.id;
                      setLockState(null);
                      if (claimed.item) patchItemInCache(claimed.item);
                      notify('已合并到画布，请检查后点击「通过」提交');
                    } catch (err) {
                      hasLeaseRef.current = false;
                      claimedItemIdRef.current = null;
                      if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
                        setLockState({
                          owner: String(err.data?.lock_owner || ''),
                          sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
                          expiresAt: Number(err.data?.lock_expires_at || 0),
                        });
                        notify('已合并到画布，但编辑锁当前被占用，请先取得锁再点击「通过」');
                      } else {
                        notify('已合并到画布，请检查后点击「通过」提交');
                      }
                    }
                    return;
                  }
                  try {
                    await submitMut.mutateAsync({
                      itemId: srv.id,
                      boxes: mergedBoxes,
                      polygons: mergedPolys,
                      asDraft: conflictModal.intent === 'draft',
                      autoApprove: false,
                      keepLock: conflictModal.intent === 'draft',
                      baseVersion: conflictModal.serverVersion,
                      seq: editSeqRef.current,
                    });
                    const mergedDraft = { boxes: mergedBoxes, polygons: mergedPolys };
                    draftRef.current = mergedDraft;
                    setDraft(mergedDraft);
                    setConflictModal(null);
                    notify('已智能合并并保存为新版本');
                  } catch (err) {
                    if (!handleSubmitError(err, conflictModal.intent)) notify('合并保存失败');
                  }
                }}
              >
                {conflictModal.intent === 'approve' ? '合并到画布检查' : '智能合并保存'}
              </button>

              <button
                type="button"
                className="mp-btn mp-btn-danger"
                disabled={submitMut.isPending}
                onClick={async () => {
                  try {
                    await submitMut.mutateAsync({
                      itemId: conflictModal.serverItem.id,
                      asDraft: conflictModal.intent === 'draft',
                      autoApprove: false,
                      keepLock: conflictModal.intent === 'draft',
                      forceOverwrite: true,
                      seq: editSeqRef.current,
                    });
                    setConflictModal(null);
                    notify('已覆盖保存（对方版本仍保留在历史记录）');
                  } catch (err) {
                    if (!handleSubmitError(err, conflictModal.intent)) notify('覆盖保存失败');
                  }
                }}
              >
                以我的版本覆盖
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Unsaved Changes Confirm Modal (when Auto Save is OFF) */}
      <Modal open={pendingSwitchId !== null} onClose={() => setPendingSwitchId(null)} title="有未保存的标注修改">
        <div className="space-y-6">
          <p className="text-[14px] text-[var(--ink-muted)] m-0">
            当前图片「{activeItem?.name}」有未保存修改，切换前是否保存草稿？
          </p>
          <div className="flex justify-end gap-3">
            <button type="button" className="mp-btn" onClick={() => setPendingSwitchId(null)}>
              取消
            </button>
            <button
              type="button"
              className="mp-btn mp-btn-danger"
              onClick={() => {
                const tid = pendingSwitchId!;
                setPendingSwitchId(null);
                setIsDirty(false);
                if (activeItem) void releaseCurrentIfClean(activeItem.id);
                setSelectedId(tid);
              }}
            >
              放弃修改
            </button>
            <button
              type="button"
              className="mp-btn mp-btn-primary"
              disabled={submitMut.isPending}
              onClick={async () => {
                const tid = pendingSwitchId!;
                const ok = await saveDraftNow(false);
                if (!ok) {
                  setPendingSwitchId(null);
                  return;
                }
                setPendingSwitchId(null);
                setSelectedId(tid);
              }}
            >
              保存并切换
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
