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
  | { type: 'reclaimStarted' }
  | { type: 'reclaimFinished' }
  | { type: 'adoptLease'; itemId: number; retained?: boolean }
  | { type: 'markIntentionalRelease'; itemId: number }
  | { type: 'clearLease'; itemId?: number }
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
        lastClaimItemId: itemId,
      };

      // A page-backed item we already hold is trusted without another claim. Retained snapshots
      // are never trusted here: their off-page lock fields are stale and need server verification.
      if (backing === 'page' && state.hasLease && state.claimedItemId === itemId) {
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
      const blocked = isStatusBlocked(item.status);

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
            buffer: { ...base.buffer, leaseState: 'verifying' },
            intentionallyReleased: withoutReleaseMarker(state.intentionallyReleased, itemId),
            retainedVerifiedId: null,
          },
          effects: ['verifyRetained'],
        };
      }

      // Status changed to in_review/approved on the same item we just submitted: keep the release
      // marker and stay read-only. Explicitly selecting the item again claims as before.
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
      const retainedVerifiedId =
        event.retained && state.buffer.activeItem?.id === event.itemId
          ? event.itemId
          : state.retainedVerifiedId;
      return {
        state: {
          ...state,
          hasLease: true,
          claimedItemId: event.itemId,
          lockState: null,
          retainedVerifiedId,
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };
    }

    case 'claimFailed': {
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
            buffer: { ...state.buffer, leaseState: 'lockedByOther' },
          },
          effects: [],
        };
      }
      return {
        state: {
          ...state,
          hasLease: false,
          claimedItemId: claimedMatches ? null : state.claimedItemId,
          retainedVerifiedId,
          lockState: event.backing === 'retained' ? null : state.lockState,
          buffer: { ...state.buffer, leaseState: 'idle' },
        },
        effects: [],
      };
    }

    case 'heartbeatFailed': {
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
            buffer: { ...state.buffer, leaseState: 'lockedByOther' },
          },
          effects: [],
        };
      }
      return {
        state: {
          ...state,
          hasLease: claimedMatches ? false : state.hasLease,
          claimedItemId: claimedMatches ? null : state.claimedItemId,
          retainedVerifiedId,
          buffer: { ...state.buffer, leaseState: claimedMatches ? 'idle' : state.buffer.leaseState },
        },
        effects: [],
      };
    }

    case 'heartbeatSucceeded': {
      if (state.claimedItemId !== event.itemId) return { state, effects: [] };
      return {
        state: {
          ...state,
          hasLease: true,
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };
    }

    case 'reclaimStarted':
      if (state.reclaimInFlight) return { state, effects: [] };
      return { state: { ...state, reclaimInFlight: true }, effects: [] };

    case 'reclaimFinished':
      if (!state.reclaimInFlight) return { state, effects: [] };
      return { state: { ...state, reclaimInFlight: false }, effects: [] };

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
          buffer: { ...state.buffer, leaseState: 'leased' },
        },
        effects: [],
      };
    }

    case 'markIntentionalRelease':
      return {
        state: {
          ...state,
          intentionallyReleased: withReleaseMarker(state.intentionallyReleased, event.itemId),
        },
        effects: [],
      };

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
          buffer: { ...state.buffer, leaseState },
        },
        effects: [],
      };
    }

    case 'setLeaseHeld':
      return {
        state: {
          ...state,
          hasLease: true,
          claimedItemId: event.itemId,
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
