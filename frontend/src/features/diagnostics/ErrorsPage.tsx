import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, fmtNum } from '../../api/client';
import type { MeResponse } from '../../api/types';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { AppIcon } from '../../components/Icon';
import { DataTable } from '../../components/DataTable';
import { SlideOver } from '../../components/SlideOver';

export function ErrorsPage({
  days,
  version,
  me,
}: {
  days: number;
  version: string;
  me: MeResponse;
}) {
  const [params, setParams] = useSearchParams();
  const activeTab = (params.get('tab') as 'issues' | 'logs' | 'failures') || 'issues';
  const [issueStatus, setIssueStatus] = useState('unresolved');
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [logQ, setLogQ] = useState('');
  const [traceFilter, setTraceFilter] = useState('');
  const [noteText, setNoteText] = useState('');
  const [actionError, setActionError] = useState('');
  const qc = useQueryClient();

  const issuesQ = useQuery({
    queryKey: ['errors', issueStatus],
    queryFn: () => api.errors(issueStatus),
    enabled: activeTab === 'issues',
  });

  const detailQ = useQuery({
    queryKey: ['error-detail', selectedIssueId],
    queryFn: () => api.errorDetail(selectedIssueId!),
    enabled: Boolean(selectedIssueId),
  });

  const debouncedLogQ = useDebouncedValue(logQ, 300);

  const logsQ = useQuery({
    queryKey: ['logs', debouncedLogQ, traceFilter],
    queryFn: () => api.logs(debouncedLogQ, '', traceFilter, 48),
    enabled: activeTab === 'logs',
  });

  const failuresQ = useQuery({
    queryKey: ['failures', days, version],
    queryFn: () => api.failures(days, version, 'all'),
    enabled: activeTab === 'failures',
  });

  const actionMut = useMutation({
    mutationFn: api.errorAction,
    onMutate: () => setActionError(''),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['errors'] });
      qc.invalidateQueries({ queryKey: ['error-detail', selectedIssueId] });
      setNoteText('');
    },
    onError: (err: any) => setActionError(err?.data?.error || err?.message || '操作失败'),
  });

  const issues = (issuesQ.data?.issues || []) as Array<Record<string, any>>;
  const detail = detailQ.data;
  const logs = (logsQ.data?.logs || []) as Array<Record<string, any>>;
  const failures = failuresQ.data?.items || [];

  return (
    <div className="mp-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="mp-page-title">异常与日志</h1>
        <div className="mp-seg">
          <button
            type="button"
            className={activeTab === 'issues' ? 'active' : ''}
            onClick={() => setParams({ tab: 'issues' })}
          >
            异常排行
          </button>
          <button
            type="button"
            className={activeTab === 'logs' ? 'active' : ''}
            onClick={() => setParams({ tab: 'logs' })}
          >
            结构化日志
          </button>
          <button
            type="button"
            className={activeTab === 'failures' ? 'active' : ''}
            onClick={() => setParams({ tab: 'failures' })}
          >
            近期失败流
          </button>
        </div>
      </div>

      {activeTab === 'issues' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between gap-4">
            <div className="mp-seg">
              {['unresolved', 'resolved', 'ignored', 'all'].map((st) => (
                <button
                  key={st}
                  type="button"
                  className={issueStatus === st ? 'active' : ''}
                  onClick={() => setIssueStatus(st)}
                >
                  {st === 'unresolved' ? '未解决' : st === 'resolved' ? '已解决' : st === 'ignored' ? '已忽略' : '全部'}
                </button>
              ))}
            </div>
          </div>

          <DataTable
            caption="异常列表"
            rows={issues}
            rowKey={(r) => r.id}
            onRowClick={(r) => setSelectedIssueId(r.id)}
            emptyText={issuesQ.data?.available === false ? 'GlitchTip 未配置' : '暂无异常'}
            columns={[
              {
                key: 'short_id',
                label: 'ID',
                render: (r) => <span className="mono text-[var(--ink-muted)]">{r.short_id}</span>,
              },
              {
                key: 'title',
                label: '异常标题',
                render: (r) => <span className="font-medium">{r.title}</span>,
              },
              {
                key: 'action',
                label: '模块',
                render: (r) => <span className="text-[var(--ink-muted)]">{r.action_label}</span>,
              },
              {
                key: 'count',
                label: '次数',
                align: 'right',
                render: (r) => <span className="num mono font-medium text-[var(--accent-text)]">{fmtNum(r.count)}</span>,
              },
            ]}
          />
        </div>
      )}

      {activeTab === 'logs' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="search"
              className="mp-input w-72"
              placeholder="关键词"
              value={logQ}
              onChange={(e) => setLogQ(e.target.value)}
            />
            <input
              type="text"
              className="mp-input w-72 mono"
              placeholder="trace_id"
              value={traceFilter}
              onChange={(e) => setTraceFilter(e.target.value)}
            />
          </div>

          <div className="space-y-4">
            {logs.length === 0 ? (
              <div className="py-12 text-[14px] text-[var(--ink-muted)]">暂无日志</div>
            ) : (
              logs.map((l) => (
                <div key={l.id} className="py-4 border-b border-[var(--border)] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-4 text-[13px]">
                    <span className="font-medium mono text-[var(--text)]">
                      {String(l.level || 'info').toUpperCase()} · {l.task_name || 'telemetry'}
                    </span>
                    <span className="mp-meta">{l.timestamp}</span>
                  </div>
                  <pre className="m-0 text-[12.5px] mono whitespace-pre-wrap text-[var(--text)] bg-[var(--surface)] p-4 rounded-[12px] overflow-x-auto leading-relaxed">
                    {l.body}
                  </pre>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {activeTab === 'failures' && (
        <DataTable
          caption="近期失败流"
          rows={failures}
          rowKey={(_, i) => i}
          columns={[
            { key: 'ts', label: '时间', render: (r) => <span className="mono text-[var(--ink-muted)]">{(r.ts || '').slice(0, 19).replace('T', ' ') || '—'}</span> },
            { key: 'action', label: '功能', render: (r) => <span className="font-medium">{r.action_label || '—'}</span> },
            { key: 'version', label: '版本', render: (r) => <span className="mono">{r.version ? `v${r.version}` : '—'}</span> },
            { key: 'outcome', label: '结果', render: (r) => <span>{r.outcome || '—'}</span> },
            { key: 'stop', label: '原因', render: (r) => <span className="text-[var(--ink-muted)]">{r.stop_reason_label || r.stop_reason || '—'}</span> },
          ]}
        />
      )}

      <SlideOver
        open={Boolean(selectedIssueId)}
        onClose={() => setSelectedIssueId(null)}
        title={detail?.issue?.short_id || '异常详情'}
      >
        {detail?.issue && (
          <div className="space-y-6">
            <div className="text-[16px] font-semibold">{detail.issue.title}</div>

            {actionError && (
              <div className="px-4 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
                {actionError}
              </div>
            )}

            {me.permissions.errors_triage && (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  className="mp-btn"
                  disabled={actionMut.isPending}
                  onClick={() => actionMut.mutate({ issue_id: detail.issue.id, action: 'status', status: 'resolved' })}
                >
                  <AppIcon name="check" /> 标记已解决
                </button>
                <button
                  type="button"
                  className="mp-btn"
                  disabled={actionMut.isPending}
                  onClick={() => actionMut.mutate({ issue_id: detail.issue.id, action: 'status', status: 'ignored' })}
                >
                  忽略
                </button>
              </div>
            )}

            {detail.latest_event?.trace_id && (
              <button
                type="button"
                className="mp-btn"
                onClick={() => {
                  setTraceFilter(detail.latest_event.trace_id);
                  setSelectedIssueId(null);
                  setParams({ tab: 'logs' });
                }}
              >
                <AppIcon name="search" /> 查看关联日志
              </button>
            )}

            {Array.isArray(detail.latest_event?.exceptions) && detail.latest_event.exceptions.length > 0 && (
              <div className="space-y-3">
                <h2 className="mp-title">脱敏堆栈</h2>
                {detail.latest_event.exceptions.map((ex: any, i: number) => (
                  <pre key={i} className="m-0 p-4 rounded-[12px] bg-[var(--surface)] text-[13px] mono overflow-x-auto whitespace-pre-wrap">
                    {`${ex.type}: ${ex.value}\n` +
                      (ex.frames || [])
                        .map((fr: any) => `  at ${fr.function} (${fr.filename}:${fr.lineno ?? '?'})`)
                        .join('\n')}
                  </pre>
                ))}
              </div>
            )}

            {Array.isArray(detail.comments) && detail.comments.length > 0 && (
              <div className="space-y-3">
                <h2 className="mp-title">排查备注 ({detail.comments.length})</h2>
                <div className="space-y-2">
                  {detail.comments.map((cm: any, i: number) => (
                    <div key={cm.id || i} className="p-3 rounded-[8px] bg-[var(--surface)] text-[13px]">
                      <div className="mp-meta mb-1">{cm.date_created || ''}</div>
                      <div className="whitespace-pre-wrap">{cm.text || '—'}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {me.permissions.errors_triage && (
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!noteText.trim()) return;
                  actionMut.mutate({ issue_id: detail.issue.id, action: 'note', text: noteText });
                }}
              >
                <input
                  type="text"
                  className="mp-input flex-1"
                  placeholder="添加排查备注"
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                />
                <button type="submit" className="mp-btn mp-btn-primary" disabled={actionMut.isPending}>
                  {actionMut.isPending ? '保存中...' : '保存'}
                </button>
              </form>
            )}
          </div>
        )}
      </SlideOver>
    </div>
  );
}
