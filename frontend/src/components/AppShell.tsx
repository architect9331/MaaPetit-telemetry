import { useEffect, useMemo, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import type { MeResponse } from '../api/types';
import { CascadeMenu, type MenuLeafItem } from './CascadeMenu';
import { AppIcon } from './Icon';
import { Select } from './Select';
import { ProfileModal } from '../features/auth/ProfileModal';
import { useTheme } from '../styles/theme';

const DAY_OPTIONS = [1, 3, 7, 14, 30];

export function AppShell({
  me,
  days,
  setDays,
  version,
  setVersion,
  versions,
  includeUnreleased = false,
  setIncludeUnreleased,
  allowUnreleased = false,
  isRefreshing = false,
  onRefresh,
}: {
  me: MeResponse;
  days: number;
  setDays: (d: number) => void;
  version: string;
  setVersion: (v: string) => void;
  versions: Array<{ version: string; events: number }>;
  includeUnreleased?: boolean;
  setIncludeUnreleased?: (v: boolean) => void;
  allowUnreleased?: boolean;
  isRefreshing?: boolean;
  onRefresh: () => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [hiddenTopbar, setHiddenTopbar] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const { theme, toggleTheme } = useTheme();

  // JS scroll-direction fallback for browsers without container scroll-state
  useEffect(() => {
    if (CSS.supports('container-type', 'scroll-state')) return;
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = Math.max(0, Math.min(window.scrollY, document.documentElement.scrollHeight - window.innerHeight));
      if (y === lastY) return;
      setHiddenTopbar(y > lastY && y > 64);
      lastY = y;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const p = me.permissions;

  const telemetryItems: MenuLeafItem[] = useMemo(() => {
    const out: MenuLeafItem[] = [
      { id: 'overview', label: '总览', icon: 'activity', onSelect: () => navigate('/overview') },
      { id: 'features', label: '功能', icon: 'chartBar', onSelect: () => navigate('/features') },
    ];
    if (p.release_diff) {
      out.push({ id: 'diff', label: '版本对比', icon: 'chartLine', onSelect: () => navigate('/diff') });
    }
    out.push({ id: 'env', label: '环境', icon: 'sliders', onSelect: () => navigate('/env') });
    return out;
  }, [navigate, p.release_diff]);

  const diagnosticsItems: MenuLeafItem[] = useMemo(() => {
    const out: MenuLeafItem[] = [];
    if (p.errors) {
      out.push({
        id: 'errors-group',
        label: '异常与日志',
        icon: 'bug',
        children: [
          { id: 'errors-issues', label: 'GlitchTip 异常', icon: 'bug', onSelect: () => navigate('/errors?tab=issues') },
          { id: 'errors-logs', label: '结构化日志', icon: 'search', onSelect: () => navigate('/errors?tab=logs') },
          { id: 'errors-failures', label: '近期失败流', icon: 'alert', onSelect: () => navigate('/errors?tab=failures') },
        ],
      });
    }
    if (p.feedback_read) {
      out.push({ id: 'feedback', label: '反馈', icon: 'inbox', onSelect: () => navigate('/feedback') });
    }
    if (p.bundles) {
      out.push({ id: 'bundles', label: '诊断包', icon: 'folder', onSelect: () => navigate('/bundles') });
    }
    return out;
  }, [navigate, p.bundles, p.errors, p.feedback_read]);

  const dataItems: MenuLeafItem[] = useMemo(() => {
    const out: MenuLeafItem[] = [];
    if (p.datasets) {
      out.push({ id: 'datasets', label: '数据集总览', icon: 'database', onSelect: () => navigate('/datasets') });
    }
    if (p.samples || p.curate) {
      out.push({
        id: 'curation',
        label: '采样清洗与入集',
        icon: 'filter',
        children: [
          { id: 'curation-queue', label: '清洗队列', icon: 'filter', onSelect: () => navigate('/datasets?tab=curation') },
          { id: 'curation-dups', label: '重复图像聚类', icon: 'layers', onSelect: () => navigate('/datasets?tab=curation&mode=duplicates') },
        ],
      });
    }
    if (p.datasets) {
      out.push({ id: 'exports', label: '导出与版本快照', icon: 'download', onSelect: () => navigate('/datasets?tab=exports') });
    }
    return out;
  }, [navigate, p.curate, p.datasets, p.samples]);

  const adminItems: MenuLeafItem[] = useMemo(() => {
    if (!p.admin) return [];
    return [
      { id: 'admin-access', label: '成员与权限', icon: 'user', onSelect: () => navigate('/admin/access') },
      {
        id: 'admin-ops',
        label: '同步与健康',
        icon: 'refresh',
        onSelect: () => navigate('/admin/ops'),
      },
      {
        id: 'admin-locks',
        label: '标注锁与隔离',
        icon: 'lock',
        onSelect: () => navigate('/admin/curation'),
      },
      { id: 'admin-audit', label: '安全审计', icon: 'shield', onSelect: () => navigate('/admin/audit') },
    ];
  }, [navigate, p.admin]);

  const path = location.pathname;
  const dataTab = new URLSearchParams(location.search).get('tab');
  // `/features/:action` is a telemetry page too — without this the nav highlight dropped off and
  // the day/version controls disappeared on the feature detail view.
  const isTelemetry =
    ['/overview', '/features', '/diff', '/env', '/'].includes(path) || path.startsWith('/features/');
  const isDiagnostics = ['/errors', '/feedback', '/bundles'].includes(path);
  const isData = path.startsWith('/curation') || path.startsWith('/datasets');
  const isCurationMobile = path.startsWith('/curation') || (path === '/datasets' && dataTab === 'curation');
  const isExportsMobile = path === '/datasets' && dataTab === 'exports';
  const isDatasetsOverviewMobile = path.startsWith('/datasets') && !isCurationMobile && !isExportsMobile;
  const isAdmin = path.startsWith('/admin');
  const isMcp = path.startsWith('/mcp');

  const isLabeling = path.includes('/label');

  return (
    <div className="min-h-screen bg-[var(--bg-deep)] text-[var(--text)]">
      <header className={`mp-topbar ${hiddenTopbar ? 'is-hidden' : ''}`}>
        <div className="mp-container flex h-full items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-6 shrink-0">
            <button
              type="button"
              className="flex items-center gap-2 text-[15px] font-medium tracking-tight text-[var(--text)] cursor-pointer shrink-0"
              onClick={() => navigate('/overview')}
            >
              <AppIcon name="compass" color="var(--blue-400)" />
              <span>
                MaaPetit<span className="text-[var(--accent)]">.</span>
              </span>
            </button>

            <nav className="hidden md:flex items-center gap-1" aria-label="主导航">
              <CascadeMenu label="遥测" active={isTelemetry} items={telemetryItems} triggerClassName="px-2.5" />
              {diagnosticsItems.length > 0 && (
                <CascadeMenu label="诊断" active={isDiagnostics} items={diagnosticsItems} triggerClassName="px-2.5" />
              )}
              {dataItems.length > 0 && (
                <CascadeMenu label="数据集" active={isData} items={dataItems} triggerClassName="px-2.5" />
              )}
              {adminItems.length > 0 && (
                <CascadeMenu label="管理" active={isAdmin} items={adminItems} triggerClassName="px-2.5" />
              )}
            </nav>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            {!isLabeling && isTelemetry && (
              <>
                <div className="hidden sm:inline-flex mp-seg" aria-label="时间范围">
                  {DAY_OPTIONS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={days === d ? 'active num mono' : 'num mono'}
                      onClick={() => setDays(d)}
                    >
                      {d}d
                    </button>
                  ))}
                </div>
                <Select
                  className="hidden xl:inline-flex min-w-[112px] max-w-[144px]"
                  value={version}
                  onChange={setVersion}
                  ariaLabel="版本筛选"
                  options={[
                    { value: '', label: '全部版本' },
                    ...versions.map((v) => ({ value: v.version, label: `v${v.version}` })),
                  ]}
                />
                {allowUnreleased && setIncludeUnreleased && (
                  <button
                    type="button"
                    className={`hidden xl:inline-flex mp-btn h-9 px-2.5 shrink-0 ${
                      includeUnreleased ? 'mp-btn-active' : ''
                    }`}
                    aria-pressed={includeUnreleased}
                    onClick={() => setIncludeUnreleased(!includeUnreleased)}
                  >
                    含未发布
                  </button>
                )}
                <button
                  type="button"
                  className="mp-btn mp-btn-ghost w-9 px-0 shrink-0"
                  onClick={onRefresh}
                  aria-label="刷新"
                  title="刷新数据"
                >
                  <AppIcon name="refresh" className={isRefreshing ? 'animate-spin' : ''} />
                </button>
              </>
            )}

            <button
              type="button"
              className="mp-btn mp-btn-ghost w-9 px-0 shrink-0"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
              title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
            >
              <AppIcon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>

            <button
              type="button"
              className={`mp-btn w-9 px-0 sm:w-auto sm:px-3 shrink-0 ${
                isMcp ? 'mp-btn-active' : 'mp-btn-ghost'
              }`}
              onClick={() => navigate('/mcp')}
              aria-label="MCP"
            >
              <AppIcon name="key" color={isMcp ? 'var(--accent-text)' : 'currentColor'} />
              <span className="hidden sm:inline mono text-[12px]">MCP</span>
            </button>

            <CascadeMenu
              label={`@${me.login}`}
              triggerClassName="px-2 sm:px-2.5 min-w-0"
              labelClassName="max-w-[84px] lg:max-w-[112px] truncate mono text-[13px]"
              items={[
                {
                  id: 'profile',
                  label: '个人信息',
                  icon: 'user',
                  onSelect: () => setProfileOpen(true),
                },
                {
                  id: 'logout',
                  label: '退出登录',
                  icon: 'logout',
                  onSelect: async () => {
                    // A failing /auth/logout must never trap the user in the console.
                    try {
                      await api.logout();
                    } catch {
                      // Best effort: still leave the console below.
                    } finally {
                      window.location.href = '/login';
                    }
                  },
                },
              ]}
            />
          </div>
        </div>
      </header>

      {/* Mobile compact nav row */}
      <nav className="flex md:hidden items-center gap-2 overflow-x-auto no-scrollbar px-[var(--page-x)] py-3 border-b border-[var(--border)]">
        <button type="button" className={`mp-btn h-8 px-3 ${path === '/overview' || path === '/' ? 'mp-btn-active' : ''}`} onClick={() => navigate('/overview')}>总览</button>
        <button type="button" className={`mp-btn h-8 px-3 ${path.startsWith('/features') ? 'mp-btn-active' : ''}`} onClick={() => navigate('/features')}>功能</button>
        {p.release_diff && <button type="button" className={`mp-btn h-8 px-3 ${path === '/diff' ? 'mp-btn-active' : ''}`} onClick={() => navigate('/diff')}>对比</button>}
        <button type="button" className={`mp-btn h-8 px-3 ${path === '/env' ? 'mp-btn-active' : ''}`} onClick={() => navigate('/env')}>环境</button>
        {p.errors && <button type="button" className={`mp-btn h-8 px-3 ${path === '/errors' ? 'mp-btn-active' : ''}`} onClick={() => navigate('/errors')}>异常</button>}
        {p.datasets && <button type="button" className={`mp-btn h-8 px-3 ${isDatasetsOverviewMobile ? 'mp-btn-active' : ''}`} onClick={() => navigate('/datasets')}>数据中心</button>}
        {(p.samples || p.curate) && <button type="button" className={`mp-btn h-8 px-3 ${isCurationMobile ? 'mp-btn-active' : ''}`} onClick={() => navigate('/datasets?tab=curation')}>清洗</button>}
        {p.datasets && <button type="button" className={`mp-btn h-8 px-3 ${isExportsMobile ? 'mp-btn-active' : ''}`} onClick={() => navigate('/datasets?tab=exports')}>导出</button>}
        {p.admin && <button type="button" className={`mp-btn h-8 px-3 ${isAdmin ? 'mp-btn-active' : ''}`} onClick={() => navigate('/admin/access')}>管理</button>}
      </nav>

      <main className={isLabeling ? 'w-full' : 'mp-container py-8 lg:py-10'}>
        <Outlet />
      </main>

      <ProfileModal
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        me={me}
        onOpenMcp={() => {
          setProfileOpen(false);
          navigate('/mcp');
        }}
      />
    </div>
  );
}
