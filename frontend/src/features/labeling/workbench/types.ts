import type { BrushMask, DatasetItem, SegPolygon, YoloBox } from '../../../api/types';
import type { HandleKind } from '../labelHelpers';

export interface LabelState {
  boxes: YoloBox[];
  polygons: SegPolygon[];
  /** Immutable RLE brush regions; decoded bitmaps are cached outside snapshot history. */
  brush_masks: BrushMask[];
}

export type ToolMode = 'draw' | 'edit' | 'brush' | 'eraser';

/** Stable selection identity. Polygons/brushes use persisted ids; boxes stay index-based. */
export type ShapeTarget =
  | { kind: 'box'; idx: number }
  | { kind: 'polygon'; id: string }
  | { kind: 'brush'; id: string };

export type ImgLoadState = 'idle' | 'loading' | 'ready' | 'error';

export interface LabelPickerState {
  target: ShapeTarget;
  x: number;
  y: number;
  isNew: boolean;
  canEditActions: boolean;
}

export interface LockState {
  owner: string;
  sameUserOtherTab: boolean;
  expiresAt: number;
}

/** Lease badge classification shared by session logic and presentation components. */
export interface ItemLeaseState {
  active: boolean;
  owner: string;
  otherUser: boolean;
  otherTab: boolean;
}

export type ConflictIntent = 'draft' | 'review' | 'approve';

export interface ConflictModalState {
  baseVersion: number;
  serverVersion: number;
  serverItem: DatasetItem;
  intent: ConflictIntent;
  /** Draft activation generation that produced this conflict (guards A->B->A stale actions). */
  activationEpoch?: number;
}

export interface SaveSnapshot {
  itemId: number | null;
  taskType: 'yolo' | 'seg' | undefined;
  boxes: YoloBox[];
  polygons: SegPolygon[];
  brush_masks: BrushMask[];
  baseVersion: number;
  clientSessionId: string;
  isDirty: boolean;
  autoSave: boolean;
  /** Actual lock held by another user/tab (not merely annotation read-only). */
  lockedByOther: boolean;
  /** Whether draft writes are blocked for this snapshot (other lock or blocked status). */
  saveBlocked?: boolean;
  /** Lease is awaiting guarded revalidation after a transient heartbeat failure. */
  needsRevalidation?: boolean;
  /** Whether this tab currently owns the item lease (false while unverified/invalidated). */
  leaseHeld?: boolean;
  datasetId: string;
  status: string;
}

export interface InFlightSave {
  itemId: number;
  seq: number;
  unloadSafe: boolean;
}

export interface HoverHandle {
  idx: number;
  kind: HandleKind;
}

export interface HoverVertex {
  polygonId: string;
  ptIdx: number;
}

export interface HoverEdge {
  polygonId: string;
  segIdx: number;
  /** Projected anchor point on the segment, normalized to the image. */
  point: [number, number];
}

/** In-progress new brush region preview (not yet committed to the draft/undo stack). */
export interface LiveBrushPreview {
  id: string;
  cls: number;
  width: number;
  height: number;
}

export type DragState =
  | {
      kind: 'create-box';
      start: [number, number];
      cur: [number, number];
      startClient: { x: number; y: number };
      moved: boolean;
    }
  | { kind: 'move-box'; idx: number; start: [number, number]; orig: YoloBox; origDraft: LabelState; moved: boolean }
  | {
      kind: 'resize-box';
      idx: number;
      handle: HandleKind;
      orig: YoloBox;
      origDraft: LabelState;
      moved: boolean;
    }
  | { kind: 'move-vertex'; polygonId: string; ptIdx: number; origDraft: LabelState; moved: boolean }
  | {
      kind: 'move-poly';
      polygonId: string;
      start: [number, number];
      origPoly: SegPolygon;
      origDraft: LabelState;
      moved: boolean;
    }
  | { kind: 'brush-stroke'; targetId: string }
  | { kind: 'pan'; startX: number; startY: number; origPan: { x: number; y: number } };

export type DragStateOrNull = DragState | null;

export interface SaveDraftDetachedOptions {
  keepalive: boolean;
  keepLock: boolean;
  onlyIfUnacked?: boolean;
  fallbackOnTooLarge?: boolean;
  /** True only for a genuine document unload (pagehide / beforeunload), where no UI can react. */
  unloading?: boolean;
  /** Explicitly suppress failure surfacing (used together with `unloading`). */
  silentOnError?: boolean;
}
