import { describe, expect, it } from 'vitest';
import type { DatasetItem } from '../../../../../api/types';
import {
  createLeaseMachineState,
  isStatusBlocked,
  reduceLease,
} from '../leaseMachine';
import type { LeaseEvent, LeaseMachineState } from '../leaseMachine';

function makeItem(overrides: Partial<DatasetItem> = {}): DatasetItem {
  return {
    id: 1,
    dataset_id: 'ds1',
    token: 't1',
    image_token: 'img1',
    mask_token: '',
    name: 'a.png',
    split: 'train',
    width: 640,
    height: 480,
    status: 'pending',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    annotation_version: 1,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
    ...overrides,
  };
}

function run(state: LeaseMachineState, ...events: LeaseEvent[]) {
  let current = state;
  let effects: string[] = [];
  for (const event of events) {
    const next = reduceLease(current, event);
    current = next.state;
    effects = next.effects;
  }
  return { state: current, effects };
}

describe('leaseMachine', () => {
  it('starts idle and reset clears every lease field', () => {
    const initial = createLeaseMachineState();
    expect(initial.buffer.leaseState).toBe('idle');
    expect(initial.hasLease).toBe(false);

    const active = run(
      initial,
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
      { type: 'markIntentionalRelease', itemId: 1 },
      { type: 'itemLocked', lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 1 }, itemId: 1 },
    ).state;
    const reset = reduceLease(active, { type: 'reset' });
    expect(reset.effects).toEqual([]);
    expect(reset.state.buffer.leaseState).toBe('idle');
    expect(reset.state.hasLease).toBe(false);
    expect(reset.state.claimedItemId).toBeNull();
    expect(reset.state.intentionallyReleased.size).toBe(0);
    expect(reset.state.retainedVerifiedId).toBeNull();
    expect(reset.state.lockState).toBeNull();
  });

  it('claims a page-backed selection and trusts a held page lease without re-claiming', () => {
    const item = makeItem();
    const activated = reduceLease(createLeaseMachineState(), {
      type: 'activate',
      item,
      backing: 'page',
    });
    expect(activated.effects).toEqual(['claim']);
    expect(activated.state.buffer.leaseState).toBe('claiming');

    const leased = reduceLease(activated.state, {
      type: 'claimSucceeded',
      itemId: 1,
      retained: false,
    }).state;
    expect(leased.hasLease).toBe(true);
    expect(leased.claimedItemId).toBe(1);
    expect(leased.buffer.leaseState).toBe('leased');

    const trusted = reduceLease(leased, { type: 'activate', item, backing: 'page' });
    expect(trusted.effects).toEqual([]);
    expect(trusted.state.buffer.leaseState).toBe('leased');
  });

  it('always verifies retained snapshots even when a local lease belief exists', () => {
    const item = makeItem();
    const leased = run(
      createLeaseMachineState(),
      { type: 'activate', item, backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
    ).state;

    const retained = reduceLease(leased, { type: 'activate', item, backing: 'retained' });
    expect(retained.effects).toEqual(['verifyRetained']);
    expect(retained.state.buffer.leaseState).toBe('verifying');
    expect(retained.state.retainedVerifiedId).toBeNull();

    const verified = reduceLease(retained.state, {
      type: 'claimSucceeded',
      itemId: 1,
      retained: true,
    }).state;
    expect(verified.retainedVerifiedId).toBe(1);
    expect(verified.buffer.leaseState).toBe('leased');

    const cleared = reduceLease(verified, { type: 'retainedSnapshotCleared', itemId: 1 }).state;
    expect(cleared.retainedVerifiedId).toBeNull();
  });

  it('keeps a handed-off released item read-only until explicitly reselected', () => {
    const pending = makeItem();
    const reviewed = makeItem({ status: 'in_review' });
    const other = makeItem({ id: 2 });

    let state = run(
      createLeaseMachineState(),
      { type: 'activate', item: pending, backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
      { type: 'markIntentionalRelease', itemId: 1 },
      { type: 'clearLease', itemId: 1 },
    ).state;

    // Same selection changes status in_review: release marker stays and lease is dropped.
    const sameSelection = reduceLease(state, { type: 'activate', item: reviewed, backing: 'page' });
    expect(sameSelection.effects).toEqual([]);
    expect(sameSelection.state.buffer.leaseState).toBe('released');
    expect(sameSelection.state.hasLease).toBe(false);
    expect(sameSelection.state.intentionallyReleased.has(1)).toBe(true);

    state = sameSelection.state;
    // Switch away to item 2, then explicitly select item 1 again: it claims like a fresh item.
    const selectedOther = run(
      state,
      { type: 'activate', item: other, backing: 'page' },
      { type: 'claimSucceeded', itemId: 2, retained: false },
    ).state;
    const reselected = reduceLease(selectedOther, {
      type: 'activate',
      item: reviewed,
      backing: 'page',
    });
    expect(reselected.effects).toEqual(['claim']);
    expect(reselected.state.buffer.leaseState).toBe('claiming');
    expect(reselected.state.intentionallyReleased.has(1)).toBe(false);
  });

  it('does not let a stale retained verification mark another active item verified', () => {
    const item1 = makeItem();
    const item2 = makeItem({ id: 2, name: 'b.png' });
    const verifying = reduceLease(
      run(
        createLeaseMachineState(),
        { type: 'activate', item: item1, backing: 'page' },
        { type: 'claimSucceeded', itemId: 1, retained: false },
      ).state,
      { type: 'activate', item: item1, backing: 'retained' },
    );
    expect(verifying.effects).toEqual(['verifyRetained']);

    // Switch to item 2 while item 1's retained verification is in flight.
    const switched = reduceLease(verifying.state, { type: 'activate', item: item2, backing: 'page' });
    expect(switched.effects).toEqual(['claim']);
    expect(switched.state.retainedVerifiedId).toBeNull();

    // A delayed retained result for item 1 must not verify the active item 2.
    const late = reduceLease(switched.state, {
      type: 'claimSucceeded',
      itemId: 1,
      retained: true,
    }).state;
    expect(late.retainedVerifiedId).toBeNull();
  });

  it('takes over a 409 lock conflict via adoptLease', () => {
    const locked = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      {
        type: 'claimFailed',
        itemId: 1,
        backing: 'page',
        failure: 'locked',
        lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 999 },
      },
    ).state;
    expect(locked.buffer.leaseState).toBe('lockedByOther');
    expect(locked.hasLease).toBe(false);
    expect(locked.lockState?.owner).toBe('bob');

    const adopted = reduceLease(locked, { type: 'adoptLease', itemId: 1 });
    expect(adopted.effects).toEqual([]);
    expect(adopted.state.buffer.leaseState).toBe('leased');
    expect(adopted.state.hasLease).toBe(true);
    expect(adopted.state.claimedItemId).toBe(1);
    expect(adopted.state.lockState).toBeNull();
  });

  it('recovers from a non-409 claim failure on the next claim attempt', () => {
    const failed = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimFailed', itemId: 1, backing: 'page', failure: 'network' },
    ).state;
    expect(failed.buffer.leaseState).toBe('idle');
    expect(failed.hasLease).toBe(false);
    expect(failed.claimedItemId).toBeNull();

    const retried = reduceLease(failed, { type: 'activate', item: makeItem(), backing: 'page' });
    expect(retried.effects).toEqual(['claim']);
    expect(retried.state.buffer.leaseState).toBe('claiming');
  });

  it('handles heartbeat success, lock loss and transient heartbeat failures', () => {
    const leased = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
    ).state;

    const wrongId = reduceLease(leased, { type: 'heartbeatFailed', itemId: 2, failure: 'network' });
    expect(wrongId.state).toEqual(leased);

    const network = reduceLease(leased, { type: 'heartbeatFailed', itemId: 1, failure: 'network' });
    expect(network.state.hasLease).toBe(false);
    expect(network.state.claimedItemId).toBeNull();
    expect(network.state.buffer.leaseState).toBe('idle');

    const locked = reduceLease(leased, {
      type: 'heartbeatFailed',
      itemId: 1,
      failure: 'locked',
      lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 10 },
    });
    expect(locked.state.buffer.leaseState).toBe('lockedByOther');
    expect(locked.state.lockState?.owner).toBe('bob');

    const renewed = reduceLease(leased, { type: 'heartbeatSucceeded', itemId: 1 });
    expect(renewed.state.hasLease).toBe(true);
    expect(renewed.state.buffer.leaseState).toBe('leased');
  });

  it('clears stale lock state on non-409 retained verification failure only', () => {
    const locked = run(
      createLeaseMachineState(),
      {
        type: 'itemLocked',
        itemId: 1,
        lock: { owner: 'stale', sameUserOtherTab: false, expiresAt: 1 },
      },
    ).state;

    const retainedFailed = reduceLease(locked, {
      type: 'claimFailed',
      itemId: 1,
      backing: 'retained',
      failure: 'not_found',
    }).state;
    expect(retainedFailed.lockState).toBeNull();
    expect(retainedFailed.hasLease).toBe(false);

    const pageLocked = reduceLease(locked, {
      type: 'claimFailed',
      itemId: 1,
      backing: 'page',
      failure: 'locked',
      lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 5 },
    }).state;
    const pageFailed = reduceLease(pageLocked, {
      type: 'claimFailed',
      itemId: 1,
      backing: 'page',
      failure: 'network',
    }).state;
    expect(pageFailed.lockState?.owner).toBe('bob');
    expect(pageFailed.buffer.leaseState).toBe('idle');
  });

  it('clears lease and lock belief when selection clears via activate(undefined)', () => {
    const leased = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
    ).state;
    expect(leased.hasLease).toBe(true);
    expect(leased.claimedItemId).toBe(1);

    const withReleaseMarker = reduceLease(leased, {
      type: 'markIntentionalRelease',
      itemId: 1,
    }).state;
    const cleared = reduceLease(withReleaseMarker, {
      type: 'activate',
      item: undefined,
      backing: 'page',
    });
    expect(cleared.effects).toEqual([]);
    expect(cleared.state.buffer.activeItem).toBeUndefined();
    expect(cleared.state.buffer.leaseState).toBe('idle');
    expect(cleared.state.hasLease).toBe(false);
    expect(cleared.state.claimedItemId).toBeNull();
    expect(cleared.state.retainedVerifiedId).toBeNull();
    expect(cleared.state.lockState).toBeNull();
    expect(cleared.state.lastClaimItemId).toBeNull();
    // Release markers are history, not active lease belief; keep them across deselection.
    expect(cleared.state.intentionallyReleased.has(1)).toBe(true);

    const locked = run(
      leased,
      { type: 'itemLocked', itemId: 1, lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 1 } },
      { type: 'activate', item: undefined, backing: 'page' },
    ).state;
    expect(locked.lockState).toBeNull();
    expect(locked.buffer.leaseState).toBe('idle');
    expect(locked.hasLease).toBe(false);
  });

  it('classifies blocked statuses consistently', () => {
    expect(isStatusBlocked('in_review')).toBe(true);
    expect(isStatusBlocked('approved')).toBe(true);
    expect(isStatusBlocked('pending')).toBe(false);
    expect(isStatusBlocked('')).toBe(false);
    expect(isStatusBlocked(undefined)).toBe(false);
  });
});
