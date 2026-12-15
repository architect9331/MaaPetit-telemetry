import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../api/client';
import type { McpScopeSpec, McpTokenInfo } from '../../../api/types';
import { McpTokenEditorModal } from '../../mcp/McpTokenEditorModal';
import { MembersSection } from './MembersSection';
import { PolicyOverview } from './PolicyOverview';
import { RequestsSection } from './RequestsSection';
import { TokensSection } from './TokensSection';
import type { Feedback } from './types';

type Props = {
  onAdminMsg: (msg: Feedback | null) => void;
};

export function AccessTab({ onAdminMsg }: Props) {
  const qc = useQueryClient();

  const [repoCoreMinCommits, setRepoCoreMinCommits] = useState(15);
  const [accessFeedback, setAccessFeedback] = useState<Feedback | null>(null);
  const [confirmBlockLogin, setConfirmBlockLogin] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [editingToken, setEditingToken] = useState<McpTokenInfo | null>(null);
  const [editError, setEditError] = useState('');
  const [policyMaxTokens, setPolicyMaxTokens] = useState(5);
  const [policyMaxTtl, setPolicyMaxTtl] = useState(0);

  const accessQ = useQuery({ queryKey: ['admin-access'], queryFn: api.adminAccess });
  const mcpQ = useQuery({ queryKey: ['admin-mcp'], queryFn: api.adminMcp });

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
      onAdminMsg(null);
      setConfirmBlockLogin(null);
    },
    onSuccess: () => {
      setConfirmRevokeId(null);
      setEditingToken(null);
      setEditError('');
      onAdminMsg(null);
      qc.invalidateQueries({ queryKey: ['admin-mcp'] });
      qc.invalidateQueries({ queryKey: ['admin-access'] });
    },
    onError: (err: any) => {
      const text = err?.data?.error || err?.message || '操作失败';
      setEditError(text);
      onAdminMsg({ tone: 'err', text });
    },
  });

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
      const rank = Number(mem.tier_rank || 1);
      m[String(mem.login).toLowerCase()] = rank;
      if (mem.current_login) {
        m[String(mem.current_login).toLowerCase()] = rank;
      }
    }
    return m;
  }, [accessQ.data?.members, accessQ.data?.owners]);

  if (!accessQ.data && !mcpQ.data) return null;

  return (
    <div className="mp-dashboard">
      {/* 1. Unified Permissions & MCP Overview KPIs + Global Kill-Switch */}
      <PolicyOverview
        memberCount={(accessQ.data?.members?.length ?? 0) + (accessQ.data?.owners?.length ?? 0)}
        mcpStats={mcpStats}
        mcpPolicy={mcpPolicy}
        isPending={mcpMut.isPending}
        policyMaxTokens={policyMaxTokens}
        setPolicyMaxTokens={setPolicyMaxTokens}
        policyMaxTtl={policyMaxTtl}
        setPolicyMaxTtl={setPolicyMaxTtl}
        onMutate={(payload) => mcpMut.mutate(payload)}
      />

      {/* 2. Pending / Historical Tier Upgrade Requests */}
      <RequestsSection
        requests={allRequests}
        pendingRequests={mcpStats?.pending_requests ?? 0}
        isPending={mcpMut.isPending}
        onMutate={(payload) => mcpMut.mutate(payload)}
      />

      {/* 3. Unified Member & RBAC Allowlist */}
      {accessQ.data && (
        <MembersSection
          accessData={accessQ.data}
          repoCoreMinCommits={repoCoreMinCommits}
          setRepoCoreMinCommits={setRepoCoreMinCommits}
          accessFeedback={accessFeedback}
          confirmBlockLogin={confirmBlockLogin}
          setConfirmBlockLogin={setConfirmBlockLogin}
          isAccessPending={accessMut.isPending}
          isMcpPending={mcpMut.isPending}
          onAccessMutate={(payload) => accessMut.mutate(payload)}
          onMcpMutate={(payload) => mcpMut.mutate(payload)}
        />
      )}

      {/* 4. Unified Full-Site MCP Token Governance */}
      <TokensSection
        tokens={allTokens}
        isPending={mcpMut.isPending}
        confirmRevokeId={confirmRevokeId}
        setConfirmRevokeId={setConfirmRevokeId}
        onMutate={(payload) => mcpMut.mutate(payload)}
        onEdit={(token) => {
          setEditError('');
          setEditingToken(token);
        }}
      />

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
