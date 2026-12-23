import type {
  AccessRequestInfo,
  DashboardData,
  DatasetClassSpec,
  DatasetInfo,
  DatasetItem,
  DatasetReleaseInfo,
  DiffResponse,
  McpCallLog,
  McpMetaResponse,
  McpTokenInfo,
  MeResponse,
  SampleItem,
  SegPolygon,
  YoloBox,
} from './types';

export interface DatasetLocateInfo {
  item_id: number;
  found: boolean;
  index: number | null;
  offset: number | null;
  page: number | null;
  limit: number;
  total_matched?: number;
}

export interface DatasetItemsResponse {
  ok: boolean;
  dataset: DatasetInfo;
  total_all: number;
  total_matched: number;
  items: DatasetItem[];
  offset?: number;
  limit?: number;
  locate?: DatasetLocateInfo | null;
}

export interface DatasetItemsQuery {
  datasetId: string;
  split?: string;
  status?: string;
  q?: string;
  offset?: number;
  limit?: number;
  signal?: AbortSignal;
  availableOnly?: boolean;
  mine?: boolean;
  author?: string;
  sort?: 'id' | 'recent';
  clientSessionId?: string;
  locateItemId?: number;
}

export interface ClaimItemOptions {
  itemId: number;
  clientSessionId?: string;
  takeoverOwn?: boolean;
}

export interface ClaimNextItemOptions {
  datasetId: string;
  clientSessionId?: string;
  excludeItemId?: number;
  status?: string;
  afterId?: number;
}

export interface ClaimNextItemResponse {
  ok: boolean;
  empty: boolean;
  item: DatasetItem | null;
  wrapped?: boolean;
  offset?: number;
  locate_offset?: number;
}

export interface ReleaseItemOptions {
  itemId: number;
  clientSessionId?: string;
  force?: boolean;
}

export interface ReviewItemOptions {
  itemId: number;
  decision: 'approved' | 'rejected';
  note?: string;
  clientSessionId?: string;
  baseVersion?: number;
  expectedStatus?: string;
}

export interface RollbackAnnotationOptions {
  itemId: number;
  version: number;
  clientSessionId?: string;
}

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(message: string, status: number, data: any) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

/**
 * Registered by the app shell so an expired session on any request kicks the user back to /login.
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

function notifyUnauthorized(url: string): void {
  // `/api/me` is how the app detects the login state; feeding it back into the handler would loop.
  if (url.startsWith('/api/me')) return;
  unauthorizedHandler?.();
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const { headers: initHeaders, ...rest } = init ?? {};
  const method = (rest.method || 'GET').toUpperCase();
  // Merge instead of letting `...init` replace the whole header bag, so custom headers
  // can no longer drop the defaults.
  const headers = new Headers(initHeaders);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  if (rest.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  // Backend CSRF contract: every state-changing request carries this marker.
  if (method !== 'GET' && method !== 'HEAD' && !headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'fetch');
  }
  const res = await fetch(url, { credentials: 'include', ...rest, method, headers });
  if (res.status === 401) {
    notifyUnauthorized(url);
    const unauthorizedBody = await res.json().catch(() => ({}));
    throw new ApiError('unauthorized', 401, unauthorizedBody);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data && (data.error || data.detail)) || `HTTP ${res.status}`;
    throw new ApiError(String(msg), res.status, data);
  }
  return data as T;
}

export const api = {
  me: () => request<MeResponse>('/api/me'),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),

  dashboard: (days: number, version: string, includeUnreleased = false, signal?: AbortSignal) =>
    request<DashboardData>(
      `/api/dashboard?days=${days}${version ? `&version=${encodeURIComponent(version)}` : ''}${includeUnreleased ? '&include_unreleased=true' : ''}`,
      { signal },
    ),
  diff: (days: number, base: string, target: string, includeUnreleased = false) =>
    request<DiffResponse>(
      `/api/diff?days=${days}${base ? `&base=${encodeURIComponent(base)}` : ''}${target ? `&target=${encodeURIComponent(target)}` : ''}${includeUnreleased ? '&include_unreleased=true' : ''}`,
    ),
  failures: (days: number, version: string, outcome = 'all') =>
    request<{ ok: boolean; items: Array<Record<string, any>> }>(
      `/api/telemetry/failures?days=${days}&outcome=${outcome}${version ? `&version=${encodeURIComponent(version)}` : ''}`,
    ),

  errors: (status = 'unresolved') => request<Record<string, any>>(`/api/errors?status=${encodeURIComponent(status)}`),
  errorDetail: (id: string) => request<Record<string, any>>(`/api/errors/detail?id=${encodeURIComponent(id)}`),
  errorAction: (body: { issue_id: string; action: 'status' | 'note'; status?: string; text?: string }) =>
    request<Record<string, any>>('/api/errors/action', { method: 'POST', body: JSON.stringify(body) }),
  logs: (q = '', level = '', traceId = '', hours = 24) =>
    request<Record<string, any>>(
      `/api/logs?q=${encodeURIComponent(q)}&level=${encodeURIComponent(level)}&trace_id=${encodeURIComponent(traceId)}&hours=${hours}`,
    ),

  feedbackStats: () => request<Record<string, any>>('/api/feedback/stats'),
  feedbackList: (status = 'all', q = '', logVerification = '') =>
    request<Record<string, any>>(
      `/api/feedback/list?status=${encodeURIComponent(status)}&q=${encodeURIComponent(q)}` +
        `&log_verification=${encodeURIComponent(logVerification)}`,
    ),
  feedbackGet: (ticketId: string) => request<Record<string, any>>(`/api/feedback/item/${encodeURIComponent(ticketId)}`),
  feedbackPatch: (ticketId: string, body: Record<string, any>) =>
    request<Record<string, any>>(`/api/feedback/item/${encodeURIComponent(ticketId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  feedbackDelete: (ticketId: string) =>
    request<Record<string, any>>(`/api/feedback/item/${encodeURIComponent(ticketId)}`, { method: 'DELETE' }),

  bundles: () => request<Record<string, any>>('/api/bundles'),
  bundleInspect: (name: string) => request<Record<string, any>>(`/api/bundles/inspect?name=${encodeURIComponent(name)}`),

  samples: (params: Record<string, string | number | undefined>, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    return request<{
      total_all: number;
      total_matched: number;
      facets: Record<string, Array<{ id: string; label?: string; count: number }>>;
      items: SampleItem[];
    }>(`/api/samples?${qs.toString()}`, { signal });
  },
  sampleDuplicates: () =>
    request<{
      exact_duplicate_groups: Array<{ kind: string; sha256: string; samples: SampleItem[] }>;
      near_duplicate_groups: Array<{ kind: string; anchor_phash: string; samples: SampleItem[] }>;
    }>('/api/samples/duplicates'),
  sampleTriage: (token: string, status: string, note = '') =>
    request<{ ok: boolean; sample: SampleItem }>(`/api/samples/${encodeURIComponent(token)}/triage`, {
      method: 'POST',
      body: JSON.stringify({ status, note }),
    }),
  samplesBatchTriage: (tokens: string[], status: string, note = '') =>
    request<{ ok: boolean; updated: number }>('/api/samples/batch-triage', {
      method: 'POST',
      body: JSON.stringify({ tokens, status, note }),
    }),
  samplesPromote: (datasetId: string, sampleTokens: string[], split = 'train') =>
    request<{ ok: boolean; promoted: number; skipped: number }>('/api/samples/promote', {
      method: 'POST',
      body: JSON.stringify({ dataset_id: datasetId, sample_tokens: sampleTokens, split }),
    }),

  datasets: () => request<{ ok: boolean; available: boolean; datasets: DatasetInfo[] }>('/api/datasets'),
  createDataset: (body: { id: string; name: string; task_type: 'yolo' | 'seg'; description?: string; classes: Array<Record<string, any>> }) =>
    request<{ ok: boolean; dataset: DatasetInfo }>('/api/datasets', { method: 'POST', body: JSON.stringify(body) }),
  updateDatasetClasses: (datasetId: string, classes: DatasetClassSpec[], baseClassesVersion?: number) =>
    request<{ ok: boolean; dataset: DatasetInfo }>(`/api/datasets/${encodeURIComponent(datasetId)}/classes`, {
      method: 'PATCH',
      body: JSON.stringify({ classes, base_classes_version: baseClassesVersion }),
    }),
  datasetItems: ({
    datasetId,
    split = '',
    status = '',
    q = '',
    offset = 0,
    limit = 60,
    signal,
    availableOnly = false,
    mine = false,
    author = '',
    sort,
    clientSessionId = '',
    locateItemId,
  }: DatasetItemsQuery) => {
    const qs = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (split) qs.set('split', split);
    if (status) qs.set('status', status);
    if (q) qs.set('q', q);
    if (availableOnly) qs.set('available_only', 'true');
    if (mine) qs.set('mine', 'true');
    if (author) qs.set('author', author);
    if (sort) qs.set('sort', sort);
    if (clientSessionId) qs.set('client_session_id', clientSessionId);
    if (locateItemId !== undefined) qs.set('locate_item_id', String(locateItemId));
    return request<DatasetItemsResponse>(
      `/api/datasets/${encodeURIComponent(datasetId)}/items?${qs.toString()}`,
      { signal },
    );
  },
  claimItem: ({ itemId, clientSessionId = '', takeoverOwn = false }: ClaimItemOptions) =>
    request<{ ok: boolean; item: DatasetItem }>(`/api/datasets/items/${itemId}/claim`, {
      method: 'POST',
      body: JSON.stringify({ client_session_id: clientSessionId, takeover_own: takeoverOwn }),
    }),
  claimNextItem: ({
    datasetId,
    clientSessionId = '',
    excludeItemId,
    status,
    afterId,
  }: ClaimNextItemOptions) => {
    const body: Record<string, unknown> = {
      client_session_id: clientSessionId,
      exclude_item_id: excludeItemId ?? null,
    };
    if (status !== undefined) body.status = status;
    if (afterId !== undefined) body.after_id = afterId;
    return request<ClaimNextItemResponse>(
      `/api/datasets/${encodeURIComponent(datasetId)}/claim-next`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  },
  releaseItem: ({ itemId, clientSessionId = '', force = false }: ReleaseItemOptions) =>
    request<{ ok: boolean; item: DatasetItem }>(`/api/datasets/items/${itemId}/release`, {
      method: 'POST',
      body: JSON.stringify({ client_session_id: clientSessionId, force }),
    }),
  submitAnnotation: (
    itemId: number,
    body: {
      boxes?: YoloBox[];
      polygons?: SegPolygon[];
      note?: string;
      as_draft?: boolean;
      auto_approve?: boolean;
      base_version?: number;
      client_session_id?: string;
      keep_lock?: boolean;
      force_overwrite?: boolean;
    },
  ) =>
    request<{ ok: boolean; annotation_id: number; version: number; item: DatasetItem }>(
      `/api/datasets/items/${itemId}/annotations`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  annotationHistory: (itemId: number) =>
    request<{ ok: boolean; item: DatasetItem; history: Array<Record<string, any>> }>(`/api/datasets/items/${itemId}/annotations`),
  rollbackAnnotation: ({ itemId, version, clientSessionId = '' }: RollbackAnnotationOptions) =>
    request<{ ok: boolean; version?: number; item: DatasetItem }>(`/api/datasets/items/${itemId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version, client_session_id: clientSessionId }),
    }),
  reviewItem: ({
    itemId,
    decision,
    note = '',
    clientSessionId = '',
    baseVersion,
    expectedStatus,
  }: ReviewItemOptions) =>
    request<{ ok: boolean; item: DatasetItem }>(`/api/datasets/items/${itemId}/review`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        note,
        client_session_id: clientSessionId,
        ...(baseVersion !== undefined ? { base_version: baseVersion } : {}),
        ...(expectedStatus !== undefined ? { expected_status: expectedStatus } : {}),
      }),
    }),
  batchDatasetItems: (
    datasetId: string,
    body: { item_ids: number[]; action: 'set_split' | 'approve' | 'reject' | 'reset_pending' | 'delete'; split?: string; note?: string },
  ) =>
    request<{
      ok: boolean;
      updated: number;
      skipped: number;
      status_counts: Record<string, number>;
      split_counts: Record<string, number>;
    }>(`/api/datasets/${encodeURIComponent(datasetId)}/items/batch`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  autoSplitDataset: (
    datasetId: string,
    body: { train_ratio: number; val_ratio: number; test_ratio: number; seed?: number; status_filter?: string },
  ) =>
    request<{ ok: boolean; updated: number; split_counts: Record<string, number> }>(
      `/api/datasets/${encodeURIComponent(datasetId)}/auto-split`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  allDatasetReleases: (datasetId = '') =>
    request<{ ok: boolean; releases: DatasetReleaseInfo[] }>(
      `/api/datasets/releases${datasetId ? `?dataset_id=${encodeURIComponent(datasetId)}` : ''}`,
    ),
  datasetReleases: (datasetId: string) =>
    request<{ ok: boolean; releases: DatasetReleaseInfo[] }>(`/api/datasets/${encodeURIComponent(datasetId)}/releases`),
  createDatasetRelease: (
    datasetId: string,
    versionOrBody:
      | string
      | { version_tag: string; export_format?: string; include_statuses?: string[]; splits?: string[] },
  ) => {
    const payload = typeof versionOrBody === 'string' ? { version_tag: versionOrBody } : versionOrBody;
    return request<{ ok: boolean; release: DatasetReleaseInfo }>(
      `/api/datasets/${encodeURIComponent(datasetId)}/releases`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },
  deleteDatasetRelease: (datasetId: string, releaseId: number) =>
    request<{ ok: boolean }>(`/api/datasets/${encodeURIComponent(datasetId)}/releases/${releaseId}`, {
      method: 'DELETE',
    }),

  mcpMeta: () => request<McpMetaResponse>('/api/mcp/meta'),
  mcpTokens: () => request<{ ok: boolean; tokens: McpTokenInfo[] }>('/api/mcp/tokens'),
  createMcpToken: (body: {
    label: string;
    scopes?: string[];
    allow_annotate?: boolean;
    expires_in_days?: number | null;
    allowed_datasets?: string[];
  }) =>
    request<{ ok: boolean; token: McpTokenInfo & { token: string } }>('/api/mcp/tokens', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateMcpToken: (
    tokenId: string,
    body: {
      label?: string;
      scopes?: string[];
      allowed_datasets?: string[];
      is_disabled?: boolean;
    },
  ) =>
    request<{ ok: boolean; token: McpTokenInfo }>(`/api/mcp/tokens/${encodeURIComponent(tokenId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  rotateMcpToken: (tokenId: string) =>
    request<{ ok: boolean; token: McpTokenInfo & { token: string } }>(
      `/api/mcp/tokens/${encodeURIComponent(tokenId)}/rotate`,
      { method: 'POST' },
    ),
  revokeMcpToken: (tokenId: string) =>
    request<{ ok: boolean }>(`/api/mcp/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' }),
  mcpMyCalls: (tokenId = '', limit = 50) =>
    request<{ ok: boolean; calls: McpCallLog[] }>(
      `/api/mcp/calls?limit=${limit}${tokenId ? `&token_id=${encodeURIComponent(tokenId)}` : ''}`,
    ),
  accessRequests: () => request<{ ok: boolean; requests: AccessRequestInfo[] }>('/api/access-requests'),
  submitAccessRequest: (requestedTier: string, reason: string) =>
    request<{ ok: boolean; request: AccessRequestInfo }>('/api/access-requests', {
      method: 'POST',
      body: JSON.stringify({ requested_tier: requestedTier, reason }),
    }),

  adminAccess: () => request<Record<string, any>>('/api/admin/access'),
  adminAccessMutate: (body: Record<string, any>) =>
    request<Record<string, any>>('/api/admin/access', { method: 'POST', body: JSON.stringify(body) }),
  adminMcp: () => request<Record<string, any>>('/api/admin/mcp'),
  adminMcpMutate: (body: Record<string, any>) =>
    request<Record<string, any>>('/api/admin/mcp', { method: 'POST', body: JSON.stringify(body) }),
  adminSync: () => request<Record<string, any>>('/api/admin/sync'),
  adminTriggerSync: (target: string) =>
    request<Record<string, any>>('/api/admin/sync', { method: 'POST', body: JSON.stringify({ target }) }),
  adminHealth: () => request<Record<string, any>>('/api/admin/health'),
  adminQuarantine: () => request<Record<string, any>>('/api/admin/curation/quarantine'),
  adminQuarantineAction: (body: { action: 'restore' | 'purge'; token: string; restore_status?: string }) =>
    request<Record<string, any>>('/api/admin/curation/quarantine', { method: 'POST', body: JSON.stringify(body) }),
  adminLocks: () => request<Record<string, any>>('/api/admin/annotations/locks'),
  adminForceUnlock: (itemId: number) =>
    request<Record<string, any>>('/api/admin/annotations/locks', { method: 'POST', body: JSON.stringify({ item_id: itemId }) }),
  adminAudit: (category = '', limit = 100, actor = '', status = '') => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (category) qs.set('category', category);
    if (actor) qs.set('actor', actor);
    if (status) qs.set('status', status);
    return request<Record<string, any>>(`/api/admin/audit?${qs.toString()}`);
  },
};

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

export function fmtNum(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return v.toLocaleString('en-US');
}

export function fmtDur(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '—';
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
  return `${(sec / 3600).toFixed(1)}h`;
}

export function fmtPp(delta: number | null | undefined, digits = 1): string {
  if (delta === null || delta === undefined || Number.isNaN(delta)) return '—';
  return `${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(digits)}pp`;
}

export function fmtEpoch(ts: number): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false });
}

export function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function datasetExportUrl(
  datasetId: string,
  opts: { format?: string; statuses?: string[]; splits?: string[] } = {},
): string {
  const qs = new URLSearchParams();
  qs.set('format', opts.format || 'standard');
  if (opts.statuses && opts.statuses.length > 0) qs.set('statuses', opts.statuses.join(','));
  if (opts.splits && opts.splits.length > 0) qs.set('splits', opts.splits.join(','));
  return `/api/datasets/${encodeURIComponent(datasetId)}/export?${qs.toString()}`;
}

export function samplesExportUrl(
  opts: { format?: 'zip' | 'csv'; triageStatus?: string; scene?: string; lighting?: string; tokens?: string[] } = {},
): string {
  const qs = new URLSearchParams();
  qs.set('format', opts.format || 'zip');
  if (opts.triageStatus) qs.set('triage_status', opts.triageStatus);
  if (opts.scene) qs.set('scene', opts.scene);
  if (opts.lighting) qs.set('lighting', opts.lighting);
  if (opts.tokens && opts.tokens.length > 0) qs.set('tokens', opts.tokens.join(','));
  return `/api/samples/export?${qs.toString()}`;
}

const API_ERROR_MESSAGES: Record<string, string> = {
  no_matching_items_for_export: '当前选择的标注状态与 Split 下没有可导出的样本，请勾选含样本的状态或先完成标注审核',
  no_matching_samples: '当前筛选条件下没有可导出的原始样本',
  release_tag_already_exists: '该版本标签已存在，请更换一个新的版本号（如 v1.1）',
  invalid_version_tag: '版本号格式无效，仅支持字母、数字、点、下划线和短横线',
  dataset_not_found: '未找到指定的数据集',
  release_not_found: '未找到对应的版本快照记录',
  release_archive_missing: '快照归档文件已丢失或尚未生成',
  approved_annotation_locked: '该已通过样本仅允许审核者或原标注者本人重新编辑',
  forbidden: '当前账号权限不足，无法执行此操作',
  unauthorized: '登录状态已失效，请刷新页面重新登录',
};

export function friendlyApiError(codeOrMsg: string): string {
  const key = String(codeOrMsg || '').trim();
  return API_ERROR_MESSAGES[key] || key || '请求失败，请稍后重试';
}

export async function downloadFileFromApi(
  url: string,
  fallbackFilename: string,
): Promise<{ ok: boolean; filename?: string; error?: string }> {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (res.status === 401) notifyUnauthorized(url);
    if (!res.ok) {
      let errCode = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        errCode = String(body?.error || body?.detail || errCode);
      } catch {
        // non-JSON error body
      }
      return { ok: false, error: friendlyApiError(errCode) };
    }
    const cd = res.headers.get('content-disposition') || '';
    const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = cd.match(/filename="?([^";]+)"?/i);
    const filename = utf8Match
      ? decodeURIComponent(utf8Match[1])
      : plainMatch
        ? plainMatch[1]
        : fallbackFilename;

    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
    return { ok: true, filename };
  } catch (err: any) {
    return { ok: false, error: friendlyApiError(err?.message || '网络异常，下载失败') };
  }
}
