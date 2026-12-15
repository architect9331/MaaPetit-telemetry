import { useState } from 'react';
import { DataTable } from '../../../components/DataTable';
import { AppIcon } from '../../../components/Icon';
import { Select } from '../../../components/Select';
import { FeedbackBanner } from './FeedbackBanner';
import type { Feedback } from './types';

type Props = {
  accessData: Record<string, any>;
  repoCoreMinCommits: number;
  setRepoCoreMinCommits: (n: number) => void;
  accessFeedback: Feedback | null;
  confirmBlockLogin: string | null;
  setConfirmBlockLogin: (login: string | null) => void;
  isAccessPending: boolean;
  isMcpPending: boolean;
  onAccessMutate: (payload: Record<string, any>) => void;
  onMcpMutate: (payload: Record<string, any>) => void;
};

export function MembersSection({
  accessData,
  repoCoreMinCommits,
  setRepoCoreMinCommits,
  accessFeedback,
  confirmBlockLogin,
  setConfirmBlockLogin,
  isAccessPending,
  isMcpPending,
  onAccessMutate,
  onMcpMutate,
}: Props) {
  const [newLogin, setNewLogin] = useState('');
  const [newTier, setNewTier] = useState('contributor');
  const [newNote, setNewNote] = useState('');

  return (
    <section className="mp-section space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="mp-title">成员与分级权限</h2>
        <button
          type="button"
          className="mp-btn"
          disabled={isAccessPending}
          onClick={() => onAccessMutate({ action: 'sync_candidates' })}
        >
          <AppIcon name="refresh" /> 同步 GitHub 候选人
        </button>
      </div>

      {accessData.repo_policy && (
        <div className="mp-card space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-[13.5px] font-medium text-[var(--text)]">仓库开发者自动开放策略</span>
              <a
                href={`https://github.com/${accessData.repo}`}
                target="_blank"
                rel="noreferrer"
                className="mono text-[12px] text-[var(--accent-text)] hover:underline"
              >
                {accessData.repo} ↗
              </a>
              <button
                type="button"
                disabled={isAccessPending}
                onClick={() =>
                  onAccessMutate({
                    action: 'update_repo_policy',
                    auto_grant_repo_developers: !accessData.repo_policy.auto_grant_repo_developers,
                  })
                }
                className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition-colors ${
                  accessData.repo_policy.auto_grant_repo_developers
                    ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
                    : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
                }`}
              >
                {accessData.repo_policy.auto_grant_repo_developers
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
                disabled={isAccessPending}
                onClick={() =>
                  onAccessMutate({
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
              分级规则：Admin/Maintain → L3（视觉维护者）· Write/Triage 或 ≥{accessData.repo_policy.repo_core_min_contributions} commits → L2（核心协作者）· Contributor/PR → L1（贡献者）；Owner 手动调整或拉黑始终优先
            </span>
            {!accessData.has_github_api_token && (
              <span className="text-[var(--warn)]">
                （未配置 github_api_token，当前仅同步公开 Contributors/PR 作者；配置后可额外识别 Collaborators 权限角色）
              </span>
            )}
          </div>
        </div>
      )}

      {accessFeedback && <FeedbackBanner feedback={accessFeedback} />}

      <form
        className="flex flex-wrap items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newLogin.trim()) return;
          onAccessMutate({ action: 'set_tier', login: newLogin.trim(), tier: newTier, note: newNote.trim() });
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
        <button type="submit" className="mp-btn mp-btn-primary" disabled={isAccessPending}>
          添加 / 更新成员
        </button>
      </form>

      <DataTable
        caption="授权名单"
        rows={accessData.members || []}
        rowKey={(m: any) => m.login}
        emptyText="暂无额外授权成员（仅 Owner）"
        columns={[
          {
            key: 'login',
            label: '成员',
            render: (m: any) => (
              <div className="space-y-0.5">
                <span className="font-medium">@{m.login}</span>
                {m.current_login && m.current_login !== m.login && (
                  <div className="text-[12px] text-[var(--ink-muted)]">
                    现用名 @{m.current_login}（原名 @{m.login}）
                  </div>
                )}
              </div>
            ),
          },
          {
            key: 'tier',
            label: '等级（可直调）',
            render: (m: any) => (
              <Select
                className="h-8 text-[13px] w-40"
                value={m.tier}
                onChange={(nextTier) => {
                  setConfirmBlockLogin(null);
                  onAccessMutate({ action: 'set_tier', login: m.login, tier: nextTier, note: m.note || '' });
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
              <span className="num text-[13px] text-[var(--ink-muted)]">{m.active_token_count ?? 0} 个</span>
            ),
          },
          {
            key: 'note',
            label: '备注',
            render: (m: any) => <span className="text-[var(--ink-muted)]">{m.note || '—'}</span>,
          },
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
                    disabled={isMcpPending || isAccessPending}
                    onClick={() => onMcpMutate({ action: 'revoke_user_tokens', login: m.login })}
                  >
                    清空 Token
                  </button>
                )}
                <button
                  type="button"
                  className="mp-btn h-8 px-2.5 text-[12px]"
                  disabled={isAccessPending}
                  onClick={() => {
                    setConfirmBlockLogin(null);
                    onAccessMutate({ action: 'remove', login: m.login });
                  }}
                >
                  移除
                </button>
                {confirmBlockLogin === m.login ? (
                  <>
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                      disabled={isAccessPending}
                      onClick={() => {
                        setConfirmBlockLogin(null);
                        onAccessMutate({ action: 'block', login: m.login });
                      }}
                    >
                      确认拉黑
                    </button>
                    <button
                      type="button"
                      className="mp-btn h-8 px-2.5 text-[12px]"
                      disabled={isAccessPending}
                      onClick={() => setConfirmBlockLogin(null)}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="mp-btn mp-btn-danger h-8 px-2.5 text-[12px]"
                    disabled={isAccessPending}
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

      {(accessData.blocked || []).length > 0 && (
        <div className="space-y-3">
          <h3 className="text-[16px] font-semibold">已拉黑成员 ({accessData.blocked.length})</h3>
          <div className="flex flex-wrap gap-2">
            {(accessData.blocked as string[]).map((login) => (
              <div
                key={login}
                className="inline-flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]"
              >
                <span className="font-medium">@{login}</span>
                <button
                  type="button"
                  className="mp-btn h-7 px-2 text-[12px]"
                  disabled={isAccessPending}
                  onClick={() => onAccessMutate({ action: 'unblock', login })}
                >
                  解封
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {(accessData.candidates || []).length > 0 && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h3 className="text-[16px] font-semibold">
              GitHub 仓库候选人 ({accessData.candidates.length})
            </h3>
            <button
              type="button"
              className="mp-btn mp-btn-primary h-8 px-3 text-[12px]"
              disabled={isAccessPending}
              onClick={() => onAccessMutate({ action: 'import_candidates' })}
            >
              按推荐 LV 一键导入全部
            </button>
          </div>
          <DataTable
            caption="仓库候选人"
            rows={accessData.candidates}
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
                    <span className="mp-tag mp-tag-accent mono text-[12px]">{c.suggested_tier_code}</span>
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
                      onClick={() => onAccessMutate({ action: 'set_tier', login: c.login, tier: 'contributor' })}
                    >
                      批准 L1
                    </button>
                    <button
                      type="button"
                      className="mp-btn h-8 px-2.5 text-[12px]"
                      onClick={() => onAccessMutate({ action: 'set_tier', login: c.login, tier: 'core' })}
                    >
                      批准 L2
                    </button>
                    <button
                      type="button"
                      className="mp-btn h-8 px-2.5 text-[12px]"
                      onClick={() => onAccessMutate({ action: 'set_tier', login: c.login, tier: 'maintainer' })}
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
  );
}
