import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AccessTab } from './components/AccessTab';
import { AuditTab } from './components/AuditTab';
import { CurationTab } from './components/CurationTab';
import { FeedbackBanner } from './components/FeedbackBanner';
import { OpsTab } from './components/OpsTab';
import type { Feedback } from './components/types';

export function AdminPage() {
  const { section = 'access' } = useParams();
  const navigate = useNavigate();

  const [adminMsg, setAdminMsg] = useState<Feedback | null>(null);

  const isAccess = section === 'access' || section === 'mcp';

  const tabs = [
    ['access', '成员与权限'],
    ['ops', '同步与健康'],
    ['curation', '标注锁与隔离'],
    ['audit', '安全审计'],
  ];

  return (
    <div className="mp-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="mp-page-title">系统管理</h1>
        <div className="mp-seg">
          {tabs.map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={(isAccess && k === 'access') || section === k ? 'active' : ''}
              onClick={() => navigate(`/admin/${k}`)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {adminMsg && <FeedbackBanner feedback={adminMsg} />}

      {isAccess && <AccessTab onAdminMsg={setAdminMsg} />}
      {section === 'ops' && <OpsTab onAdminMsg={setAdminMsg} />}
      {section === 'curation' && <CurationTab onAdminMsg={setAdminMsg} />}
      {section === 'audit' && <AuditTab />}
    </div>
  );
}
