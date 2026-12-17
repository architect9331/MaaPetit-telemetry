import { Modal } from '../../../../components/Modal';

export function UnsavedSwitchModal({
  open,
  activeItemName,
  submitPending,
  onClose,
  onDiscard,
  onSaveAndSwitch,
}: {
  open: boolean;
  activeItemName: string | undefined;
  submitPending: boolean;
  onClose: () => void;
  onDiscard: () => void;
  onSaveAndSwitch: () => void;
}) {
  return (
    <Modal open={open} onClose={onClose} title="有未保存的标注修改">
      <div className="space-y-6">
        <p className="text-[14px] text-[var(--ink-muted)] m-0">
          当前图片「{activeItemName}」有未保存修改，切换前是否保存草稿？
        </p>
        <div className="flex justify-end gap-3">
          <button type="button" className="mp-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="mp-btn mp-btn-danger" onClick={onDiscard}>
            放弃修改
          </button>
          <button type="button" className="mp-btn mp-btn-primary" disabled={submitPending} onClick={onSaveAndSwitch}>
            保存并切换
          </button>
        </div>
      </div>
    </Modal>
  );
}
