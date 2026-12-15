import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, downloadFileFromApi, fmtNum, samplesExportUrl } from '../../api/client';
import type { SampleItem } from '../../api/types';
import { AppIcon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';

export function CurationPage({ embedded = false }: { embedded?: boolean }) {
  const [params, setParams] = useSearchParams();
  const mode = params.get('mode') === 'duplicates' ? 'duplicates' : 'queue';

  const [scene, setScene] = useState('');
  const [lighting, setLighting] = useState('');
  const [triageStatus, setTriageStatus] = useState('pending');
  const [selectedTokens, setSelectedTokens] = useState<string[]>([]);
  const [focusIdx, setFocusIdx] = useState<number | null>(null);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [targetDataset, setTargetDataset] = useState('');
  const [targetSplit, setTargetSplit] = useState('train');
  const [exportMsg, setExportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [downloadingFmt, setDownloadingFmt] = useState('');

  const qc = useQueryClient();

  const samplesQ = useQuery({
    queryKey: ['samples', scene, lighting, triageStatus],
    queryFn: () =>
      api.samples({
        scene: scene || undefined,
        lighting: lighting || undefined,
        triage_status: triageStatus || undefined,
        limit: 36,
      }),
    enabled: mode === 'queue',
  });

  const dupsQ = useQuery({
    queryKey: ['sample-duplicates'],
    queryFn: api.sampleDuplicates,
    enabled: mode === 'duplicates',
  });

  const datasetsQ = useQuery({
    queryKey: ['datasets'],
    queryFn: api.datasets,
  });

  const triageMut = useMutation({
    mutationFn: ({ token, status }: { token: string; status: string }) => api.sampleTriage(token, status),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['samples'] });
      qc.invalidateQueries({ queryKey: ['sample-duplicates'] });
    },
  });

  const batchTriageMut = useMutation({
    mutationFn: ({ tokens, status }: { tokens: string[]; status: string }) => api.samplesBatchTriage(tokens, status),
    onSuccess: () => {
      setSelectedTokens([]);
      qc.invalidateQueries({ queryKey: ['samples'] });
      qc.invalidateQueries({ queryKey: ['sample-duplicates'] });
    },
  });

  const promoteMut = useMutation({
    mutationFn: () => api.samplesPromote(targetDataset, selectedTokens, targetSplit),
    onSuccess: () => {
      setPromoteOpen(false);
      setSelectedTokens([]);
      qc.invalidateQueries({ queryKey: ['samples'] });
      qc.invalidateQueries({ queryKey: ['datasets'] });
    },
  });

  const items: SampleItem[] = samplesQ.data?.items || [];
  const datasets = datasetsQ.data?.datasets || [];

  useEffect(() => {
    if (!targetDataset && datasets.length > 0) {
      setTargetDataset(datasets[0].id);
    }
  }, [datasets, targetDataset]);

  // Keyboard flow in focus mode: K = keep, D = discard, X = quarantine, S / ArrowRight = next
  useEffect(() => {
    if (focusIdx === null || items.length === 0) return;
    const current = items[focusIdx];
    if (!current) return;

    const advance = () => {
      setFocusIdx((idx) => (idx === null ? null : idx + 1 < items.length ? idx + 1 : null));
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      const k = e.key.toLowerCase();
      if (k === 'k') {
        e.preventDefault();
        triageMut.mutate({ token: current.id, status: 'keep' });
        advance();
      } else if (k === 'd') {
        e.preventDefault();
        triageMut.mutate({ token: current.id, status: 'discard' });
        advance();
      } else if (k === 'x') {
        e.preventDefault();
        triageMut.mutate({ token: current.id, status: 'quarantine' });
        advance();
      } else if (k === 's' || e.key === 'ArrowRight') {
        e.preventDefault();
        advance();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setFocusIdx((idx) => (idx !== null && idx > 0 ? idx - 1 : idx));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusIdx, items, triageMut]);

  const toggleSelect = (tok: string) => {
    setSelectedTokens((prev) => (prev.includes(tok) ? prev.filter((t) => t !== tok) : [...prev, tok]));
  };

  const focusItem = focusIdx !== null ? items[focusIdx] : null;
  const allCurrentSelected = items.length > 0 && items.every((it) => selectedTokens.includes(it.id));

  const switchMode = (nextMode: 'queue' | 'duplicates') => {
    const next = new URLSearchParams(params);
    if (embedded && !next.get('tab')) next.set('tab', 'curation');
    if (nextMode === 'duplicates') next.set('mode', 'duplicates');
    else next.delete('mode');
    setParams(next);
  };

  const sampleZipHref = samplesExportUrl({
    format: 'zip',
    triageStatus,
    scene,
    lighting,
    tokens: selectedTokens.length > 0 ? selectedTokens : undefined,
  });
  const sampleCsvHref = samplesExportUrl({
    format: 'csv',
    triageStatus,
    scene,
    lighting,
    tokens: selectedTokens.length > 0 ? selectedTokens : undefined,
  });

  const triggerSampleDownload = async (fmt: 'zip' | 'csv', url: string, fallbackName: string) => {
    if (downloadingFmt) return;
    setExportMsg(null);
    setDownloadingFmt(fmt);
    const res = await downloadFileFromApi(url, fallbackName);
    setDownloadingFmt('');
    if (!res.ok) {
      setExportMsg({ ok: false, text: res.error || '导出失败' });
      return;
    }
    setExportMsg({ ok: true, text: `已开始下载 ${res.filename}` });
    window.setTimeout(() => setExportMsg(null), 2600);
  };

  return (
    <div className={embedded ? 'space-y-8' : 'mp-dashboard'}>
      <div className="flex flex-wrap items-center justify-between gap-4">
        {!embedded ? (
          <h1 className="mp-page-title">采样清洗</h1>
        ) : (
          <div className="text-[14px] text-[var(--ink-muted)]">
            筛选脱敏视觉样本、一键保留/丢弃/聚类去重，或批量加入 YOLO / Seg 数据集并导出样本包。
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <div className="mp-seg">
            <button
              type="button"
              className={mode === 'queue' ? 'active' : ''}
              onClick={() => switchMode('queue')}
            >
              清洗队列
            </button>
            <button
              type="button"
              className={mode === 'duplicates' ? 'active' : ''}
              onClick={() => switchMode('duplicates')}
            >
              重复聚类
            </button>
          </div>
          {selectedTokens.length > 0 && (
            <>
              <button
                type="button"
                className="mp-btn"
                onClick={() => batchTriageMut.mutate({ tokens: selectedTokens, status: 'discard' })}
              >
                批量丢弃 ({selectedTokens.length})
              </button>
              <button
                type="button"
                className="mp-btn mp-btn-primary"
                onClick={() => setPromoteOpen(true)}
              >
                入集 ({selectedTokens.length})
              </button>
            </>
          )}
          <button
            type="button"
            className="mp-btn"
            disabled={downloadingFmt === 'zip'}
            onClick={() => void triggerSampleDownload('zip', sampleZipHref, 'maapetit_samples.zip')}
          >
            <AppIcon name="download" />
            <span>
              {downloadingFmt === 'zip'
                ? '打包中...'
                : selectedTokens.length > 0
                  ? `导出所选 ZIP (${selectedTokens.length})`
                  : '导出样本 ZIP'}
            </span>
          </button>
          <button
            type="button"
            className="mp-btn"
            disabled={downloadingFmt === 'csv'}
            onClick={() => void triggerSampleDownload('csv', sampleCsvHref, 'samples_manifest.csv')}
          >
            <span>{downloadingFmt === 'csv' ? '导出中...' : '导出清单 CSV'}</span>
          </button>
        </div>
      </div>

      {exportMsg && (
        <div
          className={`px-4 py-3 rounded-[8px] text-[13px] ${
            exportMsg.ok
              ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
              : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
          }`}
        >
          {exportMsg.text}
        </div>
      )}

      {mode === 'queue' && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <div className="mp-seg">
              {[
                ['pending', '待清洗'],
                ['keep', '已保留'],
                ['discard', '已丢弃'],
                ['', '全部'],
              ].map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={triageStatus === k ? 'active' : ''}
                  onClick={() => setTriageStatus(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <Select
              value={scene}
              onChange={setScene}
              ariaLabel="场景"
              options={[
                { value: '', label: `全部场景 (${fmtNum(samplesQ.data?.total_all ?? 0)})` },
                ...(samplesQ.data?.facets.scenes || []).map((s) => ({
                  value: s.id,
                  label: `${s.label} (${s.count})`,
                })),
              ]}
            />

            <Select
              value={lighting}
              onChange={setLighting}
              ariaLabel="光照"
              options={[
                { value: '', label: '全部光照' },
                ...(samplesQ.data?.facets.lighting || []).map((l) => ({
                  value: l.id,
                  label: `${l.label} (${l.count})`,
                })),
              ]}
            />

            {items.length > 0 && (
              <>
                <button
                  type="button"
                  className="mp-btn"
                  onClick={() =>
                    setSelectedTokens(allCurrentSelected ? [] : items.map((it) => it.id))
                  }
                >
                  {allCurrentSelected ? '取消全选' : `全选本页 (${items.length})`}
                </button>
                <button type="button" className="mp-btn" onClick={() => setFocusIdx(0)}>
                  键盘速审
                </button>
              </>
            )}
          </div>

          {items.length === 0 ? (
            <div className="py-16 text-center text-[14px] text-[var(--ink-muted)]">暂无样本</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
              {items.map((item, idx) => {
                const selected = selectedTokens.includes(item.id);
                return (
                  <div
                    key={item.id}
                    data-active={selected ? 'true' : undefined}
                    className={`intent-host group relative rounded-[12px] overflow-hidden bg-[var(--surface)] transition-shadow ${
                      selected ? 'ring-2 ring-[var(--accent)]' : ''
                    }`}
                  >
                    <div
                      className="relative aspect-video bg-[var(--canvas-bg)] cursor-pointer"
                      onClick={() => setFocusIdx(idx)}
                    >
                      <img
                        src={`/api/samples/${encodeURIComponent(item.id)}/image`}
                        alt={item.event_label}
                        loading="lazy"
                        className="w-full h-full object-cover"
                      />
                      <div className="intent-actions absolute top-3 right-3 flex items-center gap-2">
                        <button
                          type="button"
                          className="mp-btn h-8 px-2.5 bg-[var(--surface)] border-transparent"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelect(item.id);
                          }}
                          aria-label="选择"
                        >
                          <AppIcon name={selected ? 'check' : 'add'} color={selected ? 'var(--accent-text)' : 'var(--text)'} />
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 px-4 py-3">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-medium truncate text-[var(--text)]">
                          {item.scene_label}
                        </div>
                        <div className="mp-meta truncate">
                          {item.lighting_label} · {item.triage_status}
                        </div>
                      </div>
                      <div className="intent-actions flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          className="mp-btn px-2 h-8"
                          title="保留 (K)"
                          onClick={() => triageMut.mutate({ token: item.id, status: 'keep' })}
                        >
                          <AppIcon name="check" color="var(--accent-text)" />
                        </button>
                        <button
                          type="button"
                          className="mp-btn px-2 h-8"
                          title="丢弃 (D)"
                          onClick={() => triageMut.mutate({ token: item.id, status: 'discard' })}
                        >
                          <AppIcon name="x" />
                        </button>
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger px-2 h-8"
                          title="隔离 (X)"
                          onClick={() => triageMut.mutate({ token: item.id, status: 'quarantine' })}
                        >
                          <AppIcon name="alert" color="var(--danger)" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {mode === 'duplicates' && (
        <div className="space-y-10">
          {[...(dupsQ.data?.exact_duplicate_groups || []), ...(dupsQ.data?.near_duplicate_groups || [])].map(
            (grp, gi) => (
              <div key={gi} className="space-y-4">
                <div className="flex items-center justify-between">
                  <span className="text-[16px] font-semibold">
                    {grp.kind === 'exact_sha256' ? '完全重复' : '视觉近似'} · {grp.samples.length} 张
                  </span>
                  <button
                    type="button"
                    className="mp-btn"
                    onClick={() => {
                      const rest = grp.samples.slice(1).map((s) => s.id);
                      if (rest.length > 0) batchTriageMut.mutate({ tokens: rest, status: 'discard' });
                    }}
                  >
                    保留首张并丢弃其余
                  </button>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
                  {grp.samples.map((s) => (
                    <div key={s.id} className="rounded-[12px] overflow-hidden bg-[var(--surface)]">
                      <img
                        src={`/api/samples/${encodeURIComponent(s.id)}/image`}
                        alt={s.id}
                        className="w-full aspect-video object-cover"
                      />
                    </div>
                  ))}
                </div>
              </div>
            ),
          )}
          {(dupsQ.data?.exact_duplicate_groups || []).length === 0 &&
            (dupsQ.data?.near_duplicate_groups || []).length === 0 && (
              <div className="py-12 text-center text-[14px] text-[var(--ink-muted)]">未检测到重复样本</div>
            )}
        </div>
      )}

      {/* Keyboard focus review modal */}
      <Modal
        open={Boolean(focusItem)}
        onClose={() => setFocusIdx(null)}
        title={focusItem ? `${focusItem.scene_label} · ${focusItem.lighting_label}` : ''}
        maxWidth={920}
      >
        {focusItem && (
          <div className="space-y-6">
            <img
              src={`/api/samples/${encodeURIComponent(focusItem.id)}/image`}
              alt={focusItem.id}
              className="w-full max-h-[60vh] object-contain rounded-[12px] bg-[var(--canvas-bg)]"
            />
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="text-[14px] text-[var(--ink-muted)] mono">
                {focusItem.width}×{focusItem.height} · {focusItem.triage_status}
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  className="mp-btn"
                  onClick={() => {
                    triageMut.mutate({ token: focusItem.id, status: 'discard' });
                    setFocusIdx((i) => (i !== null && i + 1 < items.length ? i + 1 : null));
                  }}
                >
                  丢弃 (D)
                </button>
                <button
                  type="button"
                  className="mp-btn mp-btn-danger"
                  onClick={() => {
                    triageMut.mutate({ token: focusItem.id, status: 'quarantine' });
                    setFocusIdx((i) => (i !== null && i + 1 < items.length ? i + 1 : null));
                  }}
                >
                  隔离 (X)
                </button>
                <button
                  type="button"
                  className="mp-btn mp-btn-primary"
                  onClick={() => {
                    triageMut.mutate({ token: focusItem.id, status: 'keep' });
                    setFocusIdx((i) => (i !== null && i + 1 < items.length ? i + 1 : null));
                  }}
                >
                  保留 (K)
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Promote to dataset modal */}
      <Modal open={promoteOpen} onClose={() => setPromoteOpen(false)} title="加入数据集" maxWidth={480}>
        <form
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (targetDataset) promoteMut.mutate();
          }}
        >
          <div className="space-y-2">
            <label className="text-[14px] text-[var(--ink-muted)] block">目标数据集</label>
            <Select
              className="w-full"
              value={targetDataset}
              onChange={setTargetDataset}
              ariaLabel="目标数据集"
              options={datasets.map((d) => ({ value: d.id, label: `${d.name} (${d.task_type})` }))}
            />
          </div>
          <div className="space-y-2">
            <label className="text-[14px] text-[var(--ink-muted)] block">Split</label>
            <Select
              className="w-full"
              value={targetSplit}
              onChange={setTargetSplit}
              ariaLabel="Split"
              options={[
                { value: 'train', label: 'train' },
                { value: 'val', label: 'val' },
                { value: 'test', label: 'test' },
              ]}
            />
          </div>
          <div className="flex justify-end gap-3">
            <button type="button" className="mp-btn" onClick={() => setPromoteOpen(false)}>
              取消
            </button>
            <button type="submit" className="mp-btn mp-btn-primary" disabled={!targetDataset || promoteMut.isPending}>
              确认入集
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
