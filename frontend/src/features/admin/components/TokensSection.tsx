import { useMemo, useState } from 'react';
import { fmtEpoch } from '../../../api/client';
import type { McpTokenInfo } from '../../../api/types';
import { DataTable } from '../../../components/DataTable';
import { Select } from '../../../components/Select';
import { formatScopeLabel, getTokenStatusMeta, hasWriteScope } from '../../mcp/mcpLabels';

type Props = {
  tokens: McpTokenInfo[];
  isPending: boolean;
  confirmRevokeId: string | null;
  setConfirmRevokeId: (id: string | null) => void;
  onMutate: (payload: Record<string, any>) => void;
  onEdit: (token: McpTokenInfo) => void;
};

export function TokensSection({
  tokens,
  isPending,
  confirmRevokeId,
  setConfirmRevokeId,
  onMutate,
  onEdit,
}: Props) {
  const [tokenSearch, setTokenSearch] = useState('');
  const [tokenStatusFilter, setTokenStatusFilter] = useState('active_or_paused');
  const [tokenWriteOnly, setTokenWriteOnly] = useState(false);

  const filteredTokens = useMemo(() => {
    const q = tokenSearch.trim().toLowerCase();
    return tokens.filter((t) => {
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
  }, [tokens, tokenSearch, tokenStatusFilter, tokenWriteOnly]);

  return (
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
                    <span key={s} className={`mp-tag text-[11px] ${hasWriteScope([s]) ? 'mp-tag-warn' : ''}`}>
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
                <span className="text-[12px] text-[var(--ink-muted)]">{fmtEpoch(t.revoked_at)} 已吊销</span>
              ) : (
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    className="mp-btn h-8 px-2.5 text-[12px]"
                    onClick={() => onEdit(t)}
                  >
                    调权
                  </button>
                  <button
                    type="button"
                    className="mp-btn h-8 px-2.5 text-[12px]"
                    disabled={isPending || t.status === 'expired'}
                    onClick={() =>
                      onMutate({ action: 'update_token', token_id: t.id, is_disabled: !t.is_disabled })
                    }
                  >
                    {t.is_disabled ? '恢复' : '暂停'}
                  </button>
                  {confirmRevokeId === t.id ? (
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                      onClick={() => onMutate({ action: 'revoke_token', token_id: t.id })}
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
  );
}
