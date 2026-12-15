import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, downloadFileFromApi, fmtNum, samplesExportUrl } from '../../api/client';
import type { SampleItem } from '../../api/types';
import { AppIcon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';

/** Samples per request in the curation review queue (the API caps `limit` at 72). */
const PAGE_SIZE = 36;

export function CurationPage({ embedded = false }: { embedded?: boolean }) {
  const [params, setParams] = useSearchParams();
  const mode = params.get('mode') === 'duplicates' ? 'duplicates' : 'queue';

  const [scene, setScene] = useState('');
  const [lighting, setLighting] = useState('');
  const [triageStatus, setTriageStatus] = useState('pending');
  const [selectedTokens, setSelectedTokens] = useState<string[]>([]);
  const [focusToken, setFocusToken] = useState<string | null>(null);
  const [pageOffset, setPageOffset] = useState(0);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [targetDataset, setTargetDataset] = useState('');
  const [targetSplit, setTargetSplit] = useState('train');
  const [exportMsg, setExportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [downloadingFmt, setDownloadingFmt] = useState('');

  const qc = useQueryClient();
  // Focus to pick up once a freshly requested page has loaded (after the cursor ran off a page).
  const pendingFocusFirstRef = useRef(false);
  const pendingFocusLastRef = useRef(false);
  // Last slot the focused sample occupied, to recover if it disappears from the list.
  const lastFocusIdxRef = useRef(0);
  // Rows triaged out of the current filtered list since the page cursor was last anchored there.
  // Each one shifts every later sample's offset down by 1, so the next page must start that much
  // earlier — otherwise the samples sliding into the freed slots are silently skipped.
  const removedSinceAnchorRef = useRef(0);

  const samplesQ = useQuery({
    queryKey: ['samples', scene, lighting, triageStatus, pageOffset],
    queryFn: ({ signal }) =>
      api.samples(
        {
          scene: scene || undefined,
          lighting: lighting || undefined,
          triage_status: triageStatus || undefined,
          offset: pageOffset,
          limit: PAGE_SIZE,
        },
        signal,
      ),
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
    onMutate: () => setActionMsg(null),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['samples'] });
      qc.invalidateQueries({ queryKey: ['sample-duplicates'] });
    },
    onError: (err: any) => setActionMsg({ ok: false, text: err?.data?.error || err?.message || '标注清洗状态失败' }),
  });

  const batchTriageMut = useMutation({
    mutationFn: ({ tokens, status }: { tokens: string[]; status: string }) => api.samplesBatchTriage(tokens, status),
    onMutate: () => setActionMsg(null),
    onSuccess: () => {
      setSelectedTokens([]);
      qc.invalidateQueries({ queryKey: ['samples'] });
      qc.invalidateQueries({ queryKey: ['sample-duplicates'] });
    },
    onError: (err: any) => setActionMsg({ ok: false, text: err?.data?.error || err?.message || '批量清洗失败' }),
  });

  const promoteMut = useMutation({
    mutationFn: () => api.samplesPromote(targetDataset, selectedTokens, targetSplit),
    onMutate: () => setActionMsg(null),
    onSuccess: () => {
      setPromoteOpen(false);
      setSelectedTokens([]);
      qc.invalidateQueries({ queryKey: ['samples'] });
      qc.invalidateQueries({ queryKey: ['datasets'] });
    },
    onError: (err: any) => setActionMsg({ ok: false, text: err?.data?.error || err?.message || '加入数据集失败' }),
  });

  const items: SampleItem[] = samplesQ.data?.items || [];
  const datasets = datasetsQ.data?.datasets || [];
  const totalMatched = samplesQ.data?.total_matched ?? 0;
  const hasNextPage = pageOffset + items.length < totalMatched;
  const hasPrevPage = pageOffset > 0;
  // Stable boolean (not the data object) so the keyboard effect below stays mounted across polls.
  const pageLoaded = Boolean(samplesQ.data);

  // Filter changes invalidate the current page cursor and any queued page hand-off.
  useEffect(() => {
    setPageOffset(0);
    setFocusToken(null);
    pendingFocusFirstRef.current = false;
    pendingFocusLastRef.current = false;
    removedSinceAnchorRef.current = 0;
  }, [scene, lighting, triageStatus]);

  // The offset math above is only valid within one page visit: a manual page jump re-anchors the
  // cursor against a freshly loaded list, so the accumulated shrinkage starts over.
  useEffect(() => {
    removedSinceAnchorRef.current = 0;
  }, [pageOffset]);

  // A selection made under one filter must not leak into the next one (it could hide samples
  // that were never visible to the user).
  useEffect(() => {
    setSelectedTokens([]);
  }, [scene, lighting, triageStatus, pageOffset]);

  useEffect(() => {
    if (!targetDataset && datasets.length > 0) {
      setTargetDataset(datasets[0].id);
    }
  }, [datasets, targetDataset]);

  // Keyboard flow in focus mode: K = keep, D = discard, X = quarantine, S / ArrowRight = next.
  //
  // Focus is anchored to the sample *token*, not its index. Triaging under a status filter makes
  // the sample drop out of the list on the next refetch, so an index-based cursor would land on
  // the row after the one that just shifted into the freed slot, silently skipping half the queue.
  const focusIdx = focusToken === null ? null : items.findIndex((it) => it.id === focusToken);
  // Slot the focused sample last occupied, used to recover when it vanishes from the list.
  if (focusIdx !== null && focusIdx >= 0) lastFocusIdxRef.current = focusIdx;

  useEffect(() => {
    if (focusToken !== null && items.length > 0 && focusIdx === -1) {
      // A queued page hand-off owns the next focus pick — do not fight it.
      if (pendingFocusFirstRef.current || pendingFocusLastRef.current) return;
      // The sample left the list without us advancing (filters, another tab, a triage landing).
      // Land on whatever now occupies its slot so the flow does not stall.
      const slot = Math.min(lastFocusIdxRef.current, items.length - 1);
      setFocusToken(slot >= 0 ? items[slot].id : null);
      return;
    }
    // The page ran dry under a filter (every row on it was triaged out, or a hand-off landed past
    // the end of a list that just shrank): drop any queued pick and step back a page, or release
    // the cursor when there is nowhere left to go.
    if (focusToken !== null && items.length === 0 && pageLoaded) {
      pendingFocusFirstRef.current = false;
      pendingFocusLastRef.current = false;
      if (pageOffset > 0 && totalMatched > 0) {
        pendingFocusLastRef.current = true;
        setPageOffset(Math.max(0, pageOffset - PAGE_SIZE));
      } else {
        setFocusToken(null);
      }
      return;
    }
    if (focusToken === null || items.length === 0 || focusIdx === null || focusIdx < 0) return;
    const currentIdx = focusIdx;
    const current = items[currentIdx];

    const goToToken = (token: string | null) => setFocusToken(token);

    /**
     * Hand the walk over to the next page. Every row triaged out of the filtered list since the
     * cursor was anchored here pulled the remaining samples one offset earlier, so the next page
     * starts that much sooner — jumping a full PAGE_SIZE would skip exactly the samples that slid
     * into the freed slots (the "every page skips its first row" bug under a status filter).
     */
    const toNextPage = () => {
      pendingFocusFirstRef.current = true;
      setPageOffset(Math.max(pageOffset, pageOffset + PAGE_SIZE - removedSinceAnchorRef.current));
      removedSinceAnchorRef.current = 0;
    };

    const advance = (shrink: number) => {
      removedSinceAnchorRef.current += shrink;
      const next = items[currentIdx + 1];
      if (next) {
        goToToken(next.id);
        return;
      }
      if (hasNextPage) {
        // Carry the walk onto the next page instead of dead-ending at the page boundary.
        toNextPage();
        return;
      }
      goToToken(null);
    };

    /** Does triaging to `status` drop the sample out of the list currently being reviewed? */
    const leavesList = (status: string) => Boolean(triageStatus) && status !== triageStatus;

    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'k') {
        e.preventDefault();
        triageMut.mutate({ token: current.id, status: 'keep' });
        advance(leavesList('keep') ? 1 : 0);
      } else if (k === 'd') {
        e.preventDefault();
        triageMut.mutate({ token: current.id, status: 'discard' });
        advance(leavesList('discard') ? 1 : 0);
      } else if (k === 'x') {
        e.preventDefault();
        triageMut.mutate({ token: current.id, status: 'quarantine' });
        advance(leavesList('quarantine') ? 1 : 0);
      } else if (k === 's' || e.key === 'ArrowRight') {
        e.preventDefault();
        advance(0);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = items[currentIdx - 1];
        if (prev) goToToken(prev.id);
        else if (pageOffset > 0) {
          pendingFocusLastRef.current = true;
          setPageOffset(Math.max(0, pageOffset - PAGE_SIZE));
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        goToToken(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusIdx, focusToken, hasNextPage, items, pageLoaded, pageOffset, totalMatched, triageMut]);

  // Picks focus back up on a freshly loaded page after the cursor ran off the previous one.
  useEffect(() => {
    if (items.length === 0) return;
    if (pendingFocusFirstRef.current) {
      pendingFocusFirstRef.current = false;
      pendingFocusLastRef.current = false;
      setFocusToken(items[0].id);
    } else if (pendingFocusLastRef.current) {
      pendingFocusLastRef.current = false;
      setFocusToken(items[items.length - 1].id);
    }
  }, [items]);

  const toggleSelect = (tok: string) => {
    setSelectedTokens((prev) => (prev.includes(tok) ? prev.filter((t) => t !== tok) : [...prev, tok]));
  };

  const focusItem = focusIdx !== null && focusIdx >= 0 ? items[focusIdx] : null;
  const allCurrentSelected = items.length > 0 && items.every((it) => selectedTokens.includes(it.id));

  /** Triage the focused sample and move the cursor on (same semantics as the keyboard flow). */
  const triageFocused = (status: string) => {
    if (!focusItem || focusIdx === null) return;
    triageMut.mutate({ token: focusItem.id, status });
    // Mirrors the keyboard flow's bookkeeping: a triage that changes the sample's status pulls it
    // out of the filtered list, shifting every later sample one offset earlier.
    if (triageStatus && status !== triageStatus) removedSinceAnchorRef.current += 1;
    const next = items[focusIdx + 1];
    if (next) {
      setFocusToken(next.id);
      return;
    }
    if (hasNextPage) {
      pendingFocusFirstRef.current = true;
      setPageOffset(Math.max(pageOffset, pageOffset + PAGE_SIZE - removedSinceAnchorRef.current));
      removedSinceAnchorRef.current = 0;
      return;
    }
    setFocusToken(null);
  };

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
                disabled={batchTriageMut.isPending}
                onClick={() => batchTriageMut.mutate({ tokens: selectedTokens, status: 'discard' })}
              >
                {batchTriageMut.isPending ? '处理中...' : `批量丢弃 (${selectedTokens.length})`}
              </button>
              <button
                type="button"
                className="mp-btn mp-btn-primary"
                disabled={batchTriageMut.isPending}
                onClick={() => {
                  setActionMsg(null);
                  setPromoteOpen(true);
                }}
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

      {actionMsg && !focusItem && !promoteOpen && (
        <div
          className={`px-4 py-3 rounded-[8px] text-[13px] ${
            actionMsg.ok
              ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
              : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
          }`}
        >
          {actionMsg.text}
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
                <button type="button" className="mp-btn" onClick={() => setFocusToken(items[0].id)}>
                  键盘速审
                </button>
              </>
            )}

            {(hasPrevPage || hasNextPage) && (
              <div className="flex items-center gap-2 ml-auto text-[12px] text-[var(--text-2)]">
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
          </div>

          {items.length === 0 ? (
            <div className="py-16 text-center text-[14px] text-[var(--ink-muted)]">暂无样本</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
              {items.map((item) => {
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
                      onClick={() => setFocusToken(item.id)}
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
                          disabled={triageMut.isPending}
                          onClick={() => triageMut.mutate({ token: item.id, status: 'keep' })}
                        >
                          <AppIcon name="check" color="var(--accent-text)" />
                        </button>
                        <button
                          type="button"
                          className="mp-btn px-2 h-8"
                          title="丢弃 (D)"
                          disabled={triageMut.isPending}
                          onClick={() => triageMut.mutate({ token: item.id, status: 'discard' })}
                        >
                          <AppIcon name="x" />
                        </button>
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger px-2 h-8"
                          title="隔离 (X)"
                          disabled={triageMut.isPending}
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
                    disabled={batchTriageMut.isPending}
                    onClick={() => {
                      const rest = grp.samples.slice(1).map((s) => s.id);
                      if (rest.length > 0) batchTriageMut.mutate({ tokens: rest, status: 'discard' });
                    }}
                  >
                    {batchTriageMut.isPending ? '处理中...' : '保留首张并丢弃其余'}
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
        onClose={() => setFocusToken(null)}
        title={focusItem ? `${focusItem.scene_label} · ${focusItem.lighting_label}` : ''}
        maxWidth={920}
      >
        {focusItem && (
          <div className="space-y-6">
            {actionMsg && !actionMsg.ok && (
              <div className="px-4 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
                {actionMsg.text}
              </div>
            )}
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
                  disabled={triageMut.isPending}
                  onClick={() => triageFocused('discard')}
                >
                  丢弃 (D)
                </button>
                <button
                  type="button"
                  className="mp-btn mp-btn-danger"
                  disabled={triageMut.isPending}
                  onClick={() => triageFocused('quarantine')}
                >
                  隔离 (X)
                </button>
                <button
                  type="button"
                  className="mp-btn mp-btn-primary"
                  disabled={triageMut.isPending}
                  onClick={() => triageFocused('keep')}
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
          {actionMsg && !actionMsg.ok && (
            <div className="px-4 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
              {actionMsg.text}
            </div>
          )}
          <div className="flex justify-end gap-3">
            <button
              type="button"
              className="mp-btn"
              disabled={promoteMut.isPending}
              onClick={() => setPromoteOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="mp-btn mp-btn-primary" disabled={!targetDataset || promoteMut.isPending}>
              {promoteMut.isPending ? '提交中...' : '确认入集'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
