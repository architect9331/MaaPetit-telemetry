import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../../../api/client';
import type { DatasetItem } from '../../../../../api/types';
import { classifySubmitError } from '../conflict';

function makeItem(overrides: Partial<DatasetItem> = {}): DatasetItem {
  return {
    id: 7,
    dataset_id: 'ds1',
    token: 't',
    image_token: 'img',
    mask_token: '',
    name: 'a.png',
    split: 'train',
    width: 640,
    height: 480,
    status: 'in_review',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    annotation_version: 3,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
    ...overrides,
  };
}

describe('classifySubmitError', () => {
  it('classifies 409 status_conflict with its refreshed item', () => {
    const item = makeItem({ status: 'approved' });
    const result = classifySubmitError(
      new ApiError('conflict', 409, { error: 'status_conflict', item }),
    );
    expect(result).toEqual({ kind: 'status_conflict', item });
  });

  it('classifies 409 version_conflict and prefers server_version', () => {
    const item = makeItem({ annotation_version: 5 });
    const result = classifySubmitError(
      new ApiError('conflict', 409, { error: 'version_conflict', item, server_version: 4 }),
    );
    expect(result).toEqual({ kind: 'version_conflict', item, serverVersion: 4 });
  });

  it('falls back to the item annotation_version when server_version is absent', () => {
    const item = makeItem({ annotation_version: 5 });
    const result = classifySubmitError(
      new ApiError('conflict', 409, { error: 'version_conflict', item }),
    );
    expect(result).toEqual({ kind: 'version_conflict', item, serverVersion: 5 });
  });

  it('classifies 409 item_locked and extracts lock ownership', () => {
    const result = classifySubmitError(
      new ApiError('locked', 409, {
        error: 'item_locked',
        lock_owner: 'bob',
        same_user_other_tab: true,
        lock_expires_at: 12345,
      }),
    );
    expect(result).toEqual({
      kind: 'item_locked',
      lock: { owner: 'bob', sameUserOtherTab: true, expiresAt: 12345 },
    });
  });

  it('uses safe defaults for an item_locked payload without lock metadata', () => {
    const result = classifySubmitError(new ApiError('locked', 409, { error: 'item_locked' }));
    expect(result).toEqual({
      kind: 'item_locked',
      lock: { owner: '', sameUserOtherTab: false, expiresAt: 0 },
    });
  });

  it('treats missing-item conflicts, 500s and network failures as other', () => {
    expect(classifySubmitError(new ApiError('conflict', 409, { error: 'version_conflict' }))).toEqual({
      kind: 'other',
    });
    expect(classifySubmitError(new ApiError('conflict', 409, { error: 'status_conflict' }))).toEqual({
      kind: 'other',
    });
    expect(classifySubmitError(new ApiError('boom', 500, { error: 'internal' }))).toEqual({
      kind: 'other',
    });
    expect(classifySubmitError(new Error('network down'))).toEqual({ kind: 'other' });
    expect(classifySubmitError(null)).toEqual({ kind: 'other' });
  });
});
