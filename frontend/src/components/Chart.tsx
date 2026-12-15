import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import { type ThemeMode, useTheme } from '../styles/theme';

export interface ChartTheme {
  accent: string;
  accentSoft: string;
  lineSecondary: string;
  barNeutral: string;
  barCompareBase: string;
  text: string;
  textMuted: string;
  axisLine: string;
  splitLine: string;
  pieBorder: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  palette: string[];
}

export function getChartTheme(theme: ThemeMode): ChartTheme {
  if (theme === 'light') {
    return {
      accent: '#304CF0',
      accentSoft: '#3B82F6',
      lineSecondary: '#111214',
      barNeutral: '#E4E4E7',
      barCompareBase: '#C9CACE',
      text: '#111214',
      textMuted: '#5D5E63',
      axisLine: '#E4E4E7',
      splitLine: '#F0F0F2',
      pieBorder: '#FFFFFF',
      tooltipBg: '#FFFFFF',
      tooltipBorder: '#E4E4E7',
      tooltipText: '#111214',
      palette: ['#304CF0', '#3B82F6', '#111214', '#5D5E63', '#8D9195', '#C9CACE'],
    };
  }

  return {
    accent: '#3B82F6',
    accentSoft: '#A6C9F5',
    lineSecondary: '#E4E6EB',
    barNeutral: '#23252C',
    barCompareBase: '#3B3C3E',
    text: '#F0F0F0',
    textMuted: '#9F9F9F',
    axisLine: '#2C2C2C',
    splitLine: '#1B1C20',
    pieBorder: '#050608',
    tooltipBg: '#18191D',
    tooltipBorder: '#3B3C3E',
    tooltipText: '#F0F0F0',
    palette: ['#3B82F6', '#A6C9F5', '#D4D6DC', '#9F9F9F', '#6C717D', '#3B3C3E'],
  };
}

export function Chart({
  option,
  height = 280,
}: {
  option: echarts.EChartsOption;
  height?: number;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const instRef = useRef<echarts.ECharts | null>(null);
  const { theme } = useTheme();

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    instRef.current = chart;

    const ro = new ResizeObserver(() => {
      chart.resize();
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.dispose();
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!instRef.current) return;
    const ct = getChartTheme(theme);
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const mergedTooltip =
      option.tooltip && !Array.isArray(option.tooltip)
        ? {
            backgroundColor: ct.tooltipBg,
            borderColor: ct.tooltipBorder,
            borderWidth: 1,
            padding: [8, 12],
            textStyle: {
              color: ct.tooltipText,
              fontSize: 12,
              fontFamily: '"JetBrains Mono", "Geist Mono Variable", ui-monospace, monospace',
            },
            extraCssText: 'box-shadow: none; border-radius: 8px;',
            ...option.tooltip,
          }
        : option.tooltip;

    instRef.current.setOption(
      {
        backgroundColor: 'transparent',
        animation: !reduced,
        animationDuration: 300,
        animationEasing: 'cubicOut',
        textStyle: {
          fontFamily: '"MiSans", "Geist Variable", "Geist", system-ui, sans-serif',
          color: ct.textMuted,
          fontSize: 12,
        },
        color: ct.palette,
        ...option,
        tooltip: mergedTooltip,
      },
      { notMerge: true },
    );
  }, [option, theme]);

  return <div ref={elRef} style={{ width: '100%', height }} />;
}
