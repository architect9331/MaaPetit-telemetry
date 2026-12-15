import { useSearchParams } from 'react-router-dom';
import { AppIcon } from '../../components/Icon';
import { useTheme } from '../../styles/theme';

function buildLoginError(errorCode: string, login: string): string {
  const who = login ? `@${login}` : '当前 GitHub 账号';
  if (errorCode === 'not_in_allowlist') {
    return `${who} 暂未在 MaaPetit 授权开发者名单中，请联系仓库 Owner 授权或确认已在仓库参与贡献。`;
  }
  if (errorCode === 'blocked') {
    return `${who} 已被管理员禁用，如需恢复请联系仓库 Owner。`;
  }
  return `登录被拒绝（${errorCode}），请联系管理员检查权限配置。`;
}

export function LoginPage() {
  const [searchParams] = useSearchParams();
  const { theme, toggleTheme } = useTheme();
  const errorCode = searchParams.get('error') || '';
  const login = searchParams.get('login') || '';

  return (
    <div className="relative min-h-screen bg-[var(--bg-deep)] text-[var(--text)] flex items-center justify-center px-[var(--page-x)]">
      <button
        type="button"
        className="mp-btn mp-btn-ghost w-9 px-0 absolute top-5 right-6"
        onClick={toggleTheme}
        aria-label={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
        title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
      >
        <AppIcon name={theme === 'dark' ? 'sun' : 'moon'} />
      </button>

      <div className="mp-enter w-full max-w-[380px] flex flex-col items-start gap-8">
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <AppIcon name="compass" color="var(--blue-400)" />
            <h1 className="mp-page-title">MaaPetit</h1>
          </div>
          <div className="mp-meta">遥测分析 · 异常诊断 · 视觉标注控制台</div>
        </div>

        <div className="w-full h-px bg-[var(--border)]" />

        {errorCode && (
          <div className="w-full rounded-[8px] bg-[var(--danger-soft)] px-4 py-3 text-[13px] leading-relaxed text-[var(--danger-text)]">
            {buildLoginError(errorCode, login)}
          </div>
        )}

        <a
          href="/auth/github/login"
          className="mp-btn mp-btn-primary w-full h-10 justify-center no-underline"
        >
          <AppIcon name="github" color="#FFFFFF" />
          <span>使用 GitHub 登录</span>
        </a>
      </div>
    </div>
  );
}
