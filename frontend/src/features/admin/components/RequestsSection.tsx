import { useState } from 'react';
import { DataTable } from '../../../components/DataTable';
import { getRequestStatusMeta } from '../../mcp/mcpLabels';

type Props = {
  requests: Array<Record<string, any>>;
  pendingRequests: number;
  isPending: boolean;
  onMutate: (payload: Record<string, any>) => void;
};

export function RequestsSection({ requests, pendingRequests, isPending, onMutate }: Props) {
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});

  if (requests.length === 0) return null;
  return (
    <section className="space-y-4">
      <h2 className="mp-title">提权申请审批 ({pendingRequests} 待审)</h2>
      <DataTable
        caption="成员提权申请"
        rows={requests}
        rowKey={(r: any) => r.id}
        columns={[
          { key: 'login', label: '申请者', render: (r: any) => <span className="font-medium">@{r.login}</span> },
          {
            key: 'target',
            label: '等级变更',
            render: (r: any) => (
              <span className="mono text-[13px]">
                {r.current_tier} → <strong className="text-[var(--accent-text)]">{r.requested_tier}</strong>
              </span>
            ),
          },
          {
            key: 'reason',
            label: '申请理由',
            render: (r: any) => <span className="text-[var(--ink-muted)]">{r.reason}</span>,
          },
          {
            key: 'status',
            label: '状态',
            render: (r: any) => {
              const rm = getRequestStatusMeta(r.status);
              return (
                <span
                  className="inline-flex px-2.5 py-0.5 rounded-full text-[12px] font-medium"
                  style={{ background: rm.bg, color: rm.text }}
                >
                  {rm.label}
                </span>
              );
            },
          },
          {
            key: 'actions',
            label: '审批操作',
            align: 'right',
            render: (r: any) =>
              r.status === 'pending' ? (
                <div className="inline-flex items-center gap-2">
                  <input
                    type="text"
                    className="mp-input h-8 w-40 text-[12px]"
                    placeholder="审批备注（可选）"
                    value={reviewNotes[r.id] || ''}
                    onChange={(e) => setReviewNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="mp-btn h-8 px-3"
                    disabled={isPending}
                    onClick={() =>
                      onMutate({
                        action: 'approve_request',
                        request_id: r.id,
                        note: reviewNotes[r.id] || '',
                      })
                    }
                  >
                    批准
                  </button>
                  <button
                    type="button"
                    className="mp-btn mp-btn-danger h-8 px-3"
                    disabled={isPending}
                    onClick={() =>
                      onMutate({
                        action: 'reject_request',
                        request_id: r.id,
                        note: reviewNotes[r.id] || '',
                      })
                    }
                  >
                    拒绝
                  </button>
                </div>
              ) : (
                <span className="text-[12px] text-[var(--ink-muted)]">
                  {r.reviewed_by ? `@${r.reviewed_by}` : ''}
                  {r.review_note ? ` · ${r.review_note}` : ''}
                </span>
              ),
          },
        ]}
      />
    </section>
  );
}
