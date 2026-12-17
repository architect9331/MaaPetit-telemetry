import { useCallback, useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../../../api/client';
import type { DatasetItem, MeResponse } from '../../../../api/types';
import { KEEPALIVE_BODY_LIMIT } from '../workbenchUtils';
import type { SaveDraftDetachedOptions } from '../types';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

/** Background auto-save + tab lifecycle: detached saves, flush on hide/unload, tab-return resync. */
export function useAutosave({
  state,
  refs,
  me,
  qc,
  notify,
  clearRetainedSnapshot,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  me: MeResponse;
  qc: QueryClient;
  notify: (msg: string) => void;
  clearRetainedSnapshot: (itemId?: number) => void;
}) {
  const { setLockState, setConflictModal, setIsDirty } = state;
  const {
    mountedRef,
    currentItemIdRef,
    inFlightSaveRef,
    intentionallyReleasedRef,
    unloadKeepaliveSentRef,
    loadedItemRef,
    loadedVersionRef,
    hasLeaseRef,
    claimedItemIdRef,
    editSeqRef,
    savedSeqRef,
    ackedSeqRef,
    pendingNoticeRef,
    latestSaveRef,
    patchItemInCacheRef,
  } = refs;

  const handleSubmitError = useCallback(
    (err: unknown, intent: 'draft' | 'review' | 'approve'): boolean => {
      if (err instanceof ApiError && err.status === 409) {
        const refreshAfterStatusConflict = (item: DatasetItem) => {
          setConflictModal(null);
          patchItemInCacheRef.current(item);
          qc.invalidateQueries({ queryKey: ['dataset-items', item.dataset_id || latestSaveRef.current.datasetId] });
          notify('样本状态已变更，已刷新最新数据，请确认后再操作');
        };
        if (err.data?.error === 'status_conflict' && err.data?.item) {
          // Another session reviewed the item: never open the merge/overwrite modal here, since
          // overwriting would silently revert an already-approved item by writing a new version.
          refreshAfterStatusConflict(err.data.item as DatasetItem);
          return true;
        }
        if (err.data?.error === 'version_conflict' && err.data?.item) {
          const serverVersion = Number(err.data.server_version ?? err.data.item.annotation_version ?? 0);
          if (serverVersion === loadedVersionRef.current) {
            // Same version reported as conflicting (stale/legacy backend): a merge modal would be
            // self-contradictory, so refresh and ask the user to confirm instead.
            refreshAfterStatusConflict(err.data.item as DatasetItem);
            return true;
          }
          setConflictModal({
            baseVersion: loadedVersionRef.current,
            serverVersion,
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
    [
      claimedItemIdRef,
      hasLeaseRef,
      latestSaveRef,
      loadedVersionRef,
      notify,
      patchItemInCacheRef,
      qc,
      setConflictModal,
      setLockState,
    ],
  );

  const releaseKeepalive = useCallback(
    (itemId: number, sid: string) => {
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      fetch(`/api/datasets/items/${itemId}/release`, {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ client_session_id: sid }),
      }).catch(() => {});
    },
    [claimedItemIdRef, hasLeaseRef],
  );

  const buildDraftBody = useCallback(
    (keepLock: boolean) => {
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
    },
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
    (opts: SaveDraftDetachedOptions): boolean => {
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
        claimedItemIdRef.current = itemId;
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
            // Only a genuine unload is silent: the document is going away, so no notice can ever
            // reach the user. A tab-hide background save (visibilitychange) must still surface
            // failures — queued in pendingNoticeRef while hidden, or shown immediately on return.
            const silentOnError = Boolean(opts.silentOnError || opts.unloading);
            if (silentOnError) return;
            const msg =
              res.status === 409
                ? '后台保存出现版本冲突，请确认后再继续编辑'
                : '后台自动保存失败，请手动保存 (Ctrl/Cmd+S)';
            let handled = false;
            if (res.status === 409) {
              const data = await res.json().catch(() => null);
              if (data) {
                handled = handleSubmitError(
                  new ApiError(String(data.error || data.detail || 'HTTP 409'), 409, data),
                  'draft',
                );
              }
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
          ackedSeqRef.current = Math.max(ackedSeqRef.current, seq);
          const data = await res.json().catch(() => null);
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
          qc.invalidateQueries({ queryKey: ['dataset-items', s.datasetId] });
        })
        .catch(() => {
          if (savedSeqRef.current === seq) savedSeqRef.current = seq - 1;
          if (opts.silentOnError || opts.unloading) return;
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
      buildDraftBody,
      claimedItemIdRef,
      clearRetainedSnapshot,
      editSeqRef,
      handleSubmitError,
      hasLeaseRef,
      inFlightSaveRef,
      loadedItemRef,
      loadedVersionRef,
      latestSaveRef,
      notify,
      pendingNoticeRef,
      qc,
      savedSeqRef,
      setIsDirty,
    ],
  );

  // Tab hidden: background-save and keep the lease + version in sync. Prefer keepalive so a later
  // unload cannot kill the request; failures still surface (queued until the tab is visible again).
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
  }, [latestSaveRef, releaseKeepalive, saveDraftDetached]);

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
      if (s.itemId && !s.lockedByOther && s.hasLease) {
        markSent();
        releaseKeepalive(s.itemId, s.clientSessionId);
      }
    },
    [latestSaveRef, releaseKeepalive, saveDraftDetached, unloadKeepaliveSentRef],
  );

  // Route leave: the page lives on, so a regular fetch is both unlimited and reliable — the
  // draft must not be silently dropped just because a polygon set is bigger than 64KiB.
  const flushOnLeave = useCallback(() => {
    if (saveDraftDetached({ keepalive: false, keepLock: false })) return;
    const s = latestSaveRef.current;
    if (s.itemId && !s.lockedByOther && s.hasLease) {
      releaseKeepalive(s.itemId, s.clientSessionId);
    }
  }, [latestSaveRef, releaseKeepalive, saveDraftDetached]);

  /**
   * Coming back to a visible tab: re-read the item so the version + lease state match the server
   * after whatever happened while it was in the background.
   */
  const resyncActiveItem = useCallback(async () => {
    const s = latestSaveRef.current;
    const itemId = s.itemId;
    if (!itemId) return;
    const sid = s.clientSessionId;
    await qc.invalidateQueries({ queryKey: ['dataset-items', s.datasetId] });
    if (!mountedRef.current || currentItemIdRef.current !== itemId) return;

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
    // (submit/reject/rollback), or currently owned by someone else. Only renew/confirm the lease
    // when we still hold it or the item is still editable.
    const mayClaim =
      !lockedByOtherNow &&
      status !== 'in_review' &&
      status !== 'approved' &&
      !intentionallyReleasedRef.current.has(itemId);
    if (!mayClaim) return;

    const res = await api.claimItem(itemId, sid).catch((err) => {
      if (!mountedRef.current || currentItemIdRef.current !== itemId) return null;
      if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
        setLockState({
          owner: String(err.data?.lock_owner || ''),
          sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
          expiresAt: Number(err.data?.lock_expires_at || 0),
        });
        return null;
      }
      // 404/500/network (or unexpected 409): clear stale lease state instead of silently
      // swallowing the failure, and tell the user so they can retry.
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      notify(
        err instanceof ApiError && err.message ? `恢复编辑锁失败：${err.message}` : '恢复编辑锁失败，请检查网络后重试',
      );
      return null;
    });
    if (!res) return;
    // The component can unmount or the user can switch images while the claim is in flight.
    // Drop the stale result; release the just-granted lease instead of stranding it for 180s.
    if (!mountedRef.current || currentItemIdRef.current !== itemId) {
      void api.releaseItem(itemId, sid).catch(() => {});
      return;
    }
    if (
      intentionallyReleasedRef.current.has(itemId) ||
      res.item?.status === 'in_review' ||
      res.item?.status === 'approved' ||
      latestSaveRef.current.status === 'in_review' ||
      latestSaveRef.current.status === 'approved'
    ) {
      void api.releaseItem(itemId, sid).catch(() => {});
      return;
    }
    hasLeaseRef.current = true;
    claimedItemIdRef.current = itemId;
    setLockState(null);
    if (res.item) {
      patchItemInCacheRef.current(res.item);
    }
  }, [
    claimedItemIdRef,
    currentItemIdRef,
    hasLeaseRef,
    intentionallyReleasedRef,
    latestSaveRef,
    me.login,
    mountedRef,
    notify,
    patchItemInCacheRef,
    qc,
    setLockState,
  ]);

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
  }, [
    buildDraftBody,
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
