import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { fmtDur, fmtNum, fmtPct } from '../../api/client';
import type { DashboardData } from '../../api/types';
import { Chart, getChartTheme } from '../../components/Chart';
import { AppIcon } from '../../components/Icon';
import { useTheme } from '../../styles/theme';
import { TelemetrySubNav } from './components/TelemetrySubNav';

const STATUS_DOT: Record<string, string> = {
  healthy: 'bg-[var(--success)]',
  watch: 'bg-[var(--warning)]',
  degraded: 'bg-[var(--danger)]',
  low_sample: 'bg-[var(--text-3)]',
};

const STATUS_RANK: Record<string, number> = {
  degraded: 0,
  watch: 1,
  healthy: 2,
  low_sample: 3,
};

function panelHeadline(panelId: string, data: DashboardData): string {
  if (panelId === 'fishing') {
    const top = data.fishing?.by_mode?.[0];
    if (!top) return '—';
    const cph = top.catches_per_hour != null ? `${top.catches_per_hour} 条/h` : '—';
    return `${top.label || top.mode} · ${cph}`;
  }
  if (panelId === 'tree_chopping') {
    const ab = data.tree_chopping?.white_line_ab || [];
    const ai = ab.find((x) => x.detector === 'ai') || ab[0];
    if (!ai) return '—';
    return `${ai.label || ai.detector} · ${fmtPct(ai.effective_success_rate)}`;
  }
  if (panelId === 'subsystems') {
    const assistSess = Number(data.assist?.sessions || 0);
    const navCnt = Array.isArray(data.navigation)
      ? data.navigation.reduce((acc, n) => acc + Number(n.total || 0), 0)
      : 0;
    return `寻路 ${fmtNum(navCnt)} · 常驻 ${fmtNum(assistSess)}`;
  }
  return '查看详情';
}

export function OverviewPage({
  data,
  releaseDiffAllowed,
}: {
  data: DashboardData;
  releaseDiffAllowed: boolean;
}) {
  const navigate = useNavigate();
  const { theme } = useTheme();
  const ct = useMemo(() => getChartTheme(theme), [theme]);
  const ov = data.overview;

  const trendOption = useMemo(
    () => ({
      tooltip: { trigger: 'axis' as const },
      legend: {
        top: 0,
        right: 0,
        itemHeight: 8,
        itemWidth: 12,
        textStyle: { color: ct.textMuted, fontSize: 11 },
      },
      grid: { left: 4, right: 4, top: 32, bottom: 4, containLabel: true },
      xAxis: {
        type: 'category' as const,
        data: data.daily_trend.map((d) => d.date.slice(5)),
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.textMuted, fontSize: 11 },
      },
      yAxis: [
        {
          type: 'value' as const,
          splitLine: { lineStyle: { color: ct.splitLine } },
          axisLabel: { color: ct.textMuted, fontSize: 11 },
        },
        {
          type: 'value' as const,
          min: 0,
          max: 100,
          splitLine: { show: false },
          axisLabel: { formatter: '{value}%', color: ct.textMuted, fontSize: 11 },
        },
      ],
      series: [
        {
          name: '事件量',
          type: 'bar' as const,
          barMaxWidth: 18,
          itemStyle: { color: ct.barNeutral, borderRadius: [4, 4, 0, 0] },
          data: data.daily_trend.map((d) => d.events),
        },
        {
          name: '活跃客户端',
          type: 'line' as const,
          smooth: true,
          symbolSize: 4,
          lineStyle: { width: 1.75, color: ct.lineSecondary },
          itemStyle: { color: ct.lineSecondary },
          data: data.daily_trend.map((d) => d.unique_clients),
        },
        {
          name: '有效成功率',
          type: 'line' as const,
          yAxisIndex: 1,
          smooth: true,
          connectNulls: true,
          symbolSize: 5,
          lineStyle: { width: 2.25, color: ct.accent },
          itemStyle: { color: ct.accent },
          data: data.daily_trend.map((d) =>
            d.effective_success_rate !== null
              ? Number((d.effective_success_rate * 100).toFixed(1))
              : null,
          ),
        },
      ],
    }),
    [ct, data.daily_trend],
  );

  const topVersions = useMemo(
    () => [...data.versions].sort((a, b) => b.events - a.events),
    [data.versions],
  );

  const versionPieOption = useMemo(() => {
    const top4 = topVersions.slice(0, 4);
    const other = topVersions.slice(4).reduce((acc, v) => acc + v.events, 0);
    const items = top4.map((v) => ({ name: `v${v.version}`, value: v.events }));
    if (other > 0) items.push({ name: '其他', value: other });
    return {
      color: ct.palette,
      tooltip: { trigger: 'item' as const, formatter: '{b}: {c} ({d}%)' },
      series: [
        {
          type: 'pie' as const,
          radius: ['60%', '82%'],
          center: ['50%', '50%'],
          label: { show: false },
          itemStyle: { borderColor: ct.pieBorder, borderWidth: 2 },
          data: items,
        },
      ],
    };
  }, [ct, topVersions]);

  const outcomeTotal = ov.task_runs || 0;
  const outcomeSegments = [
    { key: 'completed', label: '完成', count: ov.completed, color: ct.accent },
    { key: 'failed', label: '失败', count: ov.failed, color: ct.textMuted },
    { key: 'exception', label: '异常', count: ov.exception, color: 'var(--danger)' },
    { key: 'stopped', label: '停止', count: ov.stopped, color: ct.barCompareBase },
  ];

  const topFeatures = useMemo(
    () =>
      [...data.features]
        .sort((a, b) => {
          const rank = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
          if (rank !== 0) return rank;
          return b.effective_runs - a.effective_runs;
        })
        .slice(0, 7),
    [data.features],
  );

  const alerts = data.health_alerts;

  return (
    <div className="mp-dashboard">
      <TelemetrySubNav title="遥测总览" releaseDiffAllowed={releaseDiffAllowed} />

      {alerts.length > 0 && (
        <section
          className="mp-card-tight mp-enter flex flex-wrap items-center gap-3"
          aria-label="健康告警"
        >
          <span className="inline-flex items-center gap-1.5 shrink-0 text-[13px] font-medium text-[var(--text)]">
            <AppIcon name="alert" color="var(--warning)" />
            <span>健康告警</span>
            <span className="mp-meta num text-[var(--text-2)]">{alerts.length}</span>
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {alerts.slice(0, 2).map((a, i) => (
              <button
                key={`${a.action}-${i}`}
                type="button"
                onClick={() => navigate(`/features/${encodeURIComponent(a.action)}`)}
                className="inline-flex min-w-0 max-w-[300px] items-center gap-1.5 rounded-[8px] bg-[var(--surface-2)] px-2.5 py-1 text-left text-[12px] cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                title={`${a.label}：${a.message}`}
              >
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    a.severity === 'critical' ? 'bg-[var(--danger)]' : 'bg-[var(--warning)]'
                  }`}
                />
                <span className="shrink-0 font-medium text-[var(--text)]">{a.label}</span>
                <span className="truncate text-[var(--text-2)]">{a.message}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className="shrink-0 text-[12px] font-medium text-[var(--accent-text)] cursor-pointer hover:underline"
            onClick={() => navigate('/features?status=degraded')}
          >
            查看全部 ↗
          </button>
        </section>
      )}

      {/* 去框平铺指标带 */}
      <section className="mp-kpi-strip mp-enter" aria-label="核心指标">
        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">有效成功率</div>
          <div className="mp-kpi-value text-[var(--accent-text)]">
            {fmtPct(ov.effective_success_rate)}
          </div>
          <div className="mp-kpi-sub truncate">
            完成 {fmtNum(ov.completed)} / 有效 {fmtNum(ov.effective_runs)}
          </div>
        </div>

        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">活跃客户端</div>
          <div className="mp-kpi-value">{fmtNum(ov.unique_clients)}</div>
          <div className="mp-kpi-sub truncate">
            {ov.date_range.length === 2
              ? `${ov.date_range[0].slice(5)} ~ ${ov.date_range[1].slice(5)}`
              : '—'}
          </div>
        </div>

        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">遥测事件</div>
          <div className="mp-kpi-value">{fmtNum(ov.total_events)}</div>
          <div className="mp-kpi-sub truncate">
            任务 {fmtNum(ov.task_runs)} · 有效 {fmtNum(ov.effective_runs)}
            {ov.filtered_unreleased_events > 0
              ? ` · 过滤 ${fmtNum(ov.filtered_unreleased_events)}`
              : ''}
          </div>
        </div>

        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">异常率</div>
          <div
            className={`mp-kpi-value ${
              (ov.exception_rate ?? 0) >= 0.05 ? 'text-[var(--danger-text)]' : ''
            }`}
          >
            {fmtPct(ov.exception_rate)}
          </div>
          <div className="mp-kpi-sub truncate">
            异常 {fmtNum(ov.exception)} · 失败 {fmtNum(ov.failed)} · 停止 {fmtNum(ov.stopped)}
          </div>
        </div>
      </section>

      {/* 主趋势图 + 版本分布：无框平铺，留白分隔 */}
      <section className="mp-enter mp-enter-d1 grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12">
        <div className="lg:col-span-8 space-y-4 min-w-0">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="mp-title">每日趋势</h2>
            <span className="mp-meta">事件量 · 活跃客户端 · 有效成功率</span>
          </div>
          {data.daily_trend.length > 0 ? (
            <Chart option={trendOption} height={240} />
          ) : (
            <div className="py-12 text-center text-[13px] text-[var(--text-2)]">暂无趋势数据</div>
          )}
        </div>

        <div className="lg:col-span-4 flex min-w-0 flex-col gap-4">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="mp-title">版本分布</h2>
            <span className="mp-meta num">{topVersions.length} 个版本</span>
          </div>
          {topVersions.length > 0 ? (
            <>
              <Chart option={versionPieOption} height={132} />
              <div className="space-y-2 pt-1">
                {topVersions.slice(0, 4).map((v, idx) => (
                  <div
                    key={v.version}
                    className="flex items-center justify-between gap-2 text-[12.5px]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: ct.palette[idx % ct.palette.length] }}
                      />
                      <span className="mono truncate font-medium text-[var(--text)]">
                        v{v.version}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 num mono text-[12px]">
                      <span className="text-[var(--text-3)]">{fmtNum(v.unique_clients)}</span>
                      <span className="text-[var(--text-2)]">{fmtPct(v.share)}</span>
                      <span className="font-medium text-[var(--accent-text)]">
                        {fmtPct(v.effective_success_rate)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="py-12 text-center text-[13px] text-[var(--text-2)]">暂无版本数据</div>
          )}
        </div>
      </section>

      {/* 核心功能健康 + 运行结果构成 */}
      <section className="mp-section mp-enter mp-enter-d2 grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12">
        <div className="lg:col-span-7 min-w-0 space-y-4">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="mp-title">核心功能健康</h2>
            <button
              type="button"
              className="text-[12.5px] font-medium text-[var(--accent-text)] cursor-pointer hover:underline"
              onClick={() => navigate('/features')}
            >
              全部功能 ↗
            </button>
          </div>
          {topFeatures.length > 0 ? (
            <div className="divide-y divide-[var(--border)]">
              {topFeatures.map((f) => {
                const rate = f.effective_success_rate;
                const pct = rate === null ? 0 : Math.max(0, Math.min(100, rate * 100));
                return (
                  <button
                    key={f.action}
                    type="button"
                    onClick={() => navigate(`/features/${encodeURIComponent(f.action)}`)}
                    className="grid w-full grid-cols-[minmax(0,1fr)_96px_60px_60px] items-center gap-3 py-2.5 text-left text-[13.5px] cursor-pointer transition-colors hover:bg-[var(--surface)]"
                    title={`${f.label}：${fmtPct(rate)}（${fmtNum(f.effective_runs)} 次有效运行）`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          STATUS_DOT[f.status] || STATUS_DOT.low_sample
                        }`}
                      />
                      <span className="truncate font-medium text-[var(--text)]">{f.label}</span>
                    </span>
                    <span className="h-1.5 w-full overflow-hidden rounded-[4px] bg-[var(--track-bg)]">
                      <span
                        className="block h-full rounded-[4px] bg-[var(--blue-400)]"
                        style={{ width: `${pct}%` }}
                      />
                    </span>
                    <span className="num mono text-right text-[13px] font-medium text-[var(--accent-text)]">
                      {fmtPct(rate)}
                    </span>
                    <span className="num mono text-right text-[12px] text-[var(--text-3)]">
                      {fmtDur(f.duration_p50_s)}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="py-10 text-center text-[13px] text-[var(--text-2)]">暂无功能数据</div>
          )}
        </div>

        <div className="lg:col-span-5 flex min-w-0 flex-col gap-5">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="mp-title">运行结果构成</h2>
            <span className="mp-meta num">总计 {fmtNum(ov.task_runs)}</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-[4px] bg-[var(--track-bg)] flex">
            {outcomeTotal > 0 &&
              outcomeSegments.map((seg) => {
                const pct = (seg.count / outcomeTotal) * 100;
                if (pct <= 0) return null;
                return (
                  <div
                    key={seg.key}
                    style={{ width: `${pct}%`, backgroundColor: seg.color }}
                    title={`${seg.label}: ${fmtNum(seg.count)}`}
                  />
                );
              })}
          </div>
          <div className="grid grid-cols-2 gap-x-8 gap-y-3 text-[13px] num">
            {outcomeSegments.map((seg) => (
              <div key={seg.key} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-[var(--text-2)]">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: seg.color }}
                  />
                  {seg.label}
                </span>
                <span className="mono font-medium text-[var(--text)]">{fmtNum(seg.count)}</span>
              </div>
            ))}
          </div>
          <div className="mt-auto mp-card-tight flex items-center justify-between gap-3 text-[12.5px] num">
            <span className="text-[var(--text-2)]">任务运行</span>
            <span className="mono font-medium text-[var(--text)]">{fmtNum(ov.task_runs)}</span>
            <span className="text-[var(--text-2)]">停止率</span>
            <span className="mono font-medium text-[var(--text)]">{fmtPct(ov.stopped_rate)}</span>
          </div>
        </div>
      </section>

      {/* 专题速览：次级内容卡片，纯底色无描边 */}
      {data.panels.length > 0 && (
        <section className="mp-section space-y-4">
          <h2 className="mp-title">专题速览</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {data.panels.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => navigate(`/features?panel=${encodeURIComponent(p.id)}`)}
                className="mp-card flex min-w-0 items-center justify-between gap-3 py-4 text-left cursor-pointer transition-colors hover:bg-[var(--surface-2)]"
              >
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-medium text-[var(--text)]">
                    {p.title}
                  </div>
                  <div className="mt-1 truncate mp-meta num">
                    {panelHeadline(p.id, data)}
                  </div>
                </div>
                <AppIcon name="arrowUpRight" color="var(--text-3)" />
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
