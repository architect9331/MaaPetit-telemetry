import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../../api/client';
import { isItemLocked, isNotFound, lockConflictData } from '../../../../api/errors';
import type { DatasetItem } from '../../../../api/types';
import type { ActiveBuffer, LeaseEvent, LeaseMachineState, LeasePhase } from './leaseMachine';
import { createLeaseMachineState, isStatusBlocked, reduceLease } from './leaseMachine';
import { getAnnotationReadOnlyInfo, getItemLeaseState } from './leaseUtils';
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

  // When polling drops the selected item from the current page, retain its last page-backed
  // snapshot immediately (not one render later), so activation never flickers through undefined
  // and bumps the draft activation epoch for the same item.
  const retainedItem =
    selectedId !== null && !pageActiveItem && clearedRetainedIdRef.current !== selectedId
      ? retainedSnapshot?.id === selectedId
        ? retainedSnapshot
        : lastKnownSelectedItemRef.current?.id === selectedId
          ? lastKnownSelectedItemRef.current
          : undefined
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
  // Claim request ownership: monotonically increasing token plus a lease-state epoch. Async claim
  // replies from an older request/activation must never overwrite a newer lease decision.
  const claimAttemptSeqRef = useRef(0);
  const leaseEpochRef = useRef(0);
  const pollAttemptRef = useRef(0);
  const revalidationAttemptRef = useRef(0);
  const patchPageItemRef = useRef(patchPageItem);
  patchPageItemRef.current = patchPageItem;
  const onServerVersionRef = useRef(onServerVersion);
  onServerVersionRef.current = onServerVersion;

  const commitMachine = useCallback((next: LeaseMachineState) => {
    const prev = machineRef.current;
    const ownershipChanged =
      prev.hasLease !== next.hasLease ||
      prev.claimedItemId !== next.claimedItemId ||
      prev.needsRevalidation !== next.needsRevalidation ||
      prev.leaseInvalid !== next.leaseInvalid ||
      prev.retainedVerifiedId !== next.retainedVerifiedId ||
      prev.buffer.activeItem?.id !== next.buffer.activeItem?.id ||
      prev.buffer.backing !== next.buffer.backing ||
      prev.buffer.leaseState !== next.buffer.leaseState ||
      prev.intentionallyReleased !== next.intentionallyReleased ||
      prev.lockState !== next.lockState;
    if (ownershipChanged) leaseEpochRef.current += 1;
    machineRef.current = next;
    hasLeaseRef.current = next.hasLease;
    claimedItemIdRef.current = next.claimedItemId;
    intentionallyReleasedRef.current = next.intentionallyReleased;
    reclaimInFlightRef.current = next.reclaimInFlight;
    setMachine(next);
  }, []);

  const beginClaimAttempt = useCallback(() => {
    claimAttemptSeqRef.current += 1;
    return { id: claimAttemptSeqRef.current, epoch: leaseEpochRef.current };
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
    const heldBefore = hasLeaseRef.current ? claimedItemIdRef.current : null;
    const result = applyEvent({
      type: 'activate',
      item: activeItem,
      backing: isRetainedActive ? 'retained' : 'page',
    });
    // Any local lease the transition dropped (approved target, retained/blocked snapshot, cleared
    // selection) must also be released on the server instead of lingering for the full TTL.
    if (heldBefore !== null) {
      const stillHeld = result.state.hasLease && result.state.claimedItemId === heldBefore;
      const verifyingSame =
        result.state.buffer.leaseState === 'verifying' && activeItemId === heldBefore;
      if (!stillHeld && !verifyingSame) {
        void api.releaseItem({ itemId: heldBefore, clientSessionId }).catch(() => {});
      }
    }
    if (!result.effects.length || activeItemId === null) return;
    const itemId = activeItemId;
    const isRetained = isRetainedActive;
    const attempt = beginClaimAttempt();
    let cancelled = false;

    const adoptClaimResult = (item: DatasetItem | undefined, retained: boolean) => {
      // Never lease an approved item (or a retained snapshot that became review-blocked).
      if (item && (item.status === 'approved' || (retained && isStatusBlocked(item.status)))) {
        patchItem(item);
        void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
        return;
      }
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
        const stillCurrent =
          mountedRef.current &&
          currentItemIdRef.current === itemId &&
          clientSessionIdRef.current === clientSessionId;
        const alreadyLeased = hasLeaseRef.current && claimedItemIdRef.current === itemId;
        const newerAttempt = attempt.id !== claimAttemptSeqRef.current;
        const attemptStale = attempt.epoch !== leaseEpochRef.current;
        if (cancelled || newerAttempt || attemptStale) {
          // The activation effect re-ran, a newer claim owns the item, or lease ownership moved on
          // while this claim was in flight. Never overwrite the newer decision; adopt only when
          // this is still a valid, wanted grant and no newer request is handling it.
          if (alreadyLeased) return;
          if (stillCurrent && newerAttempt) return;
          const view = currentLeaseViewRef.current;
          const viewMatches = view.activeItemId === itemId;
          const nowRetained = view.isRetained && viewMatches;
          const nowApproved =
            (viewMatches && view.status === 'approved') || res.item?.status === 'approved';
          const nowBlockedRetained =
            nowRetained && (view.blocked || isStatusBlocked(res.item?.status));
          const releasedNow = intentionallyReleasedRef.current.has(itemId);
          if (stillCurrent && !releasedNow && !nowApproved && !nowBlockedRetained) {
            adoptClaimResult(res.item, nowRetained);
          } else {
            if (claimedItemIdRef.current === itemId) applyEvent({ type: 'clearLease', itemId });
            applyEvent({ type: 'retainedSnapshotCleared', itemId });
            void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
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
        if (
          attempt.id !== claimAttemptSeqRef.current ||
          attempt.epoch !== leaseEpochRef.current ||
          (hasLeaseRef.current && claimedItemIdRef.current === itemId)
        ) {
          // A newer claim/lease owns the active item; an old failure must not clear it.
          return;
        }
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
    beginClaimAttempt,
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
    // rollback), one awaiting review/approved, or one currently being revalidated. Without the
    // revalidation guard, poll auto-reclaim and guarded revalidation could race two claimItem POSTs.
    const machineNow = machineRef.current;
    const autoClaimAllowed =
      !isStatusBlocked(activeStatus) &&
      !machineNow.leaseInvalid &&
      !intentionallyReleasedRef.current.has(itemId);
    const revalidationPending =
      machineNow.needsRevalidation || revalidationAttemptRef.current !== 0;
    const phase = machineNow.buffer.leaseState;
    if (
      !owner &&
      !hasLeaseRef.current &&
      !reclaimInFlightRef.current &&
      !revalidationPending &&
      phase !== 'claiming' &&
      phase !== 'verifying' &&
      autoClaimAllowed
    ) {
      let cancelled = false;
      applyEvent({ type: 'reclaimStarted', itemId });
      const attempt = beginClaimAttempt();
      pollAttemptRef.current = attempt.id;
      const adoptPollResult = (item: DatasetItem | undefined, patch = true) => {
        if (item && isStatusBlocked(item.status)) {
          if (patch) patchItem(item);
          void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
          return;
        }
        applyEvent({ type: 'claimSucceeded', itemId, retained: false });
        if (item) {
          if (!isDirtyRef.current) onServerVersionRef.current?.(itemId, item.annotation_version || 0, 'max');
          if (patch) patchItem(item);
        }
      };
      void api
        .claimItem({ itemId, clientSessionId })
        .then((res) => {
          const stillCurrent =
            mountedRef.current &&
            currentItemIdRef.current === itemId &&
            clientSessionIdRef.current === clientSessionId;
          const alreadyLeased = hasLeaseRef.current && claimedItemIdRef.current === itemId;
          const newerAttempt = attempt.id !== claimAttemptSeqRef.current;
          const epochChanged = attempt.epoch !== leaseEpochRef.current;
          if (cancelled || newerAttempt || epochChanged) {
            // A poll updating lock fields may re-run this effect while the claim is in flight, or
            // a newer claim/revalidation may have taken ownership. Never overwrite a newer lease
            // decision; release only a grant that is no longer wanted.
            if (alreadyLeased) return;
            if (stillCurrent && newerAttempt) return;
            const view = currentLeaseViewRef.current;
            const scopeBlocked =
              (view.activeItemId === itemId && isStatusBlocked(view.status)) ||
              isStatusBlocked(res.item?.status);
            if (stillCurrent && machineRef.current.needsRevalidation) return;
            if (stillCurrent && !intentionallyReleasedRef.current.has(itemId) && !scopeBlocked) {
              adoptPollResult(res.item, !newerAttempt && !epochChanged);
            } else {
              void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
            }
            return;
          }
          if (!mountedRef.current || currentItemIdRef.current !== itemId || clientSessionIdRef.current !== clientSessionId) {
            if (!alreadyLeased) {
              void api.releaseItem({ itemId, clientSessionId }).catch(() => {});
            }
            return;
          }
          adoptPollResult(res.item);
        })
        .catch((err) => {
          if (cancelled) return;
          if (
            attempt.id !== claimAttemptSeqRef.current ||
            attempt.epoch !== leaseEpochRef.current ||
            (hasLeaseRef.current && claimedItemIdRef.current === itemId)
          ) {
            // Stale poll failure: a newer claim/lease already succeeded or superseded this attempt.
            return;
          }
          if (!mountedRef.current || currentItemIdRef.current !== itemId || clientSessionIdRef.current !== clientSessionId) return;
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
          if (pollAttemptRef.current === attempt.id) {
            pollAttemptRef.current = 0;
            applyEvent({ type: 'reclaimFinished', itemId });
          }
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
    beginClaimAttempt,
    notifyLeaseError,
    patchItem,
  ]);

  // --- 60-second heartbeat to renew active 180s lease while tab is visible ---
  useEffect(() => {
    if (!activeItemId) return;
    const itemId = activeItemId;
    const sid = clientSessionId;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (
        cancelled ||
        !mountedRef.current ||
        currentItemIdRef.current !== itemId ||
        clientSessionIdRef.current !== sid ||
        !hasLeaseRef.current ||
        claimedItemIdRef.current !== itemId ||
        document.visibilityState !== 'visible'
      ) {
        return;
      }
      const epochAtSend = leaseEpochRef.current;
      void api
        .claimItem({ itemId, clientSessionId: sid })
        .then(() => {
          if (
            cancelled ||
            epochAtSend !== leaseEpochRef.current ||
            !mountedRef.current ||
            currentItemIdRef.current !== itemId ||
            clientSessionIdRef.current !== sid ||
            claimedItemIdRef.current !== itemId
          ) {
            return;
          }
          applyEvent({ type: 'heartbeatSucceeded', itemId });
        })
        .catch((err) => {
          if (
            cancelled ||
            epochAtSend !== leaseEpochRef.current ||
            !mountedRef.current ||
            currentItemIdRef.current !== itemId ||
            clientSessionIdRef.current !== sid ||
            claimedItemIdRef.current !== itemId
          ) {
            return;
          }
          if (isItemLocked(err)) {
            applyEvent({
              type: 'heartbeatFailed',
              itemId,
              failure: 'locked',
              lock: lockConflictData(err),
            });
            return;
          }
          // Non-409 renewal failure: invalidate the lease belief so editing stops immediately
          // (read-only `released` phase) and queue a guarded revalidation retry.
          applyEvent({
            type: 'heartbeatFailed',
            itemId,
            failure: isNotFound(err) ? 'not_found' : 'network',
          });
          notifyLeaseError(err);
        });
    }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeItemId, clientSessionId, applyEvent, notifyLeaseError]);

  // --- Guarded revalidation after a transient heartbeat failure ---
  useEffect(() => {
    if (!machine.needsRevalidation || activeItemId === null) return;
    const itemId = activeItemId;
    const sid = clientSessionId;
    let active = true;
    let inFlight = false;
    let timer: number | null = null;
    let activeAttemptId = 0;

    const clearActiveAttempt = () => {
      if (activeAttemptId !== 0 && revalidationAttemptRef.current === activeAttemptId) {
        revalidationAttemptRef.current = 0;
      }
      activeAttemptId = 0;
    };

    const schedule = (delay: number) => {
      if (!active) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        attempt();
      }, delay);
    };

    const attempt = () => {
      if (!active || inFlight || !mountedRef.current) return;
      if (revalidationAttemptRef.current !== 0) return;
      if (currentItemIdRef.current !== itemId || clientSessionIdRef.current !== sid) return;
      if (!machineRef.current.needsRevalidation) return;
      if (intentionallyReleasedRef.current.has(itemId)) return;
      const view = currentLeaseViewRef.current;
      if (view.activeItemId !== itemId || view.status === 'approved') return;
      if (document.visibilityState !== 'visible') {
        schedule(5_000);
        return;
      }
      inFlight = true;
      const claimAttempt = beginClaimAttempt();
      activeAttemptId = claimAttempt.id;
      revalidationAttemptRef.current = claimAttempt.id;
      void api
        .claimItem({ itemId, clientSessionId: sid })
        .then((res) => {
          inFlight = false;
          clearActiveAttempt();
          const sameScope =
            mountedRef.current &&
            currentItemIdRef.current === itemId &&
            clientSessionIdRef.current === sid;
          const stillActive = sameScope && activeItemRef.current?.id === itemId;
          const responseItem = res.item;
          const currentView = currentLeaseViewRef.current;
          const explicitReject =
            !sameScope ||
            !stillActive ||
            intentionallyReleasedRef.current.has(itemId) ||
            responseItem?.status === 'approved' ||
            currentView.status === 'approved' ||
            (currentView.isRetained && currentView.activeItemId === itemId && isStatusBlocked(currentView.status));
          const alreadyHeld = sameScope && hasLeaseRef.current && claimedItemIdRef.current === itemId;
          if (explicitReject) {
            if (responseItem && sameScope && stillActive) patchItem(responseItem);
            if (!alreadyHeld) {
              const newerAttempt = claimAttempt.id !== claimAttemptSeqRef.current;
              const rejectingByState =
                intentionallyReleasedRef.current.has(itemId) ||
                responseItem?.status === 'approved' ||
                currentView.status === 'approved' ||
                (currentView.isRetained && currentView.activeItemId === itemId && isStatusBlocked(currentView.status));
              if (!(newerAttempt && sameScope && stillActive && !rejectingByState)) {
                void api.releaseItem({ itemId, clientSessionId: sid }).catch(() => {});
              }
            }
            return;
          }
          if (alreadyHeld) {
            // Another guarded path already restored this lease; ignore the duplicate grant.
            return;
          }
          const superseded =
            !active ||
            claimAttempt.id !== claimAttemptSeqRef.current ||
            claimAttempt.epoch !== leaseEpochRef.current;
          const retainedNow = currentView.isRetained && currentView.activeItemId === itemId;
          applyEvent({ type: 'claimSucceeded', itemId, retained: retainedNow });
          if (responseItem && !superseded) {
            if (!isDirtyRef.current) {
              onServerVersionRef.current?.(itemId, responseItem.annotation_version || 0, 'max');
            }
            patchItem(responseItem);
          }
        })
        .catch((err) => {
          inFlight = false;
          clearActiveAttempt();
          if (!active || !mountedRef.current) return;
          if (currentItemIdRef.current !== itemId || clientSessionIdRef.current !== sid) return;
          if (!machineRef.current.needsRevalidation) return;
          if (hasLeaseRef.current && claimedItemIdRef.current === itemId) return;
          if (
            claimAttempt.id !== claimAttemptSeqRef.current ||
            claimAttempt.epoch !== leaseEpochRef.current
          ) {
            // A newer lease decision superseded this attempt; do not let its failure clear it.
            return;
          }
          if (isItemLocked(err)) {
            applyEvent({
              type: 'claimFailed',
              itemId,
              backing: currentLeaseViewRef.current.isRetained ? 'retained' : 'page',
              failure: 'locked',
              lock: lockConflictData(err),
            });
            return;
          }
          if (isNotFound(err)) {
            // Deleted/missing item is terminal: stop retrying and stay read-only (`released`).
            applyEvent({
              type: 'claimFailed',
              itemId,
              backing: currentLeaseViewRef.current.isRetained ? 'retained' : 'page',
              failure: 'not_found',
            });
            notifyLeaseError(err);
            return;
          }
          notifyLeaseError(err);
          schedule(5_000);
        });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      attempt();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    schedule(5_000);
    return () => {
      active = false;
      clearActiveAttempt();
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    machine.needsRevalidation,
    activeItemId,
    clientSessionId,
    applyEvent,
    beginClaimAttempt,
    isRetainedActive,
    notifyLeaseError,
    patchItem,
  ]);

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

  const markLeaseInvalid = useCallback(
    (itemId: number) => {
      applyEvent({ type: 'markLeaseInvalid', itemId });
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
  const annotationReadOnlyInfo = getAnnotationReadOnlyInfo({
    status: activeItem?.status,
    lockedByOther,
    retainedReadOnly,
    leaseState,
  });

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
    needsRevalidation: machine.needsRevalidation,
    leaseInvalid: machine.leaseInvalid,
    annotationReadOnly: annotationReadOnlyInfo.readOnly,
    annotationReadOnlyReasons: annotationReadOnlyInfo.reasons,
    statusBlocked: annotationReadOnlyInfo.statusBlocked,
    // Commands
    patchItem,
    clearRetainedSnapshot,
    markIntentionalRelease,
    clearLease,
    markLeaseInvalid,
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
