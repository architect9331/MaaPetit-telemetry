import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, fmtEpoch } from '../../api/client';
import type { McpScopeSpec, McpTokenInfo } from '../../api/types';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { DataTable } from '../../components/DataTable';
import { AppIcon } from '../../components/Icon';
import { Select } from '../../components/Select';
import { McpTokenEditorModal } from '../mcp/McpTokenEditorModal';
import {
  formatScopeLabel,
  getRequestStatusMeta,
  getTokenStatusMeta,
  hasWriteScope,
} from '../mcp/mcpLabels';

function formatAuditDetail(row: any): string {
  const d = row?.detail || {};
  if (row.category === 'mcp' && row.action === 'tool_call') {
    const statusTxt = d.ok === false ? '✕ 失败' : '✓ 成功';
    const dur = d.duration_ms !== undefined ? `${d.duration_ms}ms` : '';
    const tid = d.token_id ? `token:${d.token_id}` : '';
    const keys = Array.isArray(d.args_keys) && d.args_keys.length > 0 ? `args:[${d.args_keys.join(',')}]` : '';
    return [statusTxt, dur, tid, keys].filter(Boolean).join(' · ');
  }
  const pairs = Object.entries(d)
    .filter(([, v]) => v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))
    .slice(0, 4)
    .map(([k, v]) => `${k}:${Array.isArray(v) ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return pairs.join(' · ') || '—';
}

export function AdminPage() {
  const { section = 'access' } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [newLogin, setNewLogin] = useState('');
  const [newTier, setNewTier] = useState('contributor');
  const [newNote, setNewNote] = useState('');
  const [repoCoreMinCommits, setRepoCoreMinCommits] = useState(15);
  const [accessFeedback, setAccessFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [adminMsg, setAdminMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [confirmBlockLogin, setConfirmBlockLogin] = useState<string | null>(null);

  // Unified MCP governance state inside `access`
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [tokenSearch, setTokenSearch] = useState('');
  const [tokenStatusFilter, setTokenStatusFilter] = useState('active_or_paused');
  const [tokenWriteOnly, setTokenWriteOnly] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  // Purging a quarantined sample deletes the file for good — require a second click.
  const [confirmPurgeToken, setConfirmPurgeToken] = useState<string | null>(null);
  const [editingToken, setEditingToken] = useState<McpTokenInfo | null>(null);
  const [editError, setEditError] = useState('');
  const [policyMaxTokens, setPolicyMaxTokens] = useState(5);
  const [policyMaxTtl, setPolicyMaxTtl] = useState(0);

  // Audit filters
  const [auditCat, setAuditCat] = useState('');
  const [auditActor, setAuditActor] = useState('');
  const [auditStatus, setAuditStatus] = useState('');

  const isAccess = section === 'access' || section === 'mcp';

  const accessQ = useQuery({ queryKey: ['admin-access'], queryFn: api.adminAccess, enabled: isAccess });
  const mcpQ = useQuery({ queryKey: ['admin-mcp'], queryFn: api.adminMcp, enabled: isAccess });
  const syncQ = useQuery({ queryKey: ['admin-sync'], queryFn: api.adminSync, enabled: section === 'ops' });
  const healthQ = useQuery({ queryKey: ['admin-health'], queryFn: api.adminHealth, enabled: section === 'ops' });
  const quarQ = useQuery({ queryKey: ['admin-quar'], queryFn: api.adminQuarantine, enabled: section === 'curation' });
  const locksQ = useQuery({ queryKey: ['admin-locks'], queryFn: api.adminLocks, enabled: section === 'curation' });
  const debouncedAuditActor = useDebouncedValue(auditActor, 300);

  const auditQ = useQuery({
    queryKey: ['admin-audit', auditCat, debouncedAuditActor, auditStatus],
    queryFn: () => api.adminAudit(auditCat, 150, debouncedAuditActor, auditStatus),
    enabled: section === 'audit',
  });

  useEffect(() => {
    const rp = accessQ.data?.repo_policy;
    if (!rp) return;
    setRepoCoreMinCommits(Number(rp.repo_core_min_contributions ?? 15));
  }, [accessQ.data?.repo_policy]);

  useEffect(() => {
    const pol = mcpQ.data?.policy;
    if (!pol) return;
    setPolicyMaxTokens(Number(pol.max_active_tokens_per_user ?? 5));
    setPolicyMaxTtl(Number(pol.max_token_ttl_days ?? 0));
  }, [mcpQ.data?.policy]);

  // A confirmation is only valid for the current member list snapshot: any refetch
  // (e.g. after another action or a background refresh) clears a stale confirm.
  useEffect(() => {
    setConfirmBlockLogin(null);
  }, [accessQ.dataUpdatedAt]);

  const accessMut = useMutation({
    mutationFn: api.adminAccessMutate,
    onMutate: () => setConfirmBlockLogin(null),
    onSuccess: (res: any) => {
      if (res?.sync_result) {
        const sr = res.sync_result;
        setAccessFeedback(
          sr.ok
            ? { tone: 'ok', text: `已从 ${res.repo || 'GitHub'} 同步 ${sr.synced ?? 0} 位仓库开发者候选人` }
            : { tone: 'err', text: `部分拉取失败（已同步 ${sr.synced ?? 0} 位）：${(sr.errors || []).join(', ')}` },
        );
      } else if (res?.import_result) {
        const ir = res.import_result;
        const bt = ir.by_tier || {};
        setAccessFeedback({
          tone: 'ok',
          text:
            ir.imported > 0
              ? `已按推荐 LV 导入 ${ir.imported} 位开发者（L3: ${bt.maintainer ?? 0} · L2: ${bt.core ?? 0} · L1: ${bt.contributor ?? 0}）`
              : '所有符合条件的候选人均已在授权名单或黑名单中，无需重复导入',
        });
      }
      qc.invalidateQueries({ queryKey: ['admin-access'] });
      qc.invalidateQueries({ queryKey: ['admin-mcp'] });
    },
    onError: (err: any) => {
      setAccessFeedback({ tone: 'err', text: err?.data?.error || err?.message || '操作失败' });
    },
  });
  const mcpMut = useMutation({
    mutationFn: api.adminMcpMutate,
    onMutate: () => {
      setAdminMsg(null);
      setConfirmBlockLogin(null);
    },
    onSuccess: () => {
      setConfirmRevokeId(null);
      setEditingToken(null);
      setEditError('');
      setAdminMsg(null);
      qc.invalidateQueries({ queryKey: ['admin-mcp'] });
      qc.invalidateQueries({ queryKey: ['admin-access'] });
    },
    onError: (err: any) => {
      const text = err?.data?.error || err?.message || '操作失败';
      setEditError(text);
      setAdminMsg({ tone: 'err', text });
    },
  });
  const syncMut = useMutation({
    mutationFn: api.adminTriggerSync,
    onMutate: () => setAdminMsg(null),
    onSuccess: (res: any) => {
      setAdminMsg({
        tone: 'ok',
        text: res?.ok === false ? `同步未完成：${res?.error || '存在失败项'}` : '同步任务已触发，列表将自动刷新',
      });
      qc.invalidateQueries({ queryKey: ['admin-sync'] });
      qc.invalidateQueries({ queryKey: ['admin-health'] });
    },
    onError: (err: any) => setAdminMsg({ tone: 'err', text: err?.data?.error || err?.message || '同步失败' }),
  });
  const quarMut = useMutation({
    mutationFn: api.adminQuarantineAction,
    onMutate: () => setAdminMsg(null),
    onSuccess: () => {
      setConfirmPurgeToken(null);
      qc.invalidateQueries({ queryKey: ['admin-quar'] });
    },
    onError: (err: any) =>
      setAdminMsg({ tone: 'err', text: err?.data?.error || err?.message || '隔离区操作失败' }),
  });
  const unlockMut = useMutation({
    mutationFn: api.adminForceUnlock,
    onMutate: () => setAdminMsg(null),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-locks'] }),
    onError: (err: any) =>
      setAdminMsg({ tone: 'err', text: err?.data?.error || err?.message || '强制解锁失败' }),
  });

  const tabs = [
    ['access', '成员与权限'],
    ['ops', '同步与健康'],
    ['curation', '标注锁与隔离'],
    ['audit', '安全审计'],
  ];

  const allTokens: McpTokenInfo[] = mcpQ.data?.tokens || [];
  const allRequests: Array<Record<string, any>> = mcpQ.data?.access_requests || [];
  const mcpScopes: McpScopeSpec[] = mcpQ.data?.scopes || [];
  const mcpDatasets: Array<{ id: string; name: string; task_type: string }> = mcpQ.data?.datasets || [];
  const mcpStats = mcpQ.data?.stats;
  const mcpPolicy = mcpQ.data?.policy;

  const memberRankByLogin = useMemo(() => {
    const m: Record<string, number> = {};
    for (const ow of accessQ.data?.owners || []) {
      m[String(ow).toLowerCase()] = 4;
    }
    for (const mem of accessQ.data?.members || []) {
      m[String(mem.login).toLowerCase()] = Number(mem.tier_rank || 1);
    }
    return m;
  }, [accessQ.data?.members, accessQ.data?.owners]);

  const filteredTokens = useMemo(() => {
    const q = tokenSearch.trim().toLowerCase();
    return allTokens.filter((t) => {
      if (q && !t.login.toLowerCase().includes(q) && !t.label.toLowerCase().includes(q) && !t.id.toLowerCase().includes(q)) {
        return false;
      }
      if (tokenStatusFilter === 'active_or_paused' && (t.status === 'revoked' || t.status === 'expired')) {
        return false;
      }
      if (tokenStatusFilter !== 'all' && tokenStatusFilter !== 'active_or_paused' && t.status !== tokenStatusFilter) {
        return false;
      }
      if (tokenWriteOnly && !hasWriteScope(t.scopes)) {
        return false;
      }
      return true;
    });
  }, [allTokens, tokenSearch, tokenStatusFilter, tokenWriteOnly]);

  const auditCsvHref = useMemo(() => {
    const qs = new URLSearchParams({ format: 'csv', limit: '300' });
    if (auditCat) qs.set('category', auditCat);
    if (auditActor.trim()) qs.set('actor', auditActor.trim());
    if (auditStatus) qs.set('status', auditStatus);
    return `/api/admin/audit?${qs.toString()}`;
  }, [auditActor, auditCat, auditStatus]);

  return (
    <div className="mp-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="mp-page-title">系统管理</h1>
        <div className="mp-seg">
          {tabs.map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={(isAccess && k === 'access') || section === k ? 'active' : ''}
              onClick={() => navigate(`/admin/${k}`)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {adminMsg && (
        <div
          className={`rounded-[8px] px-4 py-2.5 text-[13px] ${
            adminMsg.tone === 'ok'
              ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
              : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
          }`}
        >
          {adminMsg.text}
        </div>
      )}

      {isAccess && (accessQ.data || mcpQ.data) && (
        <div className="mp-dashboard">
          {/* 1. Unified Permissions & MCP Overview KPIs + Global Kill-Switch */}
          {mcpStats && mcpPolicy && (
            <div className="space-y-6">
              <div className="mp-kpi-strip mp-enter">
                <div className="mp-kpi-cell">
                  <div className="mp-kpi-label">授权成员 / Owner</div>
                  <div className="mp-kpi-value">
                    {(accessQ.data?.members?.length ?? 0) + (accessQ.data?.owners?.length ?? 0)}
                  </div>
                </div>
                <div className="mp-kpi-cell">
                  <div className="mp-kpi-label">有效 MCP Token</div>
                  <div className="mp-kpi-value">
                    {mcpStats.active_tokens}
                    {mcpStats.disabled_tokens > 0 && (
                      <span className="text-[13px] font-normal text-[var(--warn)] ml-2">
                        ({mcpStats.disabled_tokens} 已暂停)
                      </span>
                    )}
                  </div>
                </div>
                <div className="mp-kpi-cell">
                  <div className="mp-kpi-label">24h MCP 调用</div>
                  <div className="mp-kpi-value">
                    {mcpStats.calls_24h}
                    {mcpStats.failed_calls_24h > 0 && (
                      <span className="text-[13px] font-normal text-[var(--danger-text)] ml-2">
                        ({mcpStats.failed_calls_24h} 失败)
                      </span>
                    )}
                  </div>
                </div>
                <div className="mp-kpi-cell">
                  <div className="mp-kpi-label">待审批提权</div>
                  <div
                    className={`mp-kpi-value ${mcpStats.pending_requests > 0 ? 'text-[var(--warn)]' : ''}`}
                  >
                    {mcpStats.pending_requests}
                  </div>
                </div>
              </div>

              <div className="mp-card-tight flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3 flex-wrap">
                  <span className="text-[13.5px] font-medium text-[var(--text)]">全局 MCP 策略</span>
                  <button
                    type="button"
                    disabled={mcpMut.isPending}
                    onClick={() =>
                      mcpMut.mutate({
                        action: 'update_policy',
                        global_write_enabled: !mcpPolicy.global_write_enabled,
                      })
                    }
                    className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition-colors ${
                      mcpPolicy.global_write_enabled
                        ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                        : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                    }`}
                  >
                    {mcpPolicy.global_write_enabled
                      ? '● AI 写入（清洗与打标）已开启 · 点击暂停'
                      : '■ AI 写入已全局熔断（仅只读）· 点击恢复'}
                  </button>
                </div>

                <div className="flex items-center gap-3 flex-wrap text-[13px]">
                  <label className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                    <span>单人 Token 上限</span>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      className="mp-input h-8 w-16 px-2 text-center num"
                      value={policyMaxTokens}
                      onChange={(e) => setPolicyMaxTokens(Number(e.target.value || 5))}
                    />
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                    <span>最长有效期 (天，0 不限)</span>
                    <input
                      type="number"
                      min={0}
                      max={3650}
                      className="mp-input h-8 w-20 px-2 text-center num"
                      value={policyMaxTtl}
                      onChange={(e) => setPolicyMaxTtl(Number(e.target.value || 0))}
                    />
                  </label>
                  <button
                    type="button"
                    className="mp-btn h-8 px-3"
                    disabled={mcpMut.isPending}
                    onClick={() =>
                      mcpMut.mutate({
                        action: 'update_policy',
                        max_active_tokens_per_user: policyMaxTokens,
                        max_token_ttl_days: policyMaxTtl,
                      })
                    }
                  >
                    保存策略
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 2. Pending / Historical Tier Upgrade Requests */}
          {allRequests.length > 0 && (
            <section className="space-y-4">
              <h2 className="mp-title">提权申请审批 ({mcpStats?.pending_requests ?? 0} 待审)</h2>
              <DataTable
                caption="成员提权申请"
                rows={allRequests}
                rowKey={(r: any) => r.id}
                columns={[
                  { key: 'login', label: '申请者', render: (r: any) => <span className="font-medium">@{r.login}</span> },
                  {
                    key: 'target',
                    label: '等级变更',
                    render: (r: any) => (
                      <span className="mono text-[13px]">
                        {r.current_tier} → <strong className="text-[var(--accent-text)]">{r.requested_tier}</strong>
                      </span>
                    ),
                  },
                  { key: 'reason', label: '申请理由', render: (r: any) => <span className="text-[var(--ink-muted)]">{r.reason}</span> },
                  {
                    key: 'status',
                    label: '状态',
                    render: (r: any) => {
                      const rm = getRequestStatusMeta(r.status);
                      return (
                        <span
                          className="inline-flex px-2.5 py-0.5 rounded-full text-[12px] font-medium"
                          style={{ background: rm.bg, color: rm.text }}
                        >
                          {rm.label}
                        </span>
                      );
                    },
                  },
                  {
                    key: 'actions',
                    label: '审批操作',
                    align: 'right',
                    render: (r: any) =>
                      r.status === 'pending' ? (
                        <div className="inline-flex items-center gap-2">
                          <input
                            type="text"
                            className="mp-input h-8 w-40 text-[12px]"
                            placeholder="审批备注（可选）"
                            value={reviewNotes[r.id] || ''}
                            onChange={(e) => setReviewNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                          />
                          <button
                            type="button"
                            className="mp-btn h-8 px-3"
                            disabled={mcpMut.isPending}
                            onClick={() =>
                              mcpMut.mutate({
                                action: 'approve_request',
                                request_id: r.id,
                                note: reviewNotes[r.id] || '',
                              })
                            }
                          >
                            批准
                          </button>
                          <button
                            type="button"
                            className="mp-btn mp-btn-danger h-8 px-3"
                            disabled={mcpMut.isPending}
                            onClick={() =>
                              mcpMut.mutate({
                                action: 'reject_request',
                                request_id: r.id,
                                note: reviewNotes[r.id] || '',
                              })
                            }
                          >
                            拒绝
                          </button>
                        </div>
                      ) : (
                        <span className="text-[12px] text-[var(--ink-muted)]">
                          {r.reviewed_by ? `@${r.reviewed_by}` : ''}
                          {r.review_note ? ` · ${r.review_note}` : ''}
                        </span>
                      ),
                  },
                ]}
              />
            </section>
          )}

          {/* 3. Unified Member & RBAC Allowlist */}
          {accessQ.data && (
            <section className="mp-section space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <h2 className="mp-title">成员与分级权限</h2>
                <button
                  type="button"
                  className="mp-btn"
                  disabled={accessMut.isPending}
                  onClick={() => accessMut.mutate({ action: 'sync_candidates' })}
                >
                  <AppIcon name="refresh" /> 同步 GitHub 候选人
                </button>
              </div>

              {accessQ.data.repo_policy && (
                <div className="mp-card space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3 flex-wrap">
                      <span className="text-[13.5px] font-medium text-[var(--text)]">仓库开发者自动开放策略</span>
                      <a
                        href={`https://github.com/${accessQ.data.repo}`}
                        target="_blank"
                        rel="noreferrer"
                        className="mono text-[12px] text-[var(--accent-text)] hover:underline"
                      >
                        {accessQ.data.repo} ↗
                      </a>
                      <button
                        type="button"
                        disabled={accessMut.isPending}
                        onClick={() =>
                          accessMut.mutate({
                            action: 'update_repo_policy',
                            auto_grant_repo_developers: !accessQ.data.repo_policy.auto_grant_repo_developers,
                          })
                        }
                        className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition-colors ${
                          accessQ.data.repo_policy.auto_grant_repo_developers
                            ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                            : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                        }`}
                      >
                        {accessQ.data.repo_policy.auto_grant_repo_developers
                          ? '● 仓库开发者自动按 LV 放行 · 点击切为严格审批'
                          : '■ 严格审批模式（仅白名单可登录）· 点击开启自动放行'}
                      </button>
                    </div>

                    <div className="flex items-center gap-2.5 flex-wrap text-[13px]">
                      <label className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                        <span>L2 提交数阈值 (commits)</span>
                        <input
                          type="number"
                          min={1}
                          max={500}
                          className="mp-input h-8 w-20 px-2 text-center num"
                          value={repoCoreMinCommits}
                          onChange={(e) => setRepoCoreMinCommits(Math.max(1, Number(e.target.value || 15)))}
                        />
                      </label>
                      <button
                        type="button"
                        className="mp-btn h-8 px-3"
                        disabled={accessMut.isPending}
                        onClick={() =>
                          accessMut.mutate({
                            action: 'update_repo_policy',
                            repo_core_min_contributions: repoCoreMinCommits,
                          })
                        }
                      >
                        保存
                      </button>
                    </div>
                  </div>

                  <div className="text-[12px] text-[var(--ink-muted)] flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span>
                      分级规则：Admin/Maintain → L3（视觉维护者）· Write/Triage 或 ≥{accessQ.data.repo_policy.repo_core_min_contributions} commits → L2（核心协作者）· Contributor/PR → L1（贡献者）；Owner 手动调整或拉黑始终优先
                    </span>
                    {!accessQ.data.has_github_api_token && (
                      <span className="text-[var(--warn)]">
                        （未配置 github_api_token，当前仅同步公开 Contributors/PR 作者；配置后可额外识别 Collaborators 权限角色）
                      </span>
                    )}
                  </div>
                </div>
              )}

              {accessFeedback && (
                <div
                  className={`rounded-[8px] px-4 py-2.5 text-[13px] ${
                    accessFeedback.tone === 'ok'
                      ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                      : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                  }`}
                >
                  {accessFeedback.text}
                </div>
              )}

              <form
                className="flex flex-wrap items-center gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!newLogin.trim()) return;
                  accessMut.mutate({ action: 'set_tier', login: newLogin.trim(), tier: newTier, note: newNote.trim() });
                  setNewLogin('');
                  setNewNote('');
                }}
              >
                <input
                  type="text"
                  className="mp-input w-56"
                  placeholder="GitHub 用户名"
                  value={newLogin}
                  onChange={(e) => setNewLogin(e.target.value)}
                />
                <Select
                  value={newTier}
                  onChange={setNewTier}
                  ariaLabel="成员权限等级"
                  options={[
                    { value: 'contributor', label: 'L1 · 贡献者' },
                    { value: 'core', label: 'L2 · 核心协作者' },
                    { value: 'maintainer', label: 'L3 · 视觉维护者' },
                  ]}
                />
                <input
                  type="text"
                  className="mp-input w-56"
                  placeholder="备注"
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                />
                <button type="submit" className="mp-btn mp-btn-primary" disabled={accessMut.isPending}>
                  添加 / 更新成员
                </button>
              </form>

              <DataTable
                caption="授权名单"
                rows={accessQ.data.members || []}
                rowKey={(m: any) => m.login}
                emptyText="暂无额外授权成员（仅 Owner）"
                columns={[
                  { key: 'login', label: '成员', render: (m: any) => <span className="font-medium">@{m.login}</span> },
                  {
                    key: 'tier',
                    label: '等级（可直调）',
                    render: (m: any) => (
                      <Select
                        className="h-8 text-[13px] w-40"
                        value={m.tier}
                        onChange={(nextTier) => {
                          setConfirmBlockLogin(null);
                          accessMut.mutate({ action: 'set_tier', login: m.login, tier: nextTier, note: m.note || '' });
                        }}
                        ariaLabel={`修改 @${m.login} 等级`}
                        options={[
                          { value: 'contributor', label: 'L1 · 贡献者' },
                          { value: 'core', label: 'L2 · 核心协作者' },
                          { value: 'maintainer', label: 'L3 · 视觉维护者' },
                        ]}
                      />
                    ),
                  },
                  {
                    key: 'tokens',
                    label: '活跃 MCP Token',
                    render: (m: any) => (
                      <span className="num text-[13px] text-[var(--ink-muted)]">
                        {m.active_token_count ?? 0} 个
                      </span>
                    ),
                  },
                  { key: 'note', label: '备注', render: (m: any) => <span className="text-[var(--ink-muted)]">{m.note || '—'}</span> },
                  {
                    key: 'actions',
                    label: '',
                    align: 'right',
                    render: (m: any) => (
                      <div className="inline-flex items-center gap-2">
                        {(m.active_token_count ?? 0) > 0 && (
                          <button
                            type="button"
                            className="mp-btn h-8 px-2.5 text-[12px]"
                            disabled={mcpMut.isPending || accessMut.isPending}
                            onClick={() => mcpMut.mutate({ action: 'revoke_user_tokens', login: m.login })}
                          >
                            清空 Token
                          </button>
                        )}
                        <button
                          type="button"
                          className="mp-btn h-8 px-2.5 text-[12px]"
                          disabled={accessMut.isPending}
                          onClick={() => {
                            setConfirmBlockLogin(null);
                            accessMut.mutate({ action: 'remove', login: m.login });
                          }}
                        >
                          移除
                        </button>
                        {confirmBlockLogin === m.login ? (
                          <>
                            <button
                              type="button"
                              className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                              disabled={accessMut.isPending}
                              onClick={() => {
                                setConfirmBlockLogin(null);
                                accessMut.mutate({ action: 'block', login: m.login });
                              }}
                            >
                              确认拉黑
                            </button>
                            <button
                              type="button"
                              className="mp-btn h-8 px-2.5 text-[12px]"
                              disabled={accessMut.isPending}
                              onClick={() => setConfirmBlockLogin(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                            disabled={accessMut.isPending}
                            onClick={() => setConfirmBlockLogin(m.login)}
                          >
                            拉黑
                          </button>
                        )}
                      </div>
                    ),
                  },
                ]}
              />

              {(accessQ.data.blocked || []).length > 0 && (
                <div className="space-y-3">
                  <h3 className="text-[16px] font-semibold">
                    已拉黑成员 ({accessQ.data.blocked.length})
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {(accessQ.data.blocked as string[]).map((login) => (
                      <div
                        key={login}
                        className="inline-flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]"
                      >
                        <span className="font-medium">@{login}</span>
                        <button
                          type="button"
                          className="mp-btn h-7 px-2 text-[12px]"
                          disabled={accessMut.isPending}
                          onClick={() => accessMut.mutate({ action: 'unblock', login })}
                        >
                          解封
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(accessQ.data.candidates || []).length > 0 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <h3 className="text-[16px] font-semibold">
                      GitHub 仓库候选人 ({accessQ.data.candidates.length})
                    </h3>
                    <button
                      type="button"
                      className="mp-btn mp-btn-primary h-8 px-3 text-[12px]"
                      disabled={accessMut.isPending}
                      onClick={() => accessMut.mutate({ action: 'import_candidates' })}
                    >
                      按推荐 LV 一键导入全部
                    </button>
                  </div>
                  <DataTable
                    caption="仓库候选人"
                    rows={accessQ.data.candidates}
                    rowKey={(c: any) => c.login}
                    columns={[
                      { key: 'login', label: 'GitHub', render: (c: any) => <span className="font-medium">@{c.login}</span> },
                      {
                        key: 'sources',
                        label: '来源与提交数',
                        render: (c: any) => {
                          const parts: string[] = [];
                          for (const s of c.sources || []) {
                            if (s === 'collaborator') {
                              parts.push(c.repo_role ? `collaborator (${c.repo_role})` : 'collaborator');
                            } else if (s === 'contributor') {
                              parts.push(`contributor · ${c.contributions ?? 0} commits`);
                            } else if (s === 'pr_author') {
                              parts.push('PR 作者');
                            } else {
                              parts.push(s);
                            }
                          }
                          return <span className="text-[var(--ink-muted)]">{parts.join(' · ') || '—'}</span>;
                        },
                      },
                      {
                        key: 'suggested',
                        label: '推荐等级',
                        render: (c: any) =>
                          c.suggested_tier_code ? (
                            <span className="mp-tag mp-tag-accent mono text-[12px]">
                              {c.suggested_tier_code}
                            </span>
                          ) : (
                            <span className="text-[var(--text-3)]">—</span>
                          ),
                      },
                      {
                        key: 'approve',
                        label: '',
                        align: 'right',
                        render: (c: any) => (
                          <div className="inline-flex gap-2">
                            <button
                              type="button"
                              className="mp-btn h-8 px-2.5 text-[12px]"
                              onClick={() => accessMut.mutate({ action: 'set_tier', login: c.login, tier: 'contributor' })}
                            >
                              批准 L1
                            </button>
                            <button
                              type="button"
                              className="mp-btn h-8 px-2.5 text-[12px]"
                              onClick={() => accessMut.mutate({ action: 'set_tier', login: c.login, tier: 'core' })}
                            >
                              批准 L2
                            </button>
                            <button
                              type="button"
                              className="mp-btn h-8 px-2.5 text-[12px]"
                              onClick={() => accessMut.mutate({ action: 'set_tier', login: c.login, tier: 'maintainer' })}
                            >
                              批准 L3
                            </button>
                          </div>
                        ),
                      },
                    ]}
                  />
                </div>
              )}
            </section>
          )}

          {/* 4. Unified Full-Site MCP Token Governance */}
          <section className="mp-section space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="mp-title">全站 MCP Token 权限管控 ({filteredTokens.length})</h2>
                <p className="text-[13px] text-[var(--text-2)] mt-1 mb-0">
                  成员等级调整会实时收缩该成员 Token 可用范围；也可直接在此精细调整任意 Token 的 Scope、数据集白名单或暂停/吊销。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  type="text"
                  className="mp-input h-9 w-48 text-[13px]"
                  placeholder="筛选用户 / 标签 / ID"
                  value={tokenSearch}
                  onChange={(e) => setTokenSearch(e.target.value)}
                />
                <Select
                  className="h-9 text-[13px] w-36"
                  value={tokenStatusFilter}
                  onChange={setTokenStatusFilter}
                  ariaLabel="Token 状态筛选"
                  options={[
                    { value: 'active_or_paused', label: '有效与暂停' },
                    { value: 'active', label: '仅生效中' },
                    { value: 'disabled', label: '仅已暂停' },
                    { value: 'expired', label: '仅已过期' },
                    { value: 'revoked', label: '仅已吊销' },
                    { value: 'all', label: '全部状态' },
                  ]}
                />
                <label className="inline-flex items-center gap-1.5 text-[13px] cursor-pointer">
                  <input
                    type="checkbox"
                    className="accent-[var(--accent-solid)]"
                    checked={tokenWriteOnly}
                    onChange={(e) => setTokenWriteOnly(e.target.checked)}
                  />
                  <span>含写权限</span>
                </label>
              </div>
            </div>

            <DataTable
              caption="全站 MCP Token"
              rows={filteredTokens}
              rowKey={(t: McpTokenInfo) => t.id}
              emptyText="暂无符合条件的 MCP Token"
              columns={[
                {
                  key: 'user',
                  label: '成员 / 标签',
                  render: (t: McpTokenInfo) => (
                    <div className="space-y-0.5">
                      <div className="font-medium text-[var(--text)]">
                        @{t.login} <span className="font-normal text-[var(--text-2)]">· {t.label}</span>
                      </div>
                      <div className="mp-meta">
                        {t.id} · {t.prefix}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'status',
                  label: '状态',
                  render: (t: McpTokenInfo) => {
                    const sm = getTokenStatusMeta(t);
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
                  key: 'scopes',
                  label: '权限与数据集',
                  render: (t: McpTokenInfo) => (
                    <div className="space-y-1">
                      <div className="flex flex-wrap gap-1">
                        {(t.scopes || []).map((s) => (
                          <span
                            key={s}
                            className={`mp-tag text-[11px] ${
                              hasWriteScope([s]) ? 'mp-tag-warn' : ''
                            }`}
                          >
                            {formatScopeLabel(s)}
                          </span>
                        ))}
                      </div>
                      <div className="text-[12px] text-[var(--ink-muted)]">
                        {t.allowed_datasets?.length ? `限定：${t.allowed_datasets.join(', ')}` : '数据集：全部'}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'usage',
                  label: '调用与到期',
                  render: (t: McpTokenInfo) => (
                    <div className="text-[12px] text-[var(--ink-muted)] num space-y-0.5">
                      <div>
                        {t.call_count} 次{t.last_tool ? ` · ${t.last_tool}` : ''}
                      </div>
                      <div>{t.expires_at ? `到期 ${fmtEpoch(t.expires_at)}` : '长期有效'}</div>
                    </div>
                  ),
                },
                {
                  key: 'actions',
                  label: '',
                  align: 'right',
                  render: (t: McpTokenInfo) =>
                    t.status === 'revoked' ? (
                      <span className="text-[12px] text-[var(--ink-muted)]">
                        {fmtEpoch(t.revoked_at)} 已吊销
                      </span>
                    ) : (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          className="mp-btn h-8 px-2.5 text-[12px]"
                          onClick={() => {
                            setEditError('');
                            setEditingToken(t);
                          }}
                        >
                          调权
                        </button>
                        <button
                          type="button"
                          className="mp-btn h-8 px-2.5 text-[12px]"
                          disabled={mcpMut.isPending || t.status === 'expired'}
                          onClick={() =>
                            mcpMut.mutate({ action: 'update_token', token_id: t.id, is_disabled: !t.is_disabled })
                          }
                        >
                          {t.is_disabled ? '恢复' : '暂停'}
                        </button>
                        {confirmRevokeId === t.id ? (
                          <button
                            type="button"
                            className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                            onClick={() => mcpMut.mutate({ action: 'revoke_token', token_id: t.id })}
                          >
                            确认吊销
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                            onClick={() => setConfirmRevokeId(t.id)}
                          >
                            吊销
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

      {section === 'ops' && (
        <div className="space-y-12">
          <div className="flex flex-wrap items-center gap-3">
            {[
              ['telemetry', '同步遥测'],
              ['samples', '同步采样'],
              ['releases', '同步 Releases'],
              ['candidates', '同步贡献者'],
              ['legacy_datasets', '导入历史数据集'],
            ].map(([t, lbl]) => (
              <button
                key={t}
                type="button"
                className="mp-btn"
                disabled={syncMut.isPending}
                onClick={() => syncMut.mutate(t)}
              >
                <AppIcon name="refresh" /> {syncMut.isPending ? '同步中...' : lbl}
              </button>
            ))}
          </div>

          {healthQ.data && (
            <div className="mp-kpi-strip">
              <div className="mp-kpi-cell">
                <div className="mp-kpi-label">数据库</div>
                <div className="text-[20px] font-medium">
                  {healthQ.data.database?.ok ? '正常' : '异常'} ({healthQ.data.database?.dialect})
                </div>
              </div>
              <div className="mp-kpi-cell">
                <div className="mp-kpi-label">GlitchTip</div>
                <div className="text-[20px] font-medium">
                  {healthQ.data.glitchtip?.configured ? (healthQ.data.glitchtip?.ok ? '正常' : '异常') : '未配置'}
                </div>
              </div>
              <div className="mp-kpi-cell">
                <div className="mp-kpi-label">反馈服务</div>
                <div className="text-[20px] font-medium">
                  {healthQ.data.feedback?.configured ? (healthQ.data.feedback?.ok ? '正常' : '异常') : '未配置'}
                </div>
              </div>
              <div className="mp-kpi-cell">
                <div className="mp-kpi-label">数据集文件</div>
                <div className="text-[20px] font-medium num">
                  {healthQ.data.storage?.datasets_dir?.file_count ?? 0}
                </div>
              </div>
            </div>
          )}

          <DataTable
            caption="同步任务"
            rows={syncQ.data?.jobs || []}
            rowKey={(j: any) => j.id}
            columns={[
              { key: 'type', label: '任务', render: (j: any) => <span className="mono font-medium">{j.job_type}</span> },
              { key: 'status', label: '状态', render: (j: any) => <span>{j.status}</span> },
              { key: 'by', label: '触发人', render: (j: any) => <span>@{j.triggered_by}</span> },
              { key: 'at', label: '时间', align: 'right', render: (j: any) => <span className="num text-[var(--ink-muted)]">{fmtEpoch(j.created_at)}</span> },
            ]}
          />
        </div>
      )}

      {section === 'curation' && (
        <div className="space-y-12">
          <section className="space-y-4">
            <h2 className="mp-title">标注锁</h2>
            <DataTable
              caption="标注锁"
              rows={locksQ.data?.locks || []}
              rowKey={(l: any) => l.item_id}
              emptyText="当前无锁定中的样本"
              columns={[
                { key: 'ds', label: '数据集', render: (l: any) => <span className="mono">{l.dataset_id}</span> },
                { key: 'file', label: '文件', render: (l: any) => l.filename },
                { key: 'owner', label: '持有者', render: (l: any) => <span>@{l.lock_owner}</span> },
                {
                  key: 'unlock',
                  label: '',
                  align: 'right',
                  render: (l: any) => (
                    <div className="intent-actions inline-flex">
                      <button
                        type="button"
                        className="mp-btn h-8"
                        disabled={unlockMut.isPending}
                        onClick={() => unlockMut.mutate(l.item_id)}
                      >
                        {unlockMut.isPending ? '解锁中...' : '强制解锁'}
                      </button>
                    </div>
                  ),
                },
              ]}
            />
          </section>

          <section className="space-y-4">
            <h2 className="mp-title">敏感图隔离区</h2>
            <DataTable
              caption="隔离区"
              rows={quarQ.data?.items || []}
              rowKey={(q: any) => q.token}
              emptyText="隔离区为空"
              columns={[
                { key: 'token', label: 'Token', render: (q: any) => <span className="mono">{q.token}</span> },
                { key: 'scene', label: '场景', render: (q: any) => `${q.scene} / ${q.lighting}` },
                { key: 'by', label: '隔离人', render: (q: any) => <span>@{q.triage_by} ({q.triage_source})</span> },
                {
                  key: 'act',
                  label: '',
                  align: 'right',
                  render: (q: any) => (
                    <div className="intent-actions inline-flex gap-2">
                      <button
                        type="button"
                        className="mp-btn h-8"
                        disabled={quarMut.isPending}
                        onClick={() => {
                          setConfirmPurgeToken(null);
                          quarMut.mutate({ action: 'restore', token: q.token });
                        }}
                      >
                        恢复
                      </button>
                      {confirmPurgeToken === q.token ? (
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger h-8"
                          disabled={quarMut.isPending}
                          onClick={() => quarMut.mutate({ action: 'purge', token: q.token })}
                        >
                          确认彻底删除
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger h-8"
                          disabled={quarMut.isPending}
                          onClick={() => setConfirmPurgeToken(q.token)}
                        >
                          彻底删除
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

      {section === 'audit' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <Select
                value={auditCat}
                onChange={setAuditCat}
                ariaLabel="审计分类"
                options={[
                  { value: '', label: '全部分类' },
                  { value: 'rbac', label: 'rbac · 权限管理' },
                  { value: 'mcp', label: 'mcp · AI 与 Token' },
                  { value: 'curation', label: 'curation · 清洗' },
                  { value: 'annotation', label: 'annotation · 标注' },
                  { value: 'dataset', label: 'dataset · 数据集' },
                  { value: 'system', label: 'system · 系统运维' },
                ]}
              />
              <Select
                value={auditStatus}
                onChange={setAuditStatus}
                ariaLabel="审计结果状态"
                options={[
                  { value: '', label: '全部结果' },
                  { value: 'ok', label: '仅成功' },
                  { value: 'error', label: '仅失败' },
                ]}
              />
              <input
                type="text"
                className="mp-input h-9 w-48 text-[13px]"
                placeholder="按操作人筛选（如 @alice）"
                value={auditActor}
                onChange={(e) => setAuditActor(e.target.value)}
              />
            </div>
            <a href={auditCsvHref} className="mp-btn no-underline">
              <AppIcon name="download" /> 导出 CSV
            </a>
          </div>

          <DataTable
            caption="安全审计日志"
            rows={auditQ.data?.logs || []}
            rowKey={(l: any) => l.id}
            emptyText="暂无符合条件的审计日志"
            columns={[
              { key: 'ts', label: '时间', render: (l: any) => <span className="num text-[var(--ink-muted)]">{fmtEpoch(l.ts)}</span> },
              { key: 'actor', label: '操作人', render: (l: any) => <span className="font-medium">@{l.actor}</span> },
              { key: 'cat', label: '分类', render: (l: any) => <span className="mono">{l.category}</span> },
              { key: 'act', label: '动作', render: (l: any) => <span className="mono">{l.action}</span> },
              { key: 'target', label: '目标', render: (l: any) => <span className="mono text-[var(--ink-muted)]">{l.target || '—'}</span> },
              {
                key: 'detail',
                label: '详情 / 耗时',
                render: (l: any) => <span className="mono text-[12px] text-[var(--ink-muted)]">{formatAuditDetail(l)}</span>,
              },
            ]}
          />
        </div>
      )}

      <McpTokenEditorModal
        open={Boolean(editingToken)}
        onClose={() => setEditingToken(null)}
        token={editingToken}
        scopes={mcpScopes}
        datasets={mcpDatasets}
        maxRank={editingToken ? memberRankByLogin[editingToken.login.toLowerCase()] ?? 1 : 4}
        isPending={mcpMut.isPending}
        errorMsg={editError}
        onSubmit={(payload) => {
          if (!editingToken) return;
          mcpMut.mutate({
            action: 'update_token',
            token_id: editingToken.id,
            label: payload.label,
            scopes: payload.scopes,
            allowed_datasets: payload.allowed_datasets,
          });
        }}
      />
    </div>
  );
}
