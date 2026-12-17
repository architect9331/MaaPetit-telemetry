import { ApiError } from './client';

/** Shared API error classification predicates for workbench flows. */
export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

export function apiErrorCode(err: unknown): string {
  return err instanceof ApiError ? String(err.data?.error || '') : '';
}

export function isItemLocked(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked';
}

export function isVersionConflict(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && err.data?.error === 'version_conflict';
}

export function isStatusConflict(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && err.data?.error === 'status_conflict';
}

export function isClassesVersionConflict(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && err.data?.error === 'classes_version_conflict';
}

export function isApiConflict(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409;
}

export function isNotFound(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 404;
}

export interface ApiLockConflict {
  owner: string;
  sameUserOtherTab: boolean;
  expiresAt: number;
}

export function lockConflictData(err: unknown): ApiLockConflict | null {
  if (!isItemLocked(err)) return null;
  return {
    owner: String(err.data?.lock_owner || ''),
    sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
    expiresAt: Number(err.data?.lock_expires_at || 0),
  };
}
