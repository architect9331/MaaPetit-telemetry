import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../../api/client';
import { isItemLocked, isNotFound, lockConflictData } from '../../../../api/errors';
import type { DatasetItem } from '../../../../api/types';
import type { ActiveBuffer, LeaseEvent, LeaseMachineState, LeasePhase } from './leaseMachine';
import { createLeaseMachineState, isStatusBlocked, reduceLease } from './leaseMachine';
import { getItemLeaseState } from './leaseUtils';
import type { LockState } from '../types';

export interface UseWorkbenchLeaseOptions {
  datasetId: string;
  clientSessionId: string;
  meLogin: string;
  selectedId: number | null;
  setSelectedId: (updater: number | null | ((prev: number | null) => number | null)) => void;
  pendingLocateId: number | null;
  pageActiveItem: DatasetItem | undefined;
  items: DatasetItem[];
  hasItemsPage: boolean;
  isDirty: boolean;
  notify: (msg: string) => void;
  /** Patch the page-backed item in the dataset query cache. */
  patchPageItem: (item: DatasetItem) => void;
  /** Update the draft layer's loaded/version cursor when a claim returns a fresher item. */
  onServerVersion?: (itemId: number, version: number, mode: 'max' | 'set') => void;
}

/**
 * Active Buffer + lease controller. Single owner of lease state, retained snapshot lifecycle and
 * verification, and all claim/verify/release/heartbeat commands.
 */
export function useWorkbenchLease({
  datasetId,
  clientSessionId,
  meLogin,
  selectedId,
  setSelectedId,
  pendingLocateId,
  pageActiveItem,
  items,
  hasItemsPage,
  isDirty,
  notify,
  patchPageItem,
  onServerVersion,
}: UseWorkbenchLeaseOptions) {
  // --- Retained snapshot lifecycle (moved out of the dataset layer) ---
  const [retainedSnapshot, setRetainedSnapshot] = useState<DatasetItem | null>(null);
  const didInitialSelectionRef = useRef(false);
  const clearedRetainedIdRef = useRef<number | null>(null);
  const lastKnownSelectedItemRef = useRef<DatasetItem | null>(null);
  const prevDatasetIdRef = useRef(datasetId);

  const retainedItem =
    selectedId !== null && !pageActiveItem && retainedSnapshot?.id === selectedId
      ? retainedSnapshot
      : undefined;
  const activeItem: DatasetItem | undefined = pageActiveItem ?? retainedItem;
  const isRetainedActive = Boolean(retainedItem && !pageActiveItem);
  const activeItemId = activeItem?.id ?? null;
  const activeStatus = activeItem?.status || '';
  const activeStatusBlocked = isStatusBlocked(activeStatus);

  // --- Lease state machine + internal refs (owned exclusively by session) ---
  const machineRef = useRef<LeaseMachineState>(createLeaseMachineState());
  const [machine, setMachine] = useState<LeaseMachineState>(machineRef.current);
  const hasLeaseRef = useRef(false);
  const claimedItemIdRef = useRef<number | null>(null);
  const intentionallyReleasedRef = useRef<Set<number>>(new Set());
  const reclaimInFlightRef = useRef(false);
  const patchPageItemRef = useRef(patchPageItem);
  patchPageItemRef.current = patchPageItem;
  const onServerVersionRef = useRef(onServerVersion);
  onServerVersionRef.current = onServerVersion;

  const commitMachine = useCallback((next: LeaseMachineState) => {
    machineRef.current = next;
    hasLeaseRef.current = next.hasLease;
    claimedItemIdRef.current = next.claimedItemId;
    intentionallyReleasedRef.current = next.intentionallyReleased;
    reclaimInFlightRef.current = next.reclaimInFlight;
    setMachine(next);
  }, []);

  const applyEvent = useCallback(
    (event: LeaseEvent) => {
      const result = reduceLease(machineRef.current, event);
      if (result.state !== machineRef.current) commitMachine(result.state);
      return result;
    },
    [commitMachine],
  );

  // --- Refs mirrored from render props for async stale closures ---
  const mountedRef = useRef(true);
  const currentItemIdRef = useRef<number | null>(activeItemId);
  const clientSessionIdRef = useRef(clientSessionId);
  const isDirtyRef = useRef(isDirty);
  const activeItemRef = useRef<DatasetItem | undefined>(activeItem);
  const pageIdsRef = useRef<Set<number>>(new Set());
  currentItemIdRef.current = activeItemId;
  clientSessionIdRef.current = clientSessionId;
  isDirtyRef.current = isDirty;
  activeItemRef.current = activeItem;
  pageIdsRef.current = new Set(items.map((i) => i.id));

  const activeLockOwner = activeItem?.lock_owner || '';
  const activeLockSid = activeItem?.lock_session_id || '';
  const activeLockExp = activeItem?.lock_expires_at || 0;

  const currentLeaseViewRef = useRef({
    activeItemId,
    isRetained: isRetainedActive,
    status: activeStatus,
    blocked: activeStatusBlocked,
  });
  currentLeaseViewRef.current = {
    activeItemId,
    isRetained: isRetainedActive,
    status: activeStatus,
    blocked: activeStatusBlocked,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Defensive reset when the route switches dataset without unmounting this hook instance.
  useEffect(() => {
    if (prevDatasetIdRef.current === datasetId) return;
    prevDatasetIdRef.current = datasetId;
    didInitialSelectionRef.current = false;
    clearedRetainedIdRef.current = null;
    lastKnownSelectedItemRef.current = null;
    setRetainedSnapshot(null);
    applyEvent({ type: 'reset' });
  }, [datasetId, applyEvent]);

  // Select once on initial load (or after deep-link location). Latch only when a non-empty page
  // has arrived (so an initially empty queued-elsewhere page retries on a later poll), and never
  // replace an existing selection just because a poll dropped it.
  useEffect(() => {
    if (didInitialSelectionRef.current || pendingLocateId !== null || !hasItemsPage) return;
    if (items.length === 0) return;
    didInitialSelectionRef.current = true;
    if (selectedId !== null) return;
    setSelectedId(items[0].id);
  }, [hasItemsPage, items, pendingLocateId, selectedId, setSelectedId]);

  // Keep the selected item's last page-backed snapshot while polling removes it from the page.
  useEffect(() => {
    if (selectedId === null) {
      lastKnownSelectedItemRef.current = null;
      clearedRetainedIdRef.current = null;
      setRetainedSnapshot((prev) => (prev === null ? prev : null));
      return;
    }
    if (clearedRetainedIdRef.current !== null && clearedRetainedIdRef.current !== selectedId) {
      clearedRetainedIdRef.current = null;
    }
    if (pageActiveItem) {
      if (clearedRetainedIdRef.current === selectedId) clearedRetainedIdRef.current = null;
      lastKnownSelectedItemRef.current = pageActiveItem;
      setRetainedSnapshot((prev) => (prev === null ? prev : null));
      return;
    }
    if (clearedRetainedIdRef.current === selectedId) {
      setRetainedSnapshot((prev) => (prev === null ? prev : null));
      return;
    }
    if (retainedSnapshot?.id === selectedId) return;
    const lastKnown = lastKnownSelectedItemRef.current;
    if (lastKnown?.id === selectedId) {
      setRetainedSnapshot((prev) => (prev?.id === selectedId ? prev : lastKnown));
    } else {
      setRetainedSnapshot((prev) => (prev && prev.id !== selectedId ? null : prev));
    }
  }, [pageActiveItem, retainedSnapshot, selectedId]);

  const patchRetainedItem = useCallback((item: DatasetItem) => {
    setRetainedSnapshot((prev) => (prev?.id === item.id ? item : prev));
  }, []);

  /** Patch both the retained snapshot (if any) and the dataset page cache. */
  const patchItem = useCallback(
    (item: DatasetItem) => {
      patchRetainedItem(item);
      patchPageItemRef.current(item);
    },
    [patchRetainedItem],
  );

  const clearRetainedSnapshot = useCallback(
    (itemId?: number) => {
      const targetId = itemId ?? selectedId;
      if (targetId !== null) {
        if (!pageIdsRef.current.has(targetId)) {
          clearedRetainedIdRef.current = targetId;
        } else if (clearedRetainedIdRef.current === targetId) {
          clearedRetainedIdRef.current = null;
        }
        applyEvent({ type: 'retainedSnapshotCleared', itemId: targetId });
      }
      setRetainedSnapshot((prev) =>
        itemId === undefined || prev?.id === itemId ? null : prev,
      );
    },
    [applyEvent, selectedId],
  );

  // Throttle error toasts so 6s polling / 60s heartbeat failures cannot spam notices.
  const lastLeaseErrorNoticeAtRef = useRef(0);
  const notifyLeaseError = useCallback(
    (err: unknown) => {
      const now = Date.now();
      if (now - lastLeaseErrorNoticeAtRef.current < 10_000) return;
      lastLeaseErrorNoticeAtRef.current = now;
      notify(isNotFound(err) ? '样本不存在或已被删除，租约校验失败' : '租约校验失败，请检查网络或稍后重试');
    },
    [notify],
  );

  // --- Active buffer sync: claim on select / verify retained snapshots ---
  useEffect(() => {
    const result = applyEvent({
      type: 'activate',
      item: activeItem,
      backing: isRetainedActive ? 'retained' : 'page',
    });
    if (!result.effects.length || activeItemId === null) return;
    const itemId = activeItemId;
    const isRetained = isRetainedActive;
    let cancelled = false;

    const adoptClaimResult = (item: DatasetItem | undefined, retained: boolean) => {
      applyEvent({ type: 'claimSucceeded', itemId, retained });
      if (item) {
        if (!isDirtyRef.current) {
          onServerVersionRef.current?.(itemId, item.annotation_version || 0, 'max');
        }
        patchItem(item);
      }
    };

    void api
      .claimItem({ itemId, clientSessionId })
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
              adoptClaimResult(res.item, nowRetained);
            } else {
              if (claimedItemIdRef.current === itemId) applyEvent({ type: 'clearLease', itemId });
              applyEvent({ type: 'retainedSnapshotCleared', itemId });
              void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
            }
          }
          return;
        }
        // The item may have been handed off while the claim was in flight; release it instead
        // of resurrecting the lease.
        if (isRetained && intentionallyReleasedRef.current.has(itemId)) {
          if (claimedItemIdRef.current === itemId) applyEvent({ type: 'clearLease', itemId });
          applyEvent({ type: 'retainedSnapshotCleared', itemId });
          void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
          return;
        }
        adoptClaimResult(res.item, isRetained);
      })
      .catch((err) => {
        if (cancelled) return;
        const locked = isItemLocked(err);
        applyEvent({
          type: 'claimFailed',
          itemId,
          backing: isRetained ? 'retained' : 'page',
          failure: locked ? 'locked' : isNotFound(err) ? 'not_found' : 'network',
          lock: locked ? lockConflictData(err) : undefined,
        });
        if (locked) return;
        notifyLeaseError(err);
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeItemId,
    activeStatus,
    isRetainedActive,
    clientSessionId,
    applyEvent,
    notifyLeaseError,
    patchItem,
  ]);

  // --- Poll lock sync: external lock detection and idle auto-reclaim ---
  useEffect(() => {
    // Retained snapshots are not in the polled page; their lock fields are stale and must not
    // drive lock-state sync (the active-buffer effect verifies retained ownership directly).
    if (activeItemId === null || isRetainedActive) return;
    const itemId = activeItemId;
    const owner = activeLockOwner;
    const sid = activeLockSid;
    const otherLocked = Boolean(owner && (owner !== meLogin || (sid && sid !== clientSessionId)));
    if (otherLocked) {
      applyEvent({
        type: 'externalLock',
        itemId,
        lock: { owner, sameUserOtherTab: owner === meLogin, expiresAt: activeLockExp },
      });
      return;
    }

    applyEvent({ type: 'clearLock' });
    // Never auto-reclaim an item whose lease we deliberately released (submit / reject /
    // rollback) or one that is awaiting review/approved — otherwise polling re-locks it right
    // after the user handed it off.
    const autoClaimAllowed =
      !isStatusBlocked(activeStatus) && !intentionallyReleasedRef.current.has(itemId);
    if (!owner && !hasLeaseRef.current && !reclaimInFlightRef.current && autoClaimAllowed) {
      let cancelled = false;
      applyEvent({ type: 'reclaimStarted' });
      const adoptPollResult = (item: DatasetItem | undefined) => {
        applyEvent({ type: 'claimSucceeded', itemId, retained: false });
        if (item) {
          if (!isDirtyRef.current) onServerVersionRef.current?.(itemId, item.annotation_version || 0, 'max');
          patchItem(item);
        }
      };
      void api
        .claimItem({ itemId, clientSessionId })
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
                adoptPollResult(res.item);
              } else {
                void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
              }
            }
            return;
          }
          adoptPollResult(res.item);
        })
        .catch((err) => {
          if (cancelled) return;
          if (isItemLocked(err)) {
            applyEvent({
              type: 'claimFailed',
              itemId,
              backing: 'page',
              failure: 'locked',
              lock: lockConflictData(err),
            });
            return;
          }
          // Non-409 poll-claim failure: clear the lease belief and surface a throttled notice.
          applyEvent({
            type: 'claimFailed',
            itemId,
            backing: 'page',
            failure: isNotFound(err) ? 'not_found' : 'network',
          });
          notifyLeaseError(err);
        })
        .finally(() => {
          applyEvent({ type: 'reclaimFinished' });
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
    isRetainedActive,
    meLogin,
    applyEvent,
    notifyLeaseError,
    patchItem,
  ]);

  // --- 60-second heartbeat to renew active 180s lease while tab is visible ---
  useEffect(() => {
    if (!activeItemId) return;
    const timer = window.setInterval(() => {
      if (
        !hasLeaseRef.current ||
        claimedItemIdRef.current !== activeItemId ||
        document.visibilityState !== 'visible'
      ) {
        return;
      }
      void api
        .claimItem({ itemId: activeItemId, clientSessionId })
        .then(() => {
          if (claimedItemIdRef.current === activeItemId) {
            applyEvent({ type: 'heartbeatSucceeded', itemId: activeItemId });
          }
        })
        .catch((err) => {
          if (isItemLocked(err)) {
            applyEvent({
              type: 'heartbeatFailed',
              itemId: activeItemId,
              failure: 'locked',
              lock: lockConflictData(err),
            });
            return;
          }
          // Non-409 renewal failure: drop the lease belief so editing stops, and notify.
          applyEvent({
            type: 'heartbeatFailed',
            itemId: activeItemId,
            failure: isNotFound(err) ? 'not_found' : 'network',
          });
          notifyLeaseError(err);
        });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [activeItemId, clientSessionId, applyEvent, notifyLeaseError]);

  // --- Public commands ---
  const markIntentionalRelease = useCallback(
    (itemId: number) => {
      applyEvent({ type: 'markIntentionalRelease', itemId });
    },
    [applyEvent],
  );

  const clearLease = useCallback(
    (itemId?: number) => {
      applyEvent({ type: 'clearLease', itemId });
    },
    [applyEvent],
  );

  const markLeaseHeld = useCallback(
    (itemId: number) => {
      applyEvent({ type: 'setLeaseHeld', itemId });
    },
    [applyEvent],
  );

  const markLockedByOther = useCallback(
    (lock: LockState, itemId?: number) => {
      applyEvent({ type: 'itemLocked', lock, itemId });
    },
    [applyEvent],
  );

  const clearLockState = useCallback(() => {
    applyEvent({ type: 'clearLock' });
  }, [applyEvent]);

  const adoptLease = useCallback(
    (itemId: number, item?: DatasetItem, options?: { version?: 'max' | 'set' | null }) => {
      applyEvent({ type: 'adoptLease', itemId });
      if (item) {
        patchItem(item);
        if (!isDirtyRef.current) {
          if (options?.version === 'max') onServerVersionRef.current?.(itemId, item.annotation_version || 0, 'max');
          else if (options?.version === 'set') onServerVersionRef.current?.(itemId, item.annotation_version || 0, 'set');
        }
      }
    },
    [applyEvent, patchItem],
  );

  const releaseCurrentIfClean = useCallback(
    async (itemId: number) => {
      if (hasLeaseRef.current && claimedItemIdRef.current === itemId) {
        applyEvent({ type: 'clearLease', itemId });
        await api.releaseItem({ itemId, clientSessionId }).catch(() => {});
      }
    },
    [applyEvent, clientSessionId],
  );

  const releaseLeaseForSwitch = useCallback(
    (keepId: number | null, previousId: number | null) => {
      if (previousId !== null && previousId !== keepId) {
        applyEvent({ type: 'markIntentionalRelease', itemId: previousId });
      }
      const heldId = hasLeaseRef.current ? claimedItemIdRef.current : null;
      if (heldId !== null && heldId !== keepId) {
        applyEvent({ type: 'markIntentionalRelease', itemId: heldId });
        void releaseCurrentIfClean(heldId);
      }
    },
    [applyEvent, releaseCurrentIfClean],
  );

  const releaseKeepalive = useCallback(
    (itemId: number, sid: string) => {
      applyEvent({ type: 'clearLease', itemId });
      fetch(`/api/datasets/items/${itemId}/release`, {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ client_session_id: sid }),
      }).catch(() => {});
    },
    [applyEvent],
  );

  const isLeaseHeld = useCallback(() => hasLeaseRef.current, []);
  const isMounted = useCallback(() => mountedRef.current, []);
  const getClaimedItemId = useCallback(() => claimedItemIdRef.current, []);
  const isLeaseHeldFor = useCallback(
    (itemId: number) => hasLeaseRef.current && claimedItemIdRef.current === itemId,
    [],
  );
  const isCurrentItem = useCallback((itemId: number) => {
    return claimedItemIdRef.current !== null
      ? claimedItemIdRef.current === itemId
      : activeItemRef.current?.id === itemId;
  }, []);
  const isActiveItem = useCallback((itemId: number) => activeItemRef.current?.id === itemId, []);
  const isIntentionallyReleased = useCallback(
    (itemId: number) => intentionallyReleasedRef.current.has(itemId),
    [],
  );

  // --- Derived presentation/session state ---
  const pageLease = pageActiveItem
    ? getItemLeaseState(pageActiveItem, meLogin, clientSessionId)
    : null;
  const lockState = machine.lockState;
  const lockedByOther = Boolean(lockState || pageLease?.otherUser || pageLease?.otherTab);
  const lockOwnerDisplay = lockState?.owner || (pageLease?.active ? pageLease.owner : '') || '';
  const isSameUserOtherTab = Boolean(lockState?.sameUserOtherTab || pageLease?.otherTab);
  const retainedLeaseVerified = Boolean(
    isRetainedActive && activeItem && machine.retainedVerifiedId === activeItem.id,
  );
  const retainedReadOnly = isRetainedActive && !retainedLeaseVerified;
  const backing = isRetainedActive ? 'retained' : 'page';
  const activeBuffer: ActiveBuffer = {
    activeItem,
    backing,
    leaseState: machine.buffer.leaseState,
  };
  const leaseState: LeasePhase = machine.buffer.leaseState;

  return {
    // Active buffer + derived item
    activeItem,
    retainedItem,
    isRetainedActive,
    activeBuffer,
    backing,
    leaseState,
    retainedLeaseVerifiedId: machine.retainedVerifiedId,
    retainedReadOnly,
    lockedByOther,
    lockOwnerDisplay,
    isSameUserOtherTab,
    lockState,
    hasLease: machine.hasLease,
    // Commands
    patchItem,
    clearRetainedSnapshot,
    markIntentionalRelease,
    clearLease,
    markLeaseHeld,
    markLockedByOther,
    clearLockState,
    adoptLease,
    releaseCurrentIfClean,
    releaseLeaseForSwitch,
    releaseKeepalive,
    isLeaseHeld,
    isMounted,
    getClaimedItemId,
    isLeaseHeldFor,
    isCurrentItem,
    isActiveItem,
    isIntentionallyReleased,
  };
}

export type WorkbenchLease = ReturnType<typeof useWorkbenchLease>;
