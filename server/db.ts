import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: "foundation",
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  personality TEXT NOT NULL DEFAULT '',
  soul TEXT NOT NULL DEFAULT '',
  avatar_type TEXT NOT NULL DEFAULT 'initial',
  avatar_color TEXT NOT NULL DEFAULT 'blue',
  avatar_path TEXT,
  model TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_versions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  soul TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_versions_bot ON bot_versions(bot_id, created_at);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'New thread',
  active_leaf_id TEXT,
  model_override TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  folder_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_bot ON threads(bot_id, updated_at);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  parent_id TEXT,
  role TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'complete',
  tool_name TEXT,
  tool_state TEXT,
  tool_duration_ms INTEGER,
  tool_summary TEXT,
  tool_output TEXT,
  edited_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0,
  token_usage TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, emoji)
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  bot_id TEXT NOT NULL,
  thread_id TEXT,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS turn_jobs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  steer_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_thread ON turn_jobs(thread_id, status);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  bot_id TEXT,
  thread_id TEXT,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  message_id UNINDEXED,
  thread_id UNINDEXED,
  bot_id UNINDEXED,
  role UNINDEXED,
  created_at UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
`,
  },
  {
    id: 2,
    name: "crew_orchestration",
    sql: `
ALTER TABLE bots ADD COLUMN is_chief INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bots ADD COLUMN manager_bot_id TEXT;
ALTER TABLE threads ADD COLUMN room_id TEXT;
CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  lead_bot_id TEXT,
  parent_id TEXT,
  instructions TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'blue',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS department_members (
  department_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (department_id, bot_id)
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  lead_bot_id TEXT,
  department_id TEXT,
  auto_route INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, bot_id)
);
CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  role TEXT NOT NULL,
  sender_bot_id TEXT,
  sender_name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text',
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_messages_room ON room_messages(room_id, created_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  objective TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 2,
  due_at INTEGER,
  parent_task_id TEXT,
  root_task_id TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  room_id TEXT,
  department_id TEXT,
  assignee_bot_id TEXT,
  reviewer_bot_id TEXT,
  author_bot_id TEXT,
  thread_id TEXT,
  result TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  rework_count INTEGER NOT NULL DEFAULT 0,
  rework_limit INTEGER NOT NULL DEFAULT 2,
  waive_review INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_root ON tasks(root_task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_bot_id, status);
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id)
);
CREATE TABLE IF NOT EXISTS task_assignments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  reasons TEXT NOT NULL DEFAULT '[]',
  chosen INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_assignments_task ON task_assignments(task_id, created_at);
CREATE TABLE IF NOT EXISTS task_checkpoints (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_checkpoints_task ON task_checkpoints(task_id, created_at);
CREATE TABLE IF NOT EXISTS task_reviews (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  reviewer_bot_id TEXT,
  verdict TEXT NOT NULL,
  rubric TEXT,
  comments TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_reviews_task ON task_reviews(task_id, created_at);
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  from_bot_id TEXT NOT NULL,
  to_bot_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'delegate',
  status TEXT NOT NULL DEFAULT 'offered',
  message TEXT NOT NULL DEFAULT '',
  parent_thread_id TEXT,
  child_thread_id TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handoffs_task ON handoffs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_handoffs_thread ON handoffs(parent_thread_id, created_at);
CREATE TABLE IF NOT EXISTS job_schedule (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  run_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_schedule_due ON job_schedule(status, run_at);
CREATE TABLE IF NOT EXISTS briefs (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  chief_bot_id TEXT NOT NULL,
  thread_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  actor_bot_id TEXT,
  task_id TEXT,
  thread_id TEXT,
  room_id TEXT,
  project_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_events(created_at);
CREATE INDEX IF NOT EXISTS idx_activity_task ON activity_events(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_activity_actor ON activity_events(actor_bot_id, created_at);
`,
  },
  {
    id: 3,
    name: "providers_tools_skills_mcp",
    sql: `
CREATE TABLE IF NOT EXISTS provider_credentials (
  id TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL,
  nonce TEXT NOT NULL,
  tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  hint TEXT NOT NULL DEFAULT '',
  last4 TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL DEFAULT 'custom',
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'openai',
  base_url TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  key_required INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  context_window INTEGER,
  max_output INTEGER,
  supports_tools INTEGER,
  supports_vision INTEGER,
  supports_reasoning INTEGER,
  supports_streaming INTEGER NOT NULL DEFAULT 1,
  input_price REAL,
  output_price REAL,
  source TEXT NOT NULL DEFAULT 'curated',
  last_checked INTEGER,
  UNIQUE(provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);
CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  latency_ms INTEGER,
  checked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_model_settings (
  thread_id TEXT PRIMARY KEY,
  model TEXT,
  helper_model TEXT,
  fallback_models TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS routing_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  decision_model TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  room_id TEXT,
  thread_id TEXT,
  input_summary TEXT NOT NULL DEFAULT '',
  chosen_bot_id TEXT,
  confidence REAL,
  reason TEXT NOT NULL DEFAULT '',
  model TEXT,
  source TEXT NOT NULL DEFAULT 'rules',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_created ON decisions(created_at);
CREATE TABLE IF NOT EXISTS tool_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS tools (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT 'read',
  description TEXT NOT NULL DEFAULT '',
  default_allowed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_tool_permissions (
  bot_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  allowed INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, tool_name)
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_job_id TEXT,
  run_id TEXT,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments TEXT NOT NULL DEFAULT '{}',
  risk TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  tool_message_id TEXT,
  resume_state TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approvals_thread ON approvals(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at);
CREATE TABLE IF NOT EXISTS approval_decisions (
  id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'owner',
  summary TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'stdio',
  command TEXT NOT NULL DEFAULT '',
  args TEXT NOT NULL DEFAULT '[]',
  url TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'stopped',
  last_error TEXT NOT NULL DEFAULT '',
  last_checked INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_tools (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  input_schema TEXT NOT NULL DEFAULT '{}',
  discovered_at INTEGER NOT NULL,
  UNIQUE(server_id, name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_server ON mcp_tools(server_id);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '0.1.0',
  tags TEXT NOT NULL DEFAULT '[]',
  use_when TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'shared',
  bot_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  current_version_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_versions (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  content TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions(skill_id, created_at);
CREATE TABLE IF NOT EXISTS bot_skills (
  bot_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, skill_id)
);
CREATE TABLE IF NOT EXISTS department_skills (
  department_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (department_id, skill_id)
);
CREATE TABLE IF NOT EXISTS context_summaries (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_start_message_id TEXT,
  source_end_message_id TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_summaries_thread ON context_summaries(thread_id, created_at);
ALTER TABLE usage_events ADD COLUMN provider_id TEXT;
ALTER TABLE usage_events ADD COLUMN provider_name TEXT;
ALTER TABLE usage_events ADD COLUMN purpose TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE usage_events ADD COLUMN cost_known INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS tool_usage (
  id TEXT PRIMARY KEY,
  bot_id TEXT,
  thread_id TEXT,
  task_id TEXT,
  tool_name TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`,
  },
  {
    id: 4,
    name: "memory_files_projects",
    sql: `
ALTER TABLE threads ADD COLUMN project_id TEXT;
ALTER TABLE tasks ADD COLUMN project_id TEXT;
CREATE TABLE IF NOT EXISTS workspace_roots (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  root_path TEXT NOT NULL,
  mounted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(kind, ref_id)
);
CREATE TABLE IF NOT EXISTS thread_folders (
  thread_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'bot_task',
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS team_folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  root_path TEXT NOT NULL,
  owner_bot_id TEXT,
  quota_bytes INTEGER NOT NULL DEFAULT 104857600,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS folder_grants (
  id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  access TEXT NOT NULL DEFAULT 'read',
  created_at INTEGER NOT NULL,
  UNIQUE(folder_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_folder_grants_folder ON folder_grants(folder_id);
CREATE TABLE IF NOT EXISTS memory_files (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(bot_id, path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_index_fts USING fts5(
  content,
  bot_id UNINDEXED,
  path UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS memory_journal (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  path TEXT NOT NULL,
  action TEXT NOT NULL,
  before_content TEXT,
  after_content TEXT,
  before_hash TEXT,
  after_hash TEXT,
  actor TEXT NOT NULL DEFAULT 'owner',
  reason TEXT NOT NULL DEFAULT '',
  thread_id TEXT,
  task_id TEXT,
  undone_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_journal_bot ON memory_journal(bot_id, created_at);
CREATE TABLE IF NOT EXISTS memory_upkeep_jobs (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  thread_id TEXT,
  status TEXT NOT NULL DEFAULT 'done',
  proposals TEXT NOT NULL DEFAULT '[]',
  applied TEXT NOT NULL DEFAULT '[]',
  log_path TEXT,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_upkeep_bot ON memory_upkeep_jobs(bot_id, created_at);
CREATE TABLE IF NOT EXISTS memory_recalls (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  thread_id TEXT,
  message_id TEXT,
  items TEXT NOT NULL DEFAULT '[]',
  tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_recalls_thread ON memory_recalls(thread_id, created_at);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'file',
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  hash TEXT NOT NULL,
  owner_bot_id TEXT,
  project_id TEXT,
  task_id TEXT,
  thread_id TEXT,
  message_id TEXT,
  folder_path TEXT,
  visibility TEXT NOT NULL DEFAULT 'workspace',
  lifecycle TEXT NOT NULL DEFAULT 'active',
  current_version_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_project ON artifacts(project_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_bot ON artifacts(owner_bot_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_artifacts_hash ON artifacts(hash);
CREATE TABLE IF NOT EXISTS artifact_versions_seed (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifact_versions_artifact ON artifact_versions_seed(artifact_id, version);
CREATE TABLE IF NOT EXISTS artifact_tags (
  artifact_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, tag)
);
CREATE TABLE IF NOT EXISTS artifact_links (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(artifact_id, kind, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_artifact_links_artifact ON artifact_links(artifact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_artifact_links_ref ON artifact_links(kind, ref_id);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  owner_bot_id TEXT,
  folder_path TEXT NOT NULL DEFAULT '',
  knowledge_scope TEXT NOT NULL DEFAULT 'project',
  deadline_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL,
  subject_type TEXT NOT NULL DEFAULT 'bot',
  subject_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, subject_type, subject_id)
);
CREATE TABLE IF NOT EXISTS project_threads (
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, thread_id)
);
CREATE TABLE IF NOT EXISTS project_tasks (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, task_id)
);
CREATE TABLE IF NOT EXISTS project_artifacts (
  project_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, artifact_id)
);
CREATE TABLE IF NOT EXISTS project_knowledge (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ref_type TEXT NOT NULL DEFAULT 'note',
  ref_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`,
  },
  {
    id: 5,
    name: "settings_security_usage_backups",
    sql: `
ALTER TABLE messages ADD COLUMN tool_input TEXT;
ALTER TABLE provider_credentials ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE provider_credentials ADD COLUMN kind TEXT NOT NULL DEFAULT 'api_key';
CREATE TABLE IF NOT EXISTS approval_policies (
  bot_id TEXT PRIMARY KEY,
  level TEXT NOT NULL DEFAULT 'ask',
  custom TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS always_allow_rules (
  id TEXT PRIMARY KEY,
  bot_id TEXT,
  thread_id TEXT,
  tool_name TEXT NOT NULL,
  pattern TEXT NOT NULL DEFAULT '',
  path_prefix TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_always_allow_scope ON always_allow_rules(bot_id, tool_name, revoked_at);
CREATE TABLE IF NOT EXISTS bot_permissions (
  bot_id TEXT PRIMARY KEY,
  tool_groups TEXT NOT NULL DEFAULT '[]',
  model_allowlist TEXT NOT NULL DEFAULT '[]',
  provider_allowlist TEXT NOT NULL DEFAULT '[]',
  max_turns INTEGER,
  max_tool_calls INTEGER,
  max_turn_ms INTEGER,
  updated_at INTEGER NOT NULL
);
ALTER TABLE usage_events ADD COLUMN task_id TEXT;
ALTER TABLE usage_events ADD COLUMN room_id TEXT;
ALTER TABLE usage_events ADD COLUMN project_id TEXT;
ALTER TABLE usage_events ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_events ADD COLUMN kind TEXT NOT NULL DEFAULT 'model';
ALTER TABLE usage_events ADD COLUMN tool_name TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_kind_created ON usage_events(kind, created_at);
CREATE TABLE IF NOT EXISTS usage_caps (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  period TEXT NOT NULL,
  token_limit INTEGER,
  usd_limit REAL,
  warn_percent INTEGER NOT NULL DEFAULT 80,
  hard_stop INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope, scope_id, period)
);
CREATE TABLE IF NOT EXISTS price_table (
  model_ref TEXT PRIMARY KEY,
  input_price REAL,
  output_price REAL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  manifest TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'running',
  backup_id TEXT,
  error TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_created ON backup_runs(started_at);
CREATE TABLE IF NOT EXISTS restore_jobs (
  id TEXT PRIMARY KEY,
  backup_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  preview TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS credential_audit (
  id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'owner',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credential_audit_id ON credential_audit(credential_id, created_at);
CREATE TABLE IF NOT EXISTS bot_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General',
  description TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS file_changes (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  message_id TEXT,
  bot_id TEXT,
  path TEXT NOT NULL,
  action TEXT NOT NULL,
  before_hash TEXT,
  after_hash TEXT,
  before_content TEXT,
  after_content TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_file_changes_thread ON file_changes(thread_id, created_at);
`,
  },
  {
    id: 6,
    name: "environments_and_browsers",
    sql: `
CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  bot_id TEXT,
  project_id TEXT,
  status TEXT NOT NULL DEFAULT 'stopped',
  spec TEXT NOT NULL DEFAULT '{}',
  external_id TEXT,
  endpoint TEXT,
  preview_url TEXT,
  workspace_dir TEXT NOT NULL DEFAULT '',
  persistent_volume_id TEXT,
  browser_profile_id TEXT,
  error TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 0,
  control_lock TEXT,
  idle_policy TEXT NOT NULL DEFAULT '{}',
  expires_at INTEGER,
  last_activity_at INTEGER,
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_environments_kind ON environments(kind, status);
CREATE TABLE IF NOT EXISTS environment_bindings (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(environment_id, bot_id)
);
CREATE INDEX IF NOT EXISTS idx_env_bindings_bot ON environment_bindings(bot_id, is_default);
CREATE TABLE IF NOT EXISTS environment_operations (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_env_operations_env ON environment_operations(environment_id, started_at);
CREATE TABLE IF NOT EXISTS environment_snapshots (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  provider_snapshot_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS environment_metrics (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  cpu_percent REAL,
  memory_mb REAL,
  disk_mb REAL,
  extra TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_env_metrics_env ON environment_metrics(environment_id, created_at);
CREATE TABLE IF NOT EXISTS environment_costs (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  estimated_usd REAL,
  currency TEXT NOT NULL DEFAULT 'USD',
  source TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_env_costs_created ON environment_costs(created_at);
CREATE TABLE IF NOT EXISTS environment_quotas (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  max_environments INTEGER,
  max_cpu REAL,
  max_memory_mb INTEGER,
  max_disk_mb INTEGER,
  max_browser_sessions INTEGER,
  monthly_budget_usd REAL,
  idle_stop_minutes INTEGER NOT NULL DEFAULT 30,
  ttl_hours INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope, scope_id)
);
CREATE TABLE IF NOT EXISTS browser_profiles (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'builtin',
  profile_dir TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'idle',
  locked_by TEXT,
  locked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_profiles_bot ON browser_profiles(bot_id);
CREATE TABLE IF NOT EXISTS browser_sessions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'builtin',
  endpoint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'starting',
  started_at INTEGER NOT NULL,
  stopped_at INTEGER,
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS browser_downloads (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  profile_id TEXT,
  bot_id TEXT,
  filename TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vps_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  ssh_user TEXT NOT NULL,
  key_secret_id TEXT NOT NULL,
  host_key_fingerprint TEXT NOT NULL DEFAULT '',
  known_hosts_path TEXT NOT NULL DEFAULT '',
  last_check TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_provider_credentials (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  secret_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS provisioning_runs (
  id TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'running',
  approval_required INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 0,
  estimated_usd REAL,
  result TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS provisioning_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  receipt TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_provisioning_steps_run ON provisioning_steps(run_id);
CREATE TABLE IF NOT EXISTS viewer_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  environment_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS environment_events (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_env_events_env ON environment_events(environment_id, created_at);
`,
  },
  {
    id: 7,
    name: "knowledge_research_integrations",
    sql: `
CREATE TABLE IF NOT EXISTS team_imports (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'markdown',
  name TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '{}',
  plan TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  schedule TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  prompt TEXT NOT NULL DEFAULT '',
  bot_id TEXT,
  project_id TEXT,
  status TEXT NOT NULL DEFAULT 'paused',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS share_packages (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'team',
  target_id TEXT,
  manifest TEXT NOT NULL DEFAULT '{}',
  files TEXT NOT NULL DEFAULT '[]',
  sha256 TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  package_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'team',
  target_id TEXT,
  label TEXT NOT NULL DEFAULT '',
  snapshot TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_links_expires ON share_links(expires_at);
CREATE TABLE IF NOT EXISTS vault_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'workspace',
  scope_id TEXT,
  ref TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL DEFAULT 'internal',
  external_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_accessed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vault_items_scope ON vault_items(scope, scope_id);
CREATE TABLE IF NOT EXISTS bitwarden_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'secrets_manager',
  server_url TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  organization_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unconfigured',
  last_error TEXT NOT NULL DEFAULT '',
  last_checked INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meeting_notes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  project_id TEXT,
  meeting_at INTEGER,
  source TEXT NOT NULL DEFAULT 'paste',
  source_name TEXT NOT NULL DEFAULT '',
  participants TEXT NOT NULL DEFAULT '[]',
  transcript TEXT NOT NULL DEFAULT '',
  transcript_format TEXT NOT NULL DEFAULT 'auto',
  summary TEXT NOT NULL DEFAULT '',
  decisions TEXT NOT NULL DEFAULT '[]',
  action_items TEXT NOT NULL DEFAULT '[]',
  risks TEXT NOT NULL DEFAULT '[]',
  open_questions TEXT NOT NULL DEFAULT '[]',
  notes_method TEXT NOT NULL DEFAULT 'rules',
  notes_model TEXT NOT NULL DEFAULT '',
  notes_edited INTEGER NOT NULL DEFAULT 0,
  artifact_id TEXT,
  calendar_event_id TEXT,
  calendar_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meeting_action_items (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  title TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  quote TEXT NOT NULL DEFAULT '',
  timestamp TEXT NOT NULL DEFAULT '',
  completed INTEGER NOT NULL DEFAULT 0,
  task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meeting_items_meeting ON meeting_action_items(meeting_id);
CREATE TABLE IF NOT EXISTS web_sources (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  final_url TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  publisher TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  published_at INTEGER,
  updated_at_source INTEGER,
  fetched_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL DEFAULT 'fetch',
  query TEXT NOT NULL DEFAULT '',
  artifact_id TEXT,
  cache_key TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_web_sources_url ON web_sources(url, fetched_at);
CREATE TABLE IF NOT EXISTS fetch_cache (
  cache_key TEXT PRIMARY KEY,
  url TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 200,
  body TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}',
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  auth_type TEXT NOT NULL DEFAULT 'none',
  base_url TEXT NOT NULL DEFAULT '',
  allowed_hosts TEXT NOT NULL DEFAULT '[]',
  auth_config TEXT NOT NULL DEFAULT '{}',
  oauth_config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'unconfigured',
  last_error TEXT NOT NULL DEFAULT '',
  last_checked INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_actions (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL,
  action_key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'GET',
  path TEXT NOT NULL DEFAULT '/',
  query TEXT NOT NULL DEFAULT '[]',
  headers TEXT NOT NULL DEFAULT '{}',
  body_template TEXT,
  parameters TEXT NOT NULL DEFAULT '{}',
  risk TEXT NOT NULL DEFAULT 'read',
  created_at INTEGER NOT NULL,
  UNIQUE(connector_id, action_key)
);
CREATE TABLE IF NOT EXISTS connector_accounts (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT 'default',
  auth_type TEXT NOT NULL DEFAULT 'none',
  status TEXT NOT NULL DEFAULT 'connected',
  scopes TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_connector_accounts_connector ON connector_accounts(connector_id);
CREATE TABLE IF NOT EXISTS connector_oauth_states (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL,
  state_hash TEXT NOT NULL UNIQUE,
  verifier_secret_id TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_runs (
  id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  project_id TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  plan TEXT NOT NULL DEFAULT '[]',
  queries TEXT NOT NULL DEFAULT '[]',
  budget TEXT NOT NULL DEFAULT '{}',
  used TEXT NOT NULL DEFAULT '{}',
  report TEXT NOT NULL DEFAULT '',
  artifact_id TEXT,
  review_required INTEGER NOT NULL DEFAULT 0,
  stop_requested INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'rules',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS research_sources (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  url TEXT NOT NULL,
  final_url TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  publisher TEXT NOT NULL DEFAULT '',
  published_at INTEGER,
  fetched_at INTEGER NOT NULL,
  freshness TEXT NOT NULL DEFAULT 'unknown',
  content_hash TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'fetch',
  quality TEXT NOT NULL DEFAULT 'unknown',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_research_sources_run ON research_sources(run_id);
CREATE TABLE IF NOT EXISTS research_claims (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  sub_question TEXT NOT NULL DEFAULT '',
  claim TEXT NOT NULL,
  quote TEXT NOT NULL DEFAULT '',
  source_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'single-source',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_research_claims_run ON research_claims(run_id);
CREATE TABLE IF NOT EXISTS knowledge_vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  obsidian_name TEXT NOT NULL DEFAULT '',
  layers TEXT NOT NULL DEFAULT '["company","projects","agents"]',
  acl TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT NOT NULL DEFAULT '',
  last_sync_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_docs (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  layer TEXT NOT NULL DEFAULT 'company',
  title TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  mtime INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  frontmatter TEXT NOT NULL DEFAULT '{}',
  missing INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL,
  UNIQUE(vault_id, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_docs_vault ON knowledge_docs(vault_id, rel_path);
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_docs_fts USING fts5(
  content,
  doc_id UNINDEXED,
  vault_id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS knowledge_doc_versions (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'owner',
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_versions_doc ON knowledge_doc_versions(vault_id, rel_path, created_at);
CREATE TABLE IF NOT EXISTS knowledge_sync_journal (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  detail TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_journal_vault ON knowledge_sync_journal(vault_id, created_at);
CREATE TABLE IF NOT EXISTS knowledge_conflicts (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  expected_hash TEXT NOT NULL DEFAULT '',
  actual_hash TEXT NOT NULL DEFAULT '',
  conflict_path TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  resolved_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_version_blobs (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
ALTER TABLE artifact_versions_seed ADD COLUMN created_by TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE artifact_versions_seed ADD COLUMN source_turn_id TEXT;
ALTER TABLE artifact_versions_seed ADD COLUMN source_tool TEXT;
ALTER TABLE artifact_versions_seed ADD COLUMN source_message_id TEXT;
ALTER TABLE artifact_versions_seed ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE artifact_versions_seed ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS mcp_apps (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  uri TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'text/html',
  html TEXT NOT NULL DEFAULT '',
  discovered_at INTEGER NOT NULL,
  UNIQUE(server_id, uri)
);
CREATE TABLE IF NOT EXISTS realtime_cache (
  cache_key TEXT PRIMARY KEY,
  response TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`,
  },
  {
    id: 8,
    name: "connected_apps_automation",
    sql: `
CREATE TABLE IF NOT EXISTS app_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  toolkit TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  external_account_id TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '[]',
  scope_type TEXT NOT NULL DEFAULT 'workspace',
  scope_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  is_default INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_accounts_provider ON app_accounts(provider, status);
CREATE TABLE IF NOT EXISTS app_oauth_states (
  id TEXT PRIMARY KEY,
  state_hash TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  toolkit TEXT NOT NULL DEFAULT '',
  account_id TEXT,
  label TEXT NOT NULL DEFAULT '',
  verifier_secret TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_tool_cache (
  provider TEXT NOT NULL,
  toolkit TEXT NOT NULL DEFAULT '',
  tools TEXT NOT NULL DEFAULT '[]',
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY(provider, toolkit)
);
CREATE TABLE IF NOT EXISTS gmail_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  archive INTEGER NOT NULL DEFAULT 0,
  mark_read INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gmail_drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  in_reply_to TEXT NOT NULL DEFAULT '',
  to_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  external_draft_id TEXT NOT NULL DEFAULT '',
  external_message_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  approved_by TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gmail_drafts_idem ON gmail_drafts(account_id, idempotency_key) WHERE idempotency_key != '';
CREATE TABLE IF NOT EXISTS calendar_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account_id TEXT,
  label TEXT NOT NULL DEFAULT '',
  caldav_url TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  principal_url TEXT NOT NULL DEFAULT '',
  calendar_url TEXT NOT NULL DEFAULT '',
  calendar_name TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  status TEXT NOT NULL DEFAULT 'unconfigured',
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calendar_events_cache (
  id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  etag TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  all_day INTEGER NOT NULL DEFAULT 0,
  raw TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  UNIQUE(calendar_id, external_id)
);
CREATE TABLE IF NOT EXISTS chat_integrations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  account_id TEXT,
  status TEXT NOT NULL DEFAULT 'unconfigured',
  bot_user_id TEXT NOT NULL DEFAULT '',
  external_tenant_id TEXT NOT NULL DEFAULT '',
  external_team_id TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '[]',
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_channels (
  id TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  external_team_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  allow_read INTEGER NOT NULL DEFAULT 1,
  allow_post INTEGER NOT NULL DEFAULT 1,
  allow_mentions INTEGER NOT NULL DEFAULT 0,
  mapping_room_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(integration_id, external_id)
);
CREATE TABLE IF NOT EXISTS chat_posts (
  id TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  external_ts TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  from_self INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_mention_links (
  id TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(integration_id, channel_id, external_message_id)
);
CREATE TABLE IF NOT EXISTS webhook_triggers (
  id TEXT PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  bot_id TEXT,
  room_id TEXT,
  project_id TEXT,
  prompt TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  secret_prefix TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  prompt_template TEXT NOT NULL DEFAULT '',
  required_fields TEXT NOT NULL DEFAULT '[]',
  last_delivery_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  http_status INTEGER NOT NULL DEFAULT 202,
  body_size INTEGER NOT NULL DEFAULT 0,
  source_ip TEXT NOT NULL DEFAULT '',
  thread_id TEXT,
  result TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_delivery_idem ON webhook_deliveries(trigger_id, delivery_key) WHERE delivery_key != '';
CREATE INDEX IF NOT EXISTS idx_webhook_delivery_trigger ON webhook_deliveries(trigger_id, created_at);
CREATE TABLE IF NOT EXISTS pause_states (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL DEFAULT '',
  paused_by TEXT NOT NULL DEFAULT 'owner',
  paused_at INTEGER NOT NULL,
  resumed_at INTEGER,
  UNIQUE(scope, scope_id)
);
CREATE TABLE IF NOT EXISTS trigger_events (
  id TEXT PRIMARY KEY,
  trigger_type TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trigger_events_trigger ON trigger_events(trigger_type, trigger_id, created_at);
CREATE TABLE IF NOT EXISTS routine_runs (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  trigger TEXT NOT NULL DEFAULT 'schedule',
  scheduled_for INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  error TEXT NOT NULL DEFAULT '',
  thread_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON routine_runs(routine_id, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_routine_runs_created ON routine_runs(created_at);
ALTER TABLE routines ADD COLUMN kind TEXT NOT NULL DEFAULT 'cron';
ALTER TABLE routines ADD COLUMN run_at INTEGER;
ALTER TABLE routines ADD COLUMN weekdays TEXT NOT NULL DEFAULT '[]';
ALTER TABLE routines ADD COLUMN interval_minutes INTEGER NOT NULL DEFAULT 60;
ALTER TABLE routines ADD COLUMN cron TEXT NOT NULL DEFAULT '';
ALTER TABLE routines ADD COLUMN catch_up TEXT NOT NULL DEFAULT 'none';
ALTER TABLE routines ADD COLUMN overlap TEXT NOT NULL DEFAULT 'skip';
ALTER TABLE routines ADD COLUMN failure_policy TEXT NOT NULL DEFAULT 'retry';
ALTER TABLE routines ADD COLUMN next_run_at INTEGER;
ALTER TABLE routines ADD COLUMN last_run_at INTEGER;
ALTER TABLE routines ADD COLUMN owner TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE routines ADD COLUMN room_id TEXT;
ALTER TABLE routines ADD COLUMN paused_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE routines ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_routines_due ON routines(status, next_run_at);
`,
  },
  {
    id: 9,
    name: "autonomy_evaluation_monitoring",
    sql: `
CREATE TABLE IF NOT EXISTS run_receipts (
  id TEXT PRIMARY KEY,
  thread_id TEXT,
  bot_id TEXT,
  bot_version INTEGER NOT NULL DEFAULT 0,
  trigger_type TEXT NOT NULL DEFAULT 'chat',
  trigger_id TEXT NOT NULL DEFAULT '',
  trigger_name TEXT NOT NULL DEFAULT '',
  trigger_snapshot TEXT NOT NULL DEFAULT '{}',
  model TEXT NOT NULL DEFAULT '',
  environment_id TEXT,
  lane TEXT NOT NULL DEFAULT 'interactive',
  status TEXT NOT NULL DEFAULT 'running',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_known INTEGER NOT NULL DEFAULT 1,
  retries INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  failed_tools INTEGER NOT NULL DEFAULT 0,
  approval_count INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT NOT NULL DEFAULT '',
  artifact_ids TEXT NOT NULL DEFAULT '[]',
  event_log_pointer INTEGER,
  input_summary TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  log_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_receipts_started ON run_receipts(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_receipts_thread ON run_receipts(thread_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_receipts_idem ON run_receipts(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key != '';
CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  line TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_logs_run ON run_logs(run_id, id);
ALTER TABLE routines ADD COLUMN model_selection TEXT NOT NULL DEFAULT '';
ALTER TABLE routines ADD COLUMN environment_id TEXT;
ALTER TABLE routines ADD COLUMN lane TEXT NOT NULL DEFAULT 'routine';
ALTER TABLE routine_runs ADD COLUMN lease_expires_at INTEGER;
ALTER TABLE routine_runs ADD COLUMN worker_id TEXT;
ALTER TABLE routine_runs ADD COLUMN lane TEXT NOT NULL DEFAULT 'routine';
ALTER TABLE routine_runs ADD COLUMN environment_id TEXT;
ALTER TABLE routine_runs ADD COLUMN model_selection TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS routine_misses (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL,
  scheduled_for INTEGER NOT NULL,
  detected_at INTEGER NOT NULL,
  policy TEXT NOT NULL DEFAULT 'none',
  action TEXT NOT NULL DEFAULT 'skipped',
  run_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  acknowledged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_routine_misses_time ON routine_misses(detected_at DESC);
CREATE TABLE IF NOT EXISTS follow_ups (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  thread_id TEXT,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by TEXT NOT NULL DEFAULT 'owner',
  result TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_follow_ups_due ON follow_ups(status, due_at);
CREATE TABLE IF NOT EXISTS proactive_rules (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_minutes INTEGER NOT NULL DEFAULT 60,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  quiet_start TEXT NOT NULL DEFAULT '',
  quiet_end TEXT NOT NULL DEFAULT '',
  max_actions_per_day INTEGER NOT NULL DEFAULT 6,
  budget_usd_per_day REAL,
  next_run_at INTEGER,
  last_run_at INTEGER,
  actions_day TEXT NOT NULL DEFAULT '',
  actions_today INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS improvement_proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'soul',
  bot_id TEXT,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  before_text TEXT NOT NULL DEFAULT '',
  after_text TEXT NOT NULL DEFAULT '',
  diff_preview TEXT NOT NULL DEFAULT '',
  expected_benefit TEXT NOT NULL DEFAULT '',
  risk TEXT NOT NULL DEFAULT '',
  affected_scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending_approval',
  evidence_count INTEGER NOT NULL DEFAULT 0,
  approved_by TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_at INTEGER,
  rolled_back_at INTEGER
);
CREATE TABLE IF NOT EXISTS proposal_evidence (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposal_evidence ON proposal_evidence(proposal_id);
CREATE TABLE IF NOT EXISTS proposal_applications (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  before_snapshot TEXT NOT NULL DEFAULT '{}',
  after_snapshot TEXT NOT NULL DEFAULT '{}',
  rolled_back_at INTEGER
);
CREATE TABLE IF NOT EXISTS hiring_proposals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  soul_draft TEXT NOT NULL DEFAULT '',
  suggested_model TEXT NOT NULL DEFAULT '',
  tools TEXT NOT NULL DEFAULT '[]',
  needs_environment INTEGER NOT NULL DEFAULT 0,
  needs_browser INTEGER NOT NULL DEFAULT 0,
  monthly_budget_usd REAL NOT NULL DEFAULT 0,
  reporting_department_id TEXT,
  project_ids TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending_approval',
  provisioning_run_id TEXT,
  bot_id TEXT,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS agent_state (
  bot_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'active',
  previous_state TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_lifecycle_events (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'owner',
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lifecycle_bot ON agent_lifecycle_events(bot_id, created_at DESC);
CREATE TABLE IF NOT EXISTS offboarding_tasks (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS eval_suites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS eval_cases (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  fixture_files TEXT NOT NULL DEFAULT '[]',
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  checks TEXT NOT NULL DEFAULT '[]',
  rubric TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eval_cases_suite ON eval_cases(suite_id);
CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  max_turns INTEGER NOT NULL DEFAULT 4,
  budget_tokens INTEGER NOT NULL DEFAULT 20000,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at INTEGER,
  finished_at INTEGER,
  error TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS eval_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  objective_pass INTEGER,
  checks TEXT NOT NULL DEFAULT '[]',
  output TEXT NOT NULL DEFAULT '',
  judge_score REAL,
  judge_model TEXT NOT NULL DEFAULT '',
  judge_rationale TEXT NOT NULL DEFAULT '',
  tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eval_results_run ON eval_results(run_id);
CREATE TABLE IF NOT EXISTS eval_ratings (
  id TEXT PRIMARY KEY,
  result_id TEXT NOT NULL,
  rating INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS metrics_rollups (
  id TEXT PRIMARY KEY,
  bucket_start INTEGER NOT NULL,
  bucket TEXT NOT NULL DEFAULT 'hour',
  metric TEXT NOT NULL,
  value REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(bucket_start, bucket, metric)
);
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL DEFAULT 'owner',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  before_summary TEXT NOT NULL DEFAULT '',
  after_summary TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL DEFAULT '',
  source_ip TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  prev_hash TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_log_source ON audit_log(source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts DESC);
`,
  },
  {
    id: 10,
    name: "workspace_experience",
    sql: `
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  working_folder TEXT NOT NULL DEFAULT '',
  department_id TEXT,
  project_id TEXT,
  knowledge_scope TEXT NOT NULL DEFAULT 'none',
  knowledge_ref TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, bot_id)
);
CREATE TABLE IF NOT EXISTS channel_rooms (
  channel_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (room_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_rooms_channel ON channel_rooms(channel_id);
CREATE TABLE IF NOT EXISTS channel_knowledge (
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, kind, ref_id)
);
ALTER TABLE threads ADD COLUMN channel_id TEXT;
CREATE TABLE IF NOT EXISTS pinned_threads (
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  pinned_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);
CREATE TABLE IF NOT EXISTS ui_layouts (
  user_id TEXT PRIMARY KEY,
  layout TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  deep_link TEXT NOT NULL DEFAULT '{}',
  read_at INTEGER,
  done_at INTEGER,
  dismissed_at INTEGER,
  notified_at INTEGER,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_type ON inbox_items(type, done_at, dismissed_at);
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT PRIMARY KEY,
  in_app INTEGER NOT NULL DEFAULT 1,
  browser INTEGER NOT NULL DEFAULT 1,
  push INTEGER NOT NULL DEFAULT 0,
  quiet_start TEXT NOT NULL DEFAULT '',
  quiet_end TEXT NOT NULL DEFAULT '',
  types TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  local INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_sent_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS bot_api_keys (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_api_keys_bot ON bot_api_keys(bot_id, created_at);
CREATE TABLE IF NOT EXISTS api_request_log (
  id TEXT PRIMARY KEY,
  key_id TEXT,
  bot_id TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  idempotency_key TEXT,
  request_hash TEXT NOT NULL DEFAULT '',
  response_summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_request_log_key ON api_request_log(key_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_request_idem ON api_request_log(key_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS screenshots (
  id TEXT PRIMARY KEY,
  thread_id TEXT,
  message_id TEXT,
  bot_id TEXT NOT NULL,
  artifact_id TEXT,
  artifact_name TEXT,
  environment_id TEXT,
  source TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  captured_at INTEGER NOT NULL,
  viewport TEXT NOT NULL DEFAULT '',
  sensitive INTEGER NOT NULL DEFAULT 1,
  redacted INTEGER NOT NULL DEFAULT 0,
  captured_by TEXT NOT NULL DEFAULT 'bot',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_screenshots_thread ON screenshots(thread_id, created_at);
CREATE TABLE IF NOT EXISTS voice_profiles (
  bot_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'browser',
  voice_id TEXT NOT NULL DEFAULT '',
  speed REAL NOT NULL DEFAULT 1,
  pitch REAL NOT NULL DEFAULT 1,
  auto_speak INTEGER NOT NULL DEFAULT 0,
  format TEXT NOT NULL DEFAULT 'mp3',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS speech_cache (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  voice_id TEXT NOT NULL DEFAULT '',
  text_hash TEXT NOT NULL,
  mime TEXT NOT NULL,
  file_name TEXT NOT NULL,
  chars INTEGER NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dictation_jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  chars INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS remote_access_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_url TEXT NOT NULL DEFAULT '',
  trusted_proxies TEXT NOT NULL DEFAULT '',
  allowed_origins TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
`,
  },
];

export function runMigrations(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
  const applied = new Set(
    (db.prepare(`SELECT id FROM schema_migrations`).all() as { id: number }[]).map((r) => r.id),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    db.exec("BEGIN");
    try {
      db.exec(m.sql);
      db.prepare(`INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)`).run(m.id, m.name, Date.now());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

export function openDb(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, "workspaces", "bots"), { recursive: true });
  mkdirSync(join(dataDir, "uploads"), { recursive: true });
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  const db = new DatabaseSync(join(dataDir, "opencrew.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  runMigrations(db);
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
