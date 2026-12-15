import { useEffect, useState } from 'react';
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ApiError, api, setUnauthorizedHandler } from './api/client';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginPage } from './features/auth/LoginPage';
import { OverviewPage } from './features/telemetry/OverviewPage';
import { FeaturesPage } from './features/telemetry/FeaturesPage';
import { FeatureDetailPage } from './features/telemetry/FeatureDetailPage';
import { DiffPage } from './features/telemetry/DiffPage';
import { EnvPage } from './features/telemetry/EnvPage';
import { ErrorsPage } from './features/diagnostics/ErrorsPage';
import { FeedbackPage } from './features/diagnostics/FeedbackPage';
import { BundlesPage } from './features/diagnostics/BundlesPage';
import { CurationPage } from './features/curation/CurationPage';
import { DatasetsPage } from './features/labeling/DatasetsPage';
import { DatasetOrganizePage } from './features/labeling/DatasetOrganizePage';
import { LabelingWorkbenchPage } from './features/labeling/LabelingWorkbenchPage';
import { McpPage } from './features/mcp/McpPage';
import { AdminPage } from './features/admin/AdminPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: 20_000,
    },
  },
});

function AuthenticatedApp() {
  const [days, setDays] = useState(7);
  const [version, setVersion] = useState('');
  const [includeUnreleased, setIncludeUnreleased] = useState(false);
  // Flipped by any 401 outside the initial /api/me probe (session expired mid-session).
  const [sessionExpired, setSessionExpired] = useState(false);

  useEffect(() => {
    setUnauthorizedHandler(() => setSessionExpired(true));
    return () => setUnauthorizedHandler(null);
  }, []);

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: api.me,
  });

  const allowUnreleased = (meQ.data?.tier_rank ?? 0) >= 3;
  const effectiveUnreleased = allowUnreleased && includeUnreleased;

  const dashQ = useQuery({
    queryKey: ['dashboard', days, version, effectiveUnreleased],
    queryFn: ({ signal }) => api.dashboard(days, version, effectiveUnreleased, signal),
    enabled: Boolean(meQ.data) && !sessionExpired,
    placeholderData: keepPreviousData,
  });

  if (meQ.isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-[14px] text-[var(--ink-muted)]">
        加载中
      </div>
    );
  }

  // Only a 401 means "not logged in"; 5xx / network errors must not silently look like a logout.
  const meUnauthorized =
    sessionExpired || (meQ.error instanceof ApiError && meQ.error.status === 401);

  if (meUnauthorized) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  if (meQ.isError || !meQ.data) {
    return (
      <div className="min-h-screen flex items-center justify-center px-[var(--page-x)] py-16 bg-[var(--bg-deep)]">
        <div className="max-w-[460px] space-y-5">
          <h1 className="mp-page-title">无法连接后端服务</h1>
          <p className="text-[13px] text-[var(--ink-muted)] m-0">
            获取登录信息失败，这不是退出登录。请确认服务可用后重试。
          </p>
          <pre className="m-0 p-4 rounded-[12px] bg-[var(--surface)] text-[12.5px] mono whitespace-pre-wrap overflow-x-auto text-[var(--text)]">
            {meQ.error instanceof Error ? meQ.error.message : '未知错误'}
          </pre>
          <button type="button" className="mp-btn mp-btn-primary" onClick={() => void meQ.refetch()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const me = meQ.data;
  const p = me.permissions;
  const dash = dashQ.data;

  const dashboardFallback = dashQ.isError ? (
    <div className="flex flex-col items-start gap-3 py-12">
      <div className="text-[14px] text-[var(--danger-text)]">
        遥测数据加载失败：
        {dashQ.error instanceof Error ? dashQ.error.message : '未知错误'}
      </div>
      <button type="button" className="mp-btn" onClick={() => void dashQ.refetch()}>
        重试
      </button>
    </div>
  ) : (
    <div className="py-12 text-[14px] text-[var(--ink-muted)]">正在聚合数据</div>
  );


  return (
    <Routes>
      <Route path="/login" element={<Navigate to="/overview" replace />} />
      <Route
        element={
          <AppShell
            me={me}
            days={days}
            setDays={setDays}
            version={version}
            setVersion={setVersion}
            versions={dash?.versions || []}
            includeUnreleased={effectiveUnreleased}
            setIncludeUnreleased={setIncludeUnreleased}
            allowUnreleased={allowUnreleased}
            isRefreshing={dashQ.isFetching}
            onRefresh={() => dashQ.refetch()}
          />
        }
      >
        <Route path="/" element={<Navigate to="/overview" replace />} />
        <Route
          path="/overview"
          element={
            dash ? (
              <OverviewPage data={dash} releaseDiffAllowed={Boolean(p.release_diff)} />
            ) : (
              dashboardFallback
            )
          }
        />
        <Route
          path="/features"
          element={
            dash ? (
              <FeaturesPage data={dash} releaseDiffAllowed={Boolean(p.release_diff)} />
            ) : (
              dashboardFallback
            )
          }
        />
        <Route
          path="/features/:action"
          element={
            dash ? (
              <FeatureDetailPage data={dash} releaseDiffAllowed={Boolean(p.release_diff)} />
            ) : (
              dashboardFallback
            )
          }
        />
        <Route
          path="/env"
          element={
            dash ? (
              <EnvPage data={dash} releaseDiffAllowed={Boolean(p.release_diff)} />
            ) : (
              dashboardFallback
            )
          }
        />
        {p.release_diff && (
          <Route
            path="/diff"
            element={
              <DiffPage
                days={days}
                includeUnreleased={effectiveUnreleased}
                releaseDiffAllowed={Boolean(p.release_diff)}
              />
            }
          />
        )}
        {p.errors && <Route path="/errors" element={<ErrorsPage days={days} version={version} me={me} />} />}
        {p.feedback_read && <Route path="/feedback" element={<FeedbackPage me={me} />} />}
        {p.bundles && <Route path="/bundles" element={<BundlesPage />} />}
        {(p.samples || p.curate) && <Route path="/curation" element={<CurationPage />} />}
        {p.datasets && <Route path="/datasets" element={<DatasetsPage />} />}
        {p.datasets && <Route path="/datasets/:datasetId/organize" element={<DatasetOrganizePage />} />}
        {p.datasets && <Route path="/datasets/:datasetId/label" element={<LabelingWorkbenchPage me={me} />} />}
        <Route path="/mcp" element={<McpPage me={me} />} />
        {p.admin && <Route path="/admin/mcp" element={<Navigate to="/admin/access" replace />} />}
        {p.admin && <Route path="/admin/:section" element={<AdminPage />} />}
        {p.admin && <Route path="/admin" element={<Navigate to="/admin/access" replace />} />}
        <Route path="*" element={<Navigate to="/overview" replace />} />
      </Route>
    </Routes>
  );
}

export function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AuthenticatedApp />
        </BrowserRouter>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
