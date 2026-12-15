import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  api,
  datasetExportUrl,
  downloadFileFromApi,
  fmtBytes,
  fmtEpoch,
  fmtNum,
  friendlyApiError,
  samplesExportUrl,
} from '../../api/client';
import type { DatasetInfo, DatasetReleaseInfo } from '../../api/types';
import { DataTable } from '../../components/DataTable';
import { AppIcon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { CurationPage } from '../curation/CurationPage';

type DataTab = 'overview' | 'curation' | 'exports';

const EXPORT_FORMATS = [
  { value: 'standard', label: '标准训练包（YOLO txt / Seg PNG 掩码 + 原图 + data.yaml）' },
  { value: 'yolo_txt', label: 'YOLO / YOLO-Seg 文本格式（统一多边形/框 txt + 原图）' },
  { value: 'coco_json', label: 'COCO JSON 通用格式（instances_{split}.json + 原图）' },
  { value: 'labels_only', label: '仅标注与清单轻量包（不含原图，快速同步/备份）' },
];

const STATUS_OPTIONS = [
  { id: 'approved', label: '已通过' },
  { id: 'in_review', label: '待审核' },
  { id: 'annotating', label: '标注中' },
  { id: 'ai_draft', label: 'AI 预标注' },
  { id: 'rejected', label: '需修改' },
  { id: 'pending', label: '未标注' },
];

const SPLIT_OPTIONS = ['train', 'val', 'test', 'val_corners'];

export function DatasetsPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();

  const rawTab = params.get('tab');
  const activeTab: DataTab = rawTab === 'curation' ? 'curation' : rawTab === 'exports' ? 'exports' : 'overview';

  // Create dataset modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<'yolo' | 'seg'>('yolo');
  const [newClassesText, setNewClassesText] = useState('0:fish:鱼影');
  const [createError, setCreateError] = useState('');
  const YOLO_DEFAULT_CLASSES = '0:fish:鱼影';
  const SEG_DEFAULT_CLASSES = '1:fish:鱼影';

  // Unified Export & Release center state
  const [exportSource, setExportSource] = useState<string>(params.get('dataset') || '');
  const [exportFormat, setExportFormat] = useState('standard');
  const [exportStatuses, setExportStatuses] = useState<string[]>(['approved']);
  const [exportSplits, setExportSplits] = useState<string[]>([]);
  const [versionTag, setVersionTag] = useState('v1.0');
  const [releaseError, setReleaseError] = useState('');
  const [releaseToast, setReleaseToast] = useState('');
  const [downloadingKey, setDownloadingKey] = useState('');
  const [copiedSha, setCopiedSha] = useState('');
  const [confirmDelReleaseId, setConfirmDelReleaseId] = useState<number | null>(null);
  const lastAutoDsRef = useRef('');

  // Raw sample export filters inside export tab
  const [rawTriageStatus, setRawTriageStatus] = useState('keep');
  const [rawScene, setRawScene] = useState('');

  const dsQ = useQuery({ queryKey: ['datasets'], queryFn: api.datasets });
  const releasesQ = useQuery({
    queryKey: ['all-dataset-releases'],
    queryFn: () => api.allDatasetReleases(),
  });

  const datasets: DatasetInfo[] = dsQ.data?.datasets || [];
  const releases: DatasetReleaseInfo[] = releasesQ.data?.releases || [];
  const isRawSource = exportSource === '__raw__';
  const activeDs = datasets.find((d) => d.id === exportSource);

  // Apply a deep-linked `?dataset=` exactly once per param value. The effect re-runs whenever
  // `params` or `datasets` change, so writing the param back unconditionally would yank the
  // select back to the URL value right after the user picked another source.
  const appliedParamDatasetRef = useRef('');
  useEffect(() => {
    const qds = params.get('dataset') || '';
    if (qds) {
      if (appliedParamDatasetRef.current !== qds) {
        appliedParamDatasetRef.current = qds;
        setExportSource(qds);
      }
      return;
    }
    // Param gone: allow the same value to be applied again if it ever comes back.
    appliedParamDatasetRef.current = '';
    if (!exportSource && datasets.length > 0) {
      setExportSource(datasets[0].id);
    }
  }, [datasets, exportSource, params]);

  // Smart default status selection & cleanup whenever active export dataset loads or switches
  useEffect(() => {
    if (!activeDs || lastAutoDsRef.current === activeDs.id) return;
    lastAutoDsRef.current = activeDs.id;
    const sc = activeDs.status_counts || {};
    if ((sc.approved ?? 0) > 0) {
      setExportStatuses(['approved']);
    } else {
      const nonZero = STATUS_OPTIONS.filter((s) => (sc[s.id] ?? 0) > 0).map((s) => s.id);
      setExportStatuses(nonZero.length > 0 ? nonZero : ['approved']);
    }
    setExportSplits([]);
    setReleaseError('');
  }, [activeDs]);

  // Auto-suggest the next unused version tag for the current dataset.
  // The suggestion runs once per dataset (after the release list has actually loaded) and is
  // deliberately not keyed on `versionTag`, so editing — or clearing — the field is never
  // overwritten a moment later.
  const suggestedVersionForRef = useRef('');
  const releasesLoaded = Boolean(releasesQ.data);
  useEffect(() => {
    if (!exportSource || exportSource === '__raw__' || !releasesLoaded) return;
    if (suggestedVersionForRef.current === exportSource) return;
    suggestedVersionForRef.current = exportSource;
    const used = new Set(releases.filter((r) => r.dataset_id === exportSource).map((r) => r.version_tag));
    if (used.size === 0) {
      setVersionTag('v1.0');
      return;
    }
    for (let i = 0; i < 50; i++) {
      const cand = `v1.${i}`;
      if (!used.has(cand)) {
        setVersionTag(cand);
        break;
      }
    }
  }, [exportSource, releases, releasesLoaded]);

  const setTab = (next: DataTab, dsId?: string) => {
    const n = new URLSearchParams();
    if (next !== 'overview') n.set('tab', next);
    if (dsId) n.set('dataset', dsId);
    setParams(n);
    if (dsId) setExportSource(dsId);
  };

  const createMut = useMutation({
    mutationFn: () => {
      const lines = newClassesText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0) throw new Error('至少填写一个类别');
      const minClassId = newType === 'seg' ? 1 : 0;
      const seenIds = new Set<number>();
      const classes = lines.map((line, i) => {
        const [idStr, name, label] = line.split(':');
        const rawId = (idStr ?? '').trim();
        if (!/^\d+$/.test(rawId)) {
          throw new Error(`第 ${i + 1} 行类别 id 必须是非负整数（每行格式 id:name:label）`);
        }
        const clsId = Number(rawId);
        if (!Number.isInteger(clsId) || clsId < minClassId || clsId > 255) {
          throw new Error(
            newType === 'seg'
              ? `第 ${i + 1} 行类别 id 必须在 1–255 之间（分割任务的 0 保留给背景）`
              : `第 ${i + 1} 行类别 id 必须在 0–255 之间`,
          );
        }
        if (seenIds.has(clsId)) throw new Error(`类别 id ${clsId} 重复`);
        seenIds.add(clsId);
        const cleanName = (name || `cls_${i}`).trim();
        const cleanLabel = (label || name || `cls_${i}`).trim();
        return {
          id: clsId,
          name: cleanName,
          label: cleanLabel,
          color: [0, 113, 227, 160],
        };
      });
      return api.createDataset({ id: newId.trim(), name: newName.trim(), task_type: newType, classes });
    },
    onSuccess: () => {
      setCreateOpen(false);
      setCreateError('');
      setNewId('');
      setNewName('');
      qc.invalidateQueries({ queryKey: ['datasets'] });
    },
    onError: (err: any) =>
      setCreateError(friendlyApiError(err?.data?.error || err?.message || '创建数据集失败')),
  });

  const releaseMut = useMutation({
    mutationFn: () =>
      api.createDatasetRelease(exportSource, {
        version_tag: versionTag.trim(),
        export_format: exportFormat,
        include_statuses: exportStatuses,
        splits: exportSplits,
      }),
    onSuccess: (res) => {
      setReleaseError('');
      setReleaseToast(`已发布快照 ${res.release.zip_filename}（${res.release.item_count} 张）`);
      window.setTimeout(() => setReleaseToast(''), 3000);
      qc.invalidateQueries({ queryKey: ['datasets'] });
      qc.invalidateQueries({ queryKey: ['all-dataset-releases'] });
    },
    onError: (err: any) => setReleaseError(friendlyApiError(err?.data?.error || err?.message || '发布失败')),
  });

  const delReleaseMut = useMutation({
    mutationFn: ({ dsId, relId }: { dsId: string; relId: number }) =>
      api.deleteDatasetRelease(dsId, relId),
    onSuccess: () => {
      setConfirmDelReleaseId(null);
      qc.invalidateQueries({ queryKey: ['datasets'] });
      qc.invalidateQueries({ queryKey: ['all-dataset-releases'] });
    },
    onError: (err: any) =>
      setReleaseError(friendlyApiError(err?.data?.error || err?.message || '删除快照失败')),
  });

  const stats = useMemo(() => {
    const totalSamples = datasets.reduce((acc, d) => acc + (d.total_items || 0), 0);
    const totalApproved = datasets.reduce((acc, d) => acc + (d.status_counts?.approved || 0), 0);
    return {
      datasetCount: datasets.length,
      totalSamples,
      totalApproved,
      releaseCount: releases.length,
    };
  }, [datasets, releases.length]);

  const toggleStatus = (id: string) => {
    setReleaseError('');
    setExportStatuses((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleSplit = (sp: string) => {
    setReleaseError('');
    setExportSplits((prev) => (prev.includes(sp) ? prev.filter((x) => x !== sp) : [...prev, sp]));
  };

  const selectedStatusCount = useMemo(() => {
    if (!activeDs) return 0;
    return exportStatuses.reduce((acc, st) => acc + (activeDs.status_counts?.[st] ?? 0), 0);
  }, [activeDs, exportStatuses]);

  const selectedSplitCount = useMemo(() => {
    if (!activeDs) return 0;
    if (exportSplits.length === 0) return activeDs.total_items;
    return exportSplits.reduce((acc, sp) => acc + (activeDs.split_counts?.[sp] ?? 0), 0);
  }, [activeDs, exportSplits]);

  const canExportDataset = Boolean(
    activeDs && exportStatuses.length > 0 && selectedStatusCount > 0 && selectedSplitCount > 0,
  );

  const directExportHref = !isRawSource && exportSource
    ? datasetExportUrl(exportSource, {
        format: exportFormat,
        statuses: exportStatuses,
        splits: exportSplits,
      })
    : '';
  const rawZipHref = samplesExportUrl({ format: 'zip', triageStatus: rawTriageStatus, scene: rawScene.trim() });
  const rawCsvHref = samplesExportUrl({ format: 'csv', triageStatus: rawTriageStatus, scene: rawScene.trim() });

  const handleDownload = async (key: string, url: string, fallbackName: string) => {
    if (!url || downloadingKey) return;
    setReleaseError('');
    setDownloadingKey(key);
    const res = await downloadFileFromApi(url, fallbackName);
    setDownloadingKey('');
    if (!res.ok) {
      setReleaseError(res.error || '下载失败');
      return;
    }
    setReleaseToast(`已开始下载 ${res.filename}`);
    window.setTimeout(() => setReleaseToast(''), 3000);
  };

  return (
    <div className="mp-dashboard">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="mp-page-title">数据中心</h1>
          <p className="text-[13px] text-[var(--text-2)] m-0">
            统一管理原始视觉采样清洗、YOLO / 分割数据集整理、线上协同打标与多格式训练包导出。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="mp-seg" role="tablist" aria-label="数据中心分页">
            {[
              ['overview', '数据集总览'],
              ['curation', '采样清洗与入集'],
              ['exports', '导出与版本快照'],
            ].map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={activeTab === k}
                className={activeTab === k ? 'active' : ''}
                onClick={() => setTab(k as DataTab)}
              >
                {lbl}
              </button>
            ))}
          </div>

          {activeTab === 'overview' && (
            <button
              type="button"
              className="mp-btn mp-btn-primary"
              onClick={() => {
                setCreateError('');
                setCreateOpen(true);
              }}
            >
              <AppIcon name="add" color="#FFFFFF" />
              <span>新建数据集</span>
            </button>
          )}
        </div>
      </div>

      {/* Tab 1: Overview */}
      {activeTab === 'overview' && (
        <div className="mp-dashboard">
          <div className="mp-kpi-strip mp-enter">
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">数据集总数</div>
              <div className="mp-kpi-value">{fmtNum(stats.datasetCount)}</div>
            </div>
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">纳管训练样本</div>
              <div className="mp-kpi-value">{fmtNum(stats.totalSamples)}</div>
            </div>
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">已通过审核标注</div>
              <div className="mp-kpi-value text-[var(--accent-text)]">{fmtNum(stats.totalApproved)}</div>
            </div>
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">历史版本快照</div>
              <div className="mp-kpi-value">{fmtNum(stats.releaseCount)}</div>
            </div>
          </div>

          <DataTable
            caption="数据集列表"
            rows={datasets}
            rowKey={(d) => d.id}
            onRowClick={(d) => navigate(`/datasets/${encodeURIComponent(d.id)}/label`)}
            emptyText="暂无数据集，可点击右上角「新建数据集」"
            columns={[
              {
                key: 'name',
                label: '数据集',
                render: (d) => (
                  <div className="space-y-0.5">
                    <div className="font-medium text-[var(--text)]">{d.name}</div>
                    <div className="mp-meta">
                      {d.id} · {d.classes?.length ?? 0} 个类别
                    </div>
                  </div>
                ),
              },
              {
                key: 'type',
                label: '任务类型',
                render: (d) => (
                  <span className="mp-tag">
                    {d.task_type === 'yolo' ? 'YOLO 目标检测' : '语义分割'}
                  </span>
                ),
              },
              {
                key: 'splits',
                label: 'Split 分布',
                render: (d) => {
                  const sc = d.split_counts || {};
                  const parts = ['train', 'val', 'test'].filter((sp) => (sc[sp] ?? 0) > 0);
                  return parts.length > 0 ? (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {parts.map((sp) => (
                        <span
                          key={sp}
                          className="mp-tag mono text-[11px]"
                        >
                          {sp}:{sc[sp]}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-[12px] text-[var(--text-3)]">暂无样本</span>
                  );
                },
              },
              {
                key: 'progress',
                label: '通过 / 总样本',
                align: 'right',
                render: (d) => {
                  const app = d.status_counts?.approved ?? 0;
                  const rev = d.status_counts?.in_review ?? 0;
                  return (
                    <div className="text-right num mono">
                      <span className="font-medium text-[var(--accent-text)]">{fmtNum(app)}</span>
                      <span className="text-[var(--text-2)]"> / {fmtNum(d.total_items)}</span>
                      {rev > 0 && (
                        <div className="text-[11px] text-[var(--warn)]">待审 {rev}</div>
                      )}
                    </div>
                  );
                },
              },
              {
                key: 'latest',
                label: '最新快照',
                render: (d) =>
                  d.zip_filename ? (
                    <span className="mono text-[12px] text-[var(--ink-muted)]">
                      {d.zip_filename} ({fmtBytes(d.zip_size_bytes)})
                    </span>
                  ) : (
                    <span className="text-[12px] text-[var(--ink-muted)]">未发布</span>
                  ),
              },
              {
                key: 'actions',
                label: '操作',
                align: 'right',
                render: (d) => (
                  <div className="inline-flex items-center gap-2">
                    <button
                      type="button"
                      className="mp-btn h-8 px-2.5 text-[12px]"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/datasets/${encodeURIComponent(d.id)}/organize`);
                      }}
                    >
                      整理样本
                    </button>
                    <button
                      type="button"
                      className="mp-btn h-8 px-2.5 text-[12px]"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/datasets/${encodeURIComponent(d.id)}/label`);
                      }}
                    >
                      开始标注
                    </button>
                    <button
                      type="button"
                      className="mp-btn h-8 px-2.5 text-[12px]"
                      onClick={(e) => {
                        e.stopPropagation();
                        setTab('exports', d.id);
                      }}
                    >
                      导出/发布
                    </button>
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Tab 2: Curation */}
      {activeTab === 'curation' && <CurationPage embedded />}

      {/* Tab 3: Unified Export & Snapshot Center */}
      {activeTab === 'exports' && (
        <div className="mp-dashboard">
          <section className="mp-section space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="mp-title">统一导出与版本快照打包</h2>
                <p className="text-[13px] text-[var(--text-2)] mt-1 mb-0">
                  支持一键按多格式实时打包下载（不写快照记录），或将当前筛选固化为带 SHA-256 校验码的版本快照。
                </p>
              </div>
              {releaseToast && (
                <span className="mp-tag mp-tag-ok px-3 py-1 text-[13px]">
                  {releaseToast}
                </span>
              )}
            </div>

            {releaseError && (
              <div className="px-4 py-3 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
                {releaseError}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-[13px] font-medium text-[var(--ink-muted)]">数据源</label>
                <Select
                  className="w-full"
                  value={exportSource}
                  onChange={setExportSource}
                  ariaLabel="选择导出数据源"
                  options={[
                    ...datasets.map((d) => ({
                      value: d.id,
                      label: `${d.name} (${d.task_type === 'yolo' ? 'YOLO' : 'Seg'} · ${d.total_items} 张)`,
                    })),
                    { value: '__raw__', label: '原始视觉采样库 (Raw Samples · 含元数据 CSV)' },
                  ]}
                />
              </div>

              {!isRawSource && (
                <div className="space-y-1.5">
                  <label className="text-[13px] font-medium text-[var(--ink-muted)]">导出格式</label>
                  <Select
                    className="w-full"
                    value={exportFormat}
                    onChange={setExportFormat}
                    ariaLabel="选择导出格式"
                    options={EXPORT_FORMATS}
                  />
                </div>
              )}
            </div>

            {!isRawSource && activeDs ? (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-[var(--ink-muted)]">包含标注状态</span>
                      <div className="flex items-center gap-3 text-[12px]">
                        <button
                          type="button"
                          className="text-[var(--accent-text)] hover:underline cursor-pointer"
                          onClick={() => {
                            setReleaseError('');
                            setExportStatuses(['approved']);
                          }}
                        >
                          仅已通过
                        </button>
                        <button
                          type="button"
                          className="text-[var(--accent-text)] hover:underline cursor-pointer"
                          onClick={() => {
                            setReleaseError('');
                            const sc = activeDs.status_counts || {};
                            const nonZero = STATUS_OPTIONS.filter((s) => (sc[s.id] ?? 0) > 0).map((s) => s.id);
                            setExportStatuses(nonZero);
                          }}
                        >
                          全选有样本状态
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {STATUS_OPTIONS.map((st) => {
                        const checked = exportStatuses.includes(st.id);
                        return (
                          <button
                            key={st.id}
                            type="button"
                            onClick={() => toggleStatus(st.id)}
                            className={`px-3 py-1.5 rounded-[8px] text-[13px] cursor-pointer transition-colors ${
                              checked
                                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                                : 'bg-[var(--surface)] text-[var(--text-2)] hover:text-[var(--text)] hover:bg-[var(--surface-2)]'
                            }`}
                          >
                            {st.label} ({activeDs.status_counts?.[st.id] ?? 0})
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[13px] font-medium text-[var(--text-2)]">限定 Split</span>
                      <span className="mp-meta">
                        {exportSplits.length === 0 ? '未勾选 = 全部 Split' : `已选 ${exportSplits.length} 项`}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {SPLIT_OPTIONS.map((sp) => {
                        const checked = exportSplits.includes(sp);
                        return (
                          <button
                            key={sp}
                            type="button"
                            onClick={() => toggleSplit(sp)}
                            className={`mono px-3 py-1.5 rounded-[8px] text-[13px] cursor-pointer transition-colors ${
                              checked
                                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                                : 'bg-[var(--surface)] text-[var(--text-2)] hover:text-[var(--text)] hover:bg-[var(--surface-2)]'
                            }`}
                          >
                            {sp} ({activeDs.split_counts?.[sp] ?? 0})
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {!canExportDataset && (
                  <div className="px-4 py-3 rounded-[8px] bg-[var(--warn-soft)] text-[var(--warn)] text-[13px] flex flex-wrap items-center justify-between gap-3">
                    <span>
                      当前筛选条件下匹配 0 张样本，无法导出或发布。请勾选含样本的状态，或前往「整理样本」先批量通过审核。
                    </span>
                    <button
                      type="button"
                      className="underline font-medium cursor-pointer"
                      onClick={() => navigate(`/datasets/${encodeURIComponent(activeDs.id)}/organize`)}
                    >
                      前往整理样本
                    </button>
                  </div>
                )}

                <div className="pt-4 border-t border-[var(--line)] flex flex-wrap items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      className="mp-btn"
                      disabled={!canExportDataset || downloadingKey === 'adhoc'}
                      onClick={() =>
                        void handleDownload('adhoc', directExportHref, `${activeDs.id}-${exportFormat}.zip`)
                      }
                    >
                      <AppIcon name="download" />
                      <span>
                        {downloadingKey === 'adhoc' ? '正在打包...' : `立即导出下载 (${exportFormat})`}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="mp-btn"
                      onClick={() => navigate(`/datasets/${encodeURIComponent(activeDs.id)}/organize`)}
                    >
                      去整理此数据集 Split
                    </button>
                    {canExportDataset && (
                      <span className="text-[12px] text-[var(--ink-muted)] num">
                        当前状态共 {selectedStatusCount} 张可打包样本
                      </span>
                    )}
                  </div>

                  <form
                    className="flex flex-wrap items-center gap-2.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (canExportDataset && versionTag.trim()) releaseMut.mutate();
                    }}
                  >
                    <input
                      type="text"
                      className="mp-input h-9 w-36 mono text-[13px]"
                      placeholder="版本号 v1.0"
                      value={versionTag}
                      onChange={(e) => setVersionTag(e.target.value)}
                      required
                    />
                    <button
                      type="submit"
                      className="mp-btn mp-btn-primary h-9 px-4"
                      disabled={!canExportDataset || releaseMut.isPending || !versionTag.trim()}
                    >
                      {releaseMut.isPending ? '发布中...' : '发布正式快照'}
                    </button>
                  </form>
                </div>
              </>
            ) : isRawSource ? (
              <div className="space-y-4 pt-2 border-t border-[var(--line)]">
                <div className="flex flex-wrap items-center gap-3">
                  <Select
                    className="w-44"
                    value={rawTriageStatus}
                    onChange={setRawTriageStatus}
                    ariaLabel="原始样本筛选状态"
                    options={[
                      { value: 'keep', label: '已保留 (keep)' },
                      { value: 'pending', label: '待清洗 (pending)' },
                      { value: 'discard', label: '已丢弃 (discard)' },
                      { value: '', label: '全部状态' },
                    ]}
                  />
                  <input
                    type="text"
                    className="mp-input w-48"
                    placeholder="场景筛选（如 coastal）"
                    value={rawScene}
                    onChange={(e) => setRawScene(e.target.value)}
                  />
                  <button
                    type="button"
                    className="mp-btn mp-btn-primary"
                    disabled={downloadingKey === 'raw-zip'}
                    onClick={() => void handleDownload('raw-zip', rawZipHref, 'maapetit_samples.zip')}
                  >
                    <AppIcon name="download" color="#FFFFFF" />
                    <span>{downloadingKey === 'raw-zip' ? '打包中...' : '下载样本图片包 (ZIP)'}</span>
                  </button>
                  <button
                    type="button"
                    className="mp-btn"
                    disabled={downloadingKey === 'raw-csv'}
                    onClick={() => void handleDownload('raw-csv', rawCsvHref, 'samples_manifest.csv')}
                  >
                    <span>{downloadingKey === 'raw-csv' ? '导出中...' : '导出样本清单 (CSV)'}</span>
                  </button>
                </div>
              </div>
            ) : null}
          </section>

          {/* All Release Snapshots Table */}
          <section className="mp-section space-y-4">
            <h2 className="mp-title">全站已发布版本快照 ({releases.length})</h2>
            <DataTable
              caption="版本快照历史"
              rows={releases}
              rowKey={(r) => r.id}
              emptyText="暂无版本快照，请在上方选择数据集并「发布正式快照」"
              columns={[
                {
                  key: 'dataset',
                  label: '数据集',
                  render: (r) => (
                    <div className="space-y-0.5">
                      <div className="font-medium text-[var(--text)]">{r.dataset_name || r.dataset_id}</div>
                      <div className="mp-meta">{r.dataset_id}</div>
                    </div>
                  ),
                },
                {
                  key: 'tag',
                  label: '版本',
                  render: (r) => (
                    <span className="mono font-medium text-[var(--accent-text)]">{r.version_tag}</span>
                  ),
                },
                {
                  key: 'counts',
                  label: '样本 / Split',
                  render: (r) => (
                    <div className="space-y-0.5 text-[12px]">
                      <div className="num font-medium">{fmtNum(r.item_count)} 张</div>
                      <div className="mp-meta">
                        {Object.entries(r.split_counts || {})
                          .map(([k, v]) => `${k}:${v}`)
                          .join(' · ') || '—'}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'sha',
                  label: '文件大小 / SHA-256',
                  render: (r) => (
                    <div className="text-[12px] space-y-0.5">
                      <div className="num text-[var(--text)]">{fmtBytes(r.zip_size_bytes)}</div>
                      <button
                        type="button"
                        className="mono text-[11px] text-[var(--text-3)] hover:text-[var(--accent-text)] cursor-pointer"
                        title="点击复制完整 SHA-256"
                        onClick={() => {
                          const markCopied = () => {
                            setReleaseError('');
                            setCopiedSha(r.zip_sha256);
                            window.setTimeout(
                              () => setCopiedSha((cur) => (cur === r.zip_sha256 ? '' : cur)),
                              1500,
                            );
                          };
                          const reportCopyError = () => {
                            setCopiedSha('');
                            setReleaseError('复制失败：浏览器拒绝或不支持剪贴板写入，请手动选择 SHA-256 复制。');
                          };
                          if (!navigator.clipboard?.writeText) {
                            reportCopyError();
                            return;
                          }
                          try {
                            void navigator.clipboard
                              .writeText(r.zip_sha256)
                              .then(markCopied)
                              .catch(reportCopyError);
                          } catch {
                            reportCopyError();
                          }
                        }}
                      >
                        {copiedSha === r.zip_sha256
                          ? '已复制 SHA-256'
                          : `${(r.zip_sha256 || '').slice(0, 12)}…`}
                      </button>
                    </div>
                  ),
                },
                {
                  key: 'by',
                  label: '发布人 / 时间',
                  render: (r) => (
                    <div className="text-[12px] text-[var(--ink-muted)] space-y-0.5">
                      <div>@{r.created_by}</div>
                      <div className="num">{fmtEpoch(r.created_at)}</div>
                    </div>
                  ),
                },
                {
                  key: 'actions',
                  label: '',
                  align: 'right',
                  render: (r) => (
                    <div className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        className="mp-btn h-8 px-3 text-[12px]"
                        disabled={downloadingKey === `rel-${r.id}`}
                        onClick={() =>
                          void handleDownload(
                            `rel-${r.id}`,
                            `/api/datasets/${encodeURIComponent(r.dataset_id)}/releases/${r.id}/download`,
                            r.zip_filename || `${r.dataset_id}-${r.version_tag}.zip`,
                          )
                        }
                      >
                        <AppIcon name="download" />
                        <span>{downloadingKey === `rel-${r.id}` ? '下载中...' : '下载 ZIP'}</span>
                      </button>
                      {confirmDelReleaseId === r.id ? (
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                          disabled={delReleaseMut.isPending}
                          onClick={() => delReleaseMut.mutate({ dsId: r.dataset_id, relId: r.id })}
                        >
                          {delReleaseMut.isPending ? '删除中...' : '确认删除'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                          onClick={() => setConfirmDelReleaseId(r.id)}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </section>
        </div>
      )}

      {/* Create Dataset Modal */}
      <Modal
        open={createOpen}
        onClose={() => {
          setCreateOpen(false);
          setCreateError('');
        }}
        title="新建数据集"
        maxWidth={520}
      >
        <form
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            createMut.mutate();
          }}
        >
          <div className="space-y-2">
            <label className="text-[14px] text-[var(--ink-muted)] block">ID（小写字母/数字/下划线）</label>
            <input
              type="text"
              className="mp-input w-full mono"
              placeholder="fish_det_v1"
              value={newId}
              onChange={(e) => setNewId(e.target.value)}
              required
            />
          </div>
          <div className="space-y-2">
            <label className="text-[14px] text-[var(--ink-muted)] block">名称</label>
            <input
              type="text"
              className="mp-input w-full"
              placeholder="鱼影目标检测"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              required
            />
          </div>
          <div className="space-y-2">
            <label className="text-[14px] text-[var(--ink-muted)] block">任务类型</label>
            <Select
              className="w-full"
              value={newType}
              onChange={(v) => {
                const next = v as 'yolo' | 'seg';
                setNewType(next);
                setNewClassesText((prev) =>
                  prev === YOLO_DEFAULT_CLASSES && next === 'seg'
                    ? SEG_DEFAULT_CLASSES
                    : prev === SEG_DEFAULT_CLASSES && next === 'yolo'
                      ? YOLO_DEFAULT_CLASSES
                      : prev,
                );
              }}
              ariaLabel="任务类型"
              options={[
                { value: 'yolo', label: 'YOLO 目标检测' },
                { value: 'seg', label: '语义分割 (Polygon → PNG Mask)' },
              ]}
            />
          </div>
          <div className="space-y-2">
            <label className="text-[14px] text-[var(--ink-muted)] block">
              类别（每行 id:name:label{newType === 'seg' ? '，seg 类别 id 从 1 开始' : ''}）
            </label>
            <textarea
              className="w-full p-3 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] mono text-[13px] outline-none focus:border-[var(--accent)]"
              rows={3}
              value={newClassesText}
              onChange={(e) => setNewClassesText(e.target.value)}
            />
          </div>
          {createError && (
            <div className="px-4 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
              {createError}
            </div>
          )}
          <div className="flex justify-end gap-3">
            <button
              type="button"
              className="mp-btn"
              disabled={createMut.isPending}
              onClick={() => {
                setCreateOpen(false);
                setCreateError('');
              }}
            >
              取消
            </button>
            <button type="submit" className="mp-btn mp-btn-primary" disabled={createMut.isPending}>
              {createMut.isPending ? '创建中...' : '创建'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
