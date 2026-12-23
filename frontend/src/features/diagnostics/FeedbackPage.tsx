import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { MeResponse } from '../../api/types';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { DataTable } from '../../components/DataTable';
import { AppIcon } from '../../components/Icon';
import { Select } from '../../components/Select';
import { SlideOver } from '../../components/SlideOver';

const VERIFICATION_LABELS: Record<string, string> = {
  verified: '已验证',
  expired: '已过期',
  reused: '重复使用',
  unattested: '未验证',
  none: '无 ZIP 附件',
  not_client_bundle: '非客户端包',
  fingerprint_mismatch: '导出后被改动',
};

const VERIFICATION_COLORS: Record<string, { bg: string; fg: string }> = {
  verified: { bg: '#dcfce7', fg: '#166534' },
  expired: { bg: '#fef3c7', fg: '#92400e' },
  reused: { bg: '#dbeafe', fg: '#1e40af' },
  fingerprint_mismatch: { bg: '#fee2e2', fg: '#991b1b' },
  not_client_bundle: { bg: '#f1f5f9', fg: '#334155' },
  unattested: { bg: '#f1f5f9', fg: '#475569' },
};

function verificationMeta(value: unknown): Record<string, any> | null {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof value === 'object' ? (value as Record<string, any>) : null;
}

function VerificationBadge({ status, label }: { status: string; label?: string }) {
  if (!status) return <span className="text-[var(--ink-muted)]">—</span>;
  const palette = VERIFICATION_COLORS[status] || { bg: '#f1f5f9', fg: '#334155' };
  return (
    <span
      className="inline-flex items-center rounded-full px-2 py-0.5 text-[12px] font-medium"
      style={{ background: palette.bg, color: palette.fg }}
    >
      {label || VERIFICATION_LABELS[status] || status}
    </span>
  );
}

export function FeedbackPage({ me }: { me: MeResponse }) {
  const [status, setStatus] = useState('all');
  const [verification, setVerification] = useState('all');
  const [q, setQ] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [nextStatus, setNextStatus] = useState('triaging');
  // Deletion is permanent, so it needs an explicit second click.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const qc = useQueryClient();

  const debouncedQ = useDebouncedValue(q, 300);

  const listQ = useQuery({
    queryKey: ['feedback-list', status, debouncedQ, verification],
    queryFn: () => api.feedbackList(status, debouncedQ, verification === 'all' ? '' : verification),
  });

  const detailQ = useQuery({
    queryKey: ['feedback-detail', selectedId],
    queryFn: () => api.feedbackGet(selectedId!),
    enabled: Boolean(selectedId),
  });

  const patchMut = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, any> }) => api.feedbackPatch(id, body),
    onMutate: () => setActionError(''),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['feedback-list'] });
      qc.invalidateQueries({ queryKey: ['feedback-detail', selectedId] });
      setReplyText('');
    },
    onError: (err: any) => setActionError(err?.data?.error || err?.message || '更新工单失败'),
  });

  const delMut = useMutation({
    mutationFn: api.feedbackDelete,
    onMutate: () => setActionError(''),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['feedback-list'] });
      setConfirmDeleteId(null);
      setSelectedId(null);
    },
    onError: (err: any) => setActionError(err?.data?.error || err?.message || '删除反馈失败'),
  });

  const items = (listQ.data?.items || []) as Array<Record<string, any>>;
  const ticket = detailQ.data?.ticket as Record<string, any> | undefined;

  return (
    <div className="mp-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="mp-page-title">反馈看板</h1>
        <div className="flex flex-wrap items-center gap-3">
          <div className="mp-seg">
            {[
              ['all', '全部'],
              ['pending', '待处理'],
              ['triaging', '排查中'],
              ['resolved', '已解决'],
            ].map(([k, lbl]) => (
              <button key={k} type="button" className={status === k ? 'active' : ''} onClick={() => setStatus(k)}>
                {lbl}
              </button>
            ))}
          </div>
          <Select
            value={verification}
            onChange={setVerification}
            ariaLabel="来源验证"
            options={[
              { value: 'all', label: '全部来源' },
              { value: 'verified', label: '已验证' },
              { value: 'fingerprint_mismatch', label: '导出后被改动' },
              { value: 'expired', label: '已过期' },
              { value: 'unattested', label: '未验证' },
              { value: 'reused', label: '重复使用' },
              { value: 'none', label: '无 ZIP 附件' },
              { value: 'not_client_bundle', label: '非客户端包' },
            ]}
          />
          <input
            type="search"
            className="mp-input w-56"
            placeholder="搜索工单"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      </div>

      {actionError && !selectedId && (
        <div className="px-4 py-3 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
          {actionError}
        </div>
      )}

      <DataTable
        caption="用户反馈"
        rows={items}
        rowKey={(r) => r.ticket_id}
        onRowClick={(r) => {
          setSelectedId(r.ticket_id);
          setNextStatus(r.status || 'triaging');
        }}
        emptyText={listQ.data?.available === false ? '反馈服务未配置' : '暂无反馈'}
        columns={[
          { key: 'id', label: '工单号', render: (r) => <span className="mono text-[var(--ink-muted)]">{r.ticket_id}</span> },
          { key: 'title', label: '标题', render: (r) => <span className="font-medium">{r.title}</span> },
          { key: 'module', label: '模块', render: (r) => <span className="text-[var(--ink-muted)]">{r.module || '—'}</span> },
          {
            key: 'verification',
            label: '来源验证',
            render: (r) => (
              <VerificationBadge
                status={String(r.log_verification || '')}
                label={String(r.log_verification_label || '')}
              />
            ),
          },
          {
            key: 'content',
            label: '内容',
            render: (r) => (
              <span className="text-[var(--ink-muted)]">
                {String(verificationMeta(r.verification_meta)?.content_status_label || '—')}
              </span>
            ),
          },
          { key: 'status', label: '状态', render: (r) => <span>{r.status}</span> },
          {
            key: 'actions',
            label: '',
            align: 'right',
            render: (r) =>
              me.permissions.feedback_delete ? (
                <div className="intent-actions inline-flex justify-end">
                  {confirmDeleteId === r.ticket_id ? (
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger px-2.5"
                      disabled={delMut.isPending}
                      onClick={(e) => {
                        e.stopPropagation();
                        delMut.mutate(r.ticket_id);
                      }}
                      aria-label="确认删除"
                    >
                      确认删除
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger px-2.5"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteId(r.ticket_id);
                      }}
                      aria-label="删除"
                    >
                      <AppIcon name="trash" />
                    </button>
                  )}
                </div>
              ) : null,
          },
        ]}
      />

      <SlideOver
        open={Boolean(selectedId)}
        onClose={() => setSelectedId(null)}
        title={ticket?.ticket_id || '反馈详情'}
      >
        {ticket && (
          <div className="space-y-6">
            <div className="text-[18px] font-semibold">{ticket.title}</div>
            <div className="flex flex-wrap items-center gap-3 text-[13px] text-[var(--ink-muted)]">
              <VerificationBadge
                status={String(ticket.log_verification || '')}
                label={String(ticket.log_verification_label || '')}
              />
              {ticket.verification_meta?.content_status_label && (
                <span>内容：{ticket.verification_meta.content_status_label}</span>
              )}
              {ticket.verification_meta?.run_id && (
                <span className="mono">Run {ticket.verification_meta.run_id}</span>
              )}
            </div>
            <div className="bg-[var(--surface)] rounded-[12px] p-4 text-[14px] whitespace-pre-wrap">
              {ticket.description || ticket.description_preview || '—'}
            </div>

            {ticket.contact && (
              <div className="text-[14px] text-[var(--ink-muted)]">联系方式：{ticket.contact}</div>
            )}

            {me.permissions.feedback_triage && (
              <form
                className="space-y-4 pt-4 border-t border-[var(--line)]"
                onSubmit={(e) => {
                  e.preventDefault();
                  patchMut.mutate({
                    id: ticket.ticket_id,
                    body: { status: nextStatus, public_reply: replyText || undefined },
                  });
                }}
              >
                {actionError && (
                  <div className="px-4 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
                    {actionError}
                  </div>
                )}
                <div className="flex items-center gap-3">
                  <Select
                    value={nextStatus}
                    onChange={setNextStatus}
                    ariaLabel="状态"
                    options={[
                      { value: 'pending', label: '待处理' },
                      { value: 'triaging', label: '排查中' },
                      { value: 'need_info', label: '需要补充信息' },
                      { value: 'issue_created', label: '已转 Issue' },
                      { value: 'resolved', label: '已解决' },
                      { value: 'ignored', label: '已忽略' },
                    ]}
                  />
                  <button type="submit" className="mp-btn mp-btn-primary" disabled={patchMut.isPending}>
                    {patchMut.isPending ? '更新中...' : '更新工单'}
                  </button>
                </div>
                <input
                  type="text"
                  className="mp-input w-full"
                  placeholder="公开回复（可选）"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                />
              </form>
            )}
          </div>
        )}
      </SlideOver>
    </div>
  );
}
