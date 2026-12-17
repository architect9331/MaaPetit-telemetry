export type TierKey = 'contributor' | 'core' | 'maintainer' | 'owner';

export interface MeResponse {
  authenticated: boolean;
  public_origin: string;
  login: string;
  name: string;
  avatar_url: string;
  role: TierKey;
  tier: TierKey;
  tier_rank: number;
  tier_code: string;
  tier_label: string;
  is_admin: boolean;
  permissions: Record<string, boolean>;
  token_scopes: string[];
}

export interface FeatureDailyPoint {
  date: string;
  completed: number;
  failed: number;
  exception: number;
  stopped: number;
  effective_runs: number;
  rate: number | null;
}

export interface FeatureVersionBreakdown {
  version: string;
  total: number;
  effective_runs: number;
  completed: number;
  failed: number;
  exception: number;
  stopped: number;
  rate: number | null;
}

export interface FeatureRow {
  action: string;
  label: string;
  category: string;
  total: number;
  completed: number;
  failed: number;
  exception: number;
  stopped: number;
  early_stop?: number;
  effective_runs: number;
  effective_success_rate: number | null;
  exception_rate: number | null;
  stopped_rate: number | null;
  duration_p50_s: number | null;
  duration_avg_s: number | null;
  status: string;
  daily_series?: FeatureDailyPoint[];
  by_version?: FeatureVersionBreakdown[];
}

export interface VersionMatrixCell {
  version: string;
  total: number;
  effective_runs: number;
  completed?: number;
  failed?: number;
  exception?: number;
  stopped?: number;
  rate: number | null;
  exception_rate?: number | null;
  delta: number | null;
}

export interface DynamicPanel {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  min_rank: number;
  widgets: Array<Record<string, any>>;
}

export interface DashboardData {
  overview: {
    days: number;
    version_filter: string;
    include_unreleased: boolean;
    filtered_unreleased_events: number;
    date_range: string[];
    generated_at: string;
    total_events: number;
    unique_clients: number;
    by_kind: Record<string, number>;
    task_runs: number;
    effective_runs: number;
    completed: number;
    failed: number;
    exception: number;
    stopped: number;
    effective_success_rate: number | null;
    exception_rate: number | null;
    stopped_rate: number | null;
  };
  versions: Array<{
    version: string;
    events: number;
    unique_clients: number;
    share: number;
    effective_runs: number;
    effective_success_rate: number | null;
  }>;
  daily_trend: Array<{
    date: string;
    events: number;
    unique_clients: number;
    completed: number;
    failed: number;
    exception: number;
    stopped: number;
    effective_runs: number;
    effective_success_rate: number | null;
  }>;
  health_alerts: Array<{
    type: string;
    severity: 'critical' | 'warn';
    action: string;
    label: string;
    message: string;
    rate?: number;
    delta?: number;
    effective_runs?: number;
    version?: string;
    prev_version?: string;
  }>;
  features: FeatureRow[];
  action_details?: Record<
    string,
    {
      numeric: Array<{ key: string; label: string; samples: number; sum: number; avg: number; p50: number | null }>;
      categorical: Array<{
        key: string;
        label: string;
        values: Array<{ value: string; label: string; total: number; effective: number; success_rate: number | null }>;
      }>;
    }
  >;
  version_matrix: {
    versions: string[];
    rows: Array<{
      action: string;
      label: string;
      category: string;
      cells: VersionMatrixCell[];
    }>;
  };
  fishing?: {
    by_mode: Array<Record<string, any>>;
    by_variant: Array<Record<string, any>>;
    inland_breakdown: Record<string, any>;
  };
  tree_chopping?: {
    by_route_style: Array<Record<string, any>>;
    white_line_ab: Array<Record<string, any>>;
    white_line_by_backend: Array<Record<string, any>>;
  };
  recipe_explore?: Record<string, any>;
  auto_recovery?: Record<string, any>;
  navigation?: Array<Record<string, any>>;
  rhythm?: Record<string, any>;
  assist?: Record<string, any>;
  env: {
    samples: number;
    aspect: Record<string, number>;
    resolutions: Record<string, number>;
    gfx_preset: Record<string, number>;
    hdr: Record<string, number>;
    dpi_scale?: Record<string, number>;
    monitors?: Record<string, number>;
    os: Record<string, number>;
    os_major: Record<string, number>;
    cpu_cores: Record<string, number>;
    ort_provider: Record<string, number>;
    capture_ms_p50_median: number | null;
    capture_ms_p95_median: number | null;
    ocr_ms_p50_median: number | null;
  };
  panels: DynamicPanel[];
}

export interface DiffResponse {
  available: boolean;
  days?: number;
  versions: string[];
  base_version: string;
  target_version: string;
  overview?: {
    base_events: number;
    target_events: number;
    base_clients: number;
    target_clients: number;
    base_rate: number | null;
    target_rate: number | null;
    rate_delta: number | null;
    base_exc_rate: number | null;
    target_exc_rate: number | null;
    exc_rate_delta: number | null;
  };
  features?: Array<{
    action: string;
    label: string;
    category: string;
    base_runs: number;
    target_runs: number;
    base_rate: number | null;
    target_rate: number | null;
    rate_delta: number | null;
    base_dur_p50: number | null;
    target_dur_p50: number | null;
  }>;
  fishing?: Array<{
    mode: string;
    label: string;
    base_sessions: number;
    target_sessions: number;
    base_cph: number | null;
    target_cph: number | null;
    cph_delta: number | null;
    base_cast_rate: number | null;
    target_cast_rate: number | null;
    cast_rate_delta: number | null;
  }>;
}

export interface SampleItem {
  id: string;
  sample_id: number;
  event: string;
  event_label: string;
  scene: string;
  scene_label: string;
  lighting: string;
  lighting_label: string;
  version: string;
  ts: string;
  width: number;
  height: number;
  size_kb: number;
  sha256: string;
  phash: string;
  triage_status: 'pending' | 'keep' | 'discard' | 'quarantine';
  triage_source: string;
  triage_by: string;
  triage_note: string;
  triage_confidence: number | null;
}

export interface DatasetClassSpec {
  id: number;
  name: string;
  label: string;
  color: [number, number, number, number];
}

export interface DatasetInfo {
  id: string;
  name: string;
  description: string;
  task_type: 'yolo' | 'seg';
  classes: DatasetClassSpec[];
  classes_version?: number;
  total_items: number;
  status_counts: Record<string, number>;
  split_counts?: Record<string, number>;
  zip_filename: string;
  zip_size_bytes: number;
  zip_sha256: string;
  latest_release_id?: number | null;
}

export interface DatasetReleaseInfo {
  id: number;
  dataset_id: string;
  dataset_name?: string;
  task_type?: 'yolo' | 'seg';
  version_tag: string;
  item_count: number;
  split_counts: Record<string, number>;
  zip_filename: string;
  zip_sha256: string;
  zip_size_bytes: number;
  status: string;
  created_by: string;
  created_at: number;
}

export interface YoloBox {
  cls: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
  conf?: number;
}

export interface SegPolygon {
  id?: string;
  cls: number;
  points: Array<[number, number]>;
  conf?: number;
}

export interface BrushMaskRle {
  format: 'rle';
  width: number;
  height: number;
  data: string;
}

export interface BrushMask {
  id?: string;
  cls: number;
  conf?: number;
  mask: BrushMaskRle;
}

export interface DatasetItem {
  id: number;
  dataset_id: string;
  token: string;
  image_token: string;
  mask_token: string;
  name: string;
  split: string;
  width: number;
  height: number;
  status: 'pending' | 'annotating' | 'ai_draft' | 'in_review' | 'approved' | 'rejected';
  lock_owner: string;
  lock_session_id?: string;
  lock_expires_at: number;
  boxes: YoloBox[];
  box_count: number;
  polygons: SegPolygon[];
  polygon_count: number;
  brush_masks?: BrushMask[];
  brush_count?: number;
  annotation_version: number;
  annotation_source: string;
  annotation_author: string;
  review_note: string;
  reviewed_by: string;
}

export interface McpTokenInfo {
  id: string;
  prefix: string;
  login: string;
  label: string;
  scopes: string[];
  allowed_datasets: string[];
  is_disabled: boolean;
  call_count: number;
  last_tool: string;
  created_at: number;
  last_used_at: number;
  expires_at: number;
  revoked_at: number;
  status: 'active' | 'disabled' | 'expired' | 'revoked';
}

export interface McpScopeSpec {
  id: string;
  label: string;
  min_rank: number;
  is_write: boolean;
  description: string;
  allowed?: boolean;
}

export interface McpToolSpec {
  name: string;
  description: string;
  min_rank: number;
  max_rank?: number | null;
  required_scope: string;
  is_write: boolean;
  unlocked_by_tier: boolean;
}

export interface McpPolicy {
  global_write_enabled: boolean;
  max_active_tokens_per_user: number;
  max_token_ttl_days: number;
}

export interface McpMetaResponse {
  ok: boolean;
  tier: TierKey;
  tier_rank: number;
  tier_code: string;
  tier_label: string;
  policy: McpPolicy;
  scopes: McpScopeSpec[];
  tools: McpToolSpec[];
  datasets: Array<{ id: string; name: string; task_type: string }>;
}

export interface McpCallLog {
  id: number;
  ts: number;
  actor: string;
  target: string;
  token_id: string;
  detail: {
    ok?: boolean;
    duration_ms?: number;
    token_id?: string;
    args_keys?: string[];
  };
}

export interface AccessRequestInfo {
  id: string;
  login: string;
  current_tier: string;
  requested_tier: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewed_by: string;
  review_note: string;
  created_at: number;
}
