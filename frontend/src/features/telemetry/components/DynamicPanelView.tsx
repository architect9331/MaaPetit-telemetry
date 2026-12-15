import { fmtNum } from '../../../api/client';
import type { DynamicPanel } from '../../../api/types';
import { Chart, type ChartTheme, getChartTheme } from '../../../components/Chart';
import { DataTable } from '../../../components/DataTable';
import { useTheme } from '../../../styles/theme';
import { MetricBarList } from './MetricBarList';

function renderWidget(w: Record<string, any>, idx: number, ct: ChartTheme) {
  if (w.type === 'kpi_row' && Array.isArray(w.items)) {
    return (
      <div key={`kpi-${idx}`} className="lg:col-span-2 mp-kpi-strip">
        {w.items.map((it: any, k: number) => (
          <div key={k} className="mp-kpi-cell">
            <div className="mp-kpi-label">{it.label}</div>
            <div className="mp-kpi-value">{it.value}</div>
            {it.hint && <div className="mp-kpi-sub">{it.hint}</div>}
          </div>
        ))}
      </div>
    );
  }

  if (w.type === 'comparison_cards' && Array.isArray(w.cards)) {
    const colClass = w.columns === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2';
    return (
      <div key={`cmp-${idx}`} className="lg:col-span-2 space-y-5">
        {w.title && <h2 className="mp-title">{w.title}</h2>}
        <div className={`grid grid-cols-1 ${colClass} gap-6`}>
          {w.cards.map((c: any, k: number) => (
            <div key={k} className="mp-card space-y-5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[15px] font-medium text-[var(--text)] truncate">
                    {c.title}
                  </span>
                  {c.badge && (
                    <span
                      className={`mp-tag mono shrink-0 num ${
                        c.badge_tone === 'accent' ? 'mp-tag-accent' : ''
                      }`}
                    >
                      {c.badge}
                    </span>
                  )}
                </div>
                {c.meta && (
                  <span className="mp-meta num shrink-0">{c.meta}</span>
                )}
              </div>

              <div className="grid grid-cols-3 gap-4">
                {(c.metrics || []).map((m: any, j: number) => (
                  <div key={j} className="space-y-1">
                    <div className="text-[12px] text-[var(--text-2)]">{m.label}</div>
                    <div
                      className={`text-[20px] font-medium tracking-tight num ${
                        m.highlight ? 'text-[var(--accent-text)]' : 'text-[var(--text)]'
                      }`}
                    >
                      {m.value}
                    </div>
                  </div>
                ))}
              </div>

              {Array.isArray(c.footnotes) && c.footnotes.length > 0 && (
                <div className="flex flex-wrap gap-x-3 gap-y-1 mp-meta num">
                  {c.footnotes.map((fn: string, fidx: number) => (
                    <span key={fidx}>
                      {fidx > 0 ? '· ' : ''}
                      {fn}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (w.type === 'chart' && Array.isArray(w.x)) {
    const isFull = w.span === 2;
    const isDonut = w.chart_type === 'donut';
    const series = Array.isArray(w.series) ? w.series : [];

    const option = isDonut
      ? {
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
              data: w.x.map((name: string, i: number) => ({
                name,
                value: series[0]?.data?.[i] ?? 0,
              })),
            },
          ],
        }
      : {
          color: ct.palette,
          tooltip: { trigger: 'axis' as const },
          legend: { top: 0, right: 0, textStyle: { color: ct.textMuted, fontSize: 12 } },
          grid: { left: 12, right: 12, top: 36, bottom: 20, containLabel: true },
          xAxis: {
            type: 'category' as const,
            data: w.x,
            axisLine: { lineStyle: { color: ct.axisLine } },
            axisTick: { show: false },
            axisLabel: { color: ct.textMuted, fontSize: 11 },
          },
          yAxis: {
            type: 'value' as const,
            name: w.y_label || '',
            nameTextStyle: { color: ct.textMuted, fontSize: 11 },
            splitLine: { lineStyle: { color: ct.splitLine } },
            axisLabel: { color: ct.textMuted, fontSize: 11 },
          },
          series: series.map((s: any) =>
            w.chart_type === 'grouped_bar'
              ? {
                  name: s.name,
                  type: 'bar' as const,
                  barMaxWidth: 24,
                  itemStyle: { borderRadius: [4, 4, 0, 0] },
                  data: s.data,
                }
              : {
                  name: s.name,
                  type: 'line' as const,
                  smooth: true,
                  connectNulls: true,
                  symbolSize: 5,
                  lineStyle: { width: 2 },
                  data: s.data,
                },
          ),
        };

    return (
      <div key={`chart-${idx}`} className={isFull ? 'lg:col-span-2 space-y-4' : 'space-y-4'}>
        {w.title && <h2 className="mp-title">{w.title}</h2>}
        <Chart height={260} option={option} />
      </div>
    );
  }

  if (w.type === 'bar_list' && Array.isArray(w.items)) {
    const isFull = w.span === 2;
    return (
      <div key={`bar-${idx}`} className={isFull ? 'lg:col-span-2' : ''}>
        <MetricBarList
          title={w.title}
          items={w.items.map((it: any) => ({
            label: String(it.label ?? ''),
            value: Number(it.value ?? 0),
          }))}
          maxValue={w.max_value}
          valueSuffix={w.value_suffix || ''}
        />
      </div>
    );
  }

  if (w.type === 'table' && Array.isArray(w.columns)) {
    const isFull = w.span === 2;
    return (
      <div key={`tbl-${idx}`} className={isFull ? 'lg:col-span-2 space-y-4' : 'space-y-4'}>
        {w.title && <h2 className="mp-title">{w.title}</h2>}
        <DataTable
          caption={w.title || '数据明细'}
          rows={w.rows || []}
          rowKey={(_, i) => i}
          columns={w.columns.map((c: any, cIdx: number) => ({
            key: c.key,
            label: c.label,
            align: c.align,
            render: (r: any) => {
              const raw = r[c.key];
              const text = typeof raw === 'number' ? fmtNum(raw) : String(raw ?? '—');
              return (
                <span className={`${cIdx === 0 ? 'font-medium text-[var(--text)]' : 'num'}`}>
                  {text}
                </span>
              );
            },
          }))}
        />
      </div>
    );
  }

  return null;
}

export function DynamicPanelView({ panel }: { panel: DynamicPanel }) {
  const { theme } = useTheme();
  const ct = getChartTheme(theme);
  const widgets = panel.widgets || [];

  if (widgets.length === 0) {
    return (
      <div className="py-12 text-center text-[14px] text-[var(--text-2)]">
        当前筛选条件下暂无专题数据
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-10">
      {widgets.map((w, idx) => renderWidget(w, idx, ct))}
    </div>
  );
}
