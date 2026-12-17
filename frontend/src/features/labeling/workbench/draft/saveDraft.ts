import type { SaveSnapshot } from '../types';

/**
 * Browsers cap `fetch(..., { keepalive: true })` request bodies at 64KiB and drop anything larger
 * silently. Complex segmentation polygons blow past that easily, so stay a little under the cap.
 */
export const KEEPALIVE_BODY_LIMIT = 60 * 1024;

/** Serialize a detached autosave body from the render-synchronized save snapshot. */
export function buildDraftBody(snapshot: SaveSnapshot, keepLock: boolean): string {
  return JSON.stringify({
    boxes: snapshot.taskType === 'yolo' ? snapshot.boxes : [],
    polygons: snapshot.taskType === 'seg' ? snapshot.polygons : [],
    // For seg, always send the full brush list; [] explicitly clears server brushes. For yolo
    // omit brush_masks to preserve the backward-compatible payload.
    ...(snapshot.taskType === 'seg' ? { brush_masks: snapshot.brush_masks ?? [] } : {}),
    as_draft: true,
    auto_approve: false,
    keep_lock: keepLock,
    base_version: snapshot.baseVersion,
    client_session_id: snapshot.clientSessionId,
  });
}
