import type { DatasetClassSpec, DatasetInfo, DatasetItem } from '../../../api/types';
import type { WorkbenchState } from './hooks/useWorkbenchState';
import type { WorkbenchRefs } from './useWorkbenchRefs';
import type { ShapeEditing } from './hooks/useShapeEditing';
import type { ConflictResolution } from './hooks/useConflictResolution';
import { LabelPickerPopover } from './LabelPickerPopover';
import { HistorySlideOver } from './HistorySlideOver';
import { ShortcutsModal } from './ShortcutsModal';
import { ClassesModal } from './ClassesModal';
import { ConflictModal } from './ConflictModal';
import { UnsavedSwitchModal } from './UnsavedSwitchModal';

/** All workbench popovers, slide-overs and modals in one place. */
export function WorkbenchModals({
  state,
  refs,
  dataset,
  isSeg,
  activeItem,
  history,
  lockedByOther,
  submitPending,
  updateClassesPending,
  createOrFindClass,
  updateClasses,
  rollbackMutate,
  editing,
  conflict,
  discardPendingSwitch,
  saveAndSwitch,
  notify,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  dataset: DatasetInfo | undefined;
  isSeg: boolean;
  activeItem: DatasetItem | undefined;
  history: Array<Record<string, any>>;
  lockedByOther: boolean;
  submitPending: boolean;
  updateClassesPending: boolean;
  createOrFindClass: (rawLabel: string) => Promise<number | null>;
  updateClasses: (opts: { classes: DatasetClassSpec[]; baseClassesVersion?: number }) => Promise<unknown>;
  rollbackMutate: (ver: number) => void;
  editing: ShapeEditing;
  conflict: ConflictResolution;
  discardPendingSwitch: () => void;
  saveAndSwitch: () => Promise<void>;
  notify: (msg: string) => void;
}) {
  return (
    <>
      <LabelPickerPopover
        dataset={dataset}
        isSeg={isSeg}
        draft={state.draft}
        labelPicker={state.labelPicker}
        pickerInput={state.pickerInput}
        onPickerInputChange={state.setPickerInput}
        pickerInputRef={refs.pickerInputRef}
        updateClassesPending={updateClassesPending}
        defaultClass={state.defaultClass}
        createOrFindClass={createOrFindClass}
        assignShapeClass={editing.assignShapeClass}
        cancelNewPicker={editing.cancelNewPicker}
        duplicateShape={editing.duplicateShape}
        deleteShape={editing.deleteShape}
        notify={notify}
      />

      <HistorySlideOver
        open={state.historyOpen}
        onClose={() => state.setHistoryOpen(false)}
        history={history}
        lockedByOther={lockedByOther}
        onRollback={rollbackMutate}
      />

      <ShortcutsModal
        open={state.shortcutsOpen}
        onClose={() => state.setShortcutsOpen(false)}
        isSeg={isSeg}
      />

      <ClassesModal
        open={state.classesModalOpen}
        onClose={() => state.setClassesModalOpen(false)}
        dataset={dataset}
        classError={state.classError}
        newClassInput={state.newClassInput}
        onNewClassInputChange={state.setNewClassInput}
        classEdits={state.classEdits}
        setClassEdits={state.setClassEdits}
        updateClassesPending={updateClassesPending}
        createOrFindClass={createOrFindClass}
        updateClasses={updateClasses}
        notify={notify}
        defaultClass={state.defaultClass}
        onDefaultClassChange={state.setDefaultClass}
      />

      <ConflictModal
        conflictModal={state.conflictModal}
        draft={state.draft}
        isSeg={isSeg}
        submitPending={submitPending}
        onClose={() => state.setConflictModal(null)}
        onAdoptLatest={conflict.adoptLatest}
        onMergeAndSave={() => void conflict.mergeAndSave()}
        onMergeToCanvas={() => void conflict.mergeToCanvas()}
        onOverwrite={() => void conflict.overwrite()}
      />

      <UnsavedSwitchModal
        open={state.pendingSwitchId !== null}
        activeItemName={activeItem?.name}
        submitPending={submitPending}
        onClose={() => state.setPendingSwitchId(null)}
        onDiscard={discardPendingSwitch}
        onSaveAndSwitch={() => void saveAndSwitch()}
      />
    </>
  );
}
