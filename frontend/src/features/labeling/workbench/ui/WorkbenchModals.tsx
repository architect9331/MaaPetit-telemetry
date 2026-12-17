import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { DatasetClassSpec, DatasetInfo, DatasetItem } from '../../../../api/types';
import type { ShapeEditing } from '../canvas';
import type { ConflictResolution } from '../draft';
import type {
  ConflictModalState,
  LabelPickerState,
  LabelState,
} from '../types';
import { LabelPickerPopover } from './LabelPickerPopover';
import { HistorySlideOver } from './HistorySlideOver';
import { ShortcutsModal } from './ShortcutsModal';
import { ClassesModal } from './ClassesModal';
import { ConflictModal } from './ConflictModal';
import { UnsavedSwitchModal } from './UnsavedSwitchModal';

/** All workbench popovers, slide-overs and modals in one place. */
export function WorkbenchModals({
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
  onHistoryClose,
  onShortcutsClose,
  onClassesModalClose,
  draft,
  labelPicker,
  pickerInput,
  onPickerInputChange,
  pickerInputRef,
  defaultClass,
  onDefaultClassChange,
  historyOpen,
  shortcutsOpen,
  classesModalOpen,
  classError,
  newClassInput,
  onNewClassInputChange,
  classEdits,
  setClassEdits,
  conflictModal,
  onConflictModalClose,
  pendingSwitchOpen,
  onPendingSwitchClose,
  discardPendingSwitch,
  saveAndSwitch,
  notify,
}: {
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
  onHistoryClose: () => void;
  onShortcutsClose: () => void;
  onClassesModalClose: () => void;
  draft: LabelState;
  labelPicker: LabelPickerState | null;
  pickerInput: string;
  onPickerInputChange: (value: string) => void;
  pickerInputRef: RefObject<HTMLInputElement | null>;
  defaultClass: number;
  onDefaultClassChange: (clsId: number) => void;
  historyOpen: boolean;
  shortcutsOpen: boolean;
  classesModalOpen: boolean;
  classError: string;
  newClassInput: string;
  onNewClassInputChange: (value: string) => void;
  classEdits: Record<number, string>;
  setClassEdits: Dispatch<SetStateAction<Record<number, string>>>;
  conflictModal: ConflictModalState | null;
  onConflictModalClose: () => void;
  pendingSwitchOpen: boolean;
  onPendingSwitchClose: () => void;
  discardPendingSwitch: () => void;
  saveAndSwitch: () => Promise<void>;
  notify: (msg: string) => void;
}) {
  const readOnly = lockedByOther;
  const safeCreateOrFindClass = async (rawLabel: string): Promise<number | null> => {
    if (readOnly) return null;
    return createOrFindClass(rawLabel);
  };
  const safeUpdateClasses = async (opts: {
    classes: DatasetClassSpec[];
    baseClassesVersion?: number;
  }): Promise<unknown> => {
    if (readOnly) return undefined;
    return updateClasses(opts);
  };
  const safeRollback = (ver: number) => {
    if (readOnly) return;
    rollbackMutate(ver);
  };
  return (
    <>
      <LabelPickerPopover
        dataset={dataset}
        isSeg={isSeg}
        draft={draft}
        labelPicker={labelPicker}
        pickerInput={pickerInput}
        onPickerInputChange={onPickerInputChange}
        pickerInputRef={pickerInputRef}
        updateClassesPending={updateClassesPending}
        defaultClass={defaultClass}
        createOrFindClass={safeCreateOrFindClass}
        assignShapeClass={editing.assignShapeClass}
        cancelNewPicker={editing.cancelNewPicker}
        duplicateShape={editing.duplicateShape}
        deleteShape={editing.deleteShape}
        notify={notify}
      />

      <HistorySlideOver
        open={historyOpen}
        onClose={onHistoryClose}
        history={history}
        lockedByOther={readOnly}
        onRollback={safeRollback}
      />

      <ShortcutsModal open={shortcutsOpen} onClose={onShortcutsClose} isSeg={isSeg} />

      <ClassesModal
        open={classesModalOpen}
        onClose={onClassesModalClose}
        dataset={dataset}
        classError={classError}
        newClassInput={newClassInput}
        onNewClassInputChange={onNewClassInputChange}
        classEdits={classEdits}
        setClassEdits={setClassEdits}
        updateClassesPending={updateClassesPending}
        createOrFindClass={safeCreateOrFindClass}
        updateClasses={safeUpdateClasses}
        readOnly={readOnly}
        notify={notify}
        defaultClass={defaultClass}
        onDefaultClassChange={onDefaultClassChange}
      />

      <ConflictModal
        conflictModal={conflictModal}
        draft={draft}
        isSeg={isSeg}
        submitPending={submitPending || readOnly}
        onClose={onConflictModalClose}
        onAdoptLatest={conflict.adoptLatest}
        onMergeAndSave={() => {
          if (!readOnly) void conflict.mergeAndSave();
        }}
        onMergeToCanvas={() => {
          if (!readOnly) void conflict.mergeToCanvas();
        }}
        onOverwrite={() => {
          if (!readOnly) void conflict.overwrite();
        }}
      />

      <UnsavedSwitchModal
        open={pendingSwitchOpen}
        activeItemName={activeItem?.name}
        submitPending={submitPending || readOnly}
        onClose={onPendingSwitchClose}
        onDiscard={discardPendingSwitch}
        onSaveAndSwitch={() => {
          if (!readOnly) void saveAndSwitch();
        }}
      />
    </>
  );
}
