import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'dark' | 'light';

const STORAGE_KEY = 'maapetit-theme';
const THEME_EVENT = 'mp-theme-change';

/** 读取当前生效的主题（默认深色优先） */
export function getTheme(): ThemeMode {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function applyThemeToDom(next: ThemeMode): void {
  document.documentElement.dataset.theme = next;
  document.documentElement.dataset.scene = 'app';
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 隐私模式或禁用存储时忽略持久化失败
  }
  window.dispatchEvent(new CustomEvent<ThemeMode>(THEME_EVENT, { detail: next }));
}

/**
 * 切换深/浅主题：在支持 View Transitions API 且未开启减少动态效果时使用克制淡入淡出过渡。
 */
export function setTheme(next: ThemeMode): void {
  if (typeof document === 'undefined') return;
  if (getTheme() === next) return;

  const prefersReduced =
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { finished: Promise<void> };
  };

  if (!prefersReduced && typeof doc.startViewTransition === 'function') {
    doc.startViewTransition(() => {
      applyThemeToDom(next);
    });
    return;
  }

  applyThemeToDom(next);
}

/** 订阅当前主题并提供切换方法，供顶栏开关与 ECharts 主题联动使用 */
export function useTheme(): {
  theme: ThemeMode;
  toggleTheme: () => void;
  setTheme: (next: ThemeMode) => void;
} {
  const [theme, setThemeState] = useState<ThemeMode>(getTheme);

  useEffect(() => {
    const sync = () => setThemeState(getTheme());
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<ThemeMode>).detail;
      setThemeState(detail === 'light' ? 'light' : 'dark');
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        const next: ThemeMode = e.newValue === 'light' ? 'light' : 'dark';
        document.documentElement.dataset.theme = next;
        setThemeState(next);
      }
    };

    window.addEventListener(THEME_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    return () => {
      window.removeEventListener(THEME_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
      mo.disconnect();
    };
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(getTheme() === 'dark' ? 'light' : 'dark');
  }, []);

  return { theme, toggleTheme, setTheme };
}
