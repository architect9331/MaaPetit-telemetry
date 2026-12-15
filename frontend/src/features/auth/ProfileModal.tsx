import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { MeResponse } from '../../api/types';
import { AppIcon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';

const PERM_ITEMS: Array<{ label: string; check: (p: Record<string, boolean>) => boolean }> = [
  { label: '遥测总览与分析', check: (p) => Boolean(p.overview) },
  { label: '版本对比分析', check: (p) => Boolean(p.release_diff) },
  { label: '异常与日志排查', check: (p) => Boolean(p.errors) },
  { label: '用户反馈处理', check: (p) => Boolean(p.feedback_read) },
  { label: '诊断包查看下载', check: (p) => Boolean(p.bundles) },
  { label: '采样清洗与去重', check: (p) => Boolean(p.curate || p.samples) },
  { label: '数据集标注与发布', check: (p) => Boolean(p.annotate || p.datasets) },
  { label: '标注复核与审批', check: (p) => Boolean(p.annotation_review) },
  { label: '系统后台管理', check: (p) => Boolean(p.admin) },
];

const REQ_STATUS_LABEL: Record<string, string> = {
  pending: '待审批',
  approved: '已通过',
  rejected: '已拒绝',
};

export function ProfileModal({
  open,
  onClose,
  me,
  onOpenMcp,
}: {
  open: boolean;
  onClose: () => void;
  me: MeResponse;
  onOpenMcp: () => void;
}) {
  const qc = useQueryClient();
  const [reqTier, setReqTier] = useState(me.tier_rank < 2 ? 'core' : 'maintainer');
  const [reqReason, setReqReason] = useState('');

  const reqsQ = useQuery({
    queryKey: ['access-requests'],
    queryFn: api.accessRequests,
    enabled: open && me.tier_rank < 3,
  });

  const reqMut = useMutation({
    mutationFn: () => api.submitAccessRequest(reqTier, reqReason.trim()),
    onSuccess: () => {
      setReqReason('');
      qc.invalidateQueries({ queryKey: ['access-requests'] });
    },
  });

  const p = me.permissions || {};
  const initials = (me.name || me.login || '?').slice(0, 1).toUpperCase();

  return (
    <Modal open={open} onClose={onClose} title="个人信息">
      <div className="space-y-8">
        {/* Identity Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-[var(--line)]">
          <div className="flex items-center gap-4 min-w-0">
            {me.avatar_url ? (
              <img
                src={me.avatar_url}
                alt={me.login}
                className="w-14 h-14 rounded-full object-cover border border-[var(--line)] shrink-0"
              />
            ) : (
              <div className="w-14 h-14 rounded-full bg-[var(--surface)] border border-[var(--border)] flex items-center justify-center text-[20px] font-medium text-[var(--text)] shrink-0">
                {initials}
              </div>
            )}
            <div className="min-w-0 space-y-1">
              <div className="text-[18px] font-medium text-[var(--text)] truncate">
                {me.name || me.login}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--text-2)]">
                <a
                  href={`https://github.com/${encodeURIComponent(me.login)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:text-[var(--text)] no-underline text-[var(--text-2)]"
                >
                  <AppIcon name="github" />
                  <span className="mono">@{me.login}</span>
                </a>
              </div>
            </div>
          </div>

          <span className="mp-tag mp-tag-accent px-2.5 py-1 text-[12px] shrink-0">
            <AppIcon name="shieldCheck" color="var(--accent-text)" />
            <span className="mono">
              {me.tier_code} · {me.tier_label}
            </span>
          </span>
        </div>

        {/* Permissions Checklist */}
        <div className="space-y-3">
          <div className="text-[13px] font-medium text-[var(--text)]">当前权限范围</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2">
            {PERM_ITEMS.map((item) => {
              const granted = item.check(p);
              return (
                <div
                  key={item.label}
                  className="flex items-center gap-2 text-[13px] py-1"
                  style={{ color: granted ? 'var(--text)' : 'var(--text-3)' }}
                >
                  <AppIcon name={granted ? 'check' : 'minus'} color={granted ? 'var(--ok)' : 'var(--text-3)'} />
                  <span className={granted ? 'font-medium' : 'opacity-70'}>{item.label}</span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Upgrade Request when < L3 */}
        {me.tier_rank < 3 && (
          <div className="space-y-4 pt-6 border-t border-[var(--border)]">
            <div className="text-[13px] font-medium text-[var(--text)]">申请更高权限</div>
            <form
              className="flex flex-wrap items-center gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (reqReason.trim().length >= 4) reqMut.mutate();
              }}
            >
              <Select
                value={reqTier}
                onChange={setReqTier}
                ariaLabel="目标权限等级"
                options={[
                  ...(me.tier_rank < 2 ? [{ value: 'core', label: 'L2 · 核心协作者' }] : []),
                  { value: 'maintainer', label: 'L3 · 视觉维护者' },
                ]}
              />
              <input
                type="text"
                className="mp-input flex-1 min-w-[200px]"
                placeholder="填写申请理由（至少 4 个字）"
                value={reqReason}
                onChange={(e) => setReqReason(e.target.value)}
              />
              <button
                type="submit"
                className="mp-btn mp-btn-primary"
                disabled={reqReason.trim().length < 4 || reqMut.isPending}
              >
                提交申请
              </button>
            </form>
            {(reqsQ.data?.requests || []).length > 0 && (
              <div className="space-y-1.5">
                {(reqsQ.data?.requests || []).map((r) => (
                  <div key={r.id} className="text-[13px] text-[var(--ink-muted)] flex items-center gap-2">
                    <span className="font-medium text-[var(--text)]">{r.requested_tier}</span>
                    <span>·</span>
                    <span>{REQ_STATUS_LABEL[r.status] || r.status}</span>
                    <span>·</span>
                    <span className="truncate">{r.reason}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-6 border-t border-[var(--line)]">
          <button type="button" className="mp-btn" onClick={onOpenMcp}>
            <AppIcon name="key" />
            <span>MCP 令牌管理</span>
          </button>

          <div className="flex items-center gap-3">
            <button
              type="button"
              className="mp-btn mp-btn-danger"
              onClick={async () => {
                // Always leave the console, even when /auth/logout fails.
                try {
                  await api.logout();
                } catch {
                  // Best effort: still leave the console below.
                } finally {
                  window.location.href = '/login';
                }
              }}
            >
              <AppIcon name="logout" />
              <span>退出登录</span>
            </button>
            <button type="button" className="mp-btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
