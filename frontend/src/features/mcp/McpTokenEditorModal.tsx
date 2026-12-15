import { useEffect, useState } from 'react';
import type { McpScopeSpec, McpTokenInfo } from '../../api/types';
import { Modal } from '../../components/Modal';

export function McpTokenEditorModal({
  open,
  onClose,
  token,
  scopes,
  datasets,
  maxRank,
  isPending,
  errorMsg = '',
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  token: McpTokenInfo | null;
  scopes: McpScopeSpec[];
  datasets: Array<{ id: string; name: string; task_type: string }>;
  maxRank: number;
  isPending: boolean;
  errorMsg?: string;
  onSubmit: (payload: { label: string; scopes: string[]; allowed_datasets: string[] }) => void;
}) {
  const [label, setLabel] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [selectedDatasets, setSelectedDatasets] = useState<string[]>([]);

  useEffect(() => {
    if (!token || !open) return;
    setLabel(token.label);
    const expanded = new Set<string>();
    for (const s of token.scopes || []) {
      if (s === 'read') {
        scopes.filter((x) => !x.is_write && x.min_rank <= maxRank).forEach((x) => expanded.add(x.id));
      } else if (s === 'annotate') {
        scopes.filter((x) => x.is_write && x.min_rank <= maxRank).forEach((x) => expanded.add(x.id));
      } else {
        expanded.add(s);
      }
    }
    setSelectedScopes(Array.from(expanded));
    setSelectedDatasets(token.allowed_datasets || []);
  }, [maxRank, open, scopes, token]);

  if (!token) return null;

  const showDatasets =
    datasets.length > 0 &&
    selectedScopes.some((s) => s === 'dataset:read' || s === 'curation:write' || s === 'labeling:write');

  const toggleScope = (sid: string) => {
    setSelectedScopes((prev) => (prev.includes(sid) ? prev.filter((x) => x !== sid) : [...prev, sid]));
  };

  const toggleDataset = (did: string) => {
    setSelectedDatasets((prev) => (prev.includes(did) ? prev.filter((x) => x !== did) : [...prev, did]));
  };

  return (
    <Modal open={open} onClose={onClose} title={`编辑 Token 权限 · ${token.label}`} maxWidth={620}>
      <form
        className="space-y-6"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit({
            label: label.trim() || token.label,
            scopes: selectedScopes,
            allowed_datasets: showDatasets ? selectedDatasets : [],
          });
        }}
      >
        {errorMsg && (
          <div className="px-3.5 py-2.5 rounded-[8px] bg-[var(--danger-soft)] text-[var(--danger-text)] text-[13px]">
            {errorMsg}
          </div>
        )}

        <div className="space-y-2">
          <label className="block text-[13px] font-medium text-[var(--text-2)]">Token 名称</label>
          <input
            type="text"
            className="mp-input w-full"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={60}
          />
        </div>

        <div className="space-y-2.5">
          <div className="text-[13px] font-medium text-[var(--text-2)]">允许的权限范围 (Scopes)</div>
          <div className="space-y-2">
            {scopes.map((sc) => {
              const allowed = maxRank >= sc.min_rank;
              const checked = selectedScopes.includes(sc.id);
              return (
                <label
                  key={sc.id}
                  className={`flex items-start gap-3 p-3 rounded-[8px] transition-colors ${
                    !allowed
                      ? 'opacity-45 cursor-not-allowed bg-[var(--surface)]'
                      : checked
                        ? 'cursor-pointer bg-[var(--accent-soft)]'
                        : 'cursor-pointer bg-[var(--surface)] hover:bg-[var(--surface-2)]'
                  }`}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-[var(--accent-solid)]"
                    disabled={!allowed}
                    checked={checked}
                    onChange={() => allowed && toggleScope(sc.id)}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13.5px] font-medium text-[var(--text)]">{sc.label}</span>
                      <span className="mp-tag mono text-[11px]">
                        {sc.id}
                      </span>
                      {sc.is_write && (
                        <span className="mp-tag mp-tag-warn text-[11px]">
                          写入
                        </span>
                      )}
                      {!allowed && (
                        <span className="text-[11px] text-[var(--danger-text)]">需 L{sc.min_rank}+ 权限</span>
                      )}
                    </div>
                    <div className="text-[12px] text-[var(--text-2)] mt-0.5">{sc.description}</div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        {showDatasets && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-[var(--text-2)]">限定数据集范围</span>
              <span className="mp-meta">
                {selectedDatasets.length === 0 ? '未勾选 = 全部数据集' : `已限定 ${selectedDatasets.length} 个`}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {datasets.map((d) => {
                const active = selectedDatasets.includes(d.id);
                return (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => toggleDataset(d.id)}
                    className={`px-3 py-1.5 rounded-[8px] text-[13px] cursor-pointer transition-colors ${
                      active
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                        : 'bg-[var(--surface)] text-[var(--text)] hover:bg-[var(--surface-2)]'
                    }`}
                  >
                    {d.name} ({d.id})
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-2">
          <button type="button" className="mp-btn" onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            className="mp-btn mp-btn-primary"
            disabled={isPending || selectedScopes.length === 0}
          >
            保存权限
          </button>
        </div>
      </form>
    </Modal>
  );
}
