import { SlideOver } from '../../../../components/SlideOver';
import { getSourceLabel } from '../../labelHelpers';

function fmtEpoch(ts: number): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false });
}

export function HistorySlideOver({
  open,
  onClose,
  history,
  lockedByOther,
  onRollback,
}: {
  open: boolean;
  onClose: () => void;
  history: Array<Record<string, any>>;
  lockedByOther: boolean;
  onRollback: (ver: number) => void;
}) {
  return (
    <SlideOver open={open} onClose={onClose} title="标注版本历史">
      <div className="space-y-3">
        {lockedByOther && (
          <div className="px-3 py-2 rounded-[8px] bg-[var(--warn-soft)] text-[var(--warn)] text-[12px]">
            当前为只读模式，可查看历史版本，但不可回滚。
          </div>
        )}
        {history.length === 0 ? (
          <div className="py-10 text-center text-[14px] text-[var(--ink-muted)]">暂无历史记录</div>
        ) : (
          history.map((h: any) => (
            <div
              key={h.id}
              className="intent-host flex items-center justify-between gap-4 py-3 border-b border-[var(--line)]"
            >
              <div>
                <div className="text-[14px] font-semibold">
                  v{h.version} · {getSourceLabel(h.source)} · @{h.author}
                </div>
                <div className="text-[13px] text-[var(--ink-muted)] num">{fmtEpoch(h.created_at)}</div>
              </div>
              <div className="intent-actions">
                <button
                  type="button"
                  className="mp-btn"
                  disabled={lockedByOther}
                  title={lockedByOther ? '当前只读，暂不可回滚版本' : `恢复至 v${h.version}`}
                  onClick={() => {
                    if (lockedByOther) return;
                    onRollback(h.version);
                  }}
                >
                  恢复此版本
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </SlideOver>
  );
}
