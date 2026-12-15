type McpStats = {
  active_tokens: number;
  disabled_tokens: number;
  calls_24h: number;
  failed_calls_24h: number;
  pending_requests: number;
};

type McpPolicy = {
  global_write_enabled: boolean;
};

type Props = {
  memberCount: number;
  mcpStats?: McpStats;
  mcpPolicy?: McpPolicy;
  isPending: boolean;
  policyMaxTokens: number;
  setPolicyMaxTokens: (n: number) => void;
  policyMaxTtl: number;
  setPolicyMaxTtl: (n: number) => void;
  onMutate: (payload: Record<string, any>) => void;
};

export function PolicyOverview({
  memberCount,
  mcpStats,
  mcpPolicy,
  isPending,
  policyMaxTokens,
  setPolicyMaxTokens,
  policyMaxTtl,
  setPolicyMaxTtl,
  onMutate,
}: Props) {
  if (!mcpStats || !mcpPolicy) return null;
  return (
    <div className="space-y-6">
      <div className="mp-kpi-strip mp-enter">
        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">授权成员 / Owner</div>
          <div className="mp-kpi-value">{memberCount}</div>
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
          <div className={`mp-kpi-value ${mcpStats.pending_requests > 0 ? 'text-[var(--warn)]' : ''}`}>
            {mcpStats.pending_requests}
          </div>
        </div>
      </div>

      <div className="mp-card-tight flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-[13.5px] font-medium text-[var(--text)]">全局 MCP 策略</span>
          <button
            type="button"
            disabled={isPending}
            onClick={() =>
              onMutate({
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
            disabled={isPending}
            onClick={() =>
              onMutate({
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
  );
}
