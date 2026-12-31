export type NodeKind =
  | "input"
  | "script"
  | "mcp_tool"
  | "agent_skill"
  | "agent_router"
  | "gate"
  | "condition"
  | "foreach"
  | "bot_unit";
export type EdgeKind = "control" | "data" | "rework" | "handoff" | "spawn";
export type BotArchetype = "scout" | "planner" | "worker" | "critic" | "operator" | "custom";
export type RiskLevel = "L0" | "L1" | "L2";
export type PortType =
  | "file_path"
  | "dir_path"
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "json"
  | "artifact_ref"
  | "report_ref"
  | "any";

export interface PortDef {
  key: string;
  label?: string;
  type: PortType;
  required?: boolean;
  default?: unknown;
  accept?: string[];
  enum_options?: string[];
  description?: string;
}

export interface InputFieldDef {
  key: string;
  label: string;
  type: PortType;
  required?: boolean;
  default?: unknown;
  accept?: string[];
  enum_options?: string[];
  description?: string;
}

export interface WorkspacePolicy {
  mode: "isolated" | "external_bound";
  workspace_dir_expr: string;
  readonly_paths: string[];
  writable_paths: string[];
  deny_paths: string[];
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  description: string;
  risk: RiskLevel;
  inputs: Record<string, unknown>;
  input_ports: PortDef[];
  outputs: PortDef[];
  config: Record<string, any>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  source_port?: string | null;
  target_port?: string | null;
  source_handle?: string | null;
  target_handle?: string | null;
  kind: EdgeKind;
  label?: string;
}

export interface GraphUI {
  positions: Record<string, { x: number; y: number }>;
  viewport: { x: number; y: number; zoom: number };
}

export interface BotGroupDef {
  id: string;
  name: string;
  bot_type: BotArchetype;
  member_node_ids: string[];
  allow_dynamic_members?: boolean;
  collapsed?: boolean;
  shared_tool_packs?: string[];
  shared_context_namespace?: string;
  group_policy?: Record<string, any>;
  ui_bounds?: { x: number; y: number; width: number; height: number };
}

export interface ToolPack {
  id: string;
  name: string;
  description?: string;
  version?: string;
  risk: RiskLevel;
  mcp_tools: Array<{ server_id: string; tool_names: string[] }>;
  skills: string[];
  workflows: string[];
  pinned_params?: Record<string, any>;
  rate_limit_per_min?: number;
  enabled?: boolean;
}

export interface GraphIR {
  schema_version: string;
  id: string;
  name: string;
  version: string;
  description: string;
  tags: string[];
  editable: boolean;
  source_format: "graph_json" | "python";
  session_strategy?: "isolated_per_node" | "shared_run_thread";
  canvas_mode?: "hybrid" | "bot_swarm";
  default_tool_packs?: string[];
  default_control_envelope?: Record<string, any>;
  groups?: BotGroupDef[];
  workspace_policy: WorkspacePolicy;
  nodes: GraphNode[];
  edges: GraphEdge[];
  ui: GraphUI;
}

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  node_id?: string | null;
  edge_id?: string | null;
  port_key?: string | null;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

export interface WorkflowMeta {
  id: string;
  name: string;
  description: string;
  version?: string;
  tags?: string[];
  source_format?: "graph_json" | "python";
  session_strategy?: "isolated_per_node" | "shared_run_thread";
  editable?: boolean;
  has_ai_nodes?: boolean;
  content_hash?: string;
  tools_used: string[];
  has_parallel?: boolean;
  stage_count?: number;
  default_params: Record<string, unknown>;
  params_schema?: Record<string, any>;
  steps: Array<{
    id: string;
    name: string;
    kind?: string;
    risk: RiskLevel;
    description?: string;
    depends_on?: string[];
    stage?: number;
    execution_mode?: string;
  }>;
}

export type RunStatus =
  | "PENDING"
  | "RUNNING"
  | "WAITING_AI"
  | "WAITING_HUMAN"
  | "SUCCEEDED"
  | "FAILED"
  | "REJECTED"
  | "CANCELLED";

export type StepStatus =
  | "PENDING"
  | "RUNNING"
  | "SUCCEEDED"
  | "WAITING_AI"
  | "WAITING_HUMAN"
  | "FAILED"
  | "SKIPPED"
  | "REJECTED"
  | "CANCELLED";

export interface ToolCallRecord {
  call_id: string;
  run_id: string;
  step_id: string;
  tool_id: string;
  action: string;
  mode: string;
  status: string;
  duration_ms: number;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  created_at?: string;
}

export interface StepRecord {
  step_id: string;
  name: string;
  kind?: string;
  risk: RiskLevel;
  status: StepStatus;
  attempt: number;
  rework_count?: number;
  depends_on?: string[];
  stage?: number;
  execution_mode?: string;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  output: Record<string, any>;
  tool_calls?: ToolCallRecord[];
  error?: string | null;
  suspend_reason?: string | null;
  suspend_payload?: Record<string, any>;
}

export interface ArtifactRecord {
  artifact_id: string;
  run_id: string;
  step_id: string;
  name: string;
  kind: string;
  path: string;
  cloud_safe: boolean;
  summary: string;
  created_at?: string;
}

export interface RunLogEntry {
  ts: string;
  step_id?: string | null;
  level: string;
  message: string;
}

export interface RunRecord {
  run_id: string;
  workflow_id: string;
  workflow_name?: string;
  status: RunStatus;
  trigger_source: string;
  params: Record<string, any>;
  current_step_id?: string | null;
  summary?: string;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  steps: StepRecord[];
  artifacts: ArtifactRecord[];
  logs: Array<RunLogEntry | string>;
  suspend_info?: Record<string, any>;
  graph_snapshot?: GraphIR | null;
}

export interface RunSummary {
  run_id: string;
  workflow_id: string;
  workflow_name?: string;
  status: RunStatus;
  trigger_source: string;
  current_step_id?: string | null;
  summary?: string;
  created_at: string;
  duration_ms?: number | null;
}

export type PluginSurfaceKind =
  | "dock"
  | "floating"
  | "inline"
  | "workbench"
  | "header"
  | "split_pane";
export type PluginHeaderAction = "split_pane" | "floating" | "popover" | "workbench";
export type PluginDockAction = "popover" | "split_pane" | "floating" | "workbench";
export type PluginNavPlacement =
  | "inbox"
  | "studio"
  | "programs"
  | "history"
  | "bots"
  | "plugins"
  | "memory";

export interface PluginUiConfig {
  surface?: PluginSurfaceKind[];
  renderer?: "serialkit" | "iframe" | "visio" | "client_js" | string;
  iframe_via_proxy?: boolean;
  dock_enabled?: boolean;
  dock_label?: string;
  dock_action?: PluginDockAction;
  bubble_enabled?: boolean;
  workbench_enabled?: boolean;
  nav_label?: string;
  nav_icon?: string;
  nav_after?: PluginNavPlacement;
  nav_order?: number;
  header_enabled?: boolean;
  header_icon?: string;
  header_label?: string;
  header_order?: number;
  header_action?: PluginHeaderAction;
  split_pane_enabled?: boolean;
  split_pane_title?: string;
  split_pane_default_width?: number;
  url_patterns?: string[];
  tool_prefixes?: string[];
  default_width?: number;
  default_height?: number;
}

export interface NativeWindowDockStatus {
  plugin_id: string;
  supported: boolean;
  installed: boolean;
  exe_found?: boolean;
  cli_found?: boolean;
  running: boolean;
  docked: boolean;
  visible: boolean;
  locked: boolean;
  hwnd?: number | null;
  dock_mode?: "inside" | "side_snap";
  clamped?: boolean;
  min_width?: number | null;
  min_height?: number | null;
}

export interface NativeHostFitResult {
  expanded: boolean;
  added_width_logical: number;
  work_area_capped: boolean;
}

export interface EmbeddedWebviewTab {
  tab_id: string;
  space: string;
  url: string;
  title: string;
  loading?: boolean;
  /** Reported by newer desktop hosts; `undefined` means unknown (keep history buttons enabled). */
  can_go_back?: boolean;
  can_go_forward?: boolean;
  viewport?: EmbeddedWebviewViewport;
}

export interface EmbeddedWebviewDialog {
  seq: number;
  tab_id: string;
  kind: "alert" | "confirm" | "prompt" | "beforeunload" | string;
  url: string;
  message: string;
  default_text?: string;
  accepted: boolean;
  response_text?: string | null;
  ts: number;
}

export interface EmbeddedWebviewNetworkEntry {
  kind: "fetch" | "xhr" | string;
  method: string;
  url: string;
  status: number;
  ok: boolean;
  duration_ms?: number;
  content_type?: string;
  response_excerpt?: string;
  error?: string;
  ts?: number;
}

export interface EmbeddedWebviewDownload {
  seq?: number;
  id?: number | string;
  url?: string;
  file_name?: string;
  path?: string;
  state?: "started" | "finished" | "failed";
  ts?: number;
}

export interface EmbeddedWebviewViewport {
  mode: "auto" | "fixed" | string;
  width?: number | null;
  height?: number | null;
  device_scale_factor?: number;
  mobile?: boolean;
  auto_fit?: boolean;
  effective_zoom?: number;
  slot_width?: number | null;
  slot_height?: number | null;
}

export interface EmbeddedWebviewState {
  supported: boolean;
  active_space: string;
  spaces: string[];
  active_tab_id: string | null;
  tabs: EmbeddedWebviewTab[];
  visible: boolean;
  locked: boolean;
  picker_active: boolean;
  console_error_count: number;
  viewport?: EmbeddedWebviewViewport;
  last_download?: EmbeddedWebviewDownload | null;
  downloads?: EmbeddedWebviewDownload[];
  recent_dialogs?: EmbeddedWebviewDialog[];
  dialog_policy?: "auto" | "accept" | "dismiss" | string;
}

export interface EmbeddedWebviewSnapshotElement {
  ref: string;
  role: string;
  tag: string;
  text: string;
  selector: string;
  rect: { x: number; y: number; width: number; height: number };
}

export interface EmbeddedWebviewSnapshot {
  supported?: boolean;
  tab_id: string | null;
  url: string;
  title: string;
  text: string;
  elements: EmbeddedWebviewSnapshotElement[];
  frame_texts?: Array<{ frame_index?: number; frame_id?: string; url?: string; text?: string }>;
  frame_images?: Array<{
    frame_index?: number;
    frame_id?: string;
    url?: string;
    kind?: string;
    width?: number;
    height?: number;
    data_url: string;
  }>;
}

export interface EmbeddedWebviewConsoleEntry {
  ts?: number;
  level: "log" | "info" | "warn" | "error" | "network" | string;
  message: string;
  source?: string;
  status?: number;
  url?: string;
}

export interface EmbeddedWebviewPickedElement {
  selector: string;
  tag: string;
  text: string;
  html_snippet?: string;
  url: string;
  title?: string;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface EmbeddedWebviewScreenshotResult {
  ok: boolean;
  supported?: boolean;
  filename?: string;
  width?: number;
  height?: number;
  preview_url?: string;
  error?: string;
}

export interface ComposerContextChipInput {
  id?: string;
  label: string;
  value: string;
  snippet?: string;
  kind?: "code" | "file" | "browser" | "thread";
  language?: string;
}

export type SplitPluginBadgeTone = "ok" | "warn" | "accent" | "muted";

export interface SplitPluginBadge {
  text: string;
  tone?: SplitPluginBadgeTone;
}

export interface PluginInstallMeta {
  managed?: boolean;
  install_dir?: string;
  version?: string;
  latest_version?: string | null;
  update_available?: boolean;
  source_kind?: "github" | "url" | "archive" | "local_dir" | "scaffold" | string;
  repo?: string | null;
  asset_name?: string | null;
  download_url?: string | null;
  sha256?: string | null;
  installed_at?: string | null;
}

export interface PluginInfo {
  tool_id: string;
  id?: string;
  label?: string;
  kind?: string;
  status: string;
  enabled: boolean;
  builtin?: boolean;
  is_custom?: boolean;
  live_status?: string;
  latency_ms?: number | null;
  probe_detail?: string;
  detail?: string;
  api_url?: string;
  web_url?: string;
  bridge_script?: string | null;
  client_script?: string | null;
  has_bridge?: boolean;
  has_client_bundle?: boolean;
  has_native_dock?: boolean;
  has_embedded_webview?: boolean;
  ui?: PluginUiConfig | null;
  has_mcp?: boolean;
  description?: string;
  version?: string | null;
  author?: string | null;
  homepage?: string | null;
  tags?: string[];
  bundled_skills?: string[];
  install_meta?: PluginInstallMeta | null;
}

export interface MarketplaceCatalogItem {
  id: string;
  name: string;
  name_en?: string;
  description: string;
  description_en?: string;
  author?: string;
  version: string;
  repo?: string;
  download_url?: string;
  sha256?: string;
  homepage?: string;
  license?: string;
  tags?: string[];
  capabilities?: string[];
  asset_pattern?: string;
  companion_asset_pattern?: string;
  plugin_overlay?: Record<string, unknown> | null;
  index_source?: string;
  installed?: boolean;
  enabled?: boolean;
  installed_version?: string | null;
  update_available?: boolean;
}

export interface PluginMarketplaceResponse {
  ok: boolean;
  plugins: MarketplaceCatalogItem[];
  sources: string[];
  source_statuses?: Array<{ source: string; ok: boolean; count?: number; error?: string }>;
}

export interface PluginInstallPayload {
  source: string;
  version?: string;
  sha256?: string;
  asset_pattern?: string;
  companion_asset_pattern?: string;
  plugin_overlay?: Record<string, unknown> | null;
  expected_id?: string;
  enable?: boolean;
}

export interface PluginScaffoldPayload {
  plugin_id: string;
  label?: string;
  description?: string;
  template?: "fullstack_ui_mcp" | "client_ui" | "stdio_mcp" | "python_bridge";
  target_dir?: string;
  register_now?: boolean;
  add_as_project?: boolean;
}

export interface PluginPackResponse {
  ok: boolean;
  plugin_id: string;
  version: string;
  zip_path: string;
  size_bytes: number;
  file_count: number;
  sha256: string;
  index_entry: Record<string, unknown>;
}

export interface ExternalPluginUpsertPayload {
  tool_id: string;
  label?: string;
  description?: string;
  enabled?: boolean;
  web_url?: string;
  api_url?: string;
  bridge_script?: string;
  client_script?: string;
  ui?: PluginUiConfig | null;
}

export interface ExternalPluginPatchPayload {
  enabled?: boolean;
  label?: string;
  description?: string;
  web_url?: string;
  api_url?: string;
  bridge_script?: string;
  client_script?: string;
  ui?: PluginUiConfig | null;
}

export interface AcpProviderInfo {
  provider_id: string;
  id?: string;
  label?: string;
  icon?: string | null;
  name?: string;
  description?: string;
  transport?: "acp" | "cli";
  command?: string;
  fallback_commands?: string[];
  args?: string[];
  triage_extra_args?: string[];
  env?: Record<string, string>;
  multiplex?: boolean;
  pass_mcp_servers?: boolean;
  prompt_mode?: "auto" | "arg" | "stdin";
  output_format?: "text" | "stream_json";
  model_flag?: string | null;
  models?: string[];
  default_model?: string | null;
  multi_turn_history?: boolean;
  version_args?: string[];
  startup_timeout_sec?: number;
  source?: "builtin" | "override" | "custom";
  builtin_mock?: boolean;
  available: boolean;
  installed?: boolean;
  enabled?: boolean;
  pool_warm?: boolean;
  warm_modes?: string[];
  resolved_argv?: string[] | null;
}

export interface AcpProviderUpsertPayload {
  provider_id: string;
  label?: string;
  icon?: string | null;
  description?: string;
  enabled?: boolean;
  transport: "acp" | "cli";
  command: string;
  fallback_commands?: string[];
  args?: string[];
  triage_extra_args?: string[];
  env?: Record<string, string>;
  multiplex?: boolean;
  pass_mcp_servers?: boolean;
  prompt_mode?: "auto" | "arg" | "stdin";
  output_format?: "text" | "stream_json";
  model_flag?: string | null;
  models?: string[];
  default_model?: string | null;
  multi_turn_history?: boolean;
  version_args?: string[];
  startup_timeout_sec?: number;
}

export interface AcpProviderTestResult {
  ok: boolean;
  provider_id: string;
  transport?: "acp" | "cli";
  latency_ms: number;
  agent_info?: { name?: string; title?: string; version?: string };
  config_options?: Array<{ id?: string; name?: string; currentValue?: string }>;
  supports_resume?: boolean;
  pooled?: boolean;
  error?: string;
}

export interface LockRecord {
  resource: string;
  run_id: string;
  owner_run_id?: string;
  step_id: string;
  acquired_at: string;
  expires_at?: string;
}

export interface ProbeMetrics {
  status: string;
  succeeded_steps: number;
  failed_steps: number;
  waiting_human_steps: number;
  total_steps: number;
  duration_ms: number;
  rule_hits: number;
  artifact_count: number;
}

export interface ProbeColumnSummary {
  label: string;
  dim: "base" | "invariant" | "domain" | "composed" | string;
  tree_hash: string;
  kept_base: boolean;
  fell_back: boolean;
  attempts: number;
  score: number;
  metrics: ProbeMetrics;
  diff_summary: string[];
  failure_reason?: string | null;
}

export interface HarnessProbeComparison {
  base: ProbeColumnSummary;
  invariant?: ProbeColumnSummary | null;
  domain?: ProbeColumnSummary | null;
  composed: ProbeColumnSummary;
  changed_components: string[];
  diff_preview: string;
}

export interface EvoLedger {
  ledger_id: string;
  source_run_id: string;
  workflow_id: string;
  mode: "parallel" | "sequential" | string;
  k: number;
  dry_run: boolean;
  provider_id: string;
  created_at: string;
  finished_at: string;
  total_duration_ms: number;
  total_token_cost: number;
  base_hash: string;
  final_hash: string;
  kept_base: boolean;
  proposal_id?: string | null;
  memory_id?: string | null;
  comparison: HarnessProbeComparison;
}

export interface ProposalRecord {
  proposal_id: string;
  workflow_id?: string;
  run_id?: string | null;
  kind?: string;
  title: string;
  rationale: string;
  status: string;
  target_file?: string;
  diff_preview?: string;
  payload?: Record<string, any>;
  reviewed_at?: string | null;
  review_note?: string;
  created_at: string;
}

export interface OverviewData {
  workflows: WorkflowMeta[];
  tools: Record<string, any>;
  plugins: PluginInfo[];
  acp_providers: AcpProviderInfo[];
  default_provider_id?: string;
  locks: LockRecord[];
  pending_proposals: number;
  skills_count?: number;
  inbox_count?: number;
  bots_count?: number;
  projects_count?: number;
  programs_count?: number;
  test_mode?: boolean;
}

export interface CopilotProposal {
  patch?: Record<string, any>;
  next_graph?: GraphIR;
  diff?: {
    replaced?: boolean;
    added_nodes?: string[];
    updated_nodes?: string[];
    deleted_nodes?: string[];
    added_edges?: string[];
    deleted_edges?: string[];
    node_count?: number;
    edge_count?: number;
    summary_text?: string;
  };
  validation?: ValidationResult;
  error?: string;
}

export interface CopilotMessage {
  role: "user" | "assistant" | "thought" | "error";
  content: string;
  proposal?: CopilotProposal;
  hint?: string;
  failed_prompt?: string;
  provider_id?: string;
  chips?: Array<{ kind: string; label: string; value: string }>;
}

export interface CopilotSessionState {
  session_id: string;
  provider_id: string;
  live: boolean;
  turning: boolean;
  config_options?: Array<{
    id: string;
    name: string;
    currentValue?: string;
    options?: Array<{ value: string; name: string }>;
  }>;
  messages: CopilotMessage[];
}

export interface SkillInfo {
  name: string;
  dir_name: string;
  description: string;
  source: string;
  skill_file: string;
  skill_dir: string;
  references: string[];
  scripts: string[];
}

export interface McpServerConfig {
  name: string;
  label: string;
  description: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  builtin?: boolean;
  source?: string;
}

export interface FsEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  ext?: string;
  size?: number;
}

export interface FsBrowseResult {
  current: string;
  parent: string | null;
  drives: string[];
  entries: FsEntry[];
}

export interface ChatAttachment {
  id: string;
  name: string;
  mime_type: string;
  path: string;
  url: string;
  size_bytes: number;
  previewUrl?: string;
  uploading?: boolean;
}

export interface SupervisorMessage {
  id?: string | number;
  role: string;
  content: string;
  kind?: string;
  created_at?: string;
  started_at?: string;
  meta?: Record<string, any>;
  attachments?: ChatAttachment[];
  toolCall?: {
    tool_call_id: string;
    title: string;
    kind?: string;
    status?: string;
    raw_input?: unknown;
    result_text?: string;
  };
}

export interface SupervisorPermission {
  request_id: string;
  tool_call_id?: string;
  title?: string;
  tool_title?: string;
  kind?: string;
  tool_kind?: string;
  raw_input?: Record<string, any>;
  privacy_warning?: string | null;
  purpose?: string;
  purpose_source?: string;
  action_category?: string;
  target_preview?: string | null;
  agent_rationale?: string | null;
  auto_approved?: boolean;
  options: Array<{ optionId: string; name: string; kind?: string }>;
}

export interface SupervisorSessionSummary {
  session_id: string;
  run_id: string | null;
  scope_kind?: string;
  title?: string;
  project_id?: string | null;
  cwd?: string | null;
  worktree_path?: string | null;
  step_id?: string | null;
  provider_id: string;
  supervision_mode: "triage" | "dev";
  permission_policy: string;
  status: string;
  is_live?: boolean;
  can_resume?: boolean;
  acp_session_id?: string | null;
  error?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface SessionUsageInfo {
  used?: number | null;
  size?: number | null;
  input_tokens?: number | null;
  uncached_input_tokens?: number | null;
  output_tokens?: number | null;
  cached_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  cache_hit_pct?: number | null;
  last_turn_input_tokens?: number | null;
  last_turn_uncached_input_tokens?: number | null;
  last_turn_cache_read_tokens?: number | null;
  last_turn_cache_write_tokens?: number | null;
  last_turn_cache_hit_pct?: number | null;
  last_step_input_tokens?: number | null;
  last_step_uncached_input_tokens?: number | null;
  last_step_cache_read_tokens?: number | null;
  last_step_cache_write_tokens?: number | null;
  last_step_cache_hit_pct?: number | null;
  usage_step_count?: number | null;
  cache_low_streak?: number | null;
  cum_input_tokens?: number | null;
  cum_uncached_input_tokens?: number | null;
  cum_cache_read_tokens?: number | null;
  cum_cache_write_tokens?: number | null;
  cum_output_tokens?: number | null;
  cum_total_tokens?: number | null;
  last_turn_output_tokens?: number | null;
  last_turn_thought_tokens?: number | null;
  last_turn_thought_included_in_output?: boolean | null;
  thought_included_in_output?: boolean | null;
  thought_tokens?: number | null;
  total_tokens?: number | null;
  instructions_tokens?: number | null;
  conversation_tokens?: number | null;
  auto_compact_threshold?: number | null;
  compacts_automatically?: boolean | null;
  compacted?: boolean | null;
  compaction_count?: number | null;
  last_compacted_before_tokens?: number | null;
  last_compacted_after_tokens?: number | null;
  last_compacted_source?: string | null;
  tokens_per_sec?: number | null;
  cost_usd?: number | null;
}

export interface QuotaBucket {
  id: string;
  label: string;
  left_percent?: number | null;
  used?: number | null;
  limit?: number | null;
  unit?: string;
  reset_in?: string;
  reset_at?: string;
  value_text?: string;
  sub_text?: string;
}

export interface UsageQuotaGroup {
  provider_id: string;
  group_id: string;
  label: string;
  source: string;
  updated_at?: number;
  error?: string | null;
  buckets: QuotaBucket[];
}

export interface UsageQuotaProviderConfig {
  id: string;
  label: string;
  kind: "http_json" | "command" | "manual_push";
  builtin?: boolean;
  enabled: boolean;
  description?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  json_path?: string;
  command?: string;
  args?: string[];
  timeout_sec?: number;
}

export interface QueuedPromptItem {
  id: string;
  text: string;
  preview?: string;
  attachments_count?: number;
  queued_at?: string;
}

export interface SupervisorSessionDetail extends SupervisorSessionSummary {
  live?: boolean;
  turning?: boolean;
  native_compact_supported?: boolean;
  compacting?: boolean;
  compaction_stage?: "summarizing" | "rebuilding" | "native_compact" | null;
  compaction_mode?: "auto" | "native_acp" | "handoff" | "rebuild" | null;
  queued_count?: number;
  queued_prompts?: QueuedPromptItem[];
  queue_rev?: number;
  usage?: SessionUsageInfo | null;
  config_options?: Array<{
    id: string;
    name: string;
    category?: string;
    currentValue?: string;
    options?: Array<{ value: string; name: string }>;
  }>;
  messages: SupervisorMessage[];
  events?: Array<{
    seq?: number;
    kind?: string;
    step_id?: string | null;
    payload?: Record<string, any>;
    created_at?: string;
  }>;
  pending_permissions: SupervisorPermission[];
  tool_calls?: Array<Record<string, any>>;
}

export interface InboxItem {
  id: string;
  kind: "waiting_human" | "pending_permission" | "pending_proposal" | "pending_board_decision" | "bot_failed";
  severity: "high" | "medium" | "low";
  title: string;
  summary: string;
  purpose?: string | null;
  action_category?: string | null;
  target_preview?: string | null;
  privacy_warning?: string | null;
  run_id?: string | null;
  workflow_id?: string | null;
  step_id?: string | null;
  session_id?: string | null;
  request_id?: string | null;
  proposal_id?: string | null;
  program_id?: string | null;
  review_id?: string | null;
  bot_id?: string | null;
  bot_run_id?: string | null;
  target_ref_id?: string | null;
  options?: Array<{ optionId: string; name: string; kind?: string }>;
  created_at?: string;
}

export interface ProgramDiffStats {
  added: number;
  deleted: number;
  files: number;
}

export interface ProgramGateChecks {
  status: string;
  passed: number;
  total: number;
  rule_hits: number;
  detail: string;
}

export interface CrossUnitAlert {
  alert_id: string;
  severity: "P0" | "P1" | "P2" | "INFO" | string;
  title: string;
  detail: string;
  unit_ids: string[];
}

export interface ProgramSummary {
  program_id: string;
  title: string;
  goal: string;
  status: string;
  director_provider_id: string;
  orchestrator_profile_id: string;
  cross_interface_change: boolean;
  summary: string;
  alert_count: number;
  total_units: number;
  succeeded_units: number;
  blocked_units: number;
  failed_units: number;
  pending_board_reviews: number;
  created_at: string;
  updated_at: string;
  finished_at?: string | null;
}

export interface ProgramRecord {
  program_id: string;
  title: string;
  goal: string;
  status: string;
  director_provider_id: string;
  orchestrator_profile_id: string;
  shared_invariants: string[];
  cross_interface_change: boolean;
  budget_max_tokens: number;
  budget_timeout_sec: number;
  summary: string;
  alerts: CrossUnitAlert[];
  created_at: string;
  updated_at: string;
  finished_at?: string | null;
}

export interface ProgramUnit {
  unit_id: string;
  program_id: string;
  project_id: string;
  project_name: string;
  workspace_path: string;
  access_mode: string;
  worktree_path?: string | null;
  status: string;
  gate_checks: ProgramGateChecks;
  diff_stats: ProgramDiffStats;
  pending_gates: number;
  digest_summary: string;
  findings: Array<{ severity?: string; item?: string; detail?: string }>;
  last_run_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProgramSlice {
  slice_id: string;
  program_id: string;
  unit_id: string;
  slice_order: number;
  title: string;
  kind: string;
  workflow_id?: string | null;
  prompt: string;
  role: string;
  depends_on: string[];
  status: string;
  run_id?: string | null;
  session_id?: string | null;
  summary: string;
  output: Record<string, any>;
  duration_ms?: number | null;
  created_at: string;
  finished_at?: string | null;
}

export interface BoardPosition {
  role: string;
  provider_id: string;
  stance: string;
  severity: string;
  option_title: string;
  summary: string;
  risk_level: string;
  rollback_cost: string;
  token_estimate: number;
  duration_ms: number;
}

export interface BoardRoundEntry {
  round: number;
  positions: BoardPosition[];
  fuse_triggered: boolean;
  fuse_reason?: string | null;
}

export interface BoardOption {
  option_id: string;
  title: string;
  summary: string;
  supported_by: string[];
  affected_units: number;
  risk_level: string;
  rollback_cost: string;
}

export interface BoardReview {
  review_id: string;
  program_id: string;
  topic: string;
  trigger_reason: string;
  cross_project_interface: boolean;
  status: "PENDING_HUMAN" | "AUTO_CONSENSUS" | "APPROVED" | "REJECTED" | string;
  rounds_run: number;
  token_cost: number;
  duration_ms: number;
  has_p0_conflict: boolean;
  rounds: BoardRoundEntry[];
  options: BoardOption[];
  recommended_option_id?: string | null;
  selected_option_id?: string | null;
  decision_summary: string;
  decided_by?: string | null;
  review_note: string;
  memory_id?: string | null;
  created_at: string;
  decided_at?: string | null;
}

export interface ProgramL0Row {
  unit_id: string;
  project_id: string;
  project_name: string;
  workspace_path: string;
  access_mode: string;
  status: string;
  slice_progress: string;
  succeeded_slices: number;
  total_slices: number;
  gate_checks: ProgramGateChecks;
  diff_stats: ProgramDiffStats;
  pending_gates: number;
  digest_summary: string;
  collapsed_green: boolean;
  last_run_id?: string | null;
}

export interface ProgramDetail {
  program: ProgramRecord;
  units: ProgramUnit[];
  slices: ProgramSlice[];
  board_reviews: BoardReview[];
  l0_matrix: ProgramL0Row[];
}

export interface ProjectInfo {
  id: string;
  name: string;
  description: string;
  path: string;
  extra_folders?: string[];
  exists: boolean;
  is_git: boolean;
  default_branch: string;
  quick_actions: Array<{ id: string; label: string; command: string; timeout_sec?: number }>;
  disabled_mcp_servers?: string[];
  disabled_skills?: string[];
  disabled_plugins?: string[];
  rules_note?: string;
}

export interface ProjectFolderEntry {
  path: string;
  is_primary: boolean;
  exists: boolean;
  is_git: boolean;
}

export interface ProjectCapabilityRule {
  name: string;
  path: string;
  scope: "project" | "custom" | string;
  chars: number;
  estimated_tokens: number;
}

export interface ProjectCapabilitySkill {
  name: string;
  dir_name?: string;
  description: string;
  source: string;
  scope: "project" | "global" | string;
  skill_file?: string;
  skill_dir?: string;
  estimated_tokens: number;
  enabled: boolean;
  project_disabled: boolean;
}

export interface ProjectCapabilityMcp {
  name: string;
  label: string;
  description: string;
  command: string;
  builtin: boolean;
  global_enabled: boolean;
  project_disabled: boolean;
  enabled: boolean;
  estimated_tokens: number;
}

export interface ProjectCapabilityPlugin {
  id: string;
  label: string;
  description: string;
  tier: "mcp" | "web" | "bridge" | "client" | string;
  has_mcp: boolean;
  global_enabled: boolean;
  project_disabled: boolean;
  enabled: boolean;
  estimated_tokens: number;
}

export interface ProjectCapabilitiesResponse {
  project: ProjectInfo;
  folders: ProjectFolderEntry[];
  rules: ProjectCapabilityRule[];
  skills: ProjectCapabilitySkill[];
  mcp_servers: ProjectCapabilityMcp[];
  plugins: ProjectCapabilityPlugin[];
  budget: {
    rules_tokens: number;
    rules_budget: number;
    skills_tokens: number;
    mcp_tokens: number;
    plugins_tokens: number;
    other_tokens: number;
    other_budget: number;
    counts: {
      rules: number;
      skills_enabled: number;
      skills_total: number;
      mcp_enabled: number;
      mcp_total: number;
      plugins_enabled: number;
      plugins_total: number;
    };
  };
}

export interface FsPickResult {
  supported: boolean;
  cancelled: boolean;
  path: string | null;
  busy?: boolean;
  reason?: string;
}

export interface BotPrefilterConfig {
  enabled: boolean;
  filename_glob?: string | null;
  keywords: string[];
  regex?: string | null;
  min_matches: number;
  max_bytes?: number;
}

export interface BotDeliveryConfig {
  mode: "silent_log" | "gate_review" | "open_session" | string;
  session_provider_id?: string | null;
  session_project_id?: string | null;
  session_prompt_template?: string;
  notify_desktop: boolean;
}

export interface BotRunInfo {
  bot_run_id: string;
  bot_id: string;
  bot_name?: string;
  workflow_id?: string | null;
  trigger_kind: string;
  trigger_detail: string;
  status: string;
  target_kind: string;
  target_ref_id?: string | null;
  summary: string;
  error?: string | null;
  prefilter_matched?: boolean;
  prefilter_detail?: string;
  duration_ms?: number | null;
  delivery_mode?: string;
  session_id?: string | null;
  run_id?: string | null;
  gate_id?: string | null;
  is_dry_run?: boolean;
  created_at: string;
  finished_at?: string | null;
}

export interface BotInfo {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  effective_enabled: boolean;
  runtime_status?: "watching" | "cooldown" | "running" | "paused" | "error" | string;
  last_triggered_at?: string | null;
  last_heartbeat_at?: string | null;
  today_hits?: number;
  last_error?: string | null;
  trigger: {
    kind: string;
    cron?: string | null;
    watch_dir?: string | null;
    glob?: string;
    debounce_sec?: number;
    webhook_secret?: string | null;
    git_repo_dir?: string | null;
    git_branch?: string | null;
  };
  prefilter?: BotPrefilterConfig;
  target: {
    kind: string;
    workflow_id?: string | null;
    params?: Record<string, any>;
    provider_id?: string | null;
    project_id?: string | null;
    skill_id?: string | null;
    prompt_template?: string;
    use_worktree?: boolean;
  };
  delivery?: BotDeliveryConfig;
  policy: { tool_scope: string; max_steps: number; timeout_sec: number; cooldown_sec: number };
  notify_on: string[];
  recent_runs: BotRunInfo[];
}

export interface BotTemplateInfo {
  template_id: string;
  name: string;
  category: string;
  summary: string;
  config: Record<string, any>;
}

export interface BotDryRunResult {
  bot_run: BotRunInfo;
  sample_file: string;
  prefilter: {
    matched: boolean;
    match_count: number;
    detail: string;
    snippets: string[];
  };
  executed_target: boolean;
  stages: Array<{ stage: string; status: string; detail: string }>;
}

export type MemoryScope = "global" | "project" | "agent" | "episode";
export type MemoryKind = "preference" | "fact" | "decision" | "lesson" | "directive" | "episode";

export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  project_id?: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  entities: string[];
  tags: string[];
  confidence: number;
  importance: number;
  source_session_id?: string | null;
  valid_from: string;
  valid_until?: string | null;
  superseded_by?: string | null;
  is_active: boolean;
  access_count: number;
  last_accessed_at?: string | null;
  created_at: string;
  updated_at: string;
  score?: number;
}

export interface MemoryStats {
  total: number;
  active: number;
  invalidated: number;
  by_scope: Record<string, number>;
  by_kind: Record<string, number>;
  memory_dir: string;
}

export interface OrchestratorRoleBinding {
  label?: string;
  provider_id: string;
  model?: string;
  effort?: string;
  supervision_mode?: "triage" | "dev" | string;
  permission_policy?: string;
  max_concurrency?: number;
  warm_pool?: boolean;
  system_prompt?: string;
}

export interface OrchestratorGroupBinding {
  id: string;
  name: string;
  role?: string;
  provider_id: string;
  model?: string;
  effort?: string;
  supervision_mode?: "triage" | "dev" | string;
  permission_policy?: string;
  max_instances?: number;
  max_concurrency?: number;
  warm_pool?: boolean;
  system_prompt?: string;
}

export interface SwarmBoardPolicy {
  max_members: number;
  max_wakeups_total: number;
  max_wakeups_per_member: number;
  max_ping_pong_pair: number;
  wall_clock_sec: number;
  auto_worktree_for_writers: boolean;
  allow_peer_mentions: boolean;
  [key: string]: any;
}

export type SwarmBoardMemberState =
  | "spawning"
  | "working"
  | "waiting"
  | "paused"
  | "quarantined"
  | "pruned"
  | "done"
  | string;

export interface SwarmBoardMessage {
  seq: number;
  msg_id: string;
  author: string;
  kind: "brief" | "update" | "handoff" | "verdict" | "human" | "system" | string;
  mentions: string[];
  body: string;
  artifacts?: string[];
  created_at: string;
}

export interface SwarmBoardMember {
  member_name: string;
  role: string;
  group?: string | null;
  provider_id: string;
  model: string;
  supervision_mode: "triage" | "dev" | string;
  permission_policy: string;
  sub_session_id: string;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  state: SwarmBoardMemberState;
  wakeup_count: number;
  last_read_seq: number;
  last_summary: string;
  created_at: string;
  updated_at: string;
}

export interface SwarmBoardSnapshot {
  ok: boolean;
  exists?: boolean;
  scope_id: string;
  title: string;
  parent_session_id?: string | null;
  canvas_mode?: string;
  closed: boolean;
  board_seq: number;
  wakeups_used: number;
  elapsed_sec: number;
  policy: SwarmBoardPolicy;
  pair_counts: Record<string, number>;
  members: SwarmBoardMember[];
  messages: SwarmBoardMessage[];
  total_messages: number;
}

export interface SwarmBoardSummary {
  scope_id: string;
  title: string;
  parent_session_id?: string | null;
  closed: boolean;
  member_count: number;
  message_count: number;
  wakeups_used: number;
  max_wakeups_total: number;
  board_seq: number;
  board_started_ms: number;
}

export interface SwarmBoardMemberSpec {
  name?: string;
  role?: string;
  group?: string;
  provider_id?: string;
  model?: string;
  effort?: string;
  supervision_mode?: "triage" | "dev" | string;
  permission_policy?: string;
  task?: string;
  isolate_worktree?: boolean;
  tool_packs?: string[];
}

export interface SwarmBoardSpawnRequest {
  scope_id?: string;
  title?: string;
  brief: string;
  parent_session_id?: string;
  profile_id?: string;
  cwd?: string;
  project_id?: string;
  members?: SwarmBoardMemberSpec[];
  policy?: Partial<SwarmBoardPolicy>;
  pre_approved?: boolean;
  wait_for_idle_sec?: number;
}

export type SwarmBoardControlAction =
  | "pause"
  | "resume"
  | "quarantine"
  | "unquarantine"
  | "prune"
  | "close_board"
  | "reopen_board";

export interface OrchestratorProfile {
  id: string;
  name: string;
  mode: "single" | "lead_worker" | "builder_reviewer" | "role_router" | "swarm_board" | string;
  icon?: string;
  description?: string;
  lead?: { provider_id: string; supervision_mode?: string } | null;
  roles: Record<string, OrchestratorRoleBinding>;
  groups?: OrchestratorGroupBinding[];
  board_policy?: SwarmBoardPolicy;
  max_tasks_per_turn?: number;
  max_concurrency?: number;
  warm_pool?: boolean;
  auto_review_on_diff?: boolean;
  system_instruction?: string;
}

export interface OrchestratorCatalog {
  providers: Array<{
    provider_id: string;
    label: string;
    icon?: string | null;
    available: boolean;
    is_default: boolean;
    default_model?: string | null;
    model_config_option?: any;
    effort_config_option?: any;
    modes: string[];
  }>;
  default_profile: string;
  active_profile: string;
  roles: Record<string, OrchestratorRoleBinding>;
  profiles: OrchestratorProfile[];
  multi_agent_approval_enabled?: boolean;
}

// ---- R1: Unified CLI/ACP Auth Probe & Login Launcher ----
export type AuthStatusKind =
  | "authenticated"
  | "unauthenticated"
  | "unknown"
  | "mock_ready"
  | "binary_missing";

export interface AuthProviderStatus {
  target_id: string;
  provider_id?: string | null;
  label: string;
  cli_tool: string;
  binary_found: boolean;
  binary_path?: string | null;
  auth_status: AuthStatusKind | string;
  auth_method: string;
  account_hint: string;
  detail: string;
  login_command: string;
  can_launch: boolean;
  checked_at: number;
}

export interface AuthProvidersResponse {
  providers: AuthProviderStatus[];
  checked_at: number;
  test_mode?: boolean;
}

export interface BackgroundTaskItem {
  task_id: string;
  session_id?: string | null;
  project_id?: string | null;
  title: string;
  command: string;
  cwd: string;
  kind: "daemon" | "build" | "command" | "delegation" | "acp_tool" | string;
  is_daemon: boolean;
  status: "running" | "completed" | "failed" | "stopped" | string;
  source: "managed" | "acp_tool" | "delegation" | string;
  pid?: number | null;
  exit_code?: number | null;
  started_at: string;
  started_at_ms: number;
  finished_at?: string | null;
  log_path?: string | null;
  last_output: string;
  can_stop: boolean;
  sub_session_id?: string | null;
  provider_id?: string | null;
  model?: string | null;
  role?: string | null;
}

export interface DelegationItem {
  delegation_id: string;
  parent_session_id: string | null;
  sub_session_id: string | null;
  project_id?: string | null;
  role: string;
  provider_id: string;
  model?: string | null;
  status: "running" | "completed" | "failed" | "stopped" | "pending";
  prompt_preview: string;
  current_activity?: string | null;
  result_preview?: string | null;
  started_at: string;
  started_at_ms: number;
  finished_at?: string | null;
  duration_ms?: number | null;
  usage?: Record<string, any> | null;
  can_stop: boolean;
}

export interface LoginLaunchResult {
  ok: boolean;
  launched: boolean;
  mode: "mock" | "terminal" | "background" | string;
  target_id: string;
  command_preview: string;
  message: string;
  oauth_url?: string | null;
  status?: AuthProviderStatus | null;
}

// ---- R2: MainChat Width Preset ----
export interface PrivacyAuditEntry {
  id: string;
  timestamp: string;
  action: "redacted" | "blocked" | string;
  source: string;
  categories: string[];
  hit_count: number;
  preview: string;
}

export interface PrivacyAuditResponse {
  enabled: boolean;
  summary: {
    total: number;
    today: number;
    redacted_total: number;
    blocked_total: number;
    hit_total: number;
    by_category: Record<string, number>;
  };
  entries: PrivacyAuditEntry[];
}

export interface PrivacyTestResult {
  enabled: boolean;
  changed: boolean;
  hit_count: number;
  categories: string[];
  redacted_text: string;
}

export type ChatWidthPreset = "narrow" | "standard" | "wide";

// ---- R4: Active Agent & Silent Memory Extraction ----
export interface MemoryExtractionConfig {
  silent_enabled: boolean;
  schedule_mode?: "daily" | "interval" | string;
  daily_time?: string;
  interval_sec: number;
  idle_after_sec: number;
  min_new_events: number;
  mode: "agent" | "heuristic" | string;
  provider_id: string;
}

export interface SilentExtractMetrics {
  running: boolean;
  last_run_at?: number | null;
  last_trigger?: string | null;
  sessions_scanned: number;
  sessions_extracted: number;
  memories_added: number;
  memories_skipped: number;
  total_runs: number;
  last_error?: string | null;
}

export interface SilentExtractStatusResponse {
  config: MemoryExtractionConfig;
  status: SilentExtractMetrics;
}

export interface AgentExtractResponse {
  ok: boolean;
  extraction_mode: string;
  provider_id: string;
  session_id?: string | null;
  added: number;
  skipped: number;
  extracted_count: number;
  items: MemoryItem[];
  memories: MemoryItem[];
  fallback_used: boolean;
}

// ---- R5: Open Theme API ----
export interface ThemePaletteConfig {
  background: string;
  foreground: string;
  accent: string;
}

export interface ThemeCustomColorsConfig {
  light: ThemePaletteConfig;
  dark: ThemePaletteConfig;
}

export type ThemeWallpaperFit = "cover" | "contain" | "tile";
export type ThemeWallpaperScope = "all" | "chat";

export interface ThemeWallpaperConfig {
  image_url: string;
  opacity: number;
  blur_px: number;
  fit: ThemeWallpaperFit;
  scope: ThemeWallpaperScope;
  scrim: number;
}

export interface ThemeWallpaperAsset {
  filename: string;
  original_name?: string;
  url: string;
  size_bytes: number;
  mime_type?: string;
  updated_at?: number;
}

export interface ActiveThemeConfig {
  mode: "dark" | "light";
  style: "apple" | "google" | "soft" | "graphite";
  custom_theme_id?: string | null;
  custom_colors: ThemeCustomColorsConfig;
  tokens: Record<string, string>;
  wallpaper?: ThemeWallpaperConfig;
}

export interface CustomThemeDefinition {
  id: string;
  name: string;
  description: string;
  base_style: "apple" | "google" | "soft" | "graphite";
  mode: "dark" | "light";
  custom_colors: ThemeCustomColorsConfig;
  tokens: Record<string, string>;
  wallpaper?: ThemeWallpaperConfig;
  created_at: number;
  updated_at: number;
  source: "user" | "agent" | "api" | string;
}

export interface ThemesListResponse {
  built_in_styles: Array<{ id: string; label: string; description: string }>;
  built_in_modes: Array<{ id: string; label: string }>;
  allowed_tokens?: string[];
  active: ActiveThemeConfig;
  custom_themes: CustomThemeDefinition[];
  wallpapers?: ThemeWallpaperAsset[];
}

export interface HookRule {
  id: string;
  name: string;
  event: "pre_tool_use" | "post_turn" | "pre_merge" | string;
  enabled: boolean;
  project_id?: string | null;
  tool_pattern?: string | null;
  match_pattern?: string | null;
  action: "block_if_match" | "run_command" | "auto_review_diff" | string;
  command?: string | null;
  timeout_sec?: number;
  blocking?: boolean;
  only_when_diff?: boolean;
  reason?: string;
}

export interface HookRegistryData {
  schema_version: string;
  hooks: HookRule[];
}

export interface EvalCaseResult {
  case_id: string;
  name: string;
  kind: string;
  passed: boolean;
  duration_ms: number;
  tokens_used: number;
  tool_accuracy_pct: number;
  observed_status: string;
  output_preview: string;
  failure_reasons?: string[];
}

export interface EvalSuiteSummary {
  id: string;
  name: string;
  description: string;
  schema_version?: string;
  cases: Array<{ id: string; name: string; kind: string }>;
}

export interface EvalReport {
  report_id: string;
  suite_id: string;
  suite_name: string;
  provider_override?: string | null;
  created_at: string;
  total_cases: number;
  passed_cases: number;
  pass_rate_pct: number;
  avg_duration_ms: number;
  total_tokens: number;
  cost_per_success_tokens: number;
  tool_accuracy_pct: number;
  results: EvalCaseResult[];
}

export interface SandboxCapabilities {
  platform?: string;
  job_object_supported?: boolean;
  ui_restrictions_supported?: boolean;
  restricted_token_supported?: boolean;
  os_restricted_triage?: boolean;
  scrub_sensitive_env?: boolean;
  sandbox_level?: string;
}

export interface ConsolidateMemoriesResponse {
  ok: boolean;
  scanned: number;
  consolidated_count: number;
  superseded_pairs?: Array<{
    older_id: string;
    newer_id: string;
    reason: string;
    older_title?: string;
    newer_title?: string;
  }>;
}

export interface ForkSessionResponse {
  session?: SupervisorSessionDetail;
  events?: any[];
  fork?: {
    ok?: boolean;
    source_session_id?: string;
    source_title?: string;
    up_to_seq?: number | null;
    copied_events?: number;
    handoff_turns?: number;
  };
}

export interface ThreadDigestResponse {
  ok: boolean;
  session_id: string;
  title: string;
  project_id?: string | null;
  turns_count: number;
  touched_files: string[];
  digest: string;
}

export interface CompactSessionResponse {
  session?: SupervisorSessionDetail;
  events?: any[];
  compaction?: {
    ok?: boolean;
    mode?: string;
    model_summarized?: boolean;
    fallback_reason?: string | null;
    before_turns?: number;
    before_tokens?: number | null;
    kept_recent_turns?: number;
    omitted_items?: number;
    compacted_chars?: number;
    touched_files_count?: number;
    summary?: string;
    handoff_summary?: string | null;
  };
}

export interface EvolveThreadResponse {
  ok: boolean;
  dry_run: boolean;
  session_id: string;
  proposal?: ProposalRecord;
  title?: string;
  rationale?: string;
  metrics?: {
    user_turns?: number;
    tool_calls?: number;
    errors?: number;
    hook_failures?: number;
    context_pressures?: number;
  };
}

export interface AppUpdateAsset {
  id?: number | null;
  name: string;
  size: number;
  content_type: string;
  api_url: string;
  browser_download_url: string;
  expected_sha256?: string | null;
  kind: "setup_exe" | "msi" | "cli_exe" | "zip" | "dmg" | "app_tar_gz" | "pkg" | "appimage" | "deb" | "rpm" | "tar_gz" | string;
}

export interface AppUpdateConfig {
  auto_check: boolean;
  auto_download: boolean;
  include_prerelease: boolean;
  check_interval_hours: number;
  repo: string;
  preferred_asset: "setup_exe" | "msi" | "cli_exe" | string;
  skipped_version: string;
  has_custom_token: boolean;
}

export interface AppUpdateConfigPatch {
  auto_check?: boolean;
  auto_download?: boolean;
  include_prerelease?: boolean;
  check_interval_hours?: number;
  repo?: string;
  preferred_asset?: "setup_exe" | "msi" | "cli_exe";
  skipped_version?: string;
  github_token?: string;
}

export type AppUpdateLifecycleStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "installing"
  | "error";

export interface AppUpdateStatus {
  status: AppUpdateLifecycleStatus;
  current_version: string;
  repo: string;
  default_repo: string;
  auth_source: "none" | "token" | "env" | "gh_cli" | string;
  latest_version?: string | null;
  release_tag?: string | null;
  release_name?: string | null;
  release_notes?: string | null;
  release_url?: string | null;
  published_at?: string | null;
  prerelease: boolean;
  update_available: boolean;
  skipped: boolean;
  asset?: AppUpdateAsset | null;
  downloaded_bytes: number;
  total_bytes: number;
  progress_pct: number;
  speed_bps: number;
  downloaded_path?: string | null;
  verified_sha256?: string | null;
  checksum_verified: boolean;
  last_checked_at?: string | null;
  last_checked_unix?: number | null;
  error?: string | null;
  config: AppUpdateConfig;
}

export interface InstallUpdateResponse {
  ok: boolean;
  launched: boolean;
  path: string;
  asset_kind: string;
  should_quit_desktop: boolean;
}
