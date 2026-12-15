import { useMemo } from 'react';
import { fmtDur, fmtNum, fmtPct } from '../../../api/client';
import type { DashboardData, FeatureRow } from '../../../api/types';
import { Chart, getChartTheme } from '../../../components/Chart';
import { DataTable } from '../../../components/DataTable';
import { useTheme } from '../../../styles/theme';

export function FeatureDetailContent({
  feature,
  detail,
}: {
  feature: FeatureRow;
  detail?: NonNullable<DashboardData['action_details']>[string];
}) {
  const { theme } = useTheme();
  const ct = useMemo(() => getChartTheme(theme), [theme]);
  const dailySeries = useMemo(() => feature.daily_series || [], [feature]);
  const hasDailyData = useMemo(
    () => dailySeries.some((d) => d.effective_runs > 0 || d.stopped > 0),
    [dailySeries],
  );

  const dailyOption = useMemo(
    () => ({
      tooltip: { trigger: 'axis' as const },
      legend: { top: 0, right: 0, textStyle: { color: ct.textMuted, fontSize: 12 } },
      grid: { left: 8, right: 8, top: 32, bottom: 16, containLabel: true },
      xAxis: {
        type: 'category' as const,
        data: dailySeries.map((d) => d.date.slice(5)),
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
          name: '有效运行',
          type: 'bar' as const,
          barMaxWidth: 16,
          itemStyle: { color: ct.barNeutral, borderRadius: [4, 4, 0, 0] },
          data: dailySeries.map((d) => d.effective_runs),
        },
        {
          name: '成功率',
          type: 'line' as const,
          yAxisIndex: 1,
          smooth: true,
          connectNulls: true,
          symbolSize: 5,
          lineStyle: { width: 2, color: ct.accent },
          itemStyle: { color: ct.accent },
          data: dailySeries.map((d) =>
            d.rate !== null ? Number((d.rate * 100).toFixed(1)) : null,
          ),
        },
      ],
    }),
    [ct, dailySeries],
  );

  const byVersion = feature.by_version || [];

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between gap-4 mp-meta">
        <span className="truncate">{feature.action}</span>
        <span className="shrink-0">{feature.category}</span>
      </div>

      <div className="mp-kpi-strip">
        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">有效成功率</div>
          <div className="mp-kpi-value text-[var(--accent-text)]">
            {fmtPct(feature.effective_success_rate)}
          </div>
        </div>
        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">有效运行</div>
          <div className="mp-kpi-value">
            {fmtNum(feature.effective_runs)}
          </div>
        </div>
        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">异常率</div>
          <div className="mp-kpi-value">
            {fmtPct(feature.exception_rate)}
          </div>
        </div>
        <div className="mp-kpi-cell">
          <div className="mp-kpi-label">耗时 p50</div>
          <div className="mp-kpi-value">
            {fmtDur(feature.duration_p50_s)}
          </div>
        </div>
      </div>

      {hasDailyData && (
        <section className="space-y-4">
          <h2 className="mp-title">每日趋势</h2>
          <Chart height={240} option={dailyOption} />
        </section>
      )}

      {byVersion.length > 0 && (
        <section className="mp-section space-y-4">
          <h2 className="mp-title">分版本表现</h2>
          <DataTable
            caption="分版本表现"
            rows={byVersion}
            rowKey={(v) => v.version}
            columns={[
              {
                key: 'version',
                label: '版本',
                render: (v) => <span className="mono font-medium">v{v.version}</span>,
              },
              {
                key: 'effective',
                label: '有效样本',
                align: 'right',
                render: (v) => <span className="num">{fmtNum(v.effective_runs)}</span>,
              },
              {
                key: 'rate',
                label: '成功率',
                align: 'right',
                render: (v) => (
                  <span className="num font-medium text-[var(--accent-text)]">{fmtPct(v.rate)}</span>
                ),
              },
              {
                key: 'exception',
                label: '异常',
                align: 'right',
                render: (v) => <span className="num">{fmtNum(v.exception)}</span>,
              },
              {
                key: 'stopped',
                label: '停止',
                align: 'right',
                render: (v) => (
                  <span className="num text-[var(--ink-muted)]">{fmtNum(v.stopped)}</span>
                ),
              },
            ]}
          />
        </section>
      )}

      {detail?.numeric && detail.numeric.length > 0 && (
        <section className="mp-section space-y-4">
          <h2 className="mp-title">数值指标</h2>
          <DataTable
            caption="数值指标"
            rows={detail.numeric}
            rowKey={(n) => n.key}
            columns={[
              { key: 'label', label: '指标', render: (n) => n.label },
              {
                key: 'p50',
                label: 'p50',
                align: 'right',
                render: (n) => <span className="num">{n.p50 ?? '—'}</span>,
              },
              {
                key: 'avg',
                label: '均值',
                align: 'right',
                render: (n) => <span className="num">{n.avg}</span>,
              },
              {
                key: 'sum',
                label: '总计',
                align: 'right',
                render: (n) => <span className="num">{fmtNum(n.sum)}</span>,
              },
              {
                key: 'samples',
                label: '样本',
                align: 'right',
                render: (n) => (
                  <span className="num text-[var(--ink-muted)]">{fmtNum(n.samples)}</span>
                ),
              },
            ]}
          />
        </section>
      )}

      {detail?.categorical && detail.categorical.length > 0 && (
        <section className="mp-section space-y-6">
          <h2 className="mp-title">维度拆解</h2>
          {detail.categorical.map((c) => (
            <div key={c.key} className="space-y-2">
              <div className="text-[13px] font-medium text-[var(--text-2)]">{c.label}</div>
              <DataTable
                caption={c.label}
                rows={c.values}
                rowKey={(v) => v.value}
                columns={[
                  { key: 'label', label: '值', render: (v) => v.label },
                  {
                    key: 'total',
                    label: '次数',
                    align: 'right',
                    render: (v) => <span className="num">{fmtNum(v.total)}</span>,
                  },
                  {
                    key: 'rate',
                    label: '成功率',
                    align: 'right',
                    render: (v) => (
                      <span className="num text-[var(--accent-text)]">{fmtPct(v.success_rate)}</span>
                    ),
                  },
                ]}
              />
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
