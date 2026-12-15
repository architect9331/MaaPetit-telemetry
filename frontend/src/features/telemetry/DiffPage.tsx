import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDur, fmtNum, fmtPct, fmtPp } from '../../api/client';
import { Chart, getChartTheme } from '../../components/Chart';
import { DataTable } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { useTheme } from '../../styles/theme';
import { TelemetrySubNav } from './components/TelemetrySubNav';

function deltaColor(delta: number | null | undefined, invert = false): string {
  if (delta === null || delta === undefined) return 'text-[var(--text)]';
  const score = invert ? -delta : delta;
  if (score >= 0.01) return 'text-[var(--ok)]';
  if (score <= -0.05) return 'text-[var(--danger-text)]';
  return 'text-[var(--text)]';
}

export function DiffPage({
  days,
  includeUnreleased,
  releaseDiffAllowed,
}: {
  days: number;
  includeUnreleased: boolean;
  releaseDiffAllowed: boolean;
}) {
  const { theme } = useTheme();
  const ct = useMemo(() => getChartTheme(theme), [theme]);
  const [base, setBase] = useState('');
  const [target, setTarget] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['diff', days, base, target, includeUnreleased],
    queryFn: () => api.diff(days, base, target, includeUnreleased),
  });

  const versions = data?.versions || [];

  const barOption = useMemo(() => {
    const rows = (data?.features || [])
      .filter((f) => f.base_rate !== null && f.target_rate !== null)
      .slice(0, 10);
    if (rows.length === 0) return null;
    return {
      tooltip: { trigger: 'axis' as const },
      legend: { top: 0, right: 0, textStyle: { color: ct.textMuted, fontSize: 12 } },
      grid: { left: 8, right: 8, top: 36, bottom: 24, containLabel: true },
      xAxis: {
        type: 'category' as const,
        data: rows.map((r) => r.label),
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.textMuted, fontSize: 11, interval: 0, rotate: rows.length > 6 ? 20 : 0 },
      },
      yAxis: {
        type: 'value' as const,
        min: 0,
        max: 100,
        splitLine: { lineStyle: { color: ct.splitLine } },
        axisLabel: { formatter: '{value}%', color: ct.textMuted, fontSize: 11 },
      },
      series: [
        {
          name: `v${data?.base_version || ''}`,
          type: 'bar' as const,
          barMaxWidth: 18,
          itemStyle: { color: ct.barCompareBase, borderRadius: [4, 4, 0, 0] },
          data: rows.map((r) =>
            r.base_rate !== null ? Number((r.base_rate * 100).toFixed(1)) : null,
          ),
        },
        {
          name: `v${data?.target_version || ''}`,
          type: 'bar' as const,
          barMaxWidth: 18,
          itemStyle: { color: ct.accent, borderRadius: [4, 4, 0, 0] },
          data: rows.map((r) =>
            r.target_rate !== null ? Number((r.target_rate * 100).toFixed(1)) : null,
          ),
        },
      ],
    };
  }, [ct, data]);

  const ov = data?.overview;
  const fishingDiffs = data?.fishing || [];

  return (
    <div className="mp-dashboard">
      <TelemetrySubNav
        title="版本对比"
        releaseDiffAllowed={releaseDiffAllowed}
        rightSlot={
          versions.length > 0 ? (
            <>
              <Select
                value={base || data?.base_version || ''}
                onChange={setBase}
                ariaLabel="基准版本"
                options={versions.map((v) => ({ value: v, label: `v${v}` }))}
              />
              <span className="text-[var(--ink-muted)]">→</span>
              <Select
                value={target || data?.target_version || ''}
                onChange={setTarget}
                ariaLabel="目标版本"
                options={versions.map((v) => ({ value: v, label: `v${v}` }))}
              />
            </>
          ) : undefined
        }
      />

      {isLoading ? (
        <div className="py-12 text-[14px] text-[var(--ink-muted)]">正在加载对比数据</div>
      ) : !data?.available || !ov ? (
        <div className="py-12 text-[14px] text-[var(--ink-muted)]">
          需要至少两个有足够样本的版本
        </div>
      ) : (
        <div className="mp-dashboard">
          <section className="mp-kpi-strip mp-enter">
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">基准成功率</div>
              <div className="mp-kpi-value">
                {fmtPct(ov.base_rate)}
              </div>
              <div className="mp-kpi-sub">
                v{data.base_version} · {fmtNum(ov.base_clients)} 客户端
              </div>
            </div>

            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">目标成功率</div>
              <div className="mp-kpi-value text-[var(--accent-text)]">
                {fmtPct(ov.target_rate)}
              </div>
              <div className="mp-kpi-sub">
                v{data.target_version} · {fmtNum(ov.target_clients)} 客户端
              </div>
            </div>

            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">成功率变化</div>
              <div className={`mp-kpi-value ${deltaColor(ov.rate_delta)}`}>
                {fmtPp(ov.rate_delta)}
              </div>
              <div className="mp-kpi-sub">
                事件 {fmtNum(ov.base_events)} → {fmtNum(ov.target_events)}
              </div>
            </div>

            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">异常率变化</div>
              <div className={`mp-kpi-value ${deltaColor(ov.exc_rate_delta, true)}`}>
                {fmtPp(ov.exc_rate_delta)}
              </div>
              <div className="mp-kpi-sub">
                {fmtPct(ov.base_exc_rate)} → {fmtPct(ov.target_exc_rate)}
              </div>
            </div>
          </section>

          {barOption && (
            <section className="mp-enter mp-enter-d1 space-y-4">
              <h2 className="mp-title">功能成功率对比</h2>
              <Chart option={barOption} height={280} />
            </section>
          )}

          <section className="mp-section space-y-4">
            <h2 className="mp-title">功能明细对比</h2>
            <DataTable
              caption="功能对比"
              rows={data.features || []}
              rowKey={(f) => f.action}
              columns={[
                {
                  key: 'label',
                  label: '功能',
                  render: (f) => <span className="font-medium text-[var(--text)]">{f.label}</span>,
                },
                {
                  key: 'base_runs',
                  label: '基准样本',
                  align: 'right',
                  render: (f) => (
                    <span className="num text-[var(--ink-muted)]">{fmtNum(f.base_runs)}</span>
                  ),
                },
                {
                  key: 'target_runs',
                  label: '目标样本',
                  align: 'right',
                  render: (f) => (
                    <span className="num text-[var(--ink-muted)]">{fmtNum(f.target_runs)}</span>
                  ),
                },
                {
                  key: 'base',
                  label: '基准成功率',
                  align: 'right',
                  render: (f) => <span className="num">{fmtPct(f.base_rate)}</span>,
                },
                {
                  key: 'target',
                  label: '目标成功率',
                  align: 'right',
                  render: (f) => (
                    <span className="num font-medium text-[var(--accent-text)]">
                      {fmtPct(f.target_rate)}
                    </span>
                  ),
                },
                {
                  key: 'delta',
                  label: '成功率差值',
                  align: 'right',
                  render: (f) => (
                    <span className={`num font-medium ${deltaColor(f.rate_delta)}`}>
                      {fmtPp(f.rate_delta)}
                    </span>
                  ),
                },
                {
                  key: 'dur',
                  label: '耗时 p50',
                  align: 'right',
                  render: (f) => (
                    <span className="num text-[var(--ink-muted)]">
                      {fmtDur(f.base_dur_p50)} → {fmtDur(f.target_dur_p50)}
                    </span>
                  ),
                },
              ]}
            />
          </section>

          {fishingDiffs.length > 0 && (
            <section className="mp-section space-y-4">
              <h2 className="mp-title">钓鱼效率对比</h2>
              <DataTable
                caption="钓鱼效率对比"
                rows={fishingDiffs}
                rowKey={(r) => r.mode}
                columns={[
                  {
                    key: 'label',
                    label: '模式',
                    render: (r) => <span className="font-medium text-[var(--text)]">{r.label}</span>,
                  },
                  {
                    key: 'sessions',
                    label: '有效场次',
                    align: 'right',
                    render: (r) => (
                      <span className="num text-[var(--ink-muted)]">
                        {fmtNum(r.base_sessions)} → {fmtNum(r.target_sessions)}
                      </span>
                    ),
                  },
                  {
                    key: 'cph',
                    label: '每小时钓获',
                    align: 'right',
                    render: (r) => (
                      <span className="num">
                        {r.base_cph ?? '—'} →{' '}
                        <span className="font-medium text-[var(--accent-text)]">
                          {r.target_cph ?? '—'}
                        </span>
                      </span>
                    ),
                  },
                  {
                    key: 'cph_delta',
                    label: '钓获差值',
                    align: 'right',
                    render: (r) => (
                      <span className={`num font-medium ${deltaColor(r.cph_delta)}`}>
                        {r.cph_delta !== null
                          ? `${r.cph_delta >= 0 ? '+' : ''}${r.cph_delta.toFixed(1)} 条/h`
                          : '—'}
                      </span>
                    ),
                  },
                  {
                    key: 'cast_delta',
                    label: '上鱼率变化',
                    align: 'right',
                    render: (r) => (
                      <span className={`num ${deltaColor(r.cast_rate_delta)}`}>
                        {fmtPct(r.base_cast_rate)} → {fmtPct(r.target_cast_rate)} (
                        {fmtPp(r.cast_rate_delta)})
                      </span>
                    ),
                  },
                ]}
              />
            </section>
          )}
        </div>
      )}
    </div>
  );
}
