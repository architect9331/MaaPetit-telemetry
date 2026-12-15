import { useMemo } from 'react';
import { fmtNum } from '../../api/client';
import type { DashboardData } from '../../api/types';
import { Chart, type ChartTheme, getChartTheme } from '../../components/Chart';
import { useTheme } from '../../styles/theme';
import { MetricBarList } from './components/MetricBarList';
import { TelemetrySubNav } from './components/TelemetrySubNav';

function topEntries(
  rec: Record<string, number> | undefined,
  limit = 8,
): Array<{ label: string; value: number; display: string }> {
  const entries = Object.entries(rec || {})
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((acc, [, v]) => acc + v, 0);
  return entries.slice(0, limit).map(([k, v]) => {
    const pct = total > 0 ? Math.round((v / total) * 100) : 0;
    return { label: k, value: v, display: `${fmtNum(v)} · ${pct}%` };
  });
}

function makeDonutOption(entries: Array<{ label: string; value: number }>, ct: ChartTheme) {
  return {
    color: ct.palette,
    tooltip: { trigger: 'item' as const, formatter: '{b}: {c} ({d}%)' },
    legend: { bottom: 0, textStyle: { color: ct.textMuted, fontSize: 12 } },
    series: [
      {
        type: 'pie' as const,
        radius: ['52%', '76%'],
        center: ['50%', '43%'],
        label: { show: false },
        itemStyle: { borderColor: ct.pieBorder, borderWidth: 2 },
        data: entries.map((e) => ({ name: e.label, value: e.value })),
      },
    ],
  };
}

export function EnvPage({
  data,
  releaseDiffAllowed,
}: {
  data: DashboardData;
  releaseDiffAllowed: boolean;
}) {
  const { theme } = useTheme();
  const ct = useMemo(() => getChartTheme(theme), [theme]);
  const env = data.env;

  const aspectItems = useMemo(() => topEntries(env.aspect, 6), [env.aspect]);
  const ortItems = useMemo(() => topEntries(env.ort_provider, 6), [env.ort_provider]);
  const osMajorItems = useMemo(() => topEntries(env.os_major, 8), [env.os_major]);

  const aspectOption = useMemo(() => makeDonutOption(aspectItems, ct), [aspectItems, ct]);
  const ortOption = useMemo(() => makeDonutOption(ortItems, ct), [ortItems, ct]);
  const osOption = useMemo(
    () => ({
      tooltip: { trigger: 'axis' as const },
      grid: { left: 8, right: 20, top: 12, bottom: 16, containLabel: true },
      xAxis: {
        type: 'value' as const,
        splitLine: { lineStyle: { color: ct.splitLine } },
        axisLabel: { color: ct.textMuted, fontSize: 11 },
      },
      yAxis: {
        type: 'category' as const,
        inverse: true,
        data: osMajorItems.map((e) => e.label),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: ct.text, fontSize: 12 },
      },
      series: [
        {
          type: 'bar' as const,
          barMaxWidth: 18,
          itemStyle: { color: ct.accent, borderRadius: [0, 4, 4, 0] },
          data: osMajorItems.map((e) => e.value),
        },
      ],
    }),
    [ct, osMajorItems],
  );

  const breakdownSections = useMemo(
    () =>
      [
        { title: '分辨率', items: topEntries(env.resolutions, 8) },
        { title: '画面预设', items: topEntries(env.gfx_preset, 6) },
        { title: 'HDR 状态', items: topEntries(env.hdr, 4) },
        { title: 'CPU 核心', items: topEntries(env.cpu_cores, 8) },
        { title: 'DPI 缩放', items: topEntries(env.dpi_scale, 6) },
        { title: '显示器数量', items: topEntries(env.monitors, 6) },
      ].filter((s) => s.items.length > 0),
    [env],
  );

  return (
    <div className="mp-dashboard">
      <TelemetrySubNav title="环境画像" releaseDiffAllowed={releaseDiffAllowed} />

      {env.samples === 0 ? (
        <div className="py-12 text-center text-[14px] text-[var(--text-2)]">
          当前筛选条件下暂无环境样本
        </div>
      ) : (
        <div className="mp-dashboard">
          <section className="mp-kpi-strip mp-enter">
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">环境样本</div>
              <div className="mp-kpi-value">{fmtNum(env.samples)}</div>
            </div>
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">截图 p50</div>
              <div className="mp-kpi-value text-[var(--accent-text)]">
                {env.capture_ms_p50_median !== null ? `${env.capture_ms_p50_median} ms` : '—'}
              </div>
            </div>
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">截图 p95</div>
              <div className="mp-kpi-value">
                {env.capture_ms_p95_median !== null ? `${env.capture_ms_p95_median} ms` : '—'}
              </div>
            </div>
            <div className="mp-kpi-cell">
              <div className="mp-kpi-label">OCR p50</div>
              <div className="mp-kpi-value">
                {env.ocr_ms_p50_median !== null ? `${env.ocr_ms_p50_median} ms` : '—'}
              </div>
            </div>
          </section>

          <section className="mp-enter mp-enter-d1 grid grid-cols-1 lg:grid-cols-3 gap-10 lg:gap-12">
            <div className="space-y-4">
              <h2 className="mp-title">画面宽高比</h2>
              {aspectItems.length > 0 ? (
                <Chart option={aspectOption} height={240} />
              ) : (
                <div className="py-12 text-center text-[14px] text-[var(--text-2)]">暂无数据</div>
              )}
            </div>

            <div className="space-y-4">
              <h2 className="mp-title">ONNX 推理后端</h2>
              {ortItems.length > 0 ? (
                <Chart option={ortOption} height={240} />
              ) : (
                <div className="py-12 text-center text-[14px] text-[var(--text-2)]">暂无数据</div>
              )}
            </div>

            <div className="space-y-4">
              <h2 className="mp-title">操作系统</h2>
              {osMajorItems.length > 0 ? (
                <Chart option={osOption} height={240} />
              ) : (
                <div className="py-12 text-center text-[14px] text-[var(--text-2)]">暂无数据</div>
              )}
            </div>
          </section>

          {breakdownSections.length > 0 && (
            <section className="mp-section mp-enter mp-enter-d2 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-10 lg:gap-12">
              {breakdownSections.map((sec) => (
                <MetricBarList key={sec.title} title={sec.title} items={sec.items} />
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
