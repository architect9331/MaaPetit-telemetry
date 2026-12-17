import type { BrushMask } from '../../../../api/types';
import type { SaveSnapshot } from '../types';
import {
  BrushMaskValidationError,
  translateRleError,
  validateBrushMasksForSave,
} from './rleCodec';
import type { BrushMaskValidationOptions } from './rleCodec';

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

/**
 * Return a readable user-facing message for annotation validation failures:
 *  - client-side brush preflight errors (`BrushMaskValidationError`)
 *  - backend 400/422 `invalid_annotation` responses from final server validation
 * Returns null for unrelated errors (conflicts, auth, network) so existing flows handle them.
 */
export function annotationErrorNotice(err: unknown): string | null {
  if (err instanceof BrushMaskValidationError) return err.message;
  if (!err || typeof err !== 'object') return null;
  const candidate = err as {
    name?: unknown;
    message?: unknown;
    status?: unknown;
    data?: { error?: unknown } | null;
  };
  if (candidate.name === 'BrushMaskValidationError' && typeof candidate.message === 'string') {
    return candidate.message;
  }
  const status = typeof candidate.status === 'number' ? candidate.status : NaN;
  if (status !== 400 && status !== 422) return null;
  const rawError = typeof candidate.data?.error === 'string' ? candidate.data.error : '';
  if (rawError.startsWith('invalid_annotation:')) {
    const detail = rawError.slice('invalid_annotation:'.length).trim();
    if (!detail) return '标注数据校验失败';
    return translateRleError(detail) ?? `标注数据校验失败：${detail}`;
  }
  if (rawError) return translateRleError(rawError) ?? `标注数据校验失败：${rawError}`;
  if (typeof candidate.message === 'string' && candidate.message) {
    return `标注数据校验失败：${candidate.message}`;
  }
  return '标注数据校验失败';
}

/**
 * Client-side preflight used by save/autosave/submit paths before issuing any fetch.
 * Returns a readable error message when the brush/region preflight fails, else null.
 * Pass `{ polygons }` when available to also validate the shared polygon/brush region-id namespace.
 */
export function brushMaskSaveError(
  brushMasks: readonly BrushMask[] | undefined,
  opts: BrushMaskValidationOptions = {},
): string | null {
  const hasPolygons = opts.polygons !== undefined && opts.polygons.length > 0;
  if ((!brushMasks || brushMasks.length === 0) && !hasPolygons) return null;
  try {
    validateBrushMasksForSave(brushMasks ?? [], opts);
    return null;
  } catch (err) {
    return (
      annotationErrorNotice(err) ??
      (err instanceof Error && err.message ? err.message : '画笔掩码超出保存限制')
    );
  }
}
