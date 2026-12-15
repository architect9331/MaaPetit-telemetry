import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtEpoch } from '../../api/client';
import { DataTable } from '../../components/DataTable';
import { AppIcon } from '../../components/Icon';
import { SlideOver } from '../../components/SlideOver';

export function BundlesPage() {
  const [selectedName, setSelectedName] = useState<string | null>(null);

  const listQ = useQuery({
    queryKey: ['bundles'],
    queryFn: api.bundles,
  });

  const inspectQ = useQuery({
    queryKey: ['bundle-inspect', selectedName],
    queryFn: () => api.bundleInspect(selectedName!),
    enabled: Boolean(selectedName),
  });

  const bundles = (listQ.data?.bundles || []) as Array<Record<string, any>>;
  const detail = inspectQ.data?.bundle as Record<string, any> | undefined;

  return (
    <div className="mp-dashboard">
      <h1 className="mp-page-title">诊断包</h1>

      <DataTable
        caption="诊断包列表"
        rows={bundles}
        rowKey={(b) => b.name}
        onRowClick={(b) => setSelectedName(b.name)}
        emptyText="暂无诊断 ZIP 包"
        columns={[
          { key: 'short', label: 'ID', render: (b) => <span className="mono font-medium">{b.short_id}</span> },
          { key: 'hint', label: '摘要', render: (b) => <span className="text-[var(--ink-muted)]">{b.hint || '—'}</span> },
          { key: 'entries', label: '文件数', align: 'right', render: (b) => <span className="num">{b.entry_count}</span> },
          { key: 'mtime', label: '时间', align: 'right', render: (b) => <span className="num text-[var(--ink-muted)]">{fmtEpoch(b.mtime)}</span> },
          {
            key: 'dl',
            label: '',
            align: 'right',
            render: (b) => (
              <div className="intent-actions inline-flex">
                <a
                  href={`/api/bundles/download?name=${encodeURIComponent(b.name)}`}
                  className="mp-btn px-2.5 no-underline"
                  onClick={(e) => e.stopPropagation()}
                  aria-label="下载"
                >
                  <AppIcon name="download" />
                </a>
              </div>
            ),
          },
        ]}
      />

      <SlideOver
        open={Boolean(selectedName)}
        onClose={() => setSelectedName(null)}
        title={selectedName ? selectedName.slice(0, 12) : '诊断包内容'}
      >
        {detail && (
          <div className="space-y-6">
            <a
              href={`/api/bundles/download?name=${encodeURIComponent(detail.name)}`}
              className="mp-btn mp-btn-primary no-underline"
            >
              <AppIcon name="download" color="#FFFFFF" /> 下载完整 ZIP
            </a>
            {(detail.entries || []).map((en: any) => (
              <div key={en.path} className="space-y-2 border-b border-[var(--line)] pb-4">
                <div className="text-[14px] font-medium mono">{en.path}</div>
                {en.kind === 'text' && en.preview && (
                  <pre className="m-0 p-4 rounded-[12px] bg-[var(--surface)] text-[13px] mono whitespace-pre-wrap overflow-x-auto">
                    {en.preview}
                  </pre>
                )}
                {en.kind === 'image' && (
                  <img
                    src={`/api/bundles/entry?name=${encodeURIComponent(detail.name)}&entry=${encodeURIComponent(en.path)}`}
                    alt={en.name}
                    className="w-full rounded-[12px]"
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </SlideOver>
    </div>
  );
}
