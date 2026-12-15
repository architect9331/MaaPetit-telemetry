import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Last-resort boundary so a render crash in one page cannot white-screen the whole console.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[MaaPetit] render error', error, info.componentStack);
  }

  /**
   * Leave the route that crashed. Clearing the error alone would re-render the very tree that
   * just threw (and crash again), so the state is only reset once the router has actually moved
   * on — read from `popstate`. With nothing to go back to, fall out to the console root.
   */
  private recoverAndGoBack = (): void => {
    if (window.history.length <= 1) {
      window.location.href = '/';
      return;
    }
    let settled = false;
    window.addEventListener(
      'popstate',
      () => {
        if (settled) return;
        settled = true;
        this.setState({ error: null });
      },
      { once: true },
    );
    window.history.back();
    // The previous entry may be outside the SPA (or missing) — never leave the user stuck here.
    window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.location.href = '/';
    }, 500);
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="min-h-screen flex items-center justify-center px-[var(--page-x)] py-16 bg-[var(--bg-deep)]">
        <div className="max-w-[520px] space-y-5">
          <h1 className="mp-page-title">页面渲染出错</h1>
          <p className="text-[13px] text-[var(--ink-muted)] m-0">
            控制台在渲染这个页面时抛出了异常，数据与登录状态不受影响。
          </p>
          <pre className="m-0 p-4 rounded-[12px] bg-[var(--surface)] text-[12.5px] mono whitespace-pre-wrap overflow-x-auto text-[var(--text)]">
            {error.message || String(error)}
          </pre>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="mp-btn mp-btn-primary" onClick={() => window.location.reload()}>
              重新加载
            </button>
            <button type="button" className="mp-btn" onClick={this.recoverAndGoBack}>
              返回上一页
            </button>
          </div>
        </div>
      </div>
    );
  }
}
