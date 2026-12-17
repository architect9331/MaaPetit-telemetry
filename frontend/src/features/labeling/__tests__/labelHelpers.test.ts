import { describe, expect, it } from 'vitest';
import type { BrushMask, DatasetClassSpec, SegPolygon, YoloBox } from '../../../api/types';
import {
  MIN_POLYGON_VERTEX_DISTANCE,
  brushMaskFingerprint,
  deletePolygonVertexAt,
  getClassColor,
  getClassColorRgb,
  hitTestPolygonEdge,
  hitTestPolyVertex,
  insertPolygonVertexAt,
  mergeBoxes,
  mergeBrushMasks,
  mergePolygons,
  projectPointToSegment,
} from '../labelHelpers';

const TF = { ox: 0, oy: 0, drawW: 200, drawH: 200 };

function triangle(overrides: Partial<SegPolygon> = {}): SegPolygon {
  return {
    id: 'poly_a',
    cls: 0,
    points: [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.5, 0.9],
    ],
    ...overrides,
  };
}

function brush(id: string, cls: number, data: string): BrushMask {
  return { id, cls, mask: { format: 'rle', width: 4, height: 1, data } };
}

describe('polygon edge editing helpers', () => {
  it('projects points onto segments and hit-tests the nearest polygon edge', () => {
    const proj = projectPointToSegment(50, 20, 10, 10, 90, 10);
    expect(proj.t).toBeCloseTo(0.5);
    expect(proj.x).toBeCloseTo(50);
    expect(proj.y).toBeCloseTo(10);
    expect(proj.dist).toBeCloseTo(10);

    // Triangle vertices in local pixels: (20,20), (180,20), (100,180).
    const edge = hitTestPolygonEdge(triangle(), 100, 23, TF);
    expect(edge).not.toBeNull();
    expect(edge!.segIdx).toBe(0);
    expect(edge!.t).toBeCloseTo(0.5);
    expect(edge!.point[0]).toBeCloseTo(0.5);
    expect(edge!.point[1]).toBeCloseTo(0.1);

    const diagonal = hitTestPolygonEdge(triangle(), 140, 100, TF);
    expect(diagonal).not.toBeNull();
    expect(diagonal!.segIdx).toBe(1);

    expect(hitTestPolygonEdge(triangle(), 100, 100, TF)).toBeNull();
    expect(hitTestPolygonEdge({ ...triangle(), points: [[0.1, 0.1], [0.2, 0.2]] }, 20, 20, TF)).toBeNull();
  });

  it('hit-tests vertices in screen pixels and returns -1 when outside tolerance', () => {
    expect(hitTestPolyVertex(triangle(), 22, 20, TF)).toBe(0);
    expect(hitTestPolyVertex(triangle(), 101, 181, TF)).toBe(2);
    expect(hitTestPolyVertex(triangle(), 0, 0, TF)).toBe(-1);
  });

  it('inserts a vertex on an edge while preserving id/class and rejecting duplicates', () => {
    const poly = triangle();
    const inserted = insertPolygonVertexAt(poly, 0, [0.5, 0.1]);
    expect(inserted).not.toBeNull();
    expect(inserted!.id).toBe('poly_a');
    expect(inserted!.cls).toBe(0);
    expect(inserted!.points).toEqual([
      [0.1, 0.1],
      [0.5, 0.1],
      [0.9, 0.1],
      [0.5, 0.9],
    ]);
    // Original polygon is not mutated.
    expect(poly.points).toHaveLength(3);

    // Closing edge (last -> first) inserts after the last point.
    const closing = insertPolygonVertexAt(inserted!, 3, [0.3, 0.5]);
    expect(closing!.points).toHaveLength(5);
    expect(closing!.points[4]).toEqual([0.3, 0.5]);
  });

  it('rejects duplicate, zero-length, invalid segment and out-of-bounds inserts', () => {
    const poly = triangle();
    expect(insertPolygonVertexAt(poly, 0, [0.1, 0.1])).toBeNull();
    expect(insertPolygonVertexAt(poly, 0, [0.9, 0.1])).toBeNull();
    expect(
      insertPolygonVertexAt(poly, 0, [0.1 + MIN_POLYGON_VERTEX_DISTANCE / 2, 0.1]),
    ).toBeNull();
    expect(insertPolygonVertexAt(poly, 0, [0.5, 0.1 + MIN_POLYGON_VERTEX_DISTANCE])).not.toBeNull();

    expect(insertPolygonVertexAt(poly, 0, [1.2, 0.5])).toBeNull();
    expect(insertPolygonVertexAt(poly, 0, [-0.1, 0.5])).toBeNull();
    expect(insertPolygonVertexAt(poly, 0, [Number.NaN, 0.5])).toBeNull();
    expect(insertPolygonVertexAt(poly, -1, [0.5, 0.1])).toBeNull();
    expect(insertPolygonVertexAt(poly, 3, [0.5, 0.1])).toBeNull();
    expect(insertPolygonVertexAt(poly, 0.5, [0.5, 0.1])).toBeNull();

    const degenerate = triangle({
      points: [
        [0.5, 0.5],
        [0.5, 0.5],
        [0.9, 0.9],
      ],
    });
    expect(insertPolygonVertexAt(degenerate, 0, [0.5, 0.5])).toBeNull();
  });

  it('deletes a vertex only when at least three vertices remain', () => {
    const quad = triangle({
      points: [
        [0.1, 0.1],
        [0.5, 0.1],
        [0.9, 0.1],
        [0.5, 0.9],
      ],
    });
    const deleted = deletePolygonVertexAt(quad, 1);
    expect(deleted).not.toBeNull();
    expect(deleted!.points).toEqual([
      [0.1, 0.1],
      [0.9, 0.1],
      [0.5, 0.9],
    ]);
    expect(deletePolygonVertexAt(deleted!, 0)).toBeNull();
    expect(deletePolygonVertexAt(triangle(), 0)).toBeNull();
    expect(deletePolygonVertexAt(quad, -1)).toBeNull();
    expect(deletePolygonVertexAt(quad, 4)).toBeNull();
    expect(deletePolygonVertexAt(quad, 1.2)).toBeNull();
  });
});

describe('class colors', () => {
  const classes: DatasetClassSpec[] = [
    { id: 3, name: 'reef', label: 'reef', color: [10, 20, 30, 255] },
    { id: 4, name: 'float', label: 'float', color: [200, 100, 50, 0.5] },
  ];

  it('uses dataset RGBA colors and palette fallback', () => {
    const reef = getClassColor(3, classes);
    expect(reef.stroke).toBe('rgb(10, 20, 30)');
    expect(reef.tagBg).toBe('rgb(10, 20, 30)');
    expect(reef.fill.startsWith('rgba(10, 20, 30,')).toBe(true);
    expect(getClassColorRgb(3, classes)).toEqual([10, 20, 30]);

    const float = getClassColor(4, classes);
    expect(float.stroke).toBe('rgb(200, 100, 50)');
    expect(getClassColorRgb(4, classes)).toEqual([200, 100, 50]);

    // Clamps bad channel values but keeps dataset identity.
    const clamped = getClassColor(3, [{ id: 3, name: 'x', label: 'x', color: [999, -5, 12.6, 2] }]);
    expect(clamped.stroke).toBe('rgb(255, 0, 13)');

    const fallbackA = getClassColor(0);
    const fallbackB = getClassColor(0, classes);
    expect(fallbackA).toEqual(fallbackB);
    expect(getClassColorRgb(7)).toHaveLength(3);
  });
});

describe('box conflict merge', () => {
  it('keeps server boxes and appends only non-duplicate local boxes', () => {
    const server: YoloBox[] = [{ cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 }];
    const localSame: YoloBox = { cls: 0, cx: 0.502, cy: 0.502, w: 0.2, h: 0.2 };
    const localOtherCls: YoloBox = { cls: 1, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 };
    const localNew: YoloBox = { cls: 0, cx: 0.8, cy: 0.8, w: 0.1, h: 0.1 };

    const merged = mergeBoxes(server, [localSame, localOtherCls, localNew]);
    expect(merged).toEqual([server[0], localOtherCls, localNew]);
    expect(merged[0]).not.toBe(server[0]);
    expect(server[0].cx).toBe(0.5);
    expect(localNew).toEqual({ cls: 0, cx: 0.8, cy: 0.8, w: 0.1, h: 0.1 });
  });
});

describe('brush mask merge and fingerprint', () => {
  it('fingerprints class, dimensions and RLE payload', () => {
    const a = brush('a', 1, 'AAID');
    const same = brush('different-id', 1, 'AAID');
    const otherCls = brush('a', 2, 'AAID');
    const otherData = brush('a', 1, 'AAIE');
    const otherSize = { ...brush('a', 1, 'AAID'), mask: { format: 'rle' as const, width: 4, height: 2, data: 'AAID' } };
    expect(brushMaskFingerprint(a)).toBe(brushMaskFingerprint(same));
    expect(brushMaskFingerprint(a)).not.toBe(brushMaskFingerprint(otherCls));
    expect(brushMaskFingerprint(a)).not.toBe(brushMaskFingerprint(otherData));
    expect(brushMaskFingerprint(a)).not.toBe(brushMaskFingerprint(otherSize));
  });

  it('lets local edits override same-id brushes, dedupes identical ones and geometry, and appends local-only brushes', () => {
    const serverA = brush('b1', 0, 'AAID');
    const serverB = brush('b2', 0, 'AAIE');
    const localSameIdEdited = brush('b1', 0, 'AAIF');
    const localSameGeometry = brush('b3', 0, 'AAIE');
    const localOnly = brush('b4', 1, 'AAIA');

    const merged = mergeBrushMasks(
      [serverA, serverB],
      [localSameIdEdited, localSameGeometry, localOnly],
    );
    expect(merged.map((b) => b.id)).toEqual(['b1', 'b2', 'b4']);
    expect(merged[0]).toEqual(localSameIdEdited);
    expect(merged[0]).not.toBe(localSameIdEdited);
    expect(merged[0].mask).not.toBe(localSameIdEdited.mask);
    expect(merged[0].mask.data).toBe('AAIF');
    expect(merged[1]).toEqual(serverB);
    expect(merged[2]).toEqual(localOnly);
    expect(merged[2]).not.toBe(localOnly);
    expect(localOnly.mask.data).toBe('AAIA');
    // Inputs are never mutated.
    expect(serverA.mask.data).toBe('AAID');
  });

  it('dedupes same-id brushes with identical content without dropping server-only additions', () => {
    const serverA = brush('b1', 0, 'AAID');
    const serverNew = brush('b2', 1, 'AAIE');
    const localSame = brush('b1', 0, 'AAID');
    const localNew = brush('b3', 1, 'AAIF');

    const merged = mergeBrushMasks([serverA, serverNew], [localSame, localNew]);
    expect(merged.map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    expect(merged[0]).toEqual(serverA);
    expect(merged[0]).not.toBe(serverA);
    expect(merged[0].mask).not.toBe(serverA.mask);
    expect(merged[1]).toEqual(serverNew);
    expect(merged[2]).toEqual(localNew);
  });
});

describe('polygon conflict merge', () => {
  it('keeps local edits on same-id polygons, dedupes geometry, and preserves server-only regions', () => {
    const serverA = triangle();
    const serverNew = triangle({
      id: 'poly_server_new',
      cls: 3,
      points: [
        [0.05, 0.05],
        [0.15, 0.05],
        [0.1, 0.15],
      ],
    });
    const serverNoId = triangle({
      id: undefined,
      cls: 1,
      points: [
        [0.2, 0.2],
        [0.3, 0.2],
        [0.2, 0.3],
      ],
    });
    const localSameIdEdited = triangle({
      points: [
        [0.4, 0.4],
        [0.6, 0.4],
        [0.5, 0.6],
      ],
    });
    const localSameGeometryNoId = {
      cls: 1,
      points: [
        [0.201, 0.2],
        [0.3, 0.2],
        [0.2, 0.3],
      ] as Array<[number, number]>,
    };
    const localOnly = triangle({
      id: 'poly_local',
      cls: 2,
      points: [
        [0.6, 0.6],
        [0.8, 0.6],
        [0.7, 0.8],
      ],
    });

    const merged = mergePolygons(
      [serverA, serverNew, serverNoId],
      [localSameIdEdited, localSameGeometryNoId, localOnly],
    );
    expect(merged.map((p) => p.id)).toEqual([
      'poly_a',
      'poly_server_new',
      undefined,
      'poly_local',
    ]);
    // Same-id local edit replaces the server entry in place without duplicating the id.
    expect(merged[0]).toEqual(localSameIdEdited);
    expect(merged[0]).not.toBe(localSameIdEdited);
    expect(merged[0].points).not.toBe(localSameIdEdited.points);
    expect(merged[1]).toEqual(serverNew);
    expect(merged[3]).toEqual(localOnly);
    expect(merged[3].points).not.toBe(localOnly.points);
    // Inputs are never mutated.
    expect(serverA.points[0]).toEqual([0.1, 0.1]);
  });

  it('dedupes same-id polygons with identical content while keeping server order', () => {
    const serverA = triangle();
    const serverNew = triangle({
      id: 'poly_server_new',
      cls: 1,
      points: [
        [0.7, 0.7],
        [0.8, 0.7],
        [0.75, 0.8],
      ],
    });
    const localSame = triangle();

    const merged = mergePolygons([serverA, serverNew], [localSame]);
    expect(merged.map((p) => p.id)).toEqual(['poly_a', 'poly_server_new']);
    expect(merged[0]).toEqual(serverA);
    expect(merged[0]).not.toBe(serverA);
    expect(merged[0].points).not.toBe(serverA.points);
    expect(merged[1]).toEqual(serverNew);
  });
});
