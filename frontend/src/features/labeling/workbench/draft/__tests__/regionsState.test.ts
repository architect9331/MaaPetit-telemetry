import { describe, expect, it } from 'vitest';
import type { BrushMask, DatasetItem, SegPolygon, YoloBox } from '../../../../../api/types';
import type { LabelState, SaveSnapshot } from '../../types';
import { buildDraftBody } from '../saveDraft';
import {
  REGION_ID_RE,
  allRegionKeys,
  boxKey,
  brushKey,
  ensureBrushMaskIds,
  ensurePolygonIds,
  findBrushById,
  findPolygonById,
  generateRegionId,
  isTargetHidden,
  isTargetLocked,
  isValidRegionId,
  polygonKey,
  remapViewKeysAfterBoxDelete,
  removeTargetFromDraft,
  resolveTarget,
  shapeTargetKey,
  targetClass,
  targetsEqual,
} from '../regions';
import { cloneLabelState, draftFromItem } from '../state';

function makeItem(overrides: Partial<DatasetItem> = {}): DatasetItem {
  return {
    id: 7,
    dataset_id: 'ds1',
    token: 't',
    image_token: 'img',
    mask_token: '',
    name: 'a.png',
    split: 'train',
    width: 4,
    height: 2,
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

const box: YoloBox = { cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 };

function poly(id: string | undefined, cls = 0): SegPolygon {
  return {
    id,
    cls,
    points: [
      [0.1, 0.1],
      [0.5, 0.1],
      [0.3, 0.5],
    ],
  };
}

function brush(id: string | undefined, cls = 0, data = 'AAID'): BrushMask {
  return { id, cls, mask: { format: 'rle', width: 4, height: 1, data } };
}

describe('stable region ids and targets', () => {
  it('generates valid, unique region ids matching the backend regex', () => {
    const a = generateRegionId('poly');
    const b = generateRegionId('brush');
    expect(a).toMatch(/^poly_/);
    expect(b).toMatch(/^brush_/);
    expect(a).not.toBe(b);
    for (const id of [a, b]) {
      expect(id.length).toBeLessThanOrEqual(64);
      expect(REGION_ID_RE.test(id)).toBe(true);
      expect(isValidRegionId(id)).toBe(true);
    }
    expect(isValidRegionId('')).toBe(false);
    expect(isValidRegionId('bad id')).toBe(false);
    expect(isValidRegionId('bad/id')).toBe(false);
    expect(isValidRegionId('a'.repeat(65))).toBe(false);
    expect(isValidRegionId('a'.repeat(64))).toBe(true);
    expect(isValidRegionId(null)).toBe(false);
  });

  it('assigns ids to both polygons and brushes while preserving valid unique ids', () => {
    const used = new Set<string>();
    const polys = ensurePolygonIds(
      [poly('poly_keep'), poly('bad id!'), poly('poly_keep'), poly(undefined, 1)],
      used,
    );
    expect(polys[0].id).toBe('poly_keep');
    expect(polys[1].id).not.toBe('poly_keep');
    expect(polys[2].id).not.toBe('poly_keep');
    expect(new Set(polys.map((p) => p.id)).size).toBe(4);
    expect(polys.every((p) => isValidRegionId(p.id))).toBe(true);
    expect(polys[0].points).not.toBe((poly('poly_keep')).points);

    const brushes = ensureBrushMaskIds(
      [brush('poly_keep'), brush('brush_ok'), brush('bad id'), brush(undefined)],
      used,
    );
    // A brush cannot reuse a polygon id; all ids across both lists stay unique.
    expect(brushes[0].id).not.toBe('poly_keep');
    expect(brushes[1].id).toBe('brush_ok');
    const all = [...polys.map((p) => p.id!), ...brushes.map((b) => b.id!)];
    expect(new Set(all).size).toBe(all.length);
    expect(brushes[0].mask).not.toBe(brush('poly_keep').mask);
  });

  it('resolves target keys, classes, visibility and lock state by stable id', () => {
    const draft: LabelState = {
      boxes: [box],
      polygons: [poly('poly_a', 1)],
      brush_masks: [brush('brush_a', 2)],
    };
    expect(shapeTargetKey({ kind: 'box', idx: 0 })).toBe('box:0');
    expect(shapeTargetKey({ kind: 'polygon', id: 'poly_a' })).toBe('polygon:poly_a');
    expect(shapeTargetKey({ kind: 'brush', id: 'brush_a' })).toBe('brush:brush_a');

    expect(targetsEqual({ kind: 'polygon', id: 'poly_a' }, { kind: 'polygon', id: 'poly_a' })).toBe(true);
    expect(targetsEqual({ kind: 'brush', id: 'poly_a' }, { kind: 'polygon', id: 'poly_a' })).toBe(false);
    expect(targetsEqual({ kind: 'box', idx: 1 }, { kind: 'box', idx: 2 })).toBe(false);
    expect(targetsEqual(null, null)).toBe(true);
    expect(targetsEqual(null, { kind: 'box', idx: 0 })).toBe(false);

    expect(resolveTarget(draft, { kind: 'box', idx: 0 })).toEqual({ kind: 'box', index: 0, key: 'box:0' });
    expect(resolveTarget(draft, { kind: 'box', idx: 1 })).toBeNull();
    expect(resolveTarget(draft, { kind: 'polygon', id: 'poly_a' })).toEqual({
      kind: 'polygon',
      index: 0,
      key: 'polygon:poly_a',
    });
    expect(resolveTarget(draft, { kind: 'brush', id: 'brush_a' })).toEqual({
      kind: 'brush',
      index: 0,
      key: 'brush:brush_a',
    });
    expect(resolveTarget(draft, { kind: 'brush', id: 'missing' })).toBeNull();

    expect(findPolygonById(draft.polygons, 'poly_a')?.index).toBe(0);
    expect(findBrushById(draft.brush_masks, 'brush_a')?.brush.cls).toBe(2);
    expect(targetClass(draft, { kind: 'box', idx: 0 })).toBe(0);
    expect(targetClass(draft, { kind: 'polygon', id: 'poly_a' })).toBe(1);
    expect(targetClass(draft, { kind: 'brush', id: 'brush_a' })).toBe(2);
    expect(targetClass(draft, null)).toBeNull();

    const hidden = new Set([polygonKey('poly_a')]);
    const locked = new Set([brushKey('brush_a')]);
    expect(isTargetHidden({ kind: 'polygon', id: 'poly_a' }, hidden)).toBe(true);
    expect(isTargetHidden({ kind: 'polygon', id: 'poly_b' }, hidden)).toBe(false);
    expect(isTargetLocked({ kind: 'brush', id: 'brush_a' }, locked)).toBe(true);
    expect(isTargetLocked({ kind: 'box', idx: 0 }, locked)).toBe(false);
    expect(allRegionKeys(draft)).toEqual(['box:0', 'polygon:poly_a', 'brush:brush_a']);
  });

  it('remaps box view keys on deletion and removes targets immutably', () => {
    const draft: LabelState = {
      boxes: [box, { ...box, cls: 1 }, { ...box, cls: 2 }],
      polygons: [poly('poly_a')],
      brush_masks: [brush('brush_a')],
    };
    const keys = new Set([boxKey(0), boxKey(1), boxKey(2), polygonKey('poly_a')]);
    expect(remapViewKeysAfterBoxDelete(keys, 1)).toEqual(new Set(['box:0', 'box:1', 'polygon:poly_a']));
    expect(remapViewKeysAfterBoxDelete(keys, 0)).toEqual(new Set(['box:0', 'box:1', 'polygon:poly_a']));

    const withoutPoly = removeTargetFromDraft(draft, { kind: 'polygon', id: 'poly_a' });
    expect(withoutPoly?.polygons).toEqual([]);
    expect(withoutPoly?.brush_masks).toHaveLength(1);
    expect(draft.polygons).toHaveLength(1);

    const withoutBrush = removeTargetFromDraft(draft, { kind: 'brush', id: 'brush_a' });
    expect(withoutBrush?.brush_masks).toEqual([]);
    expect(removeTargetFromDraft(draft, { kind: 'box', idx: 1 })?.boxes.map((b) => b.cls)).toEqual([0, 2]);
    expect(removeTargetFromDraft(draft, { kind: 'box', idx: 9 })).toBeNull();
    expect(removeTargetFromDraft(draft, { kind: 'polygon', id: 'missing' })).toBeNull();
    expect(removeTargetFromDraft(draft, { kind: 'brush', id: 'missing' })).toBeNull();
  });
});

describe('draft snapshots and structural sharing', () => {
  it('loads brush masks, assigns missing ids and defaults missing lists', () => {
    const item = makeItem({
      polygons: [poly('poly_a'), poly('poly_a'), poly(undefined)],
      brush_masks: [brush('poly_a', 1, 'AAID'), brush('brush_ok', 2, 'AAIE'), brush(undefined)],
    });
    const draft = draftFromItem(item);
    expect(draft.polygons.map((p) => p.id)).toEqual(['poly_a', expect.any(String), expect.any(String)]);
    expect(draft.brush_masks[1].id).toBe('brush_ok');
    const ids = [...draft.polygons.map((p) => p.id), ...draft.brush_masks.map((b) => b.id)];
    expect(new Set(ids).size).toBe(ids.length);
    expect(draft.brush_masks[0].mask.data).toBe('AAID');

    // Cloned wrappers/points do not alias item payload objects.
    draft.polygons[0].points[0][0] = 0.99;
    expect(item.polygons[0].points[0][0]).toBe(0.1);
    expect(draft.brush_masks[1].mask).not.toBe(item.brush_masks![1].mask);
    expect(draft.boxes).toEqual([]);

    const noBrushes = draftFromItem(makeItem({ polygons: [poly('poly_a')] }));
    expect(noBrushes.brush_masks).toEqual([]);
  });

  it('clones draft snapshots while sharing immutable RLE strings', () => {
    const orig: LabelState = {
      boxes: [box],
      polygons: [poly('poly_a')],
      brush_masks: [brush('brush_a', 1, 'AAID')],
    };
    const clone = cloneLabelState(orig);
    expect(clone).not.toBe(orig);
    expect(clone.boxes).not.toBe(orig.boxes);
    expect(clone.boxes[0]).not.toBe(orig.boxes[0]);
    expect(clone.polygons).not.toBe(orig.polygons);
    expect(clone.polygons[0]).not.toBe(orig.polygons[0]);
    expect(clone.polygons[0].points).not.toBe(orig.polygons[0].points);
    expect(clone.polygons[0].points[0]).not.toBe(orig.polygons[0].points[0]);
    expect(clone.brush_masks).not.toBe(orig.brush_masks);
    expect(clone.brush_masks[0]).not.toBe(orig.brush_masks[0]);
    expect(clone.brush_masks[0].mask).not.toBe(orig.brush_masks[0].mask);
    // RLE data is immutable and structurally shared across undo snapshots.
    expect(clone.brush_masks[0].mask.data).toBe(orig.brush_masks[0].mask.data);

    clone.boxes[0].cx = 0.9;
    clone.polygons[0].points[0][0] = 0.9;
    clone.brush_masks[0].cls = 9;
    expect(orig.boxes[0].cx).toBe(0.5);
    expect(orig.polygons[0].points[0][0]).toBe(0.1);
    expect(orig.brush_masks[0].cls).toBe(1);
  });

  it('builds detached save bodies that include/omit brush_masks by task type', () => {
    const snapshot: SaveSnapshot = {
      itemId: 7,
      taskType: 'seg',
      boxes: [box],
      polygons: [poly('poly_a')],
      brush_masks: [brush('brush_a', 1, 'AAID')],
      baseVersion: 3,
      clientSessionId: 'sid',
      isDirty: true,
      autoSave: true,
      lockedByOther: false,
      datasetId: 'ds1',
      status: 'pending',
    };
    const segBody = JSON.parse(buildDraftBody(snapshot, true));
    expect(segBody.boxes).toEqual([]);
    expect(segBody.polygons).toEqual([poly('poly_a')]);
    expect(segBody.brush_masks).toEqual([brush('brush_a', 1, 'AAID')]);
    expect(segBody.keep_lock).toBe(true);
    expect(segBody.base_version).toBe(3);

    const emptySegBody = JSON.parse(buildDraftBody({ ...snapshot, brush_masks: [] }, false));
    expect(emptySegBody.brush_masks).toEqual([]);
    expect(emptySegBody.keep_lock).toBe(false);

    const yoloBody = JSON.parse(
      buildDraftBody({ ...snapshot, taskType: 'yolo', boxes: [box] }, false),
    );
    expect(yoloBody.boxes).toEqual([box]);
    expect(yoloBody.polygons).toEqual([]);
    expect('brush_masks' in yoloBody).toBe(false);
  });
});
