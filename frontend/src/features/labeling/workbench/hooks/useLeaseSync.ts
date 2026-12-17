import { useCallback, useEffect, useRef } from 'react';
import { ApiError, api } from '../../../../api/client';
import type { DatasetItem, MeResponse } from '../../../../api/types';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

/** Lease lifecycle: auto-claim on item select, poll lock sync, and 60s heartbeat renewal. */
export function useLeaseSync({
  state,
  refs,
  activeItem,
  isRetained,
  me,
  clientSessionId,
  notify,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  activeItem: DatasetItem | undefined;
  isRetained: boolean;
  me: MeResponse;
  clientSessionId: string;
  notify: (msg: string) => void;
}) {
  const { setLockState, setRetainedLeaseVerifiedId } = state;
  const {
    mountedRef,
    currentItemIdRef,
    clientSessionIdRef,
    intentionallyReleasedRef,
    loadedVersionRef,
    hasLeaseRef,
    claimedItemIdRef,
    reclaimInFlightRef,
    latestSaveRef,
    patchItemInCacheRef,
  } = refs;

  const activeItemId = activeItem?.id ?? null;
  const activeLockOwner = activeItem?.lock_owner || '';
  const activeLockSid = activeItem?.lock_session_id || '';
  const activeLockExp = activeItem?.lock_expires_at || 0;
  const activeStatus = activeItem?.status || '';
  const activeStatusBlocked = activeStatus === 'in_review' || activeStatus === 'approved';

  // Latest render values for cancelled-claim adoption checks.
  const currentLeaseViewRef = useRef({ activeItemId, isRetained, status: activeStatus, blocked: activeStatusBlocked });
  currentLeaseViewRef.current = { activeItemId, isRetained, status: activeStatus, blocked: activeStatusBlocked };
  // Item id the claim effect last evaluated; distinguishes "this item's status changed" from
  // "user selected this item again".
  const lastClaimItemIdRef = useRef<number | null>(null);

  // Throttle error toasts so 6s polling / 60s heartbeat failures cannot spam notices.
  const lastLeaseErrorNoticeAtRef = useRef(0);
  const notifyLeaseError = useCallback(
    (err: unknown) => {
      const now = Date.now();
      if (now - lastLeaseErrorNoticeAtRef.current < 10_000) return;
      lastLeaseErrorNoticeAtRef.current = now;
      const notFound = err instanceof ApiError && err.status === 404;
      notify(notFound ? '样本不存在或已被删除，租约校验失败' : '租约校验失败，请检查网络或稍后重试');
    },
    [notify],
  );

  // Auto-claim lease on selecting an image & detect external locks
  useEffect(() => {
    if (!activeItemId) {
      lastClaimItemIdRef.current = null;
      setRetainedLeaseVerifiedId((prev) => (prev === null ? prev : null));
      return;
    }
    const itemId = activeItemId;
    const selectionChanged = lastClaimItemIdRef.current !== itemId;
    lastClaimItemIdRef.current = itemId;
    const wasReleased = intentionallyReleasedRef.current.has(itemId);

    // A retained off-page snapshot's lock fields are stale, so an existing local lease belief is
    // not proof we still hold it: verify with the server before trusting the item as editable.
    if (hasLeaseRef.current && claimedItemIdRef.current === itemId && !isRetained) {
      setLockState(null);
      setRetainedLeaseVerifiedId((prev) => (prev === null ? prev : null));
      return;
    }

    if (isRetained) {
      // Retained snapshot deliberately handed off (submit / review / rollback) or awaiting
      // review / already approved: never delete the release marker or re-claim it.
      if (wasReleased || activeStatusBlocked) {
        if (claimedItemIdRef.current === itemId) {
          hasLeaseRef.current = false;
          claimedItemIdRef.current = null;
        }
        setRetainedLeaseVerifiedId((prev) => (prev === itemId ? null : prev));
        return;
      }
      // Re-verify from scratch; never keep the snapshot editable while a fresh claim is pending.
      setRetainedLeaseVerifiedId((prev) => (prev === itemId ? null : prev));
    } else {
      // Only the current retained snapshot can be verified; a page-backed item is not retained.
      setRetainedLeaseVerifiedId((prev) => (prev === null ? prev : null));
      // Status changed to in_review/approved on the same item we just submitted: keep the
      // release marker and stay read-only. Explicitly selecting the item again claims as before.
      if (wasReleased && activeStatusBlocked && !selectionChanged) {
        if (claimedItemIdRef.current === itemId) {
          hasLeaseRef.current = false;
          claimedItemIdRef.current = null;
        }
        return;
      }
    }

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
            const view = currentLeaseViewRef.current;
            const nowRetained = view.isRetained && view.activeItemId === itemId;
            const nowBlocked = nowRetained && view.blocked;
            const releasedNow = intentionallyReleasedRef.current.has(itemId);
            if (stillCurrent && !releasedNow && !nowBlocked) {
              hasLeaseRef.current = true;
              claimedItemIdRef.current = itemId;
              setLockState((prev) => (prev === null ? prev : null));
              if (nowRetained) setRetainedLeaseVerifiedId(itemId);
              if (res.item) {
                if (!latestSaveRef.current.isDirty) {
                  loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
                }
                patchItemInCacheRef.current(res.item);
              }
            } else {
              if (claimedItemIdRef.current === itemId) {
                hasLeaseRef.current = false;
                claimedItemIdRef.current = null;
              }
              setRetainedLeaseVerifiedId((prev) => (prev === itemId ? null : prev));
              void api.releaseItem(itemId, clientSessionId).catch(() => {});
            }
          }
          return;
        }
        // The item may have been handed off while the claim was in flight; release it instead
        // of resurrecting the lease.
        if (isRetained && intentionallyReleasedRef.current.has(itemId)) {
          if (claimedItemIdRef.current === itemId) {
            hasLeaseRef.current = false;
            claimedItemIdRef.current = null;
          }
          setRetainedLeaseVerifiedId((prev) => (prev === itemId ? null : prev));
          void api.releaseItem(itemId, clientSessionId).catch(() => {});
          return;
        }
        hasLeaseRef.current = true;
        claimedItemIdRef.current = itemId;
        setLockState((prev) => (prev === null ? prev : null));
        if (isRetained) setRetainedLeaseVerifiedId(itemId);
        if (res.item) {
          if (!latestSaveRef.current.isDirty) {
            loadedVersionRef.current = Math.max(loadedVersionRef.current, res.item.annotation_version || 0);
          }
          patchItemInCacheRef.current(res.item);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        hasLeaseRef.current = false;
        if (claimedItemIdRef.current === itemId) claimedItemIdRef.current = null;
        setRetainedLeaseVerifiedId((prev) => (prev === itemId ? null : prev));
        if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
          setLockState({
            owner: String(err.data?.lock_owner || ''),
            sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
            expiresAt: Number(err.data?.lock_expires_at || 0),
          });
          return;
        }
        // 404 / 500 / network failures must not leave stale lock state or be silently swallowed.
        if (isRetained) setLockState(null);
        notifyLeaseError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeItemId,
    activeStatus,
    activeStatusBlocked,
    clientSessionId,
    claimedItemIdRef,
    clientSessionIdRef,
    currentItemIdRef,
    hasLeaseRef,
    intentionallyReleasedRef,
    isRetained,
    latestSaveRef,
    loadedVersionRef,
    mountedRef,
    notifyLeaseError,
    patchItemInCacheRef,
    setLockState,
    setRetainedLeaseVerifiedId,
  ]);

  // Sync external lock changes detected during 6s polling (without infinite setState loops)
  useEffect(() => {
    // Retained snapshots are not in the polled page; their lock fields are stale and must not
    // drive lock-state sync (the claim effect above verifies retained ownership directly).
    if (activeItemId === null || isRetained) return;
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
            return;
          }
          // Non-409 poll-claim failure: clear the lease belief and surface a throttled notice.
          if (claimedItemIdRef.current === itemId) {
            hasLeaseRef.current = false;
            claimedItemIdRef.current = null;
          }
          setRetainedLeaseVerifiedId((prev) => (prev === itemId ? null : prev));
          notifyLeaseError(err);
        })
        .finally(() => {
          reclaimInFlightRef.current = false;
        });
      return () => {
        cancelled = true;
      };
    }
  }, [
    activeItemId,
    activeLockOwner,
    activeLockSid,
    activeLockExp,
    activeStatus,
    clientSessionId,
    isRetained,
    me.login,
    claimedItemIdRef,
    clientSessionIdRef,
    currentItemIdRef,
    hasLeaseRef,
    intentionallyReleasedRef,
    latestSaveRef,
    loadedVersionRef,
    mountedRef,
    notifyLeaseError,
    patchItemInCacheRef,
    reclaimInFlightRef,
    setLockState,
    setRetainedLeaseVerifiedId,
  ]);

  // 60-second heartbeat to renew active 180s lease while tab is visible
  useEffect(() => {
    if (!activeItemId) return;
    const timer = window.setInterval(() => {
      if (
        !hasLeaseRef.current ||
        claimedItemIdRef.current !== activeItemId ||
        document.visibilityState !== 'visible'
      ) return;
      void api
        .claimItem(activeItemId, clientSessionId)
        .then(() => {
          if (claimedItemIdRef.current === activeItemId) hasLeaseRef.current = true;
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
            hasLeaseRef.current = false;
            if (claimedItemIdRef.current === activeItemId) claimedItemIdRef.current = null;
            setRetainedLeaseVerifiedId((prev) => (prev === activeItemId ? null : prev));
            setLockState({
              owner: String(err.data?.lock_owner || ''),
              sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
              expiresAt: Number(err.data?.lock_expires_at || 0),
            });
            return;
          }
          // Non-409 renewal failure: drop the lease belief so editing stops, and notify.
          if (claimedItemIdRef.current === activeItemId) {
            hasLeaseRef.current = false;
            claimedItemIdRef.current = null;
          }
          setRetainedLeaseVerifiedId((prev) => (prev === activeItemId ? null : prev));
          notifyLeaseError(err);
        });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [activeItemId, claimedItemIdRef, clientSessionId, hasLeaseRef, notifyLeaseError, setLockState, setRetainedLeaseVerifiedId]);
}
