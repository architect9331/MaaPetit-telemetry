import { useEffect, useRef } from 'react';
import { AppIcon } from '../../../../components/Icon';
import { Select } from '../../../../components/Select';
import type { DatasetItem } from '../../../../api/types';
import { getStatusMeta } from '../../labelHelpers';
import { PAGE_SIZE } from '../dataset';
import type { ItemLeaseState } from '../types';
import { DEFAULT_IMAGE_LIST_HEIGHT_RATIO } from './constants';

const EMPTY_LEASE: ItemLeaseState = { active: false, owner: '', otherUser: false, otherTab: false };

export function ImageListDock({
  items,
  retainedItem,
  height,
  selectedId,
  pageOffset,
  totalMatched,
  statusFilter,
  itemLeases,
  hasPrevPage,
  hasNextPage,
  onStatusFilterChange,
  onSelectItem,
  onChangePage,
}: {
  items: DatasetItem[];
  retainedItem?: DatasetItem;
  height: number | null;
  selectedId: number | null;
  pageOffset: number;
  totalMatched: number;
  statusFilter: string;
  itemLeases: Record<number, ItemLeaseState>;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  onStatusFilterChange: (next: string) => void;
  onSelectItem: (itemId: number) => void;
  onChangePage: (nextOffset: number, select: 'first' | 'last') => void;
}) {
  const fileBtnRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  useEffect(() => {
    if (selectedId === null) return;
    const el = fileBtnRefs.current[selectedId];
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedId]);

  const visibleItems = items.filter((item) => {
    const lease = itemLeases[item.id] ?? EMPTY_LEASE;
    return !((lease.otherUser || lease.otherTab) && item.id !== selectedId);
  });
  const rows = [
    ...(retainedItem ? [{ item: retainedItem, pinned: true, number: 0 }] : []),
    ...visibleItems.map((item, visibleIdx) => ({
      item,
      pinned: false,
      number: visibleIdx + 1,
    })),
  ];

  return (
    <div
      className="shrink-0 min-h-0 flex flex-col overflow-hidden"
      style={{ height: height ?? `${DEFAULT_IMAGE_LIST_HEIGHT_RATIO * 100}%` }}
    >
      <div className="p-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-[var(--text)] shrink-0">
          图片列表 ({rows.length})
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
        {rows.map(({ item: it, pinned, number }) => {
          const active = it.id === selectedId;
          const sm = getStatusMeta(it.status);
          const lease = itemLeases[it.id] ?? EMPTY_LEASE;
          const lockedOtherUser = lease.otherUser;
          const lockedOtherTab = lease.otherTab;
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
                <span className="num text-[11px] opacity-60 mr-1.5">{pinned ? '当前' : `${number}.`}</span>
                {it.name}
              </span>
              <span className="inline-flex items-center gap-1 shrink-0">
                {(lockedOtherUser || lockedOtherTab) && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[6px] text-[10px] font-medium bg-[var(--warn-soft)] text-[var(--warn)]">
                    <AppIcon name="lock" className="w-3 h-3" color="var(--warning)" />
                    <span>{lockedOtherTab ? '他页' : `@${lease.owner}`}</span>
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
