import { AppIcon } from '../../../components/Icon';
import { Select } from '../../../components/Select';
import type { DatasetItem } from '../../../api/types';
import { getStatusMeta } from '../labelHelpers';
import { PAGE_SIZE } from './workbenchUtils';

export function ImageListDock({
  items,
  retainedItem,
  height,
  selectedId,
  pageOffset,
  currentIdx,
  totalMatched,
  statusFilter,
  meLogin,
  clientSessionId,
  hasPrevPage,
  hasNextPage,
  fileBtnRefs,
  onStatusFilterChange,
  onSelectItem,
  onChangePage,
}: {
  items: DatasetItem[];
  retainedItem?: DatasetItem;
  height: number | null;
  selectedId: number | null;
  pageOffset: number;
  currentIdx: number;
  totalMatched: number;
  statusFilter: string;
  meLogin: string;
  clientSessionId: string;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  fileBtnRefs: { current: Record<number, HTMLButtonElement | null> };
  onStatusFilterChange: (next: string) => void;
  onSelectItem: (itemId: number) => void;
  onChangePage: (nextOffset: number, select: 'first' | 'last') => void;
}) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const rows = [
    ...(retainedItem ? [{ item: retainedItem, pinned: true, idx: -1 }] : []),
    ...items.flatMap((item, idx) => {
      const activeLease = Boolean(item.lock_owner && item.lock_expires_at > nowSeconds);
      const otherUser = activeLease && item.lock_owner !== meLogin;
      const otherTab = activeLease && item.lock_owner === meLogin && Boolean(
        item.lock_session_id && item.lock_session_id !== clientSessionId,
      );
      if ((otherUser || otherTab) && item.id !== selectedId) return [];
      return [{ item, pinned: false, idx }];
    }),
  ];

  return (
    <div
      className="shrink-0 min-h-0 flex flex-col overflow-hidden"
      style={{ height: height ?? '42%' }}
    >
      <div className="p-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-[var(--text)] shrink-0">
          图片列表 (
          {items.length > 0 && currentIdx >= 0
            ? `${pageOffset + currentIdx + 1}/${totalMatched || items.length}`
            : items.length}
          )
        </span>
        <Select
          className="h-8 text-[12px] min-w-[108px]"
          value={statusFilter}
          onChange={onStatusFilterChange}
          ariaLabel="按状态筛选图片"
          options={[
            { value: '', label: '全部状态' },
            { value: 'pending', label: '未标注' },
            { value: 'annotating', label: '标注中' },
            { value: 'ai_draft', label: 'AI 预标注' },
            { value: 'in_review', label: '待审核' },
            { value: 'approved', label: '已通过' },
            { value: 'rejected', label: '需修改' },
          ]}
        />
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {rows.length === 0 && !retainedItem && (
          <div className="px-2 py-6 text-center text-[12px] text-[var(--text-3)]">
            当前筛选下暂无图片
          </div>
        )}
        {rows.map(({ item: it, pinned, idx }) => {
          const active = it.id === selectedId;
          const sm = getStatusMeta(it.status);
          const owner = it.lock_owner || '';
          const sid = it.lock_session_id || '';
          const activeLease = Boolean(owner && it.lock_expires_at > nowSeconds);
          const lockedOtherUser = Boolean(activeLease && owner !== meLogin);
          const lockedOtherTab = Boolean(activeLease && owner === meLogin && sid && sid !== clientSessionId);
          return (
            <button
              key={it.id}
              ref={(el) => {
                fileBtnRefs.current[it.id] = el;
              }}
              type="button"
              onClick={() => onSelectItem(it.id)}
              className={`w-full text-left px-2.5 py-2 rounded-[8px] text-[13px] flex items-center justify-between gap-2 cursor-pointer ${
                active
                  ? 'bg-[var(--surface)] font-medium text-[var(--text)]'
                  : 'text-[var(--text-2)] hover:bg-[var(--surface)]'
              }`}
            >
              <span className="truncate">
                <span className="num text-[11px] opacity-60 mr-1.5">{pinned ? '当前' : `${idx + 1}.`}</span>
                {it.name}
              </span>
              <span className="inline-flex items-center gap-1 shrink-0">
                {(lockedOtherUser || lockedOtherTab) && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[6px] text-[10px] font-medium bg-[var(--warn-soft)] text-[var(--warn)]">
                    <AppIcon name="lock" className="w-3 h-3" color="var(--warning)" />
                    <span>{lockedOtherTab ? '他页' : `@${owner}`}</span>
                  </span>
                )}
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[6px] text-[11px] font-medium"
                  style={{ background: sm.bg, color: sm.text }}
                >
                  <span className="w-1.5 h-1.5 rounded-full" style={{ background: sm.dot }} />
                  {sm.label}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {(hasPrevPage || hasNextPage) && (
        <div className="px-3 py-2 border-t border-[var(--border)] flex items-center justify-between gap-2 text-[12px] text-[var(--text-2)]">
          <button
            type="button"
            className="mp-btn h-7 px-2.5 text-[12px]"
            disabled={!hasPrevPage}
            onClick={() => onChangePage(Math.max(0, pageOffset - PAGE_SIZE), 'last')}
          >
            上一页
          </button>
          <span className="mono num shrink-0">
            {totalMatched > 0
              ? `${Math.floor(pageOffset / PAGE_SIZE) + 1} / ${Math.max(1, Math.ceil(totalMatched / PAGE_SIZE))}`
              : '1 / 1'}
          </span>
          <button
            type="button"
            className="mp-btn h-7 px-2.5 text-[12px]"
            disabled={!hasNextPage}
            onClick={() => onChangePage(pageOffset + PAGE_SIZE, 'first')}
          >
            下一页
          </button>
        </div>
      )}
    </div>
  );
}
