import { useCallback, useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../../../api/client';
import type { DatasetItem, MeResponse } from '../../../../api/types';
import { isItemLocked, isNotFound, lockConflictData } from '../../../../api/errors';
import type { WorkbenchState } from '../session';
import type { WorkbenchLease } from '../session';
import type { SaveDraftDetachedOptions } from '../types';
import { classifySubmitError, getErrorScope } from './conflict';
import type { DraftRuntime } from './runtime';
import { isDraftItemActive } from './runtime';
import {
  annotationErrorNotice,
  brushMaskSaveError,
  buildDraftBody as buildDraftBodyFor,
  KEEPALIVE_BODY_LIMIT,
} from './saveDraft';

/** Background auto-save + tab lifecycle: detached saves, flush on hide/unload, tab-return resync. */
export function useAutosave({
  state,
  runtime,
  session,
  me,
  qc,
  notify,
}: {
  state: Pick<WorkbenchState, 'setConflictModal' | 'setIsDirty'>;
  runtime: DraftRuntime;
  session: WorkbenchLease;
  me: MeResponse;
  qc: QueryClient;
  notify: (msg: string) => void;
}) {
  const { setConflictModal, setIsDirty } = state;
  const {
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
  } = runtime;
  const {
    clearRetainedSnapshot,
    releaseKeepalive,
    patchItem,
    clearLease,
    markLeaseInvalid,
    markLeaseHeld,
    markLockedByOther,
    leaseInvalid,
    isMounted,
    isActiveItem,
    isCurrentItem,
    isLeaseHeldFor,
    isIntentionallyReleased,
    adoptLease,
  } = session;

  // A new item activation gets a fresh epoch so an in-flight response from the same item id
  // (switch away and back) cannot be mistaken for the current activation. Also drop per-item
  // in-flight markers/notices when the active item changes.
  const liveSnapshot = latestSaveRef.current;
  const liveItemId = liveSnapshot.itemId;
  const liveDatasetId = liveSnapshot.datasetId;
  const liveClientSessionId = liveSnapshot.clientSessionId;
  const itemKey = `${liveDatasetId}\u0000${liveItemId ?? ''}`;
  const epochRef = activationEpochRef;
  const lastItemKeyRef = useRef(itemKey);
  if (lastItemKeyRef.current !== itemKey) {
    lastItemKeyRef.current = itemKey;
    inFlightSaveRef.current = null;
    pendingNoticeRef.current = null;
  }

  const isCurrentDraftItem = useCallback(
    (
      itemId: number,
      ctx?: { datasetId?: string; clientSessionId?: string; epoch?: number },
    ): boolean => {
      if (ctx?.epoch !== undefined && ctx.epoch !== epochRef.current) return false;
      return isDraftItemActive(
        { latestSaveRef, loadedItemRef, activationEpochRef },
        { isActiveItem, isCurrentItem },
        itemId,
        ctx,
      );
    },
    [latestSaveRef, loadedItemRef, activationEpochRef, isActiveItem, isCurrentItem],
  );

  const handleSubmitError = useCallback(
    (err: unknown, intent: 'draft' | 'review' | 'approve', expectedItemId?: number): boolean => {
      const classified = classifySubmitError(err);
      const scope = getErrorScope(err);
      const conflictItemId =
        classified.kind === 'status_conflict' || classified.kind === 'version_conflict'
          ? classified.item.id
          : undefined;
      const dataItemId =
        err && typeof err === 'object' && 'data' in err
          ? Number((err as { data?: { item?: { id?: unknown } } }).data?.item?.id)
          : NaN;
      const requiredItemId =
        expectedItemId ??
        scope?.itemId ??
        conflictItemId ??
        (Number.isFinite(dataItemId) && dataItemId > 0 ? dataItemId : undefined);
      if (requiredItemId !== undefined) {
        const ctx = scope && scope.itemId === requiredItemId ? scope : undefined;
        if (!isCurrentDraftItem(requiredItemId, ctx)) {
          // Stale error from a previous item: ignore without touching the new item's modal/lease.
          return true;
        }
      }
      const readable = annotationErrorNotice(err);
      if (readable) {
        notify(readable);
        return true;
      }
      const refreshAfterStatusConflict = (item: DatasetItem) => {
        setConflictModal(null);
        patchItem(item);
        qc.invalidateQueries({
          queryKey: ['dataset-items', item.dataset_id || latestSaveRef.current.datasetId],
        });
        notify('样本状态已变更，已刷新最新数据，请确认后再操作');
      };
      if (classified.kind === 'status_conflict') {
        // Another session reviewed the item: never open the merge/overwrite modal here, since
        // overwriting would silently revert an already-approved item by writing a new version.
        refreshAfterStatusConflict(classified.item);
        return true;
      }
      if (classified.kind === 'version_conflict') {
        if (classified.serverVersion === loadedVersionRef.current) {
          // Same version reported as conflicting (stale/legacy backend): a merge modal would be
          // self-contradictory, so refresh and ask the user to confirm instead.
          refreshAfterStatusConflict(classified.item);
          return true;
        }
        setConflictModal({
          baseVersion: loadedVersionRef.current,
          serverVersion: classified.serverVersion,
          serverItem: classified.item,
          intent,
          activationEpoch: epochRef.current,
        });
        return true;
      }
      if (classified.kind === 'item_locked') {
        if (requiredItemId !== undefined) clearLease(requiredItemId);
        else clearLease();
        markLockedByOther(classified.lock, requiredItemId);
        notify(
          classified.lock.sameUserOtherTab
            ? '你已在另一标签页编辑此图'
            : `正由 @${classified.lock.owner} 编辑中`,
        );
        return true;
      }
      return false;
    },
    [
      clearLease,
      epochRef,
      isCurrentDraftItem,
      latestSaveRef,
      loadedVersionRef,
      markLockedByOther,
      notify,
      patchItem,
      qc,
      setConflictModal,
    ],
  );

  const buildDraftBody = useCallback(
    (keepLock: boolean) => buildDraftBodyFor(latestSaveRef.current, keepLock),
    [latestSaveRef],
  );

  /**
   * Detached save used outside the normal mutation flow.
   *  - `keepalive: false` (route leave): a regular fetch — no body limit, and the response is
   *    still usable, so the loaded version advances and the lease stays in place.
   *  - `keepalive: true` (tab hidden / pagehide / beforeunload): the request must outlive the
   *    document, but browsers cap keepalive bodies at 64KiB and drop oversized ones silently, so
   *    anything over the limit is refused or falls back to a regular fetch.
   *  - `onlyIfUnacked`: ignore the optimistic saved-seq and save whenever the server has not yet
   *    confirmed the current edit sequence — used on unload to cover a plain fetch that the browser
   *    may kill half-way.
   *  - `unloading` / `silentOnError`: only genuine unloads suppress failure notices; a tab-hide
   *    background save still queues/shows failures and routes 409s through the conflict flow.
   */
  const saveDraftDetached = useCallback(
    (opts: SaveDraftDetachedOptions, expectedItemId?: number): boolean => {
      // A live brush stroke lives only in the offscreen bitmap cache; the draft snapshot still
      // holds the pre-stroke RLE. Pause/coalesce background saves until pointerup commits it.
      if (strokeActiveRef.current) return false;
      const s = latestSaveRef.current;
      const saveBlocked = s.saveBlocked ?? s.lockedByOther;
      if (!s.itemId || saveBlocked || !s.autoSave) return false;
      if (expectedItemId !== undefined && s.itemId !== expectedItemId) return false;
      // The render snapshot can briefly carry the new item id before useDraftSync has loaded its
      // draft/version; never POST the previous item's draft+base_version to the new item.
      const loaded = loadedItemRef.current;
      if (loaded && loaded.id !== s.itemId) return false;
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

      // Preflight backend brush-mask aggregate limits before building/sending the request. An
      // over-limit draft must not be POSTed; surface the readable reason instead of a generic
      // background-save failure.
      if (s.taskType === 'seg') {
        const validationError = brushMaskSaveError(s.brush_masks, { polygons: s.polygons });
        if (validationError) {
          if (!opts.silentOnError && !opts.unloading && isMounted()) {
            if (document.visibilityState === 'visible') {
              notify(validationError);
            } else {
              pendingNoticeRef.current = validationError;
            }
          }
          return false;
        }
      }

      const itemId = s.itemId;
      const datasetId = s.datasetId;
      const clientSessionId = s.clientSessionId;
      const ctx = { datasetId, clientSessionId, epoch: epochRef.current };
      // While awaiting revalidation the server must not silently (re)grant the lock behind the
      // lease controller's back; a plain keep_lock=false draft write preserves the read-only state.
      const body = buildDraftBodyFor(s, opts.keepLock && !s.needsRevalidation);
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
      if (!s.needsRevalidation) {
        if (opts.keepLock && s.leaseHeld !== false) {
          markLeaseHeld(itemId);
        } else if (!opts.keepLock) {
          clearLease(itemId);
        }
      }

      void fetch(`/api/datasets/items/${itemId}/annotations`, {
        method: 'POST',
        credentials: 'include',
        keepalive: useKeepalive,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'fetch',
        },
        body,
      })
        .then(async (res) => {
          if (!res.ok) {
            const stillCurrent = isCurrentDraftItem(itemId, ctx);
            if (stillCurrent && savedSeqRef.current === seq) savedSeqRef.current = seq - 1;
            // Late error from a previous item/activation: never surface it on the new item.
            if (!stillCurrent) return;
            // Only a genuine unload is silent: the document is going away, so no notice can ever
            // reach the user. A tab-hide background save (visibilitychange) must still surface
            // failures — queued in pendingNoticeRef while hidden, or shown immediately on return.
            const silentOnError = Boolean(opts.silentOnError || opts.unloading);
            if (silentOnError) return;
            if (!isMounted()) return;
            let statusData: { error?: string; detail?: string } | null = null;
            if (res.status === 409 || res.status === 400 || res.status === 422) {
              statusData = await res.json().catch(() => null);
              // The user may have switched items while the error body was being parsed.
              if (!isCurrentDraftItem(itemId, ctx) || !isMounted()) return;
            }
            const msg =
              res.status === 409
                ? '后台保存出现版本冲突，请确认后再继续编辑'
                : (statusData
                    ? annotationErrorNotice({ status: res.status, data: statusData })
                    : null) ?? '后台自动保存失败，请手动保存 (Ctrl/Cmd+S)';
            let handled = false;
            if (res.status === 409 && statusData) {
              handled = handleSubmitError(
                new ApiError(
                  String(statusData.error || statusData.detail || 'HTTP 409'),
                  409,
                  statusData,
                ),
                'draft',
                itemId,
              );
            }
            if (handled) {
              // 409 item_locked already flipped lockState; when hidden, keep a visible notice queued
              // for when the user returns (a toast fired now would expire unseen).
              if (document.visibilityState !== 'visible') pendingNoticeRef.current = msg;
              return;
            }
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
          const data = await res.json().catch(() => null);
          if (!isCurrentDraftItem(itemId, ctx)) return;
          ackedSeqRef.current = Math.max(ackedSeqRef.current, seq);
          const serverVersion = Number(data?.version ?? data?.item?.annotation_version ?? 0);
          if (serverVersion > 0 && loadedItemRef.current?.id === itemId) {
            loadedVersionRef.current = Math.max(loadedVersionRef.current, serverVersion);
            loadedItemRef.current = { id: itemId, ver: serverVersion };
          }
          if (editSeqRef.current <= savedSeqRef.current) setIsDirty(false);
          // Saves clear any retained off-page snapshot, matching the mutation save path.
          clearRetainedSnapshot(itemId);
          // Even a keepalive save can complete normally if the user cancelled the unload; advance
          // the known version above so the next save does not hit a phantom 409.
          if (useKeepalive) return;
          qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
        })
        .catch(() => {
          const stillCurrent = isCurrentDraftItem(itemId, ctx);
          if (stillCurrent && savedSeqRef.current === seq) savedSeqRef.current = seq - 1;
          if (!stillCurrent) return;
          if (opts.silentOnError || opts.unloading) return;
          if (!isMounted()) return;
          const msg = '后台自动保存失败，请手动保存 (Ctrl/Cmd+S)';
          if (document.visibilityState === 'visible') {
            notify(msg);
          } else {
            pendingNoticeRef.current = msg;
          }
        })
        .finally(() => {
          if (inFlightSaveRef.current === flight) inFlightSaveRef.current = null;
        });
      return true;
    },
    [
      ackedSeqRef,
      clearLease,
      clearRetainedSnapshot,
      editSeqRef,
      handleSubmitError,
      inFlightSaveRef,
      isCurrentDraftItem,
      isMounted,
      latestSaveRef,
      loadedItemRef,
      loadedVersionRef,
      markLeaseHeld,
      notify,
      pendingNoticeRef,
      qc,
      savedSeqRef,
      setIsDirty,
      strokeActiveRef,
    ],
  );

  // Tab hidden: background-save and keep the lease + version in sync. Prefer keepalive so a later
  // unload cannot kill the request; failures still surface (queued until the tab is visible again).
  const snapshotMatchesLoaded = useCallback(
    (s: { itemId: number | null }) => {
      if (!s.itemId) return false;
      const loaded = loadedItemRef.current;
      return !loaded || loaded.id === s.itemId;
    },
    [loadedItemRef],
  );

  const flushOnHide = useCallback(() => {
    if (strokeActiveRef.current) return;
    // Prefer a keepalive request so a subsequent unload cannot kill it mid-flight; saveDraftDetached
    // falls back to a regular fetch when the body exceeds the 64KiB keepalive limit.
    if (saveDraftDetached({ keepalive: true, keepLock: true, fallbackOnTooLarge: true })) return;
    const s = latestSaveRef.current;
    // Nothing dirty to push — release the lease so other tabs can pick the item up. A dirty draft
    // that could not be flushed (auto-save off, or the detached save is still in flight) keeps the
    // lease: releasing it here would hand the item to another tab while our edits are unsaved.
    if (
      s.itemId &&
      snapshotMatchesLoaded(s) &&
      !s.lockedByOther &&
      isLeaseHeldFor(s.itemId) &&
      !s.isDirty
    ) {
      releaseKeepalive(s.itemId, s.clientSessionId);
    }
  }, [
    releaseKeepalive,
    saveDraftDetached,
    latestSaveRef,
    snapshotMatchesLoaded,
    isLeaseHeldFor,
    strokeActiveRef,
  ]);

  // Page unload / component teardown: fire-and-forget, must survive the document.
  const flushKeepalive = useCallback(
    (opts: { onlyIfUnacked?: boolean } = {}) => {
      if (strokeActiveRef.current) return;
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
      if (
        saveDraftDetached({
          keepalive: true,
          keepLock: false,
          onlyIfUnacked: opts.onlyIfUnacked,
          unloading: true,
          silentOnError: true,
        })
      ) {
        markSent();
        return;
      }
      const s = latestSaveRef.current;
      // Never release the lease while a dirty draft could not be flushed; another tab could take
      // the item and overwrite those unsaved edits.
      if (
        s.itemId &&
        snapshotMatchesLoaded(s) &&
        !s.lockedByOther &&
        !s.isDirty &&
        isLeaseHeldFor(s.itemId)
      ) {
        markSent();
        releaseKeepalive(s.itemId, s.clientSessionId);
      }
    },
    [
      latestSaveRef,
      releaseKeepalive,
      saveDraftDetached,
      snapshotMatchesLoaded,
      unloadKeepaliveSentRef,
      isLeaseHeldFor,
      strokeActiveRef,
    ],
  );

  // Route leave / unmount: flush only the captured item. A regular fetch is both unlimited and
  // reliable — the draft must not be silently dropped just because a polygon set is bigger than
  // 64KiB. The captured item/dataset/epoch guard guarantees a stale cleanup never saves or releases
  // a newly activated item.
  const flushOnLeaveFor = useCallback(
    (expectedItemId: number, expectedDatasetId: string) => {
      if (strokeActiveRef.current) return;
      const snap = latestSaveRef.current;
      if (snap.itemId !== expectedItemId || snap.datasetId !== expectedDatasetId) return;
      if (saveDraftDetached({ keepalive: false, keepLock: false }, expectedItemId)) return;
      const s = latestSaveRef.current;
      if (
        s.itemId === expectedItemId &&
        snapshotMatchesLoaded(s) &&
        !s.lockedByOther &&
        !s.isDirty &&
        isLeaseHeldFor(expectedItemId)
      ) {
        releaseKeepalive(expectedItemId, s.clientSessionId);
      }
    },
    [latestSaveRef, loadedItemRef, releaseKeepalive, saveDraftDetached, snapshotMatchesLoaded, isLeaseHeldFor, strokeActiveRef],
  );

  const flushOnLeave = useCallback(() => {
    const s = latestSaveRef.current;
    if (!s.itemId) return;
    flushOnLeaveFor(s.itemId, s.datasetId);
  }, [flushOnLeaveFor, latestSaveRef]);

  /**
   * Coming back to a visible tab: re-read the item so the version + lease state match the server
   * after whatever happened while it was in the background.
   */
  const resyncActiveItem = useCallback(async () => {
    const s = latestSaveRef.current;
    const itemId = s.itemId;
    if (!itemId) return;
    const sid = s.clientSessionId;
    const ctx = { datasetId: s.datasetId, clientSessionId: sid, epoch: epochRef.current };
    await qc.invalidateQueries({ queryKey: ['dataset-items', s.datasetId] });
    if (!isMounted() || !isCurrentDraftItem(itemId, ctx)) return;

    // Re-read the freshest cached item: after invalidateQueries the refetched payload is already
    // in the cache, even if `latestSaveRef` has not re-rendered yet.
    let cachedItem: DatasetItem | undefined;
    for (const [, data] of qc.getQueriesData<{
      items?: DatasetItem[];
    }>({ queryKey: ['dataset-items', s.datasetId], type: 'active' })) {
      const found = data?.items?.find((it) => it.id === itemId);
      if (found) {
        cachedItem = found;
        break;
      }
    }
    const status = cachedItem?.status ?? latestSaveRef.current.status;
    const lockOwner = cachedItem?.lock_owner || '';
    const lockSid = cachedItem?.lock_session_id || '';
    const lockedByOtherNow =
      latestSaveRef.current.lockedByOther ||
      Boolean(lockOwner && (lockOwner !== me.login || (lockSid && lockSid !== sid)));

    // Never re-lock an item that is awaiting review, already approved, deliberately released
    // (submit/reject/rollback), currently owned by someone else, or already being revalidated by
    // the lease controller (two concurrent claimItem POSTs would race each other).
    const mayClaim =
      !lockedByOtherNow &&
      !leaseInvalid &&
      !latestSaveRef.current.needsRevalidation &&
      status !== 'in_review' &&
      status !== 'approved' &&
      !isIntentionallyReleased(itemId);
    if (!mayClaim) return;

    const res = await api.claimItem({ itemId, clientSessionId: sid }).catch((err) => {
      if (!isMounted() || !isCurrentDraftItem(itemId, ctx)) return null;
      if (isItemLocked(err)) {
        clearLease(itemId);
        const lock = lockConflictData(err);
        if (lock) markLockedByOther(lock, itemId);
        return null;
      }
      if (isNotFound(err)) {
        markLeaseInvalid(itemId);
        notify('恢复编辑锁失败：样本不存在或已被删除');
        return null;
      }
      // 500/network (or unexpected 409): clear stale lease state instead of silently
      // swallowing the failure, and tell the user so they can retry.
      clearLease(itemId);
      notify(
        err instanceof ApiError && err.message
          ? `恢复编辑锁失败：${err.message}`
          : '恢复编辑锁失败，请检查网络后重试',
      );
      return null;
    });
    if (!res) return;
    // The component can unmount or the user can switch images while the claim is in flight.
    // Drop the stale result; release the just-granted lease instead of stranding it for 180s.
    if (!isMounted() || !isCurrentDraftItem(itemId, ctx)) {
      // If we switched away and back to the same item, a newer claim may already own the lease;
      // do not release that lease out from under the current activation.
      if (!isMounted() || !isLeaseHeldFor(itemId)) {
        void api.releaseItem({ itemId, clientSessionId: sid }).catch(() => {});
      }
      return;
    }
    if (
      isIntentionallyReleased(itemId) ||
      res.item?.status === 'in_review' ||
      res.item?.status === 'approved' ||
      latestSaveRef.current.status === 'in_review' ||
      latestSaveRef.current.status === 'approved'
    ) {
      void api.releaseItem({ itemId, clientSessionId: sid }).catch(() => {});
      return;
    }
    adoptLease(itemId, res.item);
  }, [
    adoptLease,
    clearLease,
    isCurrentDraftItem,
    isIntentionallyReleased,
    isLeaseHeldFor,
    isMounted,
    latestSaveRef,
    leaseInvalid,
    markLeaseInvalid,
    markLockedByOther,
    me.login,
    notify,
    qc,
  ]);

  // Keep async cleanup stable without re-running (and re-flushing) whenever a callback identity
  // changes; the effect is scoped strictly to the captured item key below.
  const leaveScopeActionsRef = useRef({
    flushOnLeaveFor,
    isLeaseHeldFor,
    releaseKeepalive,
    latestSaveRef,
    epochRef,
  });
  leaveScopeActionsRef.current = {
    flushOnLeaveFor,
    isLeaseHeldFor,
    releaseKeepalive,
    latestSaveRef,
    epochRef,
  };

  // Route leave / component unmount: the page is still alive, so use a normal fetch. Capture the
  // item active at setup time; a cleanup triggered by an item switch may only touch that captured
  // item (never the newly activated item's draft or lease).
  useEffect(() => {
    const capturedItemId = liveItemId;
    const capturedDatasetId = liveDatasetId;
    const capturedSid = liveClientSessionId;
    const capturedEpoch = epochRef.current;
    const capturedLocked = latestSaveRef.current.lockedByOther;
    if (capturedItemId === null) return;
    return () => {
      const actions = leaveScopeActionsRef.current;
      const live = actions.latestSaveRef.current;
      const sameItem =
        live.itemId === capturedItemId &&
        live.datasetId === capturedDatasetId &&
        actions.epochRef.current === capturedEpoch;
      if (sameItem) {
        actions.flushOnLeaveFor(capturedItemId, capturedDatasetId);
      } else if (!capturedLocked && actions.isLeaseHeldFor(capturedItemId)) {
        actions.releaseKeepalive(capturedItemId, capturedSid);
      }
    };
  }, [itemKey]);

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
      // A keepalive body above the browser cap (or a read-only status that blocks draft writes)
      // would be dropped silently — warn instead.
      const saveBlocked = s.saveBlocked ?? s.lockedByOther;
      const unsaveable =
        s.autoSave &&
        s.isDirty &&
        (saveBlocked || buildDraftBodyFor(s, false).length > KEEPALIVE_BODY_LIMIT);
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
  }, [
    flushKeepalive,
    flushOnHide,
    latestSaveRef,
    notify,
    pendingNoticeRef,
    resyncActiveItem,
    unloadKeepaliveSentRef,
  ]);

  return {
    handleSubmitError,
    releaseKeepalive,
    buildDraftBody,
    saveDraftDetached,
    flushOnHide,
    flushKeepalive,
    flushOnLeave,
    resyncActiveItem,
  };
}

export type Autosave = ReturnType<typeof useAutosave>;
