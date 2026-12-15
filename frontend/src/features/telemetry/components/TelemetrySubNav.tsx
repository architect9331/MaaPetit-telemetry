import type React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

export function TelemetrySubNav({
  title,
  releaseDiffAllowed,
  rightSlot,
}: {
  title: string;
  releaseDiffAllowed: boolean;
  rightSlot?: React.ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const path = location.pathname;

  const tabs = [
    { path: '/overview', label: '总览' },
    { path: '/features', label: '功能与专题' },
    ...(releaseDiffAllowed ? [{ path: '/diff', label: '版本对比' }] : []),
    { path: '/env', label: '环境画像' },
  ];

  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex flex-wrap items-center gap-5">
        <h1 className="mp-page-title">{title}</h1>
        <div className="mp-seg" role="tablist" aria-label="遥测视图切换">
          {tabs.map((tab) => {
            const active =
              path === tab.path ||
              (tab.path === '/features' && path.startsWith('/features/')) ||
              (tab.path === '/overview' && path === '/');
            return (
              <button
                key={tab.path}
                type="button"
                role="tab"
                aria-selected={active}
                className={active ? 'active' : ''}
                onClick={() => navigate(tab.path)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>
      {rightSlot && <div className="flex items-center gap-3">{rightSlot}</div>}
    </div>
  );
}
