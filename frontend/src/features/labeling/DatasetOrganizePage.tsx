import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, fmtNum } from '../../api/client';
import type { DatasetItem } from '../../api/types';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { DataTable } from '../../components/DataTable';
import { AppIcon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { getSourceLabel, getStatusMeta } from './labelHelpers';

const SPLITS = ['train', 'val', 'test', 'val_corners'] as const;

/** Items per page in the organize table (the API caps `limit` at 120). */
const PAGE_SIZE = 60;

export function DatasetOrganizePage() {
  const { datasetId = '' } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [splitFilter, setSplitFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [pageOffset, setPageOffset] = useState(0);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [targetSplit, setTargetSplit] = useState('val');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [autoSplitOpen, setAutoSplitOpen] = useState(false);
  const [trainRatio, setTrainRatio] = useState(80);
  const [valRatio, setValRatio] = useState(15);
  const [testRatio, setTestRatio] = useState(5);
  const [splitSeed, setSplitSeed] = useState(42);
  const [splitStatusScope, setSplitStatusScope] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  const [actionError, setActionError] = useState('');

  const debouncedSearchQ = useDebouncedValue(searchQ, 300);

  const itemsQ = useQuery({
    queryKey: ['dataset-organize-items', datasetId, splitFilter, statusFilter, debouncedSearchQ, pageOffset],
    queryFn: ({ signal }) =>
      api.datasetItems({
        datasetId,
        split: splitFilter,
        status: statusFilter,
        q: debouncedSearchQ.trim(),
        offset: pageOffset,
        limit: PAGE_SIZE,
        signal,
      }),
    enabled: Boolean(datasetId),
  });

  const notify = (msg: string) => {
    setActionError('');
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg(''), 2400);
  };

  const batchMut = useMutation({
    mutationFn: (body: Parameters<typeof api.batchDatasetItems>[1]) =>
      api.batchDatasetItems(datasetId, body),
    onMutate: () => setActionError(''),
    onSuccess: (res) => {
      setSelectedIds([]);
      setConfirmDelete(false);
      setActionError('');
      qc.invalidateQueries({ queryKey: ['dataset-organize-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['datasets'] });
      notify(`已批量处理 ${res.updated} 项${res.skipped > 0 ? `（跳过 ${res.skipped} 项）` : ''}`);
    },
    onError: (err: any) => setActionError(err?.data?.error || err?.message || '批量操作失败'),
  });

  const autoSplitMut = useMutation({
    mutationFn: () =>
      api.autoSplitDataset(datasetId, {
        train_ratio: trainRatio,
        val_ratio: valRatio,
        test_ratio: testRatio,
        seed: splitSeed,
        status_filter: splitStatusScope,
      }),
    onMutate: () => setActionError(''),
    onSuccess: (res) => {
      setAutoSplitOpen(false);
      setActionError('');
      qc.invalidateQueries({ queryKey: ['dataset-organize-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['datasets'] });
      notify(`已按比例重新分配 ${res.updated} 个样本的 Split`);
    },
    onError: (err: any) => setActionError(err?.data?.error || err?.message || '自动划分 Split 失败'),
  });

  // Changing a filter swaps out the visible rows; a stale selection could otherwise apply a batch
  // action to samples the user can no longer see.
  useEffect(() => {
    setSelectedIds([]);
    setConfirmDelete(false);
    setPageOffset(0);
  }, [splitFilter, statusFilter, debouncedSearchQ]);

  // Same for paging: the rows on screen are replaced wholesale, so a selection carried over from
  // the previous page would silently drive a batch action on samples that are no longer visible.
  useEffect(() => {
    setSelectedIds([]);
    setConfirmDelete(false);
  }, [pageOffset]);

  const dataset = itemsQ.data?.dataset;
  const items: DatasetItem[] = itemsQ.data?.items || [];
  const totalAll = itemsQ.data?.total_all ?? 0;
  const totalMatched = itemsQ.data?.total_matched ?? 0;
  const hasPrevPage = pageOffset > 0;
  const hasNextPage = pageOffset + items.length < totalMatched;
  const isSeg = dataset?.task_type === 'seg';
  const splitCounts = dataset?.split_counts || {};
  const statusCounts = dataset?.status_counts || {};

  const allSelected = useMemo(
    () => items.length > 0 && items.every((it) => selectedIds.includes(it.id)),
    [items, selectedIds],
  );

  const toggleItem = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const ratioValid = trainRatio >= 0 && valRatio >= 0 && testRatio >= 0 && trainRatio + valRatio + testRatio === 100;

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <button
            type="button"
            className="mp-btn h-9 px-3"
            onClick={() => navigate('/datasets')}
          >
            <AppIcon name="arrowLeft" />
            <span>返回数据中心</span>
          </button>
          <h1 className="mp-page-title truncate">{dataset?.name || datasetId} · 样本整理</h1>
          {dataset && (
            <span className="mp-tag mono">
              {isSeg ? '语义分割' : 'YOLO 目标检测'} · {fmtNum(totalAll)} 张
            </span>
          )}
          {toastMsg && (
            <span className="mp-tag mp-tag-accent">
              {toastMsg}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            className="mp-btn"
            onClick={() => {
              setActionError('');
              setAutoSplitOpen(true);
            }}
            disabled={totalAll === 0 || autoSplitMut.isPending}
          >
            <AppIcon name="sliders" />
            <span>自动划分 Split</span>
          </button>
          <button
            type="button"
            className="mp-btn"
            onClick={() => navigate(`/datasets?tab=exports&dataset=${encodeURIComponent(datasetId)}`)}
          >
            <AppIcon name="download" />
            <span>导出 / 发布</span>
          </button>
          <button
            type="button"
            className="mp-btn mp-btn-primary"
            onClick={() => navigate(`/datasets/${encodeURIComponent(datasetId)}/label`)}
          >
            <AppIcon name="pen" color="#FFFFFF" />
            <span>进入打标工作台</span>
          </button>
        </div>
      </div>

      {actionError && (
        <div className="px-4 py-3 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
          {actionError}
        </div>
      )}

      {/* Unified Split & Status Overview */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="mp-card-tight flex flex-wrap items-center gap-2.5">
          <span className="text-[13px] font-medium text-[var(--text)] mr-1">Split 分布：</span>
          {SPLITS.map((sp) => (
            <button
              key={sp}
              type="button"
              onClick={() => setSplitFilter(splitFilter === sp ? '' : sp)}
              className={`px-2.5 py-1 rounded-[8px] text-[12px] font-medium cursor-pointer transition-colors ${
                splitFilter === sp
                  ? 'bg-[var(--accent-solid)] text-[#FFFFFF]'
                  : 'bg-[var(--surface-2)] text-[var(--text)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <span className="mono">{sp}</span> · <span className="num">{fmtNum(splitCounts[sp] ?? 0)}</span>
            </button>
          ))}
        </div>

        <div className="mp-card-tight flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-[var(--text)] mr-1">标注状态：</span>
          {(['pending', 'annotating', 'ai_draft', 'in_review', 'approved', 'rejected'] as const).map((st) => {
            const sm = getStatusMeta(st);
            const cnt = statusCounts[st] ?? 0;
            const active = statusFilter === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(active ? '' : st)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[8px] text-[12px] font-medium cursor-pointer ${
                  active ? 'ring-2 ring-[var(--accent)]' : ''
                }`}
                style={{ background: sm.bg, color: sm.text }}
              >
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: sm.dot }} />
                {sm.label} <span className="num">{cnt}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Filters & Batch Bar */}
      <div className="py-4 border-y border-[var(--border)] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <Select
              className="h-9 text-[13px] w-36"
              value={splitFilter}
              onChange={setSplitFilter}
              ariaLabel="按 Split 筛选"
              options={[
                { value: '', label: '全部 Split' },
                ...SPLITS.map((sp) => ({ value: sp, label: sp })),
              ]}
            />
            <Select
              className="h-9 text-[13px] w-36"
              value={statusFilter}
              onChange={setStatusFilter}
              ariaLabel="按状态筛选"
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
            <input
              type="text"
              className="mp-input h-9 w-52 text-[13px]"
              placeholder="搜索图片文件名"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
            />
          </div>

          <div className="flex items-center gap-2">
            {(hasPrevPage || hasNextPage) && (
              <div className="flex items-center gap-2 text-[12px] text-[var(--text-2)] mr-2">
                <button
                  type="button"
                  className="mp-btn h-8 px-2.5 text-[12px]"
                  disabled={!hasPrevPage}
                  onClick={() => setPageOffset(Math.max(0, pageOffset - PAGE_SIZE))}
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
                  className="mp-btn h-8 px-2.5 text-[12px]"
                  disabled={!hasNextPage}
                  onClick={() => setPageOffset(pageOffset + PAGE_SIZE)}
                >
                  下一页
                </button>
              </div>
            )}
            <button
              type="button"
              className="mp-btn h-9 px-3 text-[13px]"
              onClick={() => setSelectedIds(allSelected ? [] : items.map((i) => i.id))}
              disabled={items.length === 0}
            >
              {allSelected ? '取消全选' : `全选本页 (${items.length})`}
            </button>
          </div>
        </div>

        {selectedIds.length > 0 && (
          <div className="pt-3 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
            <span className="text-[13px] font-medium text-[var(--accent-text)]">已选中 {selectedIds.length} 个样本</span>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                className="h-8 text-[12px] w-32"
                value={targetSplit}
                onChange={setTargetSplit}
                ariaLabel="目标 Split"
                options={SPLITS.map((sp) => ({ value: sp, label: sp }))}
              />
              <button
                type="button"
                className="mp-btn h-8 px-3 text-[12px]"
                disabled={batchMut.isPending}
                onClick={() => batchMut.mutate({ item_ids: selectedIds, action: 'set_split', split: targetSplit })}
              >
                应用 Split
              </button>
              <button
                type="button"
                className="mp-btn h-8 px-3 text-[12px]"
                disabled={batchMut.isPending}
                onClick={() => batchMut.mutate({ item_ids: selectedIds, action: 'approve' })}
              >
                批量通过
              </button>
              <button
                type="button"
                className="mp-btn h-8 px-3 text-[12px]"
                disabled={batchMut.isPending}
                onClick={() => batchMut.mutate({ item_ids: selectedIds, action: 'reject', note: '整理退回重标' })}
              >
                批量需修改
              </button>
              <button
                type="button"
                className="mp-btn h-8 px-3 text-[12px]"
                disabled={batchMut.isPending}
                onClick={() => batchMut.mutate({ item_ids: selectedIds, action: 'reset_pending' })}
              >
                重置待标
              </button>
              {confirmDelete ? (
                <button
                  type="button"
                  className="mp-btn mp-btn-danger h-8 px-3 text-[12px]"
                  disabled={batchMut.isPending}
                  onClick={() => batchMut.mutate({ item_ids: selectedIds, action: 'delete' })}
                >
                  确认移出 ({selectedIds.length})
                </button>
              ) : (
                <button
                  type="button"
                  className="mp-btn mp-btn-danger h-8 px-3 text-[12px]"
                  onClick={() => setConfirmDelete(true)}
                >
                  移出数据集
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Items Table */}
      <DataTable
        caption="数据集样本列表"
        rows={items}
        rowKey={(it) => it.id}
        emptyText="当前筛选下暂无样本"
        columns={[
          {
            key: 'select',
            label: '',
            render: (it) => (
              <input
                type="checkbox"
                className="accent-[var(--accent-solid)] cursor-pointer"
                checked={selectedIds.includes(it.id)}
                onChange={() => toggleItem(it.id)}
                aria-label={`选择 ${it.name}`}
              />
            ),
          },
          {
            key: 'thumb',
            label: '样本',
            render: (it) => (
              <div className="flex items-center gap-3 min-w-0">
                <img
                  src={`/api/datasets/file?token=${encodeURIComponent(it.image_token)}`}
                  alt={it.name}
                  className="w-16 h-10 object-cover rounded-[8px] bg-[var(--canvas-bg)] shrink-0"
                  loading="lazy"
                />
                <div className="min-w-0">
                  <div className="font-medium text-[var(--text)] truncate max-w-[240px]">{it.name}</div>
                  <div className="mp-meta inline-flex items-center gap-1 flex-wrap">
                    <span>#{it.id} · {it.width}×{it.height}</span>
                    {it.lock_owner && (
                      <span className="inline-flex items-center gap-0.5 text-[var(--warn)]">
                        · <AppIcon name="lock" className="w-3.5 h-3.5" color="var(--warning)" /> @{it.lock_owner}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ),
          },
          {
            key: 'split',
            label: 'Split',
            render: (it) => (
              <span className="mp-tag mono text-[12px]">
                {it.split}
              </span>
            ),
          },
          {
            key: 'status',
            label: '状态',
            render: (it) => {
              const sm = getStatusMeta(it.status);
              return (
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-[8px] text-[12px] font-medium"
                  style={{ background: sm.bg, color: sm.text }}
                >
                  <span className="w-1.5 h-1.5 rounded-full" style={{ background: sm.dot }} />
                  {sm.label}
                </span>
              );
            },
          },
          {
            key: 'ann',
            label: '标注详情',
            render: (it) => {
              const cnt = isSeg ? it.polygon_count : it.box_count;
              return (
                <div className="text-[12px] text-[var(--text-2)] space-y-0.5">
                  <div className="text-[var(--text)] font-medium">
                    {cnt} {isSeg ? '个分割区域' : '个目标框'} · v{it.annotation_version || 0}
                  </div>
                  <div>
                    {it.annotation_source ? `${getSourceLabel(it.annotation_source)} · @${it.annotation_author}` : '暂无标注'}
                  </div>
                </div>
              );
            },
          },
          {
            key: 'actions',
            label: '',
            align: 'right',
            render: (it) => (
              <button
                type="button"
                className="mp-btn h-8 px-3 text-[12px]"
                onClick={() => navigate(`/datasets/${encodeURIComponent(datasetId)}/label?item=${it.id}`)}
              >
                去打标
              </button>
            ),
          },
        ]}
      />

      {/* Auto Split Modal */}
      <Modal open={autoSplitOpen} onClose={() => setAutoSplitOpen(false)} title="按比例自动划分 Split" maxWidth={480}>
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (ratioValid) autoSplitMut.mutate();
          }}
        >
          <p className="text-[13px] text-[var(--ink-muted)]">
            按指定比例与随机种子对数据集中的样本均匀重新分配 <span className="mono">train / val / test</span>，不会修改已有标注内容。
          </p>
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label className="text-[12px] text-[var(--ink-muted)] block">train (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                className="mp-input w-full num"
                value={trainRatio}
                onChange={(e) => setTrainRatio(Number(e.target.value || 0))}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] text-[var(--ink-muted)] block">val (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                className="mp-input w-full num"
                value={valRatio}
                onChange={(e) => setValRatio(Number(e.target.value || 0))}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] text-[var(--ink-muted)] block">test (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                className="mp-input w-full num"
                value={testRatio}
                onChange={(e) => setTestRatio(Number(e.target.value || 0))}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-[12px] text-[var(--ink-muted)] block">随机种子 (Seed)</label>
              <input
                type="number"
                className="mp-input w-full num"
                value={splitSeed}
                onChange={(e) => setSplitSeed(Number(e.target.value || 42))}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] text-[var(--ink-muted)] block">样本范围</label>
              <Select
                className="w-full"
                value={splitStatusScope}
                onChange={setSplitStatusScope}
                ariaLabel="划分范围"
                options={[
                  { value: '', label: '全部样本' },
                  { value: 'approved', label: '仅已通过样本' },
                ]}
              />
            </div>
          </div>

          {!ratioValid && (
            <div className="text-[13px] text-[var(--danger)]">train + val + test 比例之和必须等于 100%</div>
          )}

          {actionError && (
            <div className="px-4 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
              {actionError}
            </div>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <button type="button" className="mp-btn" onClick={() => setAutoSplitOpen(false)}>
              取消
            </button>
            <button type="submit" className="mp-btn mp-btn-primary" disabled={!ratioValid || autoSplitMut.isPending}>
              确认划分
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
