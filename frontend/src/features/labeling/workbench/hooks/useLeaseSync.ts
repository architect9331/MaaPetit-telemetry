import { useEffect } from 'react';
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
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  activeItem: DatasetItem | undefined;
  isRetained: boolean;
  me: MeResponse;
  clientSessionId: string;
}) {
  const { setLockState } = state;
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

  // Auto-claim lease on selecting an image & detect external locks
  useEffect(() => {
    if (!activeItemId) return;
    const itemId = activeItemId;
    // A retained off-page snapshot's lock fields are stale, so an existing local lease belief is
    // not proof we still hold it: verify with the server before trusting the item as editable.
    if (hasLeaseRef.current && claimedItemIdRef.current === itemId && !isRetained) {
      setLockState(null);
      return;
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
  }, [
    activeItemId,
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
    patchItemInCacheRef,
    setLockState,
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
          }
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
    patchItemInCacheRef,
    reclaimInFlightRef,
    setLockState,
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
            setLockState({
              owner: String(err.data?.lock_owner || ''),
              sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
              expiresAt: Number(err.data?.lock_expires_at || 0),
            });
          }
        });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [activeItemId, claimedItemIdRef, clientSessionId, hasLeaseRef, setLockState]);
}
