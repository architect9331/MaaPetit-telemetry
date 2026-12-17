import { useCallback } from 'react';
import type { DatasetItem } from '../../../../api/types';
import type { DraftAccess } from './runtime';
import type { AnnotationMutations } from './useAnnotationMutations';

/** Save-now command used by Ctrl/Cmd+S, toolbar save and switch/flush flows. */
export function useDraftActions({
  activeItem,
  lockedByOther,
  submitMut,
  handleSubmitError,
  draftAccess,
  notify,
  isStrokeActive,
}: {
  activeItem: DatasetItem | undefined;
  lockedByOther: boolean;
  submitMut: AnnotationMutations['submitMut'];
  handleSubmitError: (err: unknown, intent: 'draft' | 'review' | 'approve') => boolean;
  draftAccess: DraftAccess;
  notify: (msg: string) => void;
  isStrokeActive?: () => boolean;
}) {
  const saveDraftNow = useCallback(
    async (keepLock = true, preserveRetained = false): Promise<boolean> => {
      // Saving a draft does not depend on the canvas being ready; blocking here would trap a
      // dirty draft whenever the image is still loading or failed.
      if (!activeItem || lockedByOther || submitMut.isPending) return false;
      if (isStrokeActive?.()) return false;
      try {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: true,
          autoApprove: false,
          keepLock,
          preserveRetained,
          seq: draftAccess.getEditSeq(),
        });
        notify('已保存');
        return true;
      } catch (err) {
        if (!handleSubmitError(err, 'draft')) notify('保存失败');
        return false;
      }
    },
    [activeItem, draftAccess, handleSubmitError, isStrokeActive, lockedByOther, notify, submitMut],
  );

  return { saveDraftNow };
}

export type DraftActions = ReturnType<typeof useDraftActions>;
