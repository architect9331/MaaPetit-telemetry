import { useCallback } from 'react';
import type { DatasetItem } from '../../../../api/types';
import type { DraftAccess } from './runtime';
import { annotationErrorNotice, brushMaskSaveError } from './saveDraft';
import type { AnnotationMutations } from './useAnnotationMutations';

/** Save-now command used by Ctrl/Cmd+S, toolbar save and switch/flush flows. */
export function useDraftActions({
  activeItem,
  lockedByOther,
  needsRevalidation = false,
  submitMut,
  handleSubmitError,
  draftAccess,
  notify,
  getActivationEpoch,
  isStrokeActive,
}: {
  activeItem: DatasetItem | undefined;
  lockedByOther: boolean;
  /** Guarded lease revalidation is pending: ordinary saves must not restore/claim the lease. */
  needsRevalidation?: boolean;
  submitMut: AnnotationMutations['submitMut'];
  handleSubmitError: (
    err: unknown,
    intent: 'draft' | 'review' | 'approve',
    itemId?: number,
  ) => boolean;
  draftAccess: DraftAccess;
  notify: (msg: string) => void;
  getActivationEpoch?: () => number;
  isStrokeActive?: () => boolean;
}) {
  const saveDraftNow = useCallback(
    async (keepLock = true, preserveRetained = false): Promise<boolean> => {
      // Saving a draft does not depend on the canvas being ready; blocking here would trap a
      // dirty draft whenever the image is still loading or failed.
      if (!activeItem || submitMut.isPending) return false;
      if (needsRevalidation) {
        notify('租约正在重新校验，请稍后再保存');
        return false;
      }
      if (lockedByOther) {
        notify('当前只读状态下无法保存草稿');
        return false;
      }
      if (isStrokeActive?.()) return false;
      const draft = draftAccess.read();
      const validationError = brushMaskSaveError(draft.brush_masks, { polygons: draft.polygons });
      if (validationError) {
        notify(validationError);
        return false;
      }
      const targetItemId = activeItem.id;
      const epoch = getActivationEpoch?.();
      try {
        await submitMut.mutateAsync({
          itemId: targetItemId,
          asDraft: true,
          autoApprove: false,
          keepLock,
          preserveRetained,
          seq: draftAccess.getEditSeq(),
        });
        if (epoch !== undefined && getActivationEpoch?.() !== epoch) {
          // Activation changed while the save was in flight; the mutation response was ignored
          // by the scope guard, so do not report it as saved.
          return false;
        }
        notify('已保存');
        return true;
      } catch (err) {
        if (!handleSubmitError(err, 'draft', targetItemId)) {
          notify(annotationErrorNotice(err) ?? '保存失败');
        }
        return false;
      }
    },
    [
      activeItem,
      draftAccess,
      getActivationEpoch,
      handleSubmitError,
      isStrokeActive,
      lockedByOther,
      needsRevalidation,
      notify,
      submitMut,
    ],
  );

  return { saveDraftNow };
}

export type DraftActions = ReturnType<typeof useDraftActions>;
