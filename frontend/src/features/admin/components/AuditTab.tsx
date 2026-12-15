import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtEpoch } from '../../../api/client';
import { useDebouncedValue } from '../../../hooks/useDebouncedValue';
import { DataTable } from '../../../components/DataTable';
import { AppIcon } from '../../../components/Icon';
import { Select } from '../../../components/Select';

function formatAuditDetail(row: any): string {
  const d = row?.detail || {};
  if (row.category === 'mcp' && row.action === 'tool_call') {
    const statusTxt = d.ok === false ? '✕ 失败' : '✓ 成功';
    const dur = d.duration_ms !== undefined ? `${d.duration_ms}ms` : '';
    const tid = d.token_id ? `token:${d.token_id}` : '';
    const keys = Array.isArray(d.args_keys) && d.args_keys.length > 0 ? `args:[${d.args_keys.join(',')}]` : '';
    return [statusTxt, dur, tid, keys].filter(Boolean).join(' · ');
  }
  const pairs = Object.entries(d)
    .filter(([, v]) => v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))
    .slice(0, 4)
    .map(([k, v]) => `${k}:${Array.isArray(v) ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return pairs.join(' · ') || '—';
}

export function AuditTab() {
  const [auditCat, setAuditCat] = useState('');
  const [auditActor, setAuditActor] = useState('');
  const [auditStatus, setAuditStatus] = useState('');
  const debouncedAuditActor = useDebouncedValue(auditActor, 300);

  const auditQ = useQuery({
    queryKey: ['admin-audit', auditCat, debouncedAuditActor, auditStatus],
    queryFn: () => api.adminAudit(auditCat, 150, debouncedAuditActor, auditStatus),
  });

  const auditCsvHref = useMemo(() => {
    const qs = new URLSearchParams({ format: 'csv', limit: '300' });
    if (auditCat) qs.set('category', auditCat);
    if (auditActor.trim()) qs.set('actor', auditActor.trim());
    if (auditStatus) qs.set('status', auditStatus);
    return `/api/admin/audit?${qs.toString()}`;
  }, [auditActor, auditCat, auditStatus]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Select
            value={auditCat}
            onChange={setAuditCat}
            ariaLabel="审计分类"
            options={[
              { value: '', label: '全部分类' },
              { value: 'rbac', label: 'rbac · 权限管理' },
              { value: 'mcp', label: 'mcp · AI 与 Token' },
              { value: 'curation', label: 'curation · 清洗' },
              { value: 'annotation', label: 'annotation · 标注' },
              { value: 'dataset', label: 'dataset · 数据集' },
              { value: 'system', label: 'system · 系统运维' },
            ]}
          />
          <Select
            value={auditStatus}
            onChange={setAuditStatus}
            ariaLabel="审计结果状态"
            options={[
              { value: '', label: '全部结果' },
              { value: 'ok', label: '仅成功' },
              { value: 'error', label: '仅失败' },
            ]}
          />
          <input
            type="text"
            className="mp-input h-9 w-48 text-[13px]"
            placeholder="按操作人筛选（如 @alice）"
            value={auditActor}
            onChange={(e) => setAuditActor(e.target.value)}
          />
        </div>
        <a href={auditCsvHref} className="mp-btn no-underline">
          <AppIcon name="download" /> 导出 CSV
        </a>
      </div>

      <DataTable
        caption="安全审计日志"
        rows={auditQ.data?.logs || []}
        rowKey={(l: any) => l.id}
        emptyText="暂无符合条件的审计日志"
        columns={[
          {
            key: 'ts',
            label: '时间',
            render: (l: any) => <span className="num text-[var(--ink-muted)]">{fmtEpoch(l.ts)}</span>,
          },
          { key: 'actor', label: '操作人', render: (l: any) => <span className="font-medium">@{l.actor}</span> },
          { key: 'cat', label: '分类', render: (l: any) => <span className="mono">{l.category}</span> },
          { key: 'act', label: '动作', render: (l: any) => <span className="mono">{l.action}</span> },
          {
            key: 'target',
            label: '目标',
            render: (l: any) => <span className="mono text-[var(--ink-muted)]">{l.target || '—'}</span>,
          },
          {
            key: 'detail',
            label: '详情 / 耗时',
            render: (l: any) => (
              <span className="mono text-[12px] text-[var(--ink-muted)]">{formatAuditDetail(l)}</span>
            ),
          },
        ]}
      />
    </div>
  );
}
