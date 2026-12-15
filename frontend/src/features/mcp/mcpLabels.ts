import type { McpTokenInfo } from '../../api/types';

export const SCOPE_META: Record<string, { label: string; isWrite: boolean; minRank: number }> = {
  'telemetry:read': { label: '遥测查询', isWrite: false, minRank: 1 },
  'diagnostics:read': { label: '诊断与反馈', isWrite: false, minRank: 2 },
  'dataset:read': { label: '数据集只读', isWrite: false, minRank: 3 },
  'curation:write': { label: 'AI 清洗入库', isWrite: true, minRank: 3 },
  'labeling:write': { label: 'AI 预标注与锁图', isWrite: true, minRank: 3 },
  // Legacy aliases
  read: { label: '只读访问', isWrite: false, minRank: 1 },
  annotate: { label: 'AI 清洗与打标', isWrite: true, minRank: 3 },
};

export function formatScopeLabel(scopeId: string): string {
  return SCOPE_META[scopeId]?.label || scopeId;
}

export function isWriteScope(scopeId: string): boolean {
  return Boolean(SCOPE_META[scopeId]?.isWrite);
}

export function hasWriteScope(scopes: string[] | undefined): boolean {
  return Boolean((scopes || []).some((s) => isWriteScope(s)));
}

export function getTokenStatusMeta(t: Pick<McpTokenInfo, 'status' | 'expires_at'>): {
  label: string;
  bg: string;
  text: string;
  dot: string;
} {
  if (t.status === 'revoked') {
    return { label: '已吊销', bg: 'var(--surface-2)', text: 'var(--text-3)', dot: 'var(--text-3)' };
  }
  if (t.status === 'expired') {
    return { label: '已过期', bg: 'var(--danger-soft)', text: 'var(--danger-text)', dot: 'var(--danger)' };
  }
  if (t.status === 'disabled') {
    return { label: '已暂停', bg: 'var(--warn-soft)', text: 'var(--warn)', dot: 'var(--warning)' };
  }
  if (t.expires_at > 0 && t.expires_at * 1000 - Date.now() <= 3 * 86400 * 1000) {
    return { label: '即将过期', bg: 'var(--warn-soft)', text: 'var(--warn)', dot: 'var(--warning)' };
  }
  return { label: '生效中', bg: 'var(--ok-soft)', text: 'var(--ok)', dot: 'var(--success)' };
}

export function getRequestStatusMeta(status: string): { label: string; bg: string; text: string } {
  if (status === 'approved') return { label: '已批准', bg: 'var(--ok-soft)', text: 'var(--ok)' };
  if (status === 'rejected') return { label: '已拒绝', bg: 'var(--danger-soft)', text: 'var(--danger-text)' };
  return { label: '待审批', bg: 'var(--warn-soft)', text: 'var(--warn)' };
}

export function rankLabel(rank: number): string {
  if (rank >= 4) return 'Owner';
  if (rank === 3) return 'L3 · 视觉维护者';
  if (rank === 2) return 'L2 · 核心协作者';
  return 'L1 · 贡献者';
}
