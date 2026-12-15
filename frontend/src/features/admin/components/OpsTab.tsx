import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtEpoch } from '../../../api/client';
import { DataTable } from '../../../components/DataTable';
import { AppIcon } from '../../../components/Icon';
import type { Feedback } from './types';

type Props = {
  onAdminMsg: (msg: Feedback | null) => void;
};

export function OpsTab({ onAdminMsg }: Props) {
  const qc = useQueryClient();
  const syncQ = useQuery({ queryKey: ['admin-sync'], queryFn: api.adminSync });
  const healthQ = useQuery({ queryKey: ['admin-health'], queryFn: api.adminHealth });

  const syncMut = useMutation({
    mutationFn: api.adminTriggerSync,
    onMutate: () => onAdminMsg(null),
    onSuccess: (res: any) => {
      onAdminMsg(
        res?.ok === false
          ? { tone: 'err', text: `同步未完成：${res?.error || '存在失败项'}` }
          : { tone: 'ok', text: '同步任务已触发，列表将自动刷新' },
      );
      qc.invalidateQueries({ queryKey: ['admin-sync'] });
      qc.invalidateQueries({ queryKey: ['admin-health'] });
    },
    onError: (err: any) =>
      onAdminMsg({ tone: 'err', text: err?.data?.error || err?.message || '同步失败' }),
  });

  return (
    <div className="space-y-12">
      <div className="flex flex-wrap items-center gap-3">
        {[
          ['telemetry', '同步遥测'],
          ['samples', '同步采样'],
          ['releases', '同步 Releases'],
          ['candidates', '同步贡献者'],
          ['legacy_datasets', '导入历史数据集'],
        ].map(([t, lbl]) => (
          <button
            key={t}
            type="button"
            className="mp-btn"
            disabled={syncMut.isPending}
            onClick={() => syncMut.mutate(t)}
          >
            <AppIcon name="refresh" /> {syncMut.isPending ? '同步中...' : lbl}
          </button>
        ))}
      </div>

      {healthQ.data && (
        <div className="mp-kpi-strip">
          <div className="mp-kpi-cell">
            <div className="mp-kpi-label">数据库</div>
            <div className="text-[20px] font-medium">
              {healthQ.data.database?.ok ? '正常' : '异常'} ({healthQ.data.database?.dialect})
            </div>
          </div>
          <div className="mp-kpi-cell">
            <div className="mp-kpi-label">GlitchTip</div>
            <div className="text-[20px] font-medium">
              {healthQ.data.glitchtip?.configured ? (healthQ.data.glitchtip?.ok ? '正常' : '异常') : '未配置'}
            </div>
          </div>
          <div className="mp-kpi-cell">
            <div className="mp-kpi-label">反馈服务</div>
            <div className="text-[20px] font-medium">
              {healthQ.data.feedback?.configured ? (healthQ.data.feedback?.ok ? '正常' : '异常') : '未配置'}
            </div>
          </div>
          <div className="mp-kpi-cell">
            <div className="mp-kpi-label">数据集文件</div>
            <div className="text-[20px] font-medium num">
              {healthQ.data.storage?.datasets_dir?.file_count ?? 0}
            </div>
          </div>
        </div>
      )}

      <DataTable
        caption="同步任务"
        rows={syncQ.data?.jobs || []}
        rowKey={(j: any) => j.id}
        columns={[
          { key: 'type', label: '任务', render: (j: any) => <span className="mono font-medium">{j.job_type}</span> },
          { key: 'status', label: '状态', render: (j: any) => <span>{j.status}</span> },
          { key: 'by', label: '触发人', render: (j: any) => <span>@{j.triggered_by}</span> },
          {
            key: 'at',
            label: '时间',
            align: 'right',
            render: (j: any) => <span className="num text-[var(--ink-muted)]">{fmtEpoch(j.created_at)}</span>,
          },
        ]}
      />
    </div>
  );
}
