import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../api/client';
import { DataTable } from '../../../components/DataTable';
import type { Feedback } from './types';

type Props = {
  onAdminMsg: (msg: Feedback | null) => void;
};

export function CurationTab({ onAdminMsg }: Props) {
  const qc = useQueryClient();
  const quarQ = useQuery({ queryKey: ['admin-quar'], queryFn: api.adminQuarantine });
  const locksQ = useQuery({ queryKey: ['admin-locks'], queryFn: api.adminLocks });
  // Purging a quarantined sample deletes the file for good — require a second click.
  const [confirmPurgeToken, setConfirmPurgeToken] = useState<string | null>(null);

  const quarMut = useMutation({
    mutationFn: api.adminQuarantineAction,
    onMutate: () => onAdminMsg(null),
    onSuccess: () => {
      setConfirmPurgeToken(null);
      qc.invalidateQueries({ queryKey: ['admin-quar'] });
    },
    onError: (err: any) =>
      onAdminMsg({ tone: 'err', text: err?.data?.error || err?.message || '隔离区操作失败' }),
  });
  const unlockMut = useMutation({
    mutationFn: api.adminForceUnlock,
    onMutate: () => onAdminMsg(null),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-locks'] }),
    onError: (err: any) =>
      onAdminMsg({ tone: 'err', text: err?.data?.error || err?.message || '强制解锁失败' }),
  });

  return (
    <div className="space-y-12">
      <section className="space-y-4">
        <h2 className="mp-title">标注锁</h2>
        <DataTable
          caption="标注锁"
          rows={locksQ.data?.locks || []}
          rowKey={(l: any) => l.item_id}
          emptyText="当前无锁定中的样本"
          columns={[
            { key: 'ds', label: '数据集', render: (l: any) => <span className="mono">{l.dataset_id}</span> },
            { key: 'file', label: '文件', render: (l: any) => l.filename },
            { key: 'owner', label: '持有者', render: (l: any) => <span>@{l.lock_owner}</span> },
            {
              key: 'unlock',
              label: '',
              align: 'right',
              render: (l: any) => (
                <div className="intent-actions inline-flex">
                  <button
                    type="button"
                    className="mp-btn h-8"
                    disabled={unlockMut.isPending}
                    onClick={() => unlockMut.mutate(l.item_id)}
                  >
                    {unlockMut.isPending ? '解锁中...' : '强制解锁'}
                  </button>
                </div>
              ),
            },
          ]}
        />
      </section>

      <section className="space-y-4">
        <h2 className="mp-title">敏感图隔离区</h2>
        <DataTable
          caption="隔离区"
          rows={quarQ.data?.items || []}
          rowKey={(q: any) => q.token}
          emptyText="隔离区为空"
          columns={[
            { key: 'token', label: 'Token', render: (q: any) => <span className="mono">{q.token}</span> },
            { key: 'scene', label: '场景', render: (q: any) => `${q.scene} / ${q.lighting}` },
            { key: 'by', label: '隔离人', render: (q: any) => <span>@{q.triage_by} ({q.triage_source})</span> },
            {
              key: 'act',
              label: '',
              align: 'right',
              render: (q: any) => (
                <div className="intent-actions inline-flex gap-2">
                  <button
                    type="button"
                    className="mp-btn h-8"
                    disabled={quarMut.isPending}
                    onClick={() => {
                      setConfirmPurgeToken(null);
                      quarMut.mutate({ action: 'restore', token: q.token });
                    }}
                  >
                    恢复
                  </button>
                  {confirmPurgeToken === q.token ? (
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger h-8"
                      disabled={quarMut.isPending}
                      onClick={() => quarMut.mutate({ action: 'purge', token: q.token })}
                    >
                      确认彻底删除
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="mp-btn mp-btn-danger h-8"
                      disabled={quarMut.isPending}
                      onClick={() => setConfirmPurgeToken(q.token)}
                    >
                      彻底删除
                    </button>
                  )}
                </div>
              ),
            },
          ]}
        />
      </section>
    </div>
  );
}
