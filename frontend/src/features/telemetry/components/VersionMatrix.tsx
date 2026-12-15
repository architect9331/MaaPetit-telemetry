import { fmtPct, fmtPp } from '../../../api/client';
import type { DashboardData, VersionMatrixCell } from '../../../api/types';

function cellTone(cell: VersionMatrixCell): string {
  if (cell.effective_runs < 5 || cell.rate === null) {
    return 'text-[var(--text-3)]';
  }
  if (cell.rate >= 0.85) {
    return 'bg-[var(--surface)] text-[var(--text)]';
  }
  if (cell.rate >= 0.65) {
    return 'bg-[var(--warn-soft)] text-[var(--warn)]';
  }
  return 'bg-[var(--danger-soft)] text-[var(--danger-text)]';
}

function deltaTone(delta: number): string {
  if (delta <= -0.1) return 'text-[var(--danger-text)]';
  if (delta >= 0.05) return 'text-[var(--ok)]';
  return 'text-[var(--text-3)]';
}

export function VersionMatrix({
  matrix,
  onSelectAction,
  maxRows,
}: {
  matrix: DashboardData['version_matrix'];
  onSelectAction?: (action: string) => void;
  maxRows?: number;
}) {
  const versions = matrix.versions || [];
  const rows = maxRows ? (matrix.rows || []).slice(0, maxRows) : matrix.rows || [];

  if (versions.length === 0 || rows.length === 0) {
    return (
      <div className="py-10 text-center text-[14px] text-[var(--ink-muted)]">
        暂无足够的跨版本样本
      </div>
    );
  }

  return (
    <div className="mp-table-wrap" tabIndex={0} role="region" aria-label="版本回归矩阵">
      <table className="mp-table">
        <thead>
          <tr>
            <th>功能</th>
            <th>分类</th>
            {versions.map((v) => (
              <th key={v} style={{ textAlign: 'center' }}>
                <span className="mono">v{v}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.action}
              className={onSelectAction ? 'cursor-pointer' : ''}
              onClick={onSelectAction ? () => onSelectAction(row.action) : undefined}
            >
              <td data-label="功能">
                <span className="font-medium text-[var(--text)]">{row.label}</span>
              </td>
              <td data-label="分类">
                <span className="text-[var(--text-2)]">{row.category}</span>
              </td>
              {row.cells.map((cell) => (
                <td key={cell.version} data-label={`v${cell.version}`} className="py-2 px-2">
                  <div
                    className={`rounded-[8px] px-3 py-2 text-center num ${cellTone(cell)}`}
                  >
                    <div className="text-[13.5px] font-medium">
                      {cell.effective_runs > 0 ? fmtPct(cell.rate) : '—'}
                    </div>
                    <div className="mono text-[11px] leading-tight text-[var(--text-3)]">
                      n={cell.effective_runs}
                      {cell.delta !== null && (
                        <span className={`ml-1 font-medium ${deltaTone(cell.delta)}`}>
                          {fmtPp(cell.delta)}
                        </span>
                      )}
                    </div>
                  </div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
