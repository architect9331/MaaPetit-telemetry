import { describe, expect, it } from 'vitest';
import type { DatasetItem } from '../../../../../api/types';
import {
  createLeaseMachineState,
  isStatusBlocked,
  reduceLease,
} from '../leaseMachine';
import type { LeaseEvent, LeaseMachineState } from '../leaseMachine';
import { getAnnotationReadOnlyInfo, getReviewReadiness } from '../leaseUtils';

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
    // The old page-held lease belief must not survive into retained verification, otherwise a
    // failed verify would be mistaken for a still-held lease by async catch guards.
    expect(retained.state.hasLease).toBe(false);
    expect(retained.state.claimedItemId).toBeNull();

    const verified = reduceLease(retained.state, {
      type: 'claimSucceeded',
      itemId: 1,
      retained: true,
    }).state;
    expect(verified.hasLease).toBe(true);
    expect(verified.claimedItemId).toBe(1);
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
    // The late response must not overwrite item 2's in-flight claim either.
    expect(late).toEqual(switched.state);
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
    expect(network.state.needsRevalidation).toBe(true);
    // Transient failure invalidates the lease into a read-only phase instead of editable idle.
    expect(network.state.buffer.leaseState).toBe('released');

    const notFound = reduceLease(leased, { type: 'heartbeatFailed', itemId: 1, failure: 'not_found' });
    expect(notFound.state.buffer.leaseState).toBe('released');
    expect(notFound.state.needsRevalidation).toBe(false);
    expect(notFound.state.leaseInvalid).toBe(true);
    expect(notFound.state.hasLease).toBe(false);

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

  it('ignores stale heartbeat failures/successes and unclaimed lock conflicts', () => {
    const leased = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
    ).state;

    // A response for another item must not mark the active item locked or unlocked.
    const staleLocked = reduceLease(leased, {
      type: 'heartbeatFailed',
      itemId: 2,
      failure: 'locked',
      lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 10 },
    });
    expect(staleLocked.state).toEqual(leased);

    const staleSuccess = reduceLease(leased, { type: 'heartbeatSucceeded', itemId: 2 });
    expect(staleSuccess.state).toEqual(leased);

    // Even a matching item id must not turn into lockedByOther when it is not our claimed item.
    const unclaimed = reduceLease(
      reduceLease(createLeaseMachineState(), { type: 'activate', item: makeItem(), backing: 'page' }).state,
      { type: 'clearLease', itemId: 1 },
    ).state;
    const lockedWhileUnclaimed = reduceLease(unclaimed, {
      type: 'heartbeatFailed',
      itemId: 1,
      failure: 'locked',
      lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 10 },
    });
    expect(lockedWhileUnclaimed.state).toEqual(unclaimed);

    const failedWhileUnclaimed = reduceLease(unclaimed, {
      type: 'heartbeatFailed',
      itemId: 1,
      failure: 'network',
    });
    expect(failedWhileUnclaimed.state).toEqual(unclaimed);
  });

  it('ignores stale claim failures for another item', () => {
    const active2 = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem({ id: 2, name: 'b.png' }), backing: 'page' },
      { type: 'claimSucceeded', itemId: 2, retained: false },
    ).state;
    const late = reduceLease(active2, {
      type: 'claimFailed',
      itemId: 1,
      backing: 'page',
      failure: 'locked',
      lock: { owner: 'bob', sameUserOtherTab: false, expiresAt: 10 },
    }).state;
    expect(late).toEqual(active2);
  });

  it('treats approved items as view-only without claiming or keeping a lease', () => {
    const approved = makeItem({ status: 'approved' });
    const fresh = reduceLease(createLeaseMachineState(), {
      type: 'activate',
      item: approved,
      backing: 'page',
    });
    expect(fresh.effects).toEqual([]);
    expect(fresh.state.buffer.leaseState).toBe('released');
    expect(fresh.state.hasLease).toBe(false);
    expect(fresh.state.claimedItemId).toBeNull();

    // A locally held lease is dropped when the same item becomes approved.
    const leased = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
    ).state;
    const approvedSame = reduceLease(leased, {
      type: 'activate',
      item: approved,
      backing: 'page',
    });
    expect(approvedSame.effects).toEqual([]);
    expect(approvedSame.state.buffer.leaseState).toBe('released');
    expect(approvedSame.state.hasLease).toBe(false);
    expect(approvedSame.state.claimedItemId).toBeNull();

    // Reselecting approved after another item also never claims.
    const other = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem({ id: 2, name: 'b.png' }), backing: 'page' },
      { type: 'claimSucceeded', itemId: 2, retained: false },
    ).state;
    const reselected = reduceLease(other, {
      type: 'activate',
      item: approved,
      backing: 'page',
    });
    expect(reselected.effects).toEqual([]);
    expect(reselected.state.buffer.leaseState).toBe('released');
  });

  it('keeps review-queue claiming behavior for page-backed in_review items', () => {
    const inReview = makeItem({ status: 'in_review' });
    const activated = reduceLease(createLeaseMachineState(), {
      type: 'activate',
      item: inReview,
      backing: 'page',
    });
    expect(activated.effects).toEqual(['claim']);
    expect(activated.state.buffer.leaseState).toBe('claiming');

    const leased = reduceLease(activated.state, {
      type: 'claimSucceeded',
      itemId: 1,
      retained: false,
    }).state;
    const trusted = reduceLease(leased, {
      type: 'activate',
      item: inReview,
      backing: 'page',
    });
    expect(trusted.effects).toEqual([]);
    expect(trusted.state.buffer.leaseState).toBe('leased');
  });

  it('clears stale lock state on non-409 retained verification failure only', () => {
    const locked = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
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

  it('derives annotation read-only with complete reasons', () => {
    expect(
      getAnnotationReadOnlyInfo({
        status: 'pending',
        lockedByOther: false,
        retainedReadOnly: false,
        leaseState: 'leased',
      }),
    ).toEqual({ readOnly: false, statusBlocked: false, reasons: [] });

    expect(
      getAnnotationReadOnlyInfo({
        status: 'in_review',
        lockedByOther: false,
        retainedReadOnly: false,
        leaseState: 'leased',
      }),
    ).toEqual({ readOnly: true, statusBlocked: true, reasons: ['status'] });

    expect(
      getAnnotationReadOnlyInfo({
        status: 'pending',
        lockedByOther: true,
        retainedReadOnly: false,
        leaseState: 'released',
      }),
    ).toEqual({
      readOnly: true,
      statusBlocked: false,
      reasons: ['lockedByOther', 'released'],
    });

    expect(
      getAnnotationReadOnlyInfo({
        status: 'approved',
        lockedByOther: false,
        retainedReadOnly: true,
        leaseState: 'verifying',
      }),
    ).toEqual({
      readOnly: true,
      statusBlocked: true,
      reasons: ['status', 'retained'],
    });
  });
  it('scopes idle auto-reclaim ownership to its item and clears on item change', () => {
    let state = reduceLease(createLeaseMachineState(), {
      type: 'activate',
      item: makeItem(),
      backing: 'page',
    }).state;
    state = reduceLease(state, { type: 'reclaimStarted', itemId: 1 }).state;
    expect(state.reclaimInFlight).toBe(true);
    expect(state.reclaimItemId).toBe(1);

    const staleFinish = reduceLease(state, { type: 'reclaimFinished', itemId: 2 }).state;
    expect(staleFinish).toBe(state);

    const switched = reduceLease(state, {
      type: 'activate',
      item: makeItem({ id: 2, name: 'b.png' }),
      backing: 'page',
    }).state;
    expect(switched.reclaimInFlight).toBe(false);
    expect(switched.reclaimItemId).toBeNull();

    const finished = reduceLease(state, { type: 'reclaimFinished', itemId: 1 }).state;
    expect(finished.reclaimInFlight).toBe(false);
    expect(finished.reclaimItemId).toBeNull();
  });

  it('keeps a not_found claim failure terminal and read-only', () => {
    const failed = reduceLease(
      run(
        createLeaseMachineState(),
        { type: 'activate', item: makeItem(), backing: 'page' },
        { type: 'claimSucceeded', itemId: 1, retained: false },
      ).state,
      { type: 'claimFailed', itemId: 1, backing: 'page', failure: 'not_found' },
    ).state;
    expect(failed.hasLease).toBe(false);
    expect(failed.claimedItemId).toBeNull();
    expect(failed.needsRevalidation).toBe(false);
    expect(failed.leaseInvalid).toBe(true);
    expect(failed.buffer.leaseState).toBe('released');
  });

  it('keeps setLeaseHeld from resurrecting revalidating or terminal leases and ignores stale items', () => {
    const leased = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
    ).state;

    const revalidating = reduceLease(leased, {
      type: 'heartbeatFailed',
      itemId: 1,
      failure: 'network',
    }).state;
    expect(reduceLease(revalidating, { type: 'setLeaseHeld', itemId: 1 }).state).toBe(
      revalidating,
    );

    const invalid = reduceLease(leased, {
      type: 'heartbeatFailed',
      itemId: 1,
      failure: 'not_found',
    }).state;
    expect(invalid.leaseInvalid).toBe(true);
    expect(reduceLease(invalid, { type: 'setLeaseHeld', itemId: 1 }).state).toBe(invalid);

    // A late save response for another item cannot lease the active buffer.
    const released = reduceLease(leased, { type: 'clearLease', itemId: 1 }).state;
    expect(released.hasLease).toBe(false);
    const stale = reduceLease(released, { type: 'setLeaseHeld', itemId: 2 }).state;
    expect(stale).toBe(released);

    const restored = reduceLease(released, { type: 'setLeaseHeld', itemId: 1 }).state;
    expect(restored.hasLease).toBe(true);
    expect(restored.claimedItemId).toBe(1);
    expect(restored.buffer.leaseState).toBe('leased');
  });

  it('scopes markIntentionalRelease and markLeaseInvalid cleanup to the active item', () => {
    const item2 = makeItem({ id: 2, name: 'b.png' });
    const state = run(
      createLeaseMachineState(),
      { type: 'activate', item: makeItem(), backing: 'page' },
      { type: 'claimSucceeded', itemId: 1, retained: false },
      { type: 'activate', item: item2, backing: 'page' },
      { type: 'claimSucceeded', itemId: 2, retained: false },
      { type: 'heartbeatFailed', itemId: 2, failure: 'network' },
    ).state;
    expect(state.buffer.activeItem?.id).toBe(2);
    expect(state.needsRevalidation).toBe(true);

    // A late release for old item 1 records the marker but must not clear item 2's revalidation.
    const afterOldRelease = reduceLease(state, { type: 'markIntentionalRelease', itemId: 1 }).state;
    expect(afterOldRelease.needsRevalidation).toBe(true);
    expect(afterOldRelease.intentionallyReleased.has(1)).toBe(true);
    // Matching active item clears it.
    expect(
      reduceLease(afterOldRelease, { type: 'markIntentionalRelease', itemId: 2 }).state
        .needsRevalidation,
    ).toBe(false);

    const terminal = run(
      createLeaseMachineState(),
      { type: 'activate', item: item2, backing: 'page' },
      { type: 'claimSucceeded', itemId: 2, retained: false },
      { type: 'heartbeatFailed', itemId: 2, failure: 'not_found' },
    ).state;
    expect(terminal.leaseInvalid).toBe(true);
    expect(
      reduceLease(terminal, { type: 'markIntentionalRelease', itemId: 1 }).state.leaseInvalid,
    ).toBe(true);
    expect(
      reduceLease(terminal, { type: 'markIntentionalRelease', itemId: 2 }).state.leaseInvalid,
    ).toBe(false);

    // markLeaseInvalid for another item is a no-op; matching active item clears revalidation and
    // lock state and becomes terminal read-only.
    const revalidating = run(
      createLeaseMachineState(),
      { type: 'activate', item: item2, backing: 'page' },
      { type: 'claimSucceeded', itemId: 2, retained: false },
      { type: 'heartbeatFailed', itemId: 2, failure: 'network' },
    ).state;
    expect(reduceLease(revalidating, { type: 'markLeaseInvalid', itemId: 1 }).state).toBe(
      revalidating,
    );
    const marked = reduceLease(revalidating, { type: 'markLeaseInvalid', itemId: 2 }).state;
    expect(marked.leaseInvalid).toBe(true);
    expect(marked.needsRevalidation).toBe(false);
    expect(marked.hasLease).toBe(false);
    expect(marked.claimedItemId).toBeNull();
    expect(marked.lockState).toBeNull();
    expect(marked.buffer.leaseState).toBe('released');
  });

  it('does not clear revalidation when clearLease targets another item', () => {
    const invalid = reduceLease(
      run(
        createLeaseMachineState(),
        { type: 'activate', item: makeItem(), backing: 'page' },
        { type: 'claimSucceeded', itemId: 1, retained: false },
        { type: 'heartbeatFailed', itemId: 1, failure: 'network' },
      ).state,
      { type: 'clearLease', itemId: 2 },
    ).state;
    expect(invalid.needsRevalidation).toBe(true);
    expect(invalid.buffer.leaseState).toBe('released');
  });

  it('derives review readiness independently from annotation editability', () => {
    const base = {
      status: 'in_review',
      canvasReady: true,
      lockedByOther: false,
      retainedReadOnly: false,
      leaseState: 'leased' as const,
      needsRevalidation: false,
    };
    expect(getReviewReadiness(base)).toEqual({ canReview: true, blocked: false });
    expect(getReviewReadiness({ ...base, retainedReadOnly: true })).toEqual({
      canReview: false,
      blocked: true,
    });
    expect(getReviewReadiness({ ...base, needsRevalidation: true }).canReview).toBe(false);
    expect(getReviewReadiness({ ...base, needsRevalidation: true }).blocked).toBe(true);
    expect(getReviewReadiness({ ...base, leaseInvalid: true })).toEqual({
      canReview: false,
      blocked: true,
    });
    expect(getReviewReadiness({ ...base, leaseState: 'released', leaseInvalid: true }).canReview).toBe(
      false,
    );
    expect(getReviewReadiness({ ...base, leaseInvalid: false }).canReview).toBe(true);
    expect(getReviewReadiness({ ...base, lockedByOther: true }).canReview).toBe(false);
    expect(getReviewReadiness({ ...base, leaseState: 'verifying' }).canReview).toBe(false);
    expect(getReviewReadiness({ ...base, status: 'approved', leaseState: 'released' }).canReview).toBe(
      false,
    );
    expect(
      getReviewReadiness({ ...base, status: 'pending', leaseState: 'released' }).canReview,
    ).toBe(false);
  });

});
