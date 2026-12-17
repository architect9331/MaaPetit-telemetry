import type { DatasetItem } from '../../../../api/types';
import type { LockState } from '../types';

/**
 * Explicit lease lifecycle for the active workbench buffer.
 *
 * The machine is pure: every transition takes the current state and an event and returns the next
 * state plus the side-effect commands the session controller must execute. Hidden lease refs in the
 * controller (`hasLeaseRef`, `claimedItemIdRef`, `intentionallyReleasedRef`, `reclaimInFlightRef`)
 * are mirrors of this state so async callbacks can read the latest transition synchronously.
 */
export type LeasePhase = 'idle' | 'claiming' | 'leased' | 'verifying' | 'lockedByOther' | 'released';

export type LeaseBacking = 'page' | 'retained';

export type LeaseFailureKind = 'locked' | 'not_found' | 'network' | 'other';

export type LeaseEffect = 'claim' | 'verifyRetained';

export interface ActiveBuffer {
  activeItem: DatasetItem | undefined;
  backing: LeaseBacking;
  leaseState: LeasePhase;
}

export interface LeaseMachineState {
  buffer: ActiveBuffer;
  hasLease: boolean;
  claimedItemId: number | null;
  intentionallyReleased: Set<number>;
  retainedVerifiedId: number | null;
  lockState: LockState | null;
  reclaimInFlight: boolean;
  /** Item id that owns the in-flight idle auto-reclaim, so stale replies cannot clear another item. */
  reclaimItemId: number | null;
  /** True after a transient (non-lock) heartbeat failure; editing stays read-only until re-verified. */
  needsRevalidation: boolean;
  /** Terminal missing/invalid lease (e.g. claim/revalidation 404): stays read-only, not reviewable. */
  leaseInvalid: boolean;
  /** Last active item id whose activation was evaluated; distinguishes reselect from status change. */
  lastClaimItemId: number | null;
}

export type LeaseEvent =
  | { type: 'reset' }
  | { type: 'activate'; item: DatasetItem | undefined; backing: LeaseBacking }
  | { type: 'claimSucceeded'; itemId: number; retained: boolean }
  | {
      type: 'claimFailed';
      itemId: number;
      backing: LeaseBacking;
      failure: LeaseFailureKind;
      lock?: LockState | null;
    }
  | {
      type: 'heartbeatFailed';
      itemId: number;
      failure: LeaseFailureKind;
      lock?: LockState | null;
    }
  | { type: 'heartbeatSucceeded'; itemId: number }
  | { type: 'reclaimStarted'; itemId?: number }
  | { type: 'reclaimFinished'; itemId?: number }
  | { type: 'adoptLease'; itemId: number; retained?: boolean }
  | { type: 'markIntentionalRelease'; itemId: number }
  | { type: 'clearLease'; itemId?: number }
  | { type: 'markLeaseInvalid'; itemId: number }
  | { type: 'setLeaseHeld'; itemId: number }
  | { type: 'itemLocked'; lock: LockState; itemId?: number }
  | { type: 'externalLock'; itemId: number; lock: LockState }
  | { type: 'clearLock' }
  | { type: 'retainedSnapshotCleared'; itemId?: number };

export interface LeaseTransition {
  state: LeaseMachineState;
  effects: LeaseEffect[];
}

export function createLeaseMachineState(): LeaseMachineState {
  return {
    buffer: { activeItem: undefined, backing: 'page', leaseState: 'idle' },
    hasLease: false,
    claimedItemId: null,
    intentionallyReleased: new Set(),
    retainedVerifiedId: null,
    lockState: null,
    reclaimInFlight: false,
    reclaimItemId: null,
    needsRevalidation: false,
    leaseInvalid: false,
    lastClaimItemId: null,
  };
}

export function isStatusBlocked(status: string | undefined): boolean {
  return status === 'in_review' || status === 'approved';
}

function withReleaseMarker(set: Set<number>, itemId: number): Set<number> {
  if (set.has(itemId)) return set;
  const next = new Set(set);
  next.add(itemId);
  return next;
}

function withoutReleaseMarker(set: Set<number>, itemId: number): Set<number> {
  if (!set.has(itemId)) return set;
  const next = new Set(set);
  next.delete(itemId);
  return next;
}

function sameLock(a: LockState | null, b: LockState): boolean {
  return Boolean(a && a.owner === b.owner && a.sameUserOtherTab === b.sameUserOtherTab && a.expiresAt === b.expiresAt);
}

export function reduceLease(state: LeaseMachineState, event: LeaseEvent): LeaseTransition {
  switch (event.type) {
    case 'reset':
      return { state: createLeaseMachineState(), effects: [] };

    case 'activate': {
      const { item, backing } = event;
      if (!item) {
        // Selection cleared: no active buffer, so drop any lease belief/lock ownership too.
        return {
          state: {
            ...state,
            buffer: { activeItem: undefined, backing: 'page', leaseState: 'idle' },
            hasLease: false,
            claimedItemId: null,
            retainedVerifiedId: null,
            lockState: null,
            reclaimInFlight: false,
            reclaimItemId: null,
            needsRevalidation: false,
            leaseInvalid: false,
            lastClaimItemId: null,
          },
          effects: [],
        };
      }
      const itemId = item.id;
      const selectionChanged = state.lastClaimItemId !== itemId;
      const base: LeaseMachineState = {
        ...state,
        buffer: { ...state.buffer, activeItem: item, backing },
        reclaimInFlight: selectionChanged ? false : state.reclaimInFlight,
        reclaimItemId: selectionChanged ? null : state.reclaimItemId,
        needsRevalidation: false,
        leaseInvalid: false,
        lastClaimItemId: itemId,
      };

      const blocked = isStatusBlocked(item.status);
      const approved = item.status === 'approved';

      // A page-backed item we already hold is trusted without another claim — except approved,
      // which is strictly view-only and must never keep/re-acquire a lease. Retained snapshots are
      // never trusted here: their off-page lock fields are stale and need server verification.
      // in_review keeps its page lease when held / claims on selection so the review queue lease
      // coordinates concurrent reviewers; annotation editing stays read-only via the status guard.
      if (backing === 'page' && state.hasLease && state.claimedItemId === itemId && !approved) {
        return {
          state: {
            ...base,
            buffer: { ...base.buffer, leaseState: 'leased' },
            lockState: null,
            retainedVerifiedId: null,
          },
          effects: [],
        };
      }

      const wasReleased = state.intentionallyReleased.has(itemId);

      if (backing === 'retained') {
        // Deliberately handed off (submit / review / rollback) or awaiting review / approved:
        // never re-claim or delete the release marker.
        if (wasReleased || blocked) {
          const claimedMatches = state.claimedItemId === itemId;
          return {
            state: {
              ...base,
              buffer: { ...base.buffer, leaseState: 'released' },
              hasLease: claimedMatches ? false : state.hasLease,
              claimedItemId: claimedMatches ? null : state.claimedItemId,
              retainedVerifiedId: null,
            },
            effects: [],
          };
        }
        return {
          state: {
            ...base,
            // The off-page lock fields are stale; verification must not trust the old local lease
            // belief (otherwise a failed verify could be mistaken for a held lease).
            hasLease: false,
            claimedItemId: state.claimedItemId === itemId ? null : state.claimedItemId,
            buffer: { ...base.buffer, leaseState: 'verifying' },
            intentionallyReleased: withoutReleaseMarker(state.intentionallyReleased, itemId),
            retainedVerifiedId: null,
          },
          effects: ['verifyRetained'],
        };
      }

      // Approved items are view-only: drop any local lease belief and never claim/re-claim.
      if (approved) {
        const claimedMatches = state.claimedItemId === itemId;
        return {
          state: {
            ...base,
            buffer: { ...base.buffer, leaseState: 'released' },
            hasLease: claimedMatches ? false : state.hasLease,
            claimedItemId: claimedMatches ? null : state.claimedItemId,
            retainedVerifiedId: null,
          },
          effects: [],
        };
      }

      // Status changed to in_review on the same item we just submitted: keep the release marker
      // and stay in the released phase. Explicitly selecting the item again claims a review lease.
      if (wasReleased && blocked && !selectionChanged) {
        const claimedMatches = state.claimedItemId === itemId;
        return {
          state: {
            ...base,
            buffer: { ...base.buffer, leaseState: 'released' },
            hasLease: claimedMatches ? false : state.hasLease,
            claimedItemId: claimedMatches ? null : state.claimedItemId,
            retainedVerifiedId: null,
          },
          effects: [],
        };
      }

      return {
        state: {
          ...base,
          buffer: { ...base.buffer, leaseState: 'claiming' },
          intentionallyReleased: withoutReleaseMarker(state.intentionallyReleased, itemId),
          retainedVerifiedId: null,
        },
        effects: ['claim'],
      };
    }

    case 'claimSucceeded': {
      // Ignore stale/out-of-scope claim responses: only the currently active item may mutate lease state.
      if (state.buffer.activeItem?.id !== event.itemId) return { state, effects: [] };
      const retainedVerifiedId = event.retained ? event.itemId : state.retainedVerifiedId;
      return {
        state: {
          ...state,
          hasLease: true,
          claimedItemId: event.itemId,
          lockState: null,
          retainedVerifiedId,
          needsRevalidation: false,
          leaseInvalid: false,
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };
    }

    case 'claimFailed': {
      // A delayed failure for another item must not mark/lock the active item.
      if (state.buffer.activeItem?.id !== event.itemId) return { state, effects: [] };
      const claimedMatches = state.claimedItemId === event.itemId;
      const retainedVerifiedId =
        state.retainedVerifiedId === event.itemId ? null : state.retainedVerifiedId;
      if (event.failure === 'locked') {
        const lockState = event.lock ?? { owner: '', sameUserOtherTab: false, expiresAt: 0 };
        return {
          state: {
            ...state,
            hasLease: false,
            claimedItemId: claimedMatches ? null : state.claimedItemId,
            retainedVerifiedId,
            lockState,
            needsRevalidation: false,
            leaseInvalid: false,
            buffer: { ...state.buffer, leaseState: 'lockedByOther' },
          },
          effects: [],
        };
      }
      // A missing item is terminal: stay read-only (`released`) instead of falling back to `idle`
      // where the buffer would become editable again.
      const leaseState = event.failure === 'not_found' ? 'released' : 'idle';
      return {
        state: {
          ...state,
          hasLease: false,
          claimedItemId: claimedMatches ? null : state.claimedItemId,
          retainedVerifiedId,
          lockState: event.backing === 'retained' ? null : state.lockState,
          needsRevalidation: false,
          leaseInvalid: event.failure === 'not_found',
          buffer: { ...state.buffer, leaseState },
        },
        effects: [],
      };
    }

    case 'heartbeatFailed': {
      // Heartbeats only apply to the active item and only while it is the claimed item.
      if (state.buffer.activeItem?.id !== event.itemId) return { state, effects: [] };
      const claimedMatches = state.claimedItemId === event.itemId;
      if (!claimedMatches) return { state, effects: [] };
      const retainedVerifiedId =
        state.retainedVerifiedId === event.itemId ? null : state.retainedVerifiedId;
      if (event.failure === 'locked') {
        const lockState = event.lock ?? { owner: '', sameUserOtherTab: false, expiresAt: 0 };
        return {
          state: {
            ...state,
            hasLease: false,
            claimedItemId: null,
            retainedVerifiedId,
            lockState,
            needsRevalidation: false,
            buffer: { ...state.buffer, leaseState: 'lockedByOther' },
          },
          effects: [],
        };
      }
      const transient = event.failure !== 'not_found';
      return {
        state: {
          ...state,
          hasLease: false,
          claimedItemId: null,
          retainedVerifiedId,
          // Invalid lease: keep the buffer read-only (`released`) until a guarded revalidation
          // succeeds, instead of falling back to `idle` where the canvas would stay editable.
          needsRevalidation: transient,
          leaseInvalid: !transient,
          buffer: { ...state.buffer, leaseState: 'released' },
        },
        effects: [],
      };
    }

    case 'heartbeatSucceeded': {
      if (state.buffer.activeItem?.id !== event.itemId || state.claimedItemId !== event.itemId) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          hasLease: true,
          needsRevalidation: false,
          leaseInvalid: false,
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };
    }

    case 'reclaimStarted':
      if (state.reclaimInFlight && event.itemId !== undefined && state.reclaimItemId === event.itemId) {
        return { state, effects: [] };
      }
      if (state.reclaimInFlight && event.itemId === undefined && state.reclaimItemId === null) {
        return { state, effects: [] };
      }
      return {
        state: { ...state, reclaimInFlight: true, reclaimItemId: event.itemId ?? null },
        effects: [],
      };

    case 'reclaimFinished':
      if (!state.reclaimInFlight) return { state, effects: [] };
      if (event.itemId !== undefined && state.reclaimItemId !== event.itemId) {
        return { state, effects: [] };
      }
      return { state: { ...state, reclaimInFlight: false, reclaimItemId: null }, effects: [] };

    case 'adoptLease': {
      const retainedVerifiedId =
        event.retained && state.buffer.activeItem?.id === event.itemId
          ? event.itemId
          : state.retainedVerifiedId;
      return {
        state: {
          ...state,
          hasLease: true,
          claimedItemId: event.itemId,
          intentionallyReleased: withoutReleaseMarker(state.intentionallyReleased, event.itemId),
          lockState: null,
          retainedVerifiedId,
          needsRevalidation: false,
          leaseInvalid: false,
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };
    }

    case 'markIntentionalRelease': {
      const matchesActive = state.buffer.activeItem?.id === event.itemId;
      return {
        state: {
          ...state,
          intentionallyReleased: withReleaseMarker(state.intentionallyReleased, event.itemId),
          needsRevalidation: matchesActive ? false : state.needsRevalidation,
          leaseInvalid: matchesActive ? false : state.leaseInvalid,
        },
        effects: [],
      };
    }

    case 'clearLease': {
      const matches = event.itemId === undefined || state.claimedItemId === event.itemId;
      const retainedVerifiedId =
        event.itemId === undefined
          ? null
          : state.retainedVerifiedId === event.itemId
            ? null
            : state.retainedVerifiedId;
      const phase = state.buffer.leaseState;
      const leaseState =
        matches && (phase === 'leased' || phase === 'claiming' || phase === 'verifying')
          ? 'idle'
          : phase;
      return {
        state: {
          ...state,
          hasLease: matches ? false : state.hasLease,
          claimedItemId: matches ? null : state.claimedItemId,
          retainedVerifiedId,
          needsRevalidation: matches ? false : state.needsRevalidation,
          leaseInvalid: matches ? false : state.leaseInvalid,
          buffer: { ...state.buffer, leaseState },
        },
        effects: [],
      };
    }

    case 'markLeaseInvalid': {
      if (state.buffer.activeItem?.id !== event.itemId) return { state, effects: [] };
      const claimedMatches = state.claimedItemId === event.itemId;
      return {
        state: {
          ...state,
          hasLease: false,
          claimedItemId: claimedMatches ? null : state.claimedItemId,
          retainedVerifiedId:
            state.retainedVerifiedId === event.itemId ? null : state.retainedVerifiedId,
          lockState: null,
          needsRevalidation: false,
          leaseInvalid: true,
          buffer: { ...state.buffer, leaseState: 'released' },
        },
        effects: [],
      };
    }

    case 'setLeaseHeld':
      // Only the active buffer may be granted a lease. A late response for a previous item must
      // never turn the currently active item into leased.
      if (state.buffer.activeItem?.id !== event.itemId) return { state, effects: [] };
      // A guarded revalidation/terminal missing lease must not be bypassed by an ordinary save
      // response calling markLeaseHeld.
      if (state.needsRevalidation || state.leaseInvalid) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          hasLease: true,
          claimedItemId: event.itemId,
          needsRevalidation: false,
          leaseInvalid: false,
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };

    case 'itemLocked': {
      const matches = event.itemId === undefined || state.claimedItemId === event.itemId;
      return {
        state: {
          ...state,
          hasLease: false,
          claimedItemId: matches ? null : state.claimedItemId,
          lockState: event.lock,
          needsRevalidation: false,
          leaseInvalid: false,
          buffer: { ...state.buffer, leaseState: 'lockedByOther' },
        },
        effects: [],
      };
    }

    case 'externalLock':
      return {
        state: {
          ...state,
          hasLease: false,
          claimedItemId: null,
          lockState: sameLock(state.lockState, event.lock) ? state.lockState : event.lock,
          needsRevalidation: false,
          buffer: { ...state.buffer, leaseState: 'lockedByOther' },
        },
        effects: [],
      };

    case 'clearLock': {
      if (state.lockState === null && state.buffer.leaseState !== 'lockedByOther') {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          lockState: null,
          buffer: {
            ...state.buffer,
            leaseState: state.buffer.leaseState === 'lockedByOther' ? 'idle' : state.buffer.leaseState,
          },
        },
        effects: [],
      };
    }

    case 'retainedSnapshotCleared': {
      if (event.itemId === undefined) {
        if (state.retainedVerifiedId === null) return { state, effects: [] };
        return { state: { ...state, retainedVerifiedId: null }, effects: [] };
      }
      if (state.retainedVerifiedId !== event.itemId) return { state, effects: [] };
      return { state: { ...state, retainedVerifiedId: null }, effects: [] };
    }

    default:
      return { state, effects: [] };
  }
}
