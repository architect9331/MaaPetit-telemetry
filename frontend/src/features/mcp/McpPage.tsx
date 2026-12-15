import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtEpoch } from '../../api/client';
import type { McpTokenInfo, MeResponse } from '../../api/types';
import { DataTable } from '../../components/DataTable';
import { AppIcon } from '../../components/Icon';
import { Select } from '../../components/Select';
import { McpTokenEditorModal } from './McpTokenEditorModal';
import {
  formatScopeLabel,
  getRequestStatusMeta,
  getTokenStatusMeta,
  hasWriteScope,
  rankLabel,
} from './mcpLabels';

type McpTab = 'tokens' | 'clients' | 'calls';
type ClientFormat = 'json' | 'cursor' | 'claude' | 'curl';

export function McpPage({ me }: { me: MeResponse }) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<McpTab>('tokens');

  // Token creation form state
  const [label, setLabel] = useState('Coding Agent');
  const [selectedScopes, setSelectedScopes] = useState<string[]>(['telemetry:read']);
  const [expiresInDays, setExpiresInDays] = useState<string>('30');
  const [allowedDatasets, setAllowedDatasets] = useState<string[]>([]);
  const [scopesInitialized, setScopesInitialized] = useState(false);

  // Secret & feedback state
  const [createdSecret, setCreatedSecret] = useState('');
  const [secretNote, setSecretNote] = useState('');
  const [formError, setFormError] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [editingToken, setEditingToken] = useState<McpTokenInfo | null>(null);
  const [editError, setEditError] = useState('');
  const [actionMsg, setActionMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // Client config & call logs filters
  const [clientFormat, setClientFormat] = useState<ClientFormat>('json');
  const [callFilterTokenId, setCallFilterTokenId] = useState('');

  // L1/L2 upgrade request form
  const [reqTier, setReqTier] = useState(me.tier_rank < 2 ? 'core' : 'maintainer');
  const [reqReason, setReqReason] = useState('');

  const metaQ = useQuery({ queryKey: ['mcp-meta'], queryFn: api.mcpMeta });
  const tokensQ = useQuery({ queryKey: ['mcp-tokens'], queryFn: api.mcpTokens });
  const callsQ = useQuery({
    queryKey: ['mcp-my-calls', callFilterTokenId],
    queryFn: () => api.mcpMyCalls(callFilterTokenId, 60),
    enabled: tab === 'calls',
  });
  const reqsQ = useQuery({
    queryKey: ['access-requests'],
    queryFn: api.accessRequests,
    enabled: me.tier_rank < 3,
  });

  const meta = metaQ.data;
  const scopes = meta?.scopes || [];
  const tools = meta?.tools || [];
  const datasets = meta?.datasets || [];
  const policy = meta?.policy;

  useEffect(() => {
    if (!meta || scopesInitialized) return;
    const defaults = meta.scopes
      .filter((s) => s.allowed && !s.is_write)
      .map((s) => s.id);
    if (defaults.length > 0) setSelectedScopes(defaults);
    setScopesInitialized(true);
  }, [meta, scopesInitialized]);

  const ttlOptions = useMemo(() => {
    const maxTtl = policy?.max_token_ttl_days ?? 0;
    const base = [
      { value: '7', label: '7 天后过期', days: 7 },
      { value: '30', label: '30 天后过期', days: 30 },
      { value: '90', label: '90 天后过期', days: 90 },
      { value: '0', label: '长期有效', days: 0 },
    ];
    if (maxTtl <= 0) return base.map(({ value, label: l }) => ({ value, label: l }));
    const filtered = base
      .filter((o) => o.days > 0 && o.days <= maxTtl)
      .map(({ value, label: l }) => ({ value, label: l }));
    if (!filtered.some((o) => Number(o.value) === maxTtl)) {
      filtered.push({ value: String(maxTtl), label: `${maxTtl} 天后过期（策略上限）` });
    }
    return filtered;
  }, [policy?.max_token_ttl_days]);

  useEffect(() => {
    if (ttlOptions.length > 0 && !ttlOptions.some((o) => o.value === expiresInDays)) {
      setExpiresInDays(ttlOptions[0].value);
    }
  }, [expiresInDays, ttlOptions]);

  const createMut = useMutation({
    onMutate: () => setActionMsg(null),
    mutationFn: () =>
      api.createMcpToken({
        label: label.trim() || 'Coding Agent',
        scopes: selectedScopes,
        expires_in_days: Number(expiresInDays) > 0 ? Number(expiresInDays) : null,
        allowed_datasets: hasDatasetScope ? allowedDatasets : [],
      }),
    onSuccess: (res) => {
      setFormError('');
      setCreatedSecret(res.token.token);
      setSecretNote(`已生成「${res.token.label}」的新密钥`);
      qc.invalidateQueries({ queryKey: ['mcp-tokens'] });
    },
    onError: (err: any) => setFormError(err?.data?.error || err?.message || '生成失败'),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Parameters<typeof api.updateMcpToken>[1] }) =>
      api.updateMcpToken(id, body),
    onMutate: () => setActionMsg(null),
    onSuccess: () => {
      setEditError('');
      setActionMsg(null);
      setEditingToken(null);
      qc.invalidateQueries({ queryKey: ['mcp-tokens'] });
    },
    onError: (err: any) => {
      const text = err?.data?.error || err?.message || '更新失败';
      setEditError(text);
      setActionMsg({ tone: 'err', text });
    },
  });

  const rotateMut = useMutation({
    mutationFn: api.rotateMcpToken,
    onMutate: () => setActionMsg(null),
    onSuccess: (res) => {
      setActionMsg(null);
      setCreatedSecret(res.token.token);
      setSecretNote(`已轮换「${res.token.label}」密钥，旧密钥已失效`);
      qc.invalidateQueries({ queryKey: ['mcp-tokens'] });
    },
    onError: (err: any) => setActionMsg({ tone: 'err', text: err?.data?.error || err?.message || '轮换失败' }),
  });

  const revokeMut = useMutation({
    mutationFn: api.revokeMcpToken,
    onMutate: () => setActionMsg(null),
    onSuccess: () => {
      setConfirmRevokeId(null);
      setActionMsg(null);
      qc.invalidateQueries({ queryKey: ['mcp-tokens'] });
    },
    onError: (err: any) => setActionMsg({ tone: 'err', text: err?.data?.error || err?.message || '吊销失败' }),
  });

  const reqMut = useMutation({
    mutationFn: () => api.submitAccessRequest(reqTier, reqReason),
    onMutate: () => setActionMsg(null),
    onSuccess: () => {
      setActionMsg({ tone: 'ok', text: '提权申请已提交，等待所有者审批' });
      setReqReason('');
      qc.invalidateQueries({ queryKey: ['access-requests'] });
    },
    onError: (err: any) => setActionMsg({ tone: 'err', text: err?.data?.error || err?.message || '提交申请失败' }),
  });

  const hasDatasetScope = selectedScopes.some(
    (s) => s === 'dataset:read' || s === 'curation:write' || s === 'labeling:write',
  );

  const applyPreset = (kind: 'ro_core' | 'ro_dataset' | 'ai_rw') => {
    const allowedIds = new Set(scopes.filter((s) => s.allowed).map((s) => s.id));
    if (kind === 'ro_core') {
      setSelectedScopes(['telemetry:read', 'diagnostics:read'].filter((id) => allowedIds.has(id)));
    } else if (kind === 'ro_dataset') {
      setSelectedScopes(['telemetry:read', 'diagnostics:read', 'dataset:read'].filter((id) => allowedIds.has(id)));
    } else {
      setSelectedScopes(scopes.filter((s) => s.allowed).map((s) => s.id));
    }
  };

  const toggleScope = (sid: string) => {
    setSelectedScopes((prev) => (prev.includes(sid) ? prev.filter((x) => x !== sid) : [...prev, sid]));
  };

  const toggleDataset = (did: string) => {
    setAllowedDatasets((prev) => (prev.includes(did) ? prev.filter((x) => x !== did) : [...prev, did]));
  };

  const origin = me.public_origin || window.location.origin;
  const bearerValue = createdSecret || '<YOUR_MPT_TOKEN>';

  const clientSnippet = useMemo(() => {
    if (clientFormat === 'claude') {
      return `claude mcp add --transport http maapetit-telemetry "${origin}/mcp" \\\n  --header "Authorization: Bearer ${bearerValue}"`;
    }
    if (clientFormat === 'curl') {
      return `curl -sS -X POST "${origin}/mcp" \\\n  -H "Authorization: Bearer ${bearerValue}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`;
    }
    return JSON.stringify(
      {
        mcpServers: {
          'maapetit-telemetry': {
            ...(clientFormat === 'cursor' ? { type: 'http' } : {}),
            url: `${origin}/mcp`,
            headers: {
              Authorization: `Bearer ${bearerValue}`,
            },
          },
        },
      },
      null,
      2,
    );
  }, [bearerValue, clientFormat, origin]);

  const copyText = (key: string, text: string) => {
    const markCopied = () => {
      setActionMsg(null);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1600);
    };
    const reportCopyError = () => {
      setCopiedKey('');
      setActionMsg({
        tone: 'err',
        text: '复制失败：浏览器拒绝或不支持剪贴板写入，请手动选择文本复制。',
      });
    };
    if (!navigator.clipboard?.writeText) {
      reportCopyError();
      return;
    }
    try {
      void navigator.clipboard.writeText(text).then(markCopied).catch(reportCopyError);
    } catch {
      reportCopyError();
    }
  };

  const tokens = tokensQ.data?.tokens || [];

  return (
    <div className="mp-dashboard">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="mp-page-title">MCP 接入与权限</h1>
            <span className="mp-tag mp-tag-accent mono">
              {me.tier_code} · {me.tier_label}
            </span>
          </div>
          <p className="text-[13px] text-[var(--text-2)] m-0">
            个人 Token 的权限上限受你的账号等级（{rankLabel(me.tier_rank)}）约束，并支持按 Scope、有效期与数据集白名单最小化授权。
          </p>
        </div>

        <div className="mp-seg" role="tablist" aria-label="MCP 功能分页">
          {[
            ['tokens', 'Token 与权限'],
            ['clients', '客户端配置与工具清单'],
            ['calls', me.tier_rank < 3 ? '调用日志与提权' : '调用日志'],
          ].map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              className={tab === k ? 'active' : ''}
              onClick={() => setTab(k as McpTab)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {actionMsg && (
        <div
          className={`px-4 py-3 rounded-[8px] text-[13px] ${
            actionMsg.tone === 'ok'
              ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
              : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
          }`}
        >
          {actionMsg.text}
        </div>
      )}

      {/* Global write fuse banner */}
      {policy && !policy.global_write_enabled && (
        <div className="px-5 py-4 rounded-[12px] bg-[var(--warn-soft)] text-[var(--warn)] flex items-center justify-between gap-4">
          <div className="text-[13.5px]">
            <span className="font-semibold">全局 AI 写入已暂停：</span>
            <span>管理员已开启只读保护，所有 AI 清洗与预标注写入工具当前不可调用，只读工具不受影响。</span>
          </div>
        </div>
      )}

      {/* One-time secret banner */}
      {createdSecret && (
        <div className="mp-card space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[13.5px] font-medium text-[var(--accent-text)]">
              {secretNote || '新 Token 密钥'}（仅显示一次，请妥善保存）
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="mp-btn h-8 px-3"
                onClick={() => copyText('secret', createdSecret)}
              >
                <AppIcon name={copiedKey === 'secret' ? 'check' : 'copy'} />
                <span>{copiedKey === 'secret' ? '已复制' : '复制密钥'}</span>
              </button>
              <button
                type="button"
                className="mp-btn h-8 px-3"
                onClick={() => setTab('clients')}
              >
                查看客户端配置
              </button>
            </div>
          </div>
          <div className="mono text-[13px] break-all select-all text-[var(--text)] bg-[var(--surface-2)] p-3.5 rounded-[8px]">
            {createdSecret}
          </div>
        </div>
      )}

      {tab === 'tokens' && (
        <div className="mp-dashboard">
          {/* Create token panel */}
          <section className="mp-section space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="mp-title">签发新 Token</h2>
                <p className="mp-meta mt-1 mb-0">
                  活跃上限：{tokens.filter((t) => t.status !== 'expired').length} /{' '}
                  {policy?.max_active_tokens_per_user ?? 5} 个
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] text-[var(--text-3)] mr-1">快捷预设：</span>
                <button type="button" className="mp-btn h-8 px-3 text-[12.5px]" onClick={() => applyPreset('ro_core')}>
                  遥测与诊断只读
                </button>
                {me.tier_rank >= 3 && (
                  <>
                    <button
                      type="button"
                      className="mp-btn h-8 px-3 text-[12.5px]"
                      onClick={() => applyPreset('ro_dataset')}
                    >
                      含数据集只读
                    </button>
                    <button
                      type="button"
                      className="mp-btn h-8 px-3 text-[12.5px]"
                      onClick={() => applyPreset('ai_rw')}
                    >
                      AI 清洗 + 预标注
                    </button>
                  </>
                )}
              </div>
            </div>

            {formError && (
              <div className="px-4 py-3 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
                {formError}
              </div>
            )}

            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                createMut.mutate();
              }}
            >
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="md:col-span-2 space-y-1.5">
                  <label className="text-[13px] font-medium text-[var(--ink-muted)]">Token 名称</label>
                  <input
                    type="text"
                    className="mp-input w-full"
                    placeholder="例如：Cursor 排障 Agent / 夜间预标注机"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    maxLength={60}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[13px] font-medium text-[var(--ink-muted)]">有效期</label>
                  <Select
                    className="w-full"
                    value={expiresInDays}
                    onChange={setExpiresInDays}
                    ariaLabel="Token 有效期"
                    options={ttlOptions}
                  />
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="text-[13px] font-medium text-[var(--ink-muted)]">细粒度权限 (Scopes)</div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {scopes.map((sc) => {
                    const allowed = Boolean(sc.allowed);
                    const checked = selectedScopes.includes(sc.id);
                    return (
                      <label
                        key={sc.id}
                        className={`flex items-start gap-3 p-3.5 rounded-[12px] transition-colors ${
                          !allowed
                            ? 'bg-[var(--surface)] opacity-45 cursor-not-allowed'
                            : checked
                              ? 'bg-[var(--accent-soft)] cursor-pointer'
                              : 'bg-[var(--surface)] hover:bg-[var(--surface-2)] cursor-pointer'
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="mt-1 accent-[var(--accent-solid)]"
                          disabled={!allowed}
                          checked={checked}
                          onChange={() => allowed && toggleScope(sc.id)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[13.5px] font-medium text-[var(--text)]">{sc.label}</span>
                            <span className="mp-tag mono text-[11px]">
                              {sc.id}
                            </span>
                            {sc.is_write && (
                              <span className="mp-tag mp-tag-warn text-[11px]">
                                写入
                              </span>
                            )}
                            {!allowed && (
                              <span className="text-[11px] text-[var(--danger-text)]">需 L{sc.min_rank}+</span>
                            )}
                          </div>
                          <div className="text-[12px] text-[var(--text-2)] mt-1 leading-relaxed">
                            {sc.description}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              {hasDatasetScope && datasets.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-medium text-[var(--ink-muted)]">限定数据集范围（可选）</span>
                    <span className="text-[12px] text-[var(--ink-muted)]">
                      {allowedDatasets.length === 0
                        ? '未选择 = 可访问全部数据集'
                        : `仅限 ${allowedDatasets.length} 个数据集`}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {datasets.map((d) => {
                      const active = allowedDatasets.includes(d.id);
                      return (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => toggleDataset(d.id)}
                          className={`px-3 py-1.5 rounded-[8px] text-[13px] cursor-pointer transition-colors ${
                            active
                              ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                              : 'bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface-2)]'
                          }`}
                        >
                          {d.name} ({d.id})
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between pt-2">
                <span className="text-[12px] text-[var(--ink-muted)]">
                  所有 MCP 工具调用与写入操作均自动关联当前 Token 并写入安全审计日志。
                </span>
                <button
                  type="submit"
                  className="mp-btn mp-btn-primary"
                  disabled={createMut.isPending || selectedScopes.length === 0}
                >
                  <AppIcon name="add" color="#FFFFFF" />
                  <span>生成 Token</span>
                </button>
              </div>
            </form>
          </section>

          {/* My tokens list */}
          <section className="mp-section space-y-4">
            <h2 className="mp-title">我的 MCP Token ({tokens.length})</h2>
            <DataTable
              caption="个人 MCP Token 列表"
              rows={tokens}
              rowKey={(t) => t.id}
              emptyText="尚未生成任何 MCP Token"
              columns={[
                {
                  key: 'name',
                  label: '名称 / 前缀',
                  render: (t) => (
                    <div className="space-y-0.5">
                      <div className="font-medium text-[var(--text)]">{t.label}</div>
                      <div className="mp-meta">{t.prefix}</div>
                    </div>
                  ),
                },
                {
                  key: 'status',
                  label: '状态',
                  render: (t) => {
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
                  label: '权限与数据范围',
                  render: (t) => (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap gap-1.5">
                        {t.scopes.map((sc) => (
                          <span
                            key={sc}
                            className={`mp-tag text-[11px] ${
                              hasWriteScope([sc]) ? 'mp-tag-warn' : ''
                            }`}
                          >
                            {formatScopeLabel(sc)}
                          </span>
                        ))}
                      </div>
                      <div className="text-[12px] text-[var(--ink-muted)]">
                        {t.allowed_datasets && t.allowed_datasets.length > 0
                          ? `限定数据集：${t.allowed_datasets.join(', ')}`
                          : '数据集范围：全部允许'}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'usage',
                  label: '调用与有效期',
                  render: (t) => (
                    <div className="text-[12px] text-[var(--ink-muted)] space-y-0.5 num">
                      <div>
                        累计调用 {t.call_count} 次{t.last_tool ? ` · ${t.last_tool}` : ''}
                      </div>
                      <div>最近使用：{t.last_used_at ? fmtEpoch(t.last_used_at) : '未使用'}</div>
                      <div>有效期至：{t.expires_at ? fmtEpoch(t.expires_at) : '长期有效'}</div>
                    </div>
                  ),
                },
                {
                  key: 'actions',
                  label: '',
                  align: 'right',
                  render: (t) => (
                    <div className="inline-flex items-center gap-1.5 flex-wrap justify-end">
                      <button
                        type="button"
                        className="mp-btn h-8 px-2.5 text-[12px]"
                        onClick={() => {
                          setEditError('');
                          setEditingToken(t);
                        }}
                      >
                        编辑权限
                      </button>
                      <button
                        type="button"
                        className="mp-btn h-8 px-2.5 text-[12px]"
                        disabled={updateMut.isPending || t.status === 'expired'}
                        onClick={() =>
                          updateMut.mutate({ id: t.id, body: { is_disabled: !t.is_disabled } })
                        }
                      >
                        {t.is_disabled ? '恢复' : '暂停'}
                      </button>
                      <button
                        type="button"
                        className="mp-btn h-8 px-2.5 text-[12px]"
                        disabled={rotateMut.isPending || t.status === 'expired'}
                        onClick={() => rotateMut.mutate(t.id)}
                      >
                        轮换
                      </button>
                      {confirmRevokeId === t.id ? (
                        <button
                          type="button"
                          className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                          disabled={revokeMut.isPending}
                          onClick={() => revokeMut.mutate(t.id)}
                        >
                          {revokeMut.isPending ? '吊销中...' : '确认吊销'}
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

      {tab === 'clients' && (
        <div className="mp-dashboard">
          {/* Client snippets */}
          <section className="mp-section space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="mp-title">客户端接入配置</h2>
                <p className="mp-meta mt-1 mb-0">
                  端点地址：{origin}/mcp（Streamable HTTP · JSON-RPC 2.0）
                </p>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <div className="mp-seg">
                  {[
                    ['json', '通用 JSON'],
                    ['cursor', 'Cursor'],
                    ['claude', 'Claude Code CLI'],
                    ['curl', 'cURL 测试'],
                  ].map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={clientFormat === k ? 'active' : ''}
                      onClick={() => setClientFormat(k as ClientFormat)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="mp-btn"
                  onClick={() => copyText('snippet', clientSnippet)}
                >
                  <AppIcon name={copiedKey === 'snippet' ? 'check' : 'copy'} />
                  <span>{copiedKey === 'snippet' ? '已复制' : '复制配置'}</span>
                </button>
              </div>
            </div>

            <pre className="m-0 p-4 rounded-[12px] bg-[var(--surface)] text-[12.5px] text-[var(--text)] mono overflow-x-auto leading-relaxed">
              {clientSnippet}
            </pre>
          </section>

          {/* Tool permission matrix */}
          <section className="mp-section space-y-4">
            <h2 className="mp-title">MCP 工具权限矩阵 ({tools.length})</h2>
            <DataTable
              caption="MCP 工具能力与护栏矩阵"
              rows={tools}
              rowKey={(t) => t.name}
              columns={[
                {
                  key: 'name',
                  label: '工具名',
                  render: (t) => <span className="mono font-medium text-[var(--text)]">{t.name}</span>,
                },
                {
                  key: 'scope',
                  label: '所需等级 / Scope',
                  render: (t) => (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="mp-tag mono text-[11px]">
                        L{t.min_rank}+
                      </span>
                      <span className="text-[12px] text-[var(--text-2)]">
                        {formatScopeLabel(t.required_scope)}
                      </span>
                      {t.is_write && (
                        <span className="mp-tag mp-tag-warn text-[11px]">
                          写入
                        </span>
                      )}
                    </div>
                  ),
                },
                {
                  key: 'unlocked',
                  label: '当前账号可用性',
                  render: (t) => {
                    const globalBlocked = t.is_write && policy && !policy.global_write_enabled;
                    if (!t.unlocked_by_tier) {
                      if (t.max_rank != null && me.tier_rank > t.max_rank) {
                        return <span className="text-[12px] text-[var(--text-3)]">无需申请（当前已达 L3+）</span>;
                      }
                      return <span className="text-[12px] text-[var(--text-3)]">未解锁（需 L{t.min_rank}+）</span>;
                    }
                    if (globalBlocked) {
                      return <span className="text-[12px] text-[var(--warn)] font-medium">已由管理员全局暂停</span>;
                    }
                    return <span className="text-[12px] text-[var(--ok)] font-medium">已解锁</span>;
                  },
                },
                {
                  key: 'desc',
                  label: '说明与安全边界',
                  render: (t) => <span className="text-[13px] text-[var(--ink-muted)]">{t.description}</span>,
                },
              ]}
            />
          </section>
        </div>
      )}

      {tab === 'calls' && (
        <div className="space-y-10">
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h2 className="mp-title">我的最近 MCP 调用</h2>
              <div className="w-64">
                <Select
                  className="w-full"
                  value={callFilterTokenId}
                  onChange={setCallFilterTokenId}
                  ariaLabel="按 Token 筛选调用日志"
                  options={[
                    { value: '', label: '全部 Token' },
                    ...tokens.map((t) => ({ value: t.id, label: `${t.label} (${t.id})` })),
                  ]}
                />
              </div>
            </div>
            <DataTable
              caption="个人 MCP 调用审计"
              rows={callsQ.data?.calls || []}
              rowKey={(c) => c.id}
              emptyText="暂无个人 MCP 调用记录"
              columns={[
                {
                  key: 'ts',
                  label: '时间',
                  render: (c) => <span className="num text-[var(--ink-muted)]">{fmtEpoch(c.ts)}</span>,
                },
                {
                  key: 'tool',
                  label: '工具',
                  render: (c) => <span className="mono font-medium">{c.target}</span>,
                },
                {
                  key: 'token',
                  label: 'Token ID',
                  render: (c) => <span className="mono text-[var(--ink-muted)]">{c.token_id || '—'}</span>,
                },
                {
                  key: 'args',
                  label: '参数键',
                  render: (c) => (
                    <span className="mono text-[12px] text-[var(--ink-muted)]">
                      {(c.detail?.args_keys || []).join(', ') || '—'}
                    </span>
                  ),
                },
                {
                  key: 'dur',
                  label: '耗时',
                  render: (c) => <span className="num text-[var(--ink-muted)]">{c.detail?.duration_ms ?? 0} ms</span>,
                },
                {
                  key: 'ok',
                  label: '结果',
                  align: 'right',
                  render: (c) =>
                    c.detail?.ok === false ? (
                      <span className="mp-tag mp-tag-danger text-[11px]">
                        失败
                      </span>
                    ) : (
                      <span className="mp-tag mp-tag-ok text-[11px]">
                        成功
                      </span>
                    ),
                },
              ]}
            />
          </section>

          {me.tier_rank < 3 && (
            <section className="mp-section space-y-5">
              <div>
                <h2 className="mp-title">申请更高权限</h2>
                <p className="text-[13px] text-[var(--text-2)] mt-1 mb-0">
                  需要访问异常堆栈（L2）或数据集清洗/AI 预标注（L3）？提交申请等待所有者审批。
                </p>
              </div>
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
                  className="mp-input flex-1 min-w-[220px]"
                  placeholder="请输入申请原因（至少 4 个字符）"
                  value={reqReason}
                  onChange={(e) => setReqReason(e.target.value)}
                />
                <button
                  type="submit"
                  className="mp-btn mp-btn-primary"
                  disabled={reqMut.isPending || reqReason.trim().length < 4}
                >
                  提交申请
                </button>
              </form>

              {(reqsQ.data?.requests || []).length > 0 && (
                <div className="space-y-2 pt-2">
                  {(reqsQ.data?.requests || []).map((r) => {
                    const rm = getRequestStatusMeta(r.status);
                    return (
                      <div
                        key={r.id}
                        className="flex flex-wrap items-center justify-between gap-3 py-2.5 border-b border-[var(--line)] text-[13px]"
                      >
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <span
                            className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                            style={{ background: rm.bg, color: rm.text }}
                          >
                            {rm.label}
                          </span>
                          <span className="font-medium">
                            {r.current_tier} → {r.requested_tier}
                          </span>
                          <span className="text-[var(--ink-muted)]">{r.reason}</span>
                        </div>
                        {r.review_note && (
                          <span className="text-[12px] text-[var(--ink-muted)]">审批备注：{r.review_note}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      <McpTokenEditorModal
        open={Boolean(editingToken)}
        onClose={() => setEditingToken(null)}
        token={editingToken}
        scopes={scopes}
        datasets={datasets}
        maxRank={me.tier_rank}
        isPending={updateMut.isPending}
        errorMsg={editError}
        onSubmit={(payload) => {
          if (!editingToken) return;
          updateMut.mutate({ id: editingToken.id, body: payload });
        }}
      />
    </div>
  );
}
