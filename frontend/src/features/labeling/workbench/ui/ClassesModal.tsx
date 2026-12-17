import type { Dispatch, SetStateAction } from 'react';
import { AppIcon } from '../../../../components/Icon';
import { Modal } from '../../../../components/Modal';
import type { DatasetClassSpec, DatasetInfo } from '../../../../api/types';
import { getClassColor } from '../../labelHelpers';

export function ClassesModal({
  open,
  onClose,
  dataset,
  classError,
  newClassInput,
  onNewClassInputChange,
  classEdits,
  setClassEdits,
  updateClassesPending,
  createOrFindClass,
  updateClasses,
  readOnly = false,
  notify,
  defaultClass,
  onDefaultClassChange,
}: {
  open: boolean;
  onClose: () => void;
  dataset: DatasetInfo | undefined;
  classError: string;
  newClassInput: string;
  onNewClassInputChange: (value: string) => void;
  classEdits: Record<number, string>;
  setClassEdits: Dispatch<SetStateAction<Record<number, string>>>;
  updateClassesPending: boolean;
  createOrFindClass: (rawLabel: string) => Promise<number | null>;
  updateClasses: (opts: { classes: DatasetClassSpec[]; baseClassesVersion?: number }) => Promise<unknown>;
  readOnly?: boolean;
  notify: (msg: string) => void;
  defaultClass: number;
  onDefaultClassChange: (clsId: number) => void;
}) {
  return (
    <Modal open={open} onClose={onClose} title="标签类别管理">
      {dataset && (
        <div className="space-y-6">
          {readOnly && (
            <div className="px-3 py-2 rounded-[8px] bg-[var(--warn-soft)] text-[var(--warn)] text-[13px]">
              当前为只读模式，可查看标签类别，但不可新增、修改或删除。
            </div>
          )}
          {classError && (
            <div className="px-3 py-2 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
              {classError}
            </div>
          )}

          <form
            className="flex items-center gap-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (readOnly) return;
              const name = newClassInput.trim();
              if (!name) return;
              try {
                const cid = await createOrFindClass(name);
                if (cid !== null) {
                  onDefaultClassChange(cid);
                  onNewClassInputChange('');
                }
              } catch (err) {
                notify(err instanceof Error && err.message ? `添加标签失败：${err.message}` : '添加标签失败');
              }
            }}
          >
            <input
              type="text"
              className="mp-input flex-1 disabled:opacity-50 disabled:cursor-not-allowed"
              placeholder="输入新标签名称，如：礁石、浮标"
              value={newClassInput}
              disabled={readOnly}
              onChange={(e) => onNewClassInputChange(e.target.value)}
            />
            <button
              type="submit"
              className="mp-btn mp-btn-primary"
              disabled={readOnly || !newClassInput.trim() || updateClassesPending}
            >
              添加标签
            </button>
          </form>

          <div className="space-y-2 max-h-[320px] overflow-y-auto">
            {dataset.classes.map((c) => {
              const col = getClassColor(c.id, dataset.classes);
              const editedVal = classEdits[c.id] ?? c.label ?? c.name;
              const changed = editedVal.trim().length > 0 && editedVal.trim() !== (c.label || c.name);
              return (
                <div key={c.id} className="flex items-center gap-3 py-2 border-b border-[var(--line)]">
                  <span className="w-3 h-3 rounded-full shrink-0" style={{ background: col.tagBg }} />
                  <span className="mono text-[12px] text-[var(--ink-muted)] w-8 shrink-0">#{c.id}</span>
                  <input
                    type="text"
                    className="mp-input flex-1 h-8 text-[13px] disabled:opacity-50 disabled:cursor-not-allowed"
                    value={editedVal}
                    disabled={readOnly}
                    onChange={(e) => setClassEdits((prev) => ({ ...prev, [c.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="mp-btn h-8 px-3 text-[13px]"
                    disabled={readOnly || !changed || updateClassesPending}
                    onClick={() => {
                      if (readOnly) return;
                      const nextLabel = editedVal.trim();
                      if (!nextLabel) return;
                      const next = dataset.classes.map((x) =>
                        x.id === c.id ? { ...x, label: nextLabel, name: nextLabel } : x,
                      );
                      void updateClasses({ classes: next, baseClassesVersion: dataset.classes_version })
                        .then(() => notify('已更新标签名称'))
                        .catch(() => {});
                    }}
                  >
                    保存名称
                  </button>
                  <button
                    type="button"
                    className="mp-btn mp-btn-danger h-8 w-8 px-0 shrink-0"
                    title={dataset.classes.length <= 1 ? '至少保留一个标签' : '删除标签'}
                    aria-label={`删除标签 ${c.label || c.name}`}
                    disabled={readOnly || dataset.classes.length <= 1 || updateClassesPending}
                    onClick={() => {
                      if (readOnly) return;
                      const next = dataset.classes.filter((x) => x.id !== c.id);
                      void updateClasses({ classes: next, baseClassesVersion: dataset.classes_version })
                        .then(() => {
                          if (defaultClass === c.id && next.length > 0) {
                            onDefaultClassChange(next[0].id);
                          }
                          notify(`已删除标签「${c.label || c.name}」`);
                        })
                        .catch(() => {});
                    }}
                  >
                    <AppIcon name="trash" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Modal>
  );
}
