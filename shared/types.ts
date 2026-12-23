// Wire types shared by the OpenCrew server and browser app.

export type Role = "user" | "assistant" | "system" | "tool";

export type MessageKind = "text" | "tool" | "system" | "attachment" | "handoff" | "approval";

export interface Bot {
  id: string;
  name: string;
  role: string;
  description: string;
  personality: string;
  soul: string;
  avatarType: "initial" | "image";
  avatarColor: string;
  avatarPath: string | null;
  model: string | null;
  pinned: boolean;
  unread: boolean;
  hidden: boolean;
  archived: boolean;
  deletedAt: number | null;
  isChief: boolean;
  managerBotId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotVersion {
  id: string;
  botId: string;
  soul: string;
  createdAt: number;
}

export interface Thread {
  id: string;
  botId: string;
  title: string;
  activeLeafId: string | null;
  modelOverride: string | null;
  archived: boolean;
  pinned: boolean;
  unread: boolean;
  folderId: string | null;
  roomId: string | null;
  projectId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Attachment {
  id: string;
  messageId: string | null;
  botId: string;
  threadId: string | null;
  filename: string;
  storedName: string;
  mime: string;
  size: number;
  createdAt: number;
}

export interface Message {
  id: string;
  threadId: string;
  parentId: string | null;
  role: Role;
  kind: MessageKind;
  content: string;
  status: "complete" | "streaming" | "failed" | "cancelled" | "queued";
  toolName: string | null;
  toolState: "running" | "done" | "error" | "waiting" | null;
  toolDurationMs: number | null;
  toolSummary: string | null;
  toolOutput: string | null;
  toolInput: string | null;
  editedAt: number | null;
  pinned: boolean;
  reactions: { emoji: string; count: number; mine: boolean }[];
  attachments: Attachment[];
  screenshots?: ScreenshotInfo[];
  siblingIds: string[];
  tokenUsage: { prompt?: number; completion?: number } | null;
  createdAt: number;
  updatedAt: number;
}

export interface TurnJob {
  id: string;
  threadId: string;
  messageId: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  steerText: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SearchHit {
  messageId: string;
  threadId: string;
  threadTitle: string;
  botId: string;
  botName: string;
  role: Role;
  snippet: string;
  createdAt: number;
}

export interface ShareSnapshot {
  id: string;
  token?: string;
  threadTitle: string;
  botName: string;
  messages: { role: Role; content: string; createdAt: number }[];
  createdAt: number;
  expiresAt: number;
}

export interface ModelConfigView {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  configured: boolean;
  source: "env" | "settings" | "none";
}

export interface MeResponse {
  authenticated: boolean;
  needsSetup: boolean;
  csrfToken: string | null;
}

export interface EventEnvelope {
  id: number;
  type: string;
  data: unknown;
  createdAt: number;
}

// ── Part 2: crews, rooms, tasks, briefs, activity ─────────────

export interface Department {
  id: string;
  name: string;
  description: string;
  leadBotId: string | null;
  parentId: string | null;
  instructions: string;
  color: string;
  memberIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface Room {
  id: string;
  name: string;
  topic: string;
  instructions: string;
  leadBotId: string | null;
  departmentId: string | null;
  autoRoute: boolean;
  memberIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface RoomMessage {
  id: string;
  roomId: string;
  role: "user" | "assistant" | "system";
  senderBotId: string | null;
  senderName: string;
  content: string;
  kind: "text" | "task" | "handoff" | "system";
  meta: Record<string, unknown>;
  createdAt: number;
}

export type TaskStatus = "pending" | "ready" | "running" | "review" | "done" | "failed" | "cancelled" | "recovering";

export interface Task {
  id: string;
  title: string;
  objective: string;
  acceptanceCriteria: string;
  status: TaskStatus;
  priority: number;
  dueAt: number | null;
  parentTaskId: string | null;
  rootTaskId: string;
  depth: number;
  roomId: string | null;
  departmentId: string | null;
  projectId: string | null;
  assigneeBotId: string | null;
  reviewerBotId: string | null;
  authorBotId: string | null;
  threadId: string | null;
  result: string;
  error: string;
  reworkCount: number;
  reworkLimit: number;
  waiveReview: boolean;
  dependsOn: string[];
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface TaskCandidate {
  botId: string;
  name: string;
  role: string;
  score: number;
  reasons: string[];
}

export interface TaskAssignment {
  id: string;
  taskId: string;
  botId: string;
  score: number;
  reasons: string[];
  chosen: boolean;
  createdAt: number;
}

export interface TaskReview {
  id: string;
  taskId: string;
  reviewerBotId: string | null;
  verdict: "pass" | "rework" | "fail";
  rubric: Record<string, number> | null;
  comments: string;
  createdAt: number;
}

export interface TaskCheckpoint {
  id: string;
  taskId: string;
  runId: string;
  step: string;
  state: Record<string, unknown>;
  createdAt: number;
}

export interface Handoff {
  id: string;
  taskId: string;
  taskTitle?: string;
  fromBotId: string;
  toBotId: string;
  mode: "delegate" | "handoff";
  status: "offered" | "accepted" | "running" | "returned" | "declined" | "failed";
  message: string;
  parentThreadId: string | null;
  childThreadId: string | null;
  result: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ActivityEvent {
  id: number;
  type: string;
  actorBotId: string | null;
  actorName: string;
  taskId: string | null;
  threadId: string | null;
  roomId: string | null;
  projectId: string | null;
  summary: string;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface Brief {
  id: string;
  content: string;
  chiefBotId: string;
  chiefName: string;
  threadId: string | null;
  createdAt: number;
}

export interface BriefSettings {
  enabled: boolean;
  time: string;
  timezone: string;
  chiefBotId: string | null;
}

// ── Part 3: providers, tools, approvals, MCP, skills, context ──

export type ProviderKind = "openai" | "anthropic" | "gemini";

export interface ProviderHealth {
  status: "healthy" | "auth_failed" | "unreachable" | "rate_limited" | "error";
  message: string;
  latencyMs: number | null;
  checkedAt: number;
}

export interface ProviderInfo {
  id: string;
  name: string;
  slug: string;
  kind: ProviderKind;
  baseUrl: string;
  enabled: boolean;
  keyRequired: boolean;
  hasKey: boolean;
  keyHint: string | null;
  health: ProviderHealth | null;
  modelCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderPreset {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  keyRequired: boolean;
  description: string;
}

export interface ModelInfo {
  id: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  maxOutput: number | null;
  supportsTools: boolean | null;
  supportsVision: boolean | null;
  supportsReasoning: boolean | null;
  supportsStreaming: boolean;
  inputPrice: number | null;
  outputPrice: number | null;
  source: string;
  lastChecked: number | null;
  available: boolean;
  unavailableReason: string | null;
  isDefault: boolean;
}

export interface ThreadModelSettings {
  threadId: string;
  model: string | null;
  helperModel: string | null;
  fallbackModels: string[];
}

export interface RoutingSettings {
  decisionModel: string | null;
}

export interface DecisionRecord {
  id: string;
  kind: string;
  roomId: string | null;
  threadId: string | null;
  inputSummary: string;
  chosenBotId: string | null;
  confidence: number | null;
  reason: string;
  model: string | null;
  source: string;
  createdAt: number;
}

export type ToolRisk = "read" | "write" | "execute" | "network" | "destructive";

export interface ToolCatalogItem {
  name: string;
  description: string;
  group: string;
  risk: ToolRisk;
  defaultAllowed: boolean;
  allowed?: boolean;
  source: "builtin" | "mcp";
  serverId?: string;
  serverName?: string;
  mcpToolId?: string;
}

export interface BotToolsView {
  tools: ToolCatalogItem[];
  bridgeEnabled: boolean;
}

export interface Approval {
  id: string;
  threadId: string;
  turnJobId: string | null;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  risk: ToolRisk;
  status: "pending" | "allowed" | "denied" | "cancelled" | "expired";
  note: string;
  toolMessageId: string | null;
  createdAt: number;
  decidedAt: number | null;
  expiresAt: number | null;
}

export interface McpTool {
  id: string;
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  discoveredAt: number;
}

export interface McpServer {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string[];
  url: string;
  enabled: boolean;
  status: "stopped" | "starting" | "healthy" | "auth_needed" | "failing";
  lastError: string;
  lastChecked: number | null;
  hasEnv: boolean;
  hasHeaders: boolean;
  tools: McpTool[];
  createdAt: number;
  updatedAt: number;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  version: string;
  tags: string[];
  useWhen: string;
  content: string;
  scope: "shared" | "bot";
  botId: string | null;
  status: "draft" | "published";
  currentVersionId: string | null;
  botIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface SkillVersion {
  id: string;
  skillId: string;
  version: string;
  content: string;
  meta: Record<string, unknown>;
  status: "draft" | "published";
  note: string;
  createdAt: number;
}

export interface ContextSummary {
  id: string;
  threadId: string;
  summary: string;
  sourceStartMessageId: string | null;
  sourceEndMessageId: string | null;
  messageCount: number;
  tokens: number;
  model: string;
  createdAt: number;
}

export interface ContextInfo {
  summary: ContextSummary | null;
  budgetTokens: number;
  reserveTokens: number;
  estimatedHistoryTokens: number;
  messageCount: number;
  protectedCount: number;
  modelLabel: string;
}

// ── Part 4: folders, memory, artifacts, projects ──────────────

export type FolderGrantAccess = "read" | "write" | "admin";
export type FolderGrantSubject = "bot" | "department" | "user" | "team";

export interface FolderEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
  modifiedAt: number;
}

export interface FolderView {
  path: string;
  displayPath: string;
  mounted: boolean;
  kind: "bot" | "thread" | "project" | "team";
  stats: { files: number; folders: number; bytes: number };
  entries: FolderEntry[];
}

export interface ThreadFolderView {
  threadId: string;
  bound: boolean;
  kind: "project_task" | "bot_task" | "custom" | null;
  path: string | null;
  effectivePath: string;
  effectiveLabel: string;
}

export interface TeamFolderGrant {
  id: string;
  folderId: string;
  subjectType: FolderGrantSubject;
  subjectId: string;
  access: FolderGrantAccess;
  createdAt: number;
}

export interface TeamFolder {
  id: string;
  name: string;
  description: string;
  rootPath: string;
  ownerBotId: string | null;
  quotaBytes: number;
  usedBytes: number;
  fileCount: number;
  grants: TeamFolderGrant[];
  createdAt: number;
  updatedAt: number;
}

export interface MemoryFileInfo {
  path: string;
  hash: string;
  size: number;
  updatedAt: number;
  isMain: boolean;
}

export interface MemoryJournalEntry {
  id: string;
  botId: string;
  path: string;
  action: string;
  beforeHash: string | null;
  afterHash: string | null;
  actor: string;
  reason: string;
  threadId: string | null;
  taskId: string | null;
  undoneBy: string | null;
  createdAt: number;
  beforeContent?: string | null;
  afterContent?: string | null;
}

export interface MemoryRecallItem {
  path: string;
  excerpt: string;
  source: "memory" | "project";
}

export interface MemoryRecallRecord {
  id: string;
  botId: string;
  threadId: string | null;
  messageId: string | null;
  items: MemoryRecallItem[];
  tokens: number;
  createdAt: number;
}

export interface MemoryUpkeepFact {
  path: string;
  text: string;
  quote: string;
  note?: string;
}

export interface MemoryUpkeepJob {
  id: string;
  botId: string;
  threadId: string | null;
  status: "done" | "failed";
  proposals: MemoryUpkeepFact[];
  applied: { path: string; text: string }[];
  rejected: { text: string; reason: string }[];
  logPath: string | null;
  error: string;
  createdAt: number;
  finishedAt: number | null;
}

export type ArtifactKind = "text" | "markdown" | "image" | "pdf" | "data" | "archive" | "document" | "chat_export" | "task_output" | "other";

export interface ArtifactLink {
  id: string;
  kind: string;
  refId: string;
  createdAt: number;
}

export interface Artifact {
  id: string;
  name: string;
  kind: ArtifactKind;
  mime: string;
  size: number;
  hash: string;
  ownerBotId: string | null;
  projectId: string | null;
  taskId: string | null;
  threadId: string | null;
  messageId: string | null;
  folderPath: string | null;
  visibility: string;
  lifecycle: "active" | "archived" | "deleted";
  currentVersionId: string | null;
  version: number;
  tags: string[];
  links: ArtifactLink[];
  createdAt: number;
  updatedAt: number;
}

export interface ArtifactPreview {
  type: "text" | "image" | "unsupported";
  content?: string;
  url?: string;
  truncated?: boolean;
  note?: string;
}



export interface ArtifactVersion {
  id: string;
  artifactId: string;
  version: number;
  hash: string;
  size: number;
  mime: string;
  note: string;
  label: string;
  createdBy: string;
  sourceTurnId: string | null;
  sourceTool: string | null;
  sourceMessageId: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
  current?: boolean;
}

export interface ArtifactDetail {
  artifact: Artifact;
  preview: ArtifactPreview;
  versions: ArtifactVersion[];
}

export interface Project {
  id: string;
  name: string;
  description: string;
  instructions: string;
  status: "active" | "paused" | "completed" | "archived";
  ownerBotId: string | null;
  folderPath: string;
  knowledgeScope: "project" | "bot";
  deadlineAt: number | null;
  memberBotIds: string[];
  memberDepartmentIds: string[];
  threadIds: string[];
  taskIds: string[];
  artifactIds: string[];
  knowledge: { id: string; refType: string; refId: string | null; title: string; content: string; createdAt: number }[];
  createdAt: number;
  updatedAt: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  description: string;
  status: Project["status"];
  deadlineAt: number | null;
  ownerBotId: string | null;
  memberBotIds: string[];
  openTasks: number;
  totalTasks: number;
  threadCount: number;
  artifactCount: number;
  createdAt: number;
  updatedAt: number;
}

// ── Part 5: settings, security, usage, backups, diagnostics ──

export type ApprovalLevel = "ask" | "auto_edits" | "full" | "custom";
export type ApprovalRiskAction = "auto" | "ask" | "deny";

export interface ApprovalPolicyView {
  botId: string;
  level: ApprovalLevel;
  custom: Partial<Record<ToolRisk, ApprovalRiskAction>> & Record<string, ApprovalRiskAction>;
  updatedAt: number;
}

export interface AlwaysAllowRule {
  id: string;
  botId: string | null;
  botName: string | null;
  threadId: string | null;
  toolName: string;
  pattern: string;
  pathPrefix: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  status: "active" | "expired" | "revoked";
}

export interface BotPermissionsView {
  botId: string;
  toolGroups: string[];
  modelAllowlist: string[];
  providerAllowlist: string[];
  maxTurns: number | null;
  maxToolCalls: number | null;
  maxTurnMs: number | null;
  updatedAt: number;
}

export interface ActiveModelView {
  threadId: string;
  busy: boolean;
  activeModel: string | null;
  nextModel: string | null;
}

export interface CredentialInfo {
  id: string;
  providerId: string;
  providerName: string;
  name: string;
  kind: string;
  configured: boolean;
  hint: string | null;
  keyVersion: number | null;
  updatedAt: number | null;
  health: ProviderHealth | null;
}

export interface CredentialAuditEntry {
  id: string;
  credentialId: string;
  action: string;
  detail: string;
  actor: string;
  createdAt: number;
}

export interface MasterKeyStatus {
  available: boolean;
  source: "env" | "file" | "missing";
  keyVersion: number;
  filePresent: boolean;
  warnings: string[];
}

export interface UsageCap {
  id: string;
  scope: "workspace" | "bot" | "thread";
  scopeId: string;
  scopeName: string;
  period: "daily" | "monthly";
  tokenLimit: number | null;
  usdLimit: number | null;
  warnPercent: number;
  hardStop: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UsageCapState {
  cap: UsageCap;
  tokens: number;
  usd: number;
  unknownPricingCalls: number;
  tokenPercent: number | null;
  usdPercent: number | null;
  state: "ok" | "warning" | "blocked";
  message: string;
}

export interface UsageSummary {
  generatedAt: number;
  period: "daily" | "monthly";
  totals: { calls: number; toolCalls: number; promptTokens: number; completionTokens: number; tokens: number; usd: number; unknownPricingCalls: number };
  caps: UsageCapState[];
  byBot: { botId: string | null; botName: string; tokens: number; usd: number; calls: number }[];
  recent: UsageLedgerRow[];
}

export interface UsageLedgerRow {
  id: string;
  kind: "model" | "tool";
  botId: string | null;
  botName: string;
  threadId: string | null;
  taskId: string | null;
  roomId: string | null;
  projectId: string | null;
  providerName: string | null;
  model: string | null;
  toolName: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
  costKnown: boolean;
  purpose: string;
  createdAt: number;
}

export interface PriceRow {
  modelRef: string;
  displayName: string;
  inputPrice: number | null;
  outputPrice: number | null;
  source: "model" | "override";
  updatedAt: number | null;
}

export interface StorageBreakdownItem {
  key: string;
  label: string;
  bytes: number;
  files: number;
  note: string;
}

export interface BackupSettings {
  schedule: "off" | "daily" | "weekly";
  destination: string;
  retention: number;
  nextRunAt: number | null;
}

export interface StorageInfo {
  dataDir: string;
  totalBytes: number;
  breakdown: StorageBreakdownItem[];
  backupSettings: BackupSettings;
  masterKey: MasterKeyStatus;
}

export interface BackupInfo {
  id: string;
  name: string;
  kind: string;
  size: number;
  sha256: string;
  includesCredentials: boolean;
  encryptedSecrets: boolean;
  schemaVersion: number;
  createdAt: number;
  filePath: string;
}

export interface RestorePreview {
  backupId: string;
  valid: boolean;
  compatible: boolean;
  error: string | null;
  manifest: {
    app: string;
    format: number;
    schemaVersion: number;
    createdAt: number;
    includesCredentials: boolean;
    encryptedSecrets: boolean;
    fileCount: number;
    files: { path: string; size: number; sha256: string }[];
  } | null;
  currentSchemaVersion: number;
  willReplace: { database: boolean; files: string[]; credentials: boolean };
  excluded: string[];
  warnings: string[];
}

export interface DiagnosticsCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  message: string;
  data?: Record<string, unknown>;
}

export interface DiagnosticsReport {
  generatedAt: number;
  ok: boolean;
  schemaVersion: number;
  checks: DiagnosticsCheck[];
  logs: { total: number; errors: number };
}

export interface LogEntry {
  ts: number;
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  meta: Record<string, unknown>;
}

export interface BotPreset {
  id: string;
  name: string;
  category: string;
  description: string;
  role: string;
  personality: string;
  soul: string;
  toolGroups: string[];
  approvalLevel: ApprovalLevel;
  avatarColor: string;
  model: string | null;
}

export interface WizardOptions {
  name: string;
  role: string;
  title: string;
  personality: string;
  soul: string;
  starterInstructions: string;
  model: string | null;
  tools: string[];
  toolGroups: string[];
  avatarColor: string;
}

export interface WizardResult {
  options: WizardOptions;
  model: string;
  warning: string | null;
}

export interface InspectorTurnSummary {
  messageId: string;
  createdAt: number;
  status: string;
  preview: string;
  model: string | null;
  tokens: number;
  toolCount: number;
  errorCount: number;
  approvalCount: number;
}

export interface InspectorToolCall {
  messageId: string;
  toolName: string;
  state: string;
  summary: string;
  input: Record<string, unknown> | null;
  output: string | null;
  durationMs: number | null;
  createdAt: number;
}

export interface InspectorApproval {
  id: string;
  toolName: string;
  decision: string;
  note: string;
  createdAt: number;
  decidedAt: number | null;
  toolMessageId: string | null;
}

export interface InspectorFileChange {
  id: string;
  path: string;
  action: string;
  beforeHash: string | null;
  afterHash: string | null;
  beforeContent: string | null;
  afterContent: string | null;
  createdAt: number;
  messageId: string | null;
}

export interface InspectorArtifact {
  id: string;
  name: string;
  kind: string;
  size: number;
  createdAt: number;
}

export interface InspectorUsage {
  model: string | null;
  providerName: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
  costKnown: boolean;
  purpose: string;
  createdAt: number;
}

export interface InspectorTurnDetail {
  threadId: string;
  turn: {
    messageId: string;
    content: string;
    status: string;
    createdAt: number;
    finishedAt: number | null;
    promptTokens: number;
    completionTokens: number;
  };
  tools: InspectorToolCall[];
  approvals: InspectorApproval[];
  fileChanges: InspectorFileChange[];
  artifacts: InspectorArtifact[];
  usage: InspectorUsage[];
  context: ContextInfo | null;
  errors: string[];
  redacted: boolean;
}

export interface InspectorThreadView {
  threadId: string;
  botId: string;
  botName: string;
  modelLabel: string;
  turns: InspectorTurnSummary[];
  hasMore: boolean;
  nextBefore: number | null;
  context: ContextInfo | null;
  totals: { tokens: number; costUsd: number; unknownPricingCalls: number; toolCalls: number };
}

// ── Batch 2 Part 1: Agent computers, environments and browsers ──

export type EnvironmentKind = "local" | "container" | "cloud" | "vps";
export type BrowserMode = "builtin" | "hosted";

export interface EnvCapabilities {
  desktop: boolean;
  shell: boolean;
  screenshot: boolean;
  input: boolean;
  browser: boolean;
  persistentDisk: boolean;
  snapshot: boolean;
  metrics: boolean;
}

export interface EnvControlLock {
  owner: string;
  acquiredAt: number;
  until: number;
}

export interface EnvironmentInfo {
  id: string;
  name: string;
  kind: string;
  botId: string | null;
  projectId: string | null;
  status: string;
  spec: Record<string, unknown>;
  externalId: string | null;
  endpoint: string | null;
  previewUrl: string | null;
  workspaceDir: string;
  persistentVolumeId: string | null;
  browserProfileId: string | null;
  error: string;
  paused: boolean;
  controlLock: EnvControlLock | null;
  idlePolicy: { idleStopMinutes?: number | null; ttlHours?: number | null };
  expiresAt: number | null;
  lastActivityAt: number | null;
  lastHeartbeatAt: number | null;
  createdAt: number;
  updatedAt: number;
  costEstimateUsdPerHour: number | null;
}

export interface EnvironmentProviderStatus {
  kind: string;
  label: string;
  available: boolean;
  reason: string;
  requiresOptIn: boolean;
  capabilities: EnvCapabilities;
  details: Record<string, unknown>;
}

export interface EnvironmentSettingsView {
  localEnabled: boolean;
  allowLocalUrls: boolean;
  dockerBin: string;
  containerImage: string;
  cloudProvider: string;
  cloudTokenConfigured: boolean;
  hostedBrowserTokenConfigured: boolean;
  hostedBrowserUrl: string;
  browserExecutable: string;
}

export interface EnvironmentEvent {
  id: string;
  environmentId: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface EnvironmentSnapshot {
  id: string;
  environmentId: string;
  providerSnapshotId: string;
  label: string;
  createdAt: number;
}

export interface EnvironmentOperation {
  id: string;
  environmentId: string;
  action: string;
  status: string;
  detail: string;
  startedAt: number;
  finishedAt: number | null;
}

export interface EnvironmentMetric {
  id: string;
  environmentId: string;
  cpuPercent: number | null;
  memoryMb: number | null;
  diskMb: number | null;
  extra: Record<string, unknown>;
  createdAt: number;
}

export interface EnvironmentDetail {
  environment: EnvironmentInfo;
  snapshots: EnvironmentSnapshot[];
  operations: EnvironmentOperation[];
  events: EnvironmentEvent[];
  metrics: EnvironmentMetric[];
}

export interface EnvironmentQuota {
  id?: string;
  scope: "workspace" | "bot";
  scopeId: string;
  maxEnvironments: number | null;
  maxCpu: number | null;
  maxMemoryMb: number | null;
  maxDiskMb: number | null;
  maxBrowserSessions: number | null;
  monthlyBudgetUsd: number | null;
  idleStopMinutes: number;
  ttlHours: number | null;
  updatedAt?: number;
}

export interface EnvironmentCostRow {
  id: string;
  environmentId: string;
  provider: string;
  periodStart: number;
  periodEnd: number;
  estimatedUsd: number | null;
  currency: string;
  source: string;
  createdAt: number;
}

export interface EnvironmentCostSummary {
  monthStart: number;
  monthUsd: number;
  unknownRows: number;
  rows: EnvironmentCostRow[];
  byEnvironment: { environmentId: string; name: string; usd: number; unknown: boolean }[];
  budget: { monthlyBudgetUsd: number | null; usedUsd: number; blocked: boolean };
}

export interface BrowserProfile {
  id: string;
  botId: string;
  name: string;
  mode: string;
  status: string;
  lockedBy: string | null;
  lockedAt: number | null;
  createdAt: number;
  updatedAt: number;
  session: BrowserSession | null;
  downloads: BrowserDownload[];
}

export interface BrowserSession {
  id: string;
  profileId: string;
  botId: string;
  mode: string;
  endpoint: string;
  status: string;
  startedAt: number;
  stoppedAt: number | null;
  lastError: string;
}

export interface BrowserDownload {
  id: string;
  sessionId: string | null;
  profileId: string | null;
  botId: string | null;
  filename: string;
  path: string;
  size: number;
  createdAt: number;
}

export interface VpsHost {
  id: string;
  name: string;
  host: string;
  port: number;
  sshUser: string;
  keyConfigured: boolean;
  hostKeyFingerprint: string;
  lastCheck: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProvisioningPlanInput {
  name: string;
  role?: string;
  description?: string;
  personality?: string;
  soul?: string;
  model?: string | null;
  environment?: {
    kind: string;
    image?: string;
    serverType?: string;
    location?: string;
    vpsHostId?: string;
    memoryMb?: number;
    cpus?: number;
    diskMb?: number;
  } | null;
  browser?: boolean;
  browserMode?: string;
  budgetUsd?: number | null;
  idleStopMinutes?: number;
  ttlHours?: number | null;
  approvePaid?: boolean;
}

export interface ProvisioningStep {
  id?: string;
  stepKey: string;
  title: string;
  status: string;
  receipt?: Record<string, unknown>;
  error?: string;
  startedAt?: number | null;
  finishedAt?: number | null;
  estimatedUsd?: number | null;
  requiresApproval?: boolean;
}

export interface ProvisioningPreview {
  steps: ProvisioningStep[];
  estimatedMonthlyUsd: number | null;
  estimatedHourlyUsd: number | null;
  requiresApproval: boolean;
  paidSteps: string[];
  blockers: string[];
}

export interface ProvisioningRun {
  id: string;
  plan: ProvisioningPlanInput;
  status: string;
  approvalRequired: boolean;
  approved: boolean;
  estimatedUsd: number | null;
  result: Record<string, unknown>;
  error: string;
  createdAt: number;
  finishedAt: number | null;
  steps: ProvisioningStep[];
}

export interface EnvironmentScreenshot {
  dataUrl: string;
  width: number | null;
  height: number | null;
  capturedAt: number;
}

// ── Batch 2 Part 2: knowledge, research and integrations ─────
export interface TeamImportReceipt {
  id: string;
  source: string;
  name: string;
  summary: Record<string, unknown>;
  plan: Record<string, unknown>;
  createdAt: number;
}

export interface TeamImportPlan {
  format: string;
  version: number;
  name: string;
  description: string;
  departments: { key: string; name: string; description: string; parentKey?: string; leadKey?: string; color?: string; instructions?: string }[];
  bots: { key: string; name: string; role: string; description: string; personality?: string; soul: string; instructions?: string; model?: string | null; suggestedTools: string[]; departmentKey?: string; managerKey?: string; skillKeys?: string[] }[];
  rooms: { name: string; topic?: string; instructions?: string; departmentKey?: string; leadKey?: string; memberKeys?: string[]; autoRoute?: boolean }[];
  skills: { key?: string; name: string; description: string; version?: string; tags?: string[]; useWhen?: string; content: string; botKeys?: string[]; playbook?: boolean }[];
  routines: { name: string; description?: string; schedule: string; timezone?: string; prompt: string; botKey?: string }[];
  connectors: { name: string; note?: string }[];
  errors: { line?: number; section?: string; message: string }[];
  warnings: string[];
  valid: boolean;
}

export interface VaultItem {
  id: string;
  name: string;
  description: string;
  scope: "workspace" | "bot" | "department" | "project";
  scopeId: string | null;
  ref: string;
  provider: string;
  externalId: string | null;
  last4: string | null;
  configured: boolean;
  lastAccessedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BitwardenConnection {
  id: string;
  name: string;
  mode: "cli" | "secrets_manager";
  serverUrl: string;
  email: string;
  organizationId: string;
  status: string;
  lastError: string;
  lastChecked: number | null;
  configured: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingNote {
  id: string;
  title: string;
  projectId: string | null;
  meetingAt: number | null;
  source: string;
  sourceName: string;
  participants: string[];
  transcript: string;
  transcriptFormat: string;
  summary: string;
  decisions: { text: string; quote: string; timestamp?: string; speaker?: string }[];
  actionItems: MeetingActionItem[];
  risks: { text: string; quote: string }[];
  openQuestions: { text: string; quote: string }[];
  notesMethod: string;
  notesModel: string;
  notesEdited: boolean;
  artifactId: string | null;
  calendarEventId: string | null;
  calendarNote: string;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingActionItem {
  id: string;
  meetingId: string;
  title: string;
  owner: string;
  dueDate: string;
  quote: string;
  timestamp: string;
  completed: boolean;
  taskId: string | null;
}

export interface ConnectorAction {
  id: string;
  connectorId: string;
  key: string;
  name: string;
  description: string;
  method: string;
  path: string;
  query: { name: string; param: string }[];
  headers: Record<string, string>;
  bodyTemplate: unknown;
  parameters: Record<string, unknown>;
  risk: "read" | "write" | "destructive";
}

export interface ConnectorView {
  id: string;
  name: string;
  description: string;
  authType: "none" | "api_key" | "bearer" | "oauth2";
  baseUrl: string;
  allowedHosts: string[];
  configured: boolean;
  hasAccount: boolean;
  enabled: boolean;
  status: string;
  lastError: string;
  lastChecked: number | null;
  scopes: string[];
  actions: ConnectorAction[];
  oauth: { authorizeUrl?: string; tokenUrl?: string; clientId?: string; scopes?: string[]; redirectUri?: string; configured?: boolean };
  createdAt: number;
  updatedAt: number;
}

export interface ResearchRun {
  id: string;
  question: string;
  projectId: string | null;
  status: string;
  plan: string[];
  queries: string[];
  budget: Record<string, number>;
  used: Record<string, number>;
  report: string;
  artifactId: string | null;
  reviewRequired: boolean;
  error: string;
  method: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  sources?: ResearchSource[];
  claims?: ResearchClaim[];
}

export interface ResearchSource {
  id: string;
  runId: string;
  url: string;
  finalUrl: string;
  title: string;
  author: string;
  publisher: string;
  publishedAt: number | null;
  fetchedAt: number;
  freshness: string;
  contentHash: string;
  snippet: string;
  text: string;
  query: string;
  provider: string;
  quality: string;
  error: string;
  createdAt: number;
}

export interface ResearchClaim {
  id: string;
  runId: string;
  subQuestion: string;
  claim: string;
  quote: string;
  sourceIds: string[];
  status: string;
  note: string;
  createdAt: number;
}

export interface RealtimeResult {
  title: string;
  url: string;
  publisher: string;
  author: string;
  snippet: string;
  publishedAt: number | null;
  updatedAt: number | null;
  fetchedAt: number;
  freshness: string;
  query: string;
  provider: string;
}

export interface KnowledgeVaultView {
  id: string;
  name: string;
  path: string;
  obsidianName: string;
  obsidianUri: string | null;
  layers: string[];
  acl: { subjectType: string; subjectId: string; access: "read" | "write" }[];
  status: string;
  lastError: string;
  lastSyncAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeDocView {
  id: string;
  vaultId: string;
  relPath: string;
  layer: string;
  title: string;
  contentHash: string;
  mtime: number;
  size: number;
  snippet: string;
  missing: boolean;
  indexedAt: number;
  obsidianUri?: string | null;
}

// ── Batch 2 Part 5: workspace and user experience ────────────

export interface ScreenshotInfo {
  id: string;
  messageId: string | null;
  threadId: string;
  botId: string;
  artifactId: string | null;
  artifactName: string | null;
  environmentId: string | null;
  source: string;
  capturedBy: string;
  label: string;
  viewport: string;
  url: string;
  sensitive: boolean;
  warning: string;
  previewUrl?: string;
  artifactUrl?: string;
  capturedAt: number;
  createdAt: number;
}

export type LayoutTabType = "thread" | "room" | "artifact" | "inspector" | "inbox";

export interface LayoutTab {
  id: string;
  type: LayoutTabType;
  refId: string;
  title: string;
}

export interface LayoutPane {
  type: LayoutTabType;
  refId: string;
  title: string;
}

export interface LayoutState {
  pinnedThreadIds: string[];
  tabs: LayoutTab[];
  activeTabId: string | null;
  splitPane: LayoutPane | null;
  pinnedPanel: "inspector" | "artifacts" | "team" | "inbox" | null;
  sidebarWidth: number;
}

export interface InboxItem {
  id: string;
  type: "needs_you" | "for_info";
  kind: string;
  title: string;
  body: string;
  deepLink: Record<string, any>;
  read: boolean;
  done: boolean;
  dismissed: boolean;
  resolved: boolean;
  createdAt: number;
  updatedAt: number;
  readAt: number | null;
  doneAt: number | null;
  resolvedAt: number | null;
}

export interface InboxCounts {
  needsYou: number;
  forInfo: number;
  done: number;
  unread: number;
  unreadNeedsYou: number;
  total: number;
}

export interface VoiceProfileView {
  botId: string;
  provider: "browser" | "openai" | "elevenlabs";
  voiceId: string;
  speed: number;
  pitch: number;
  autoSpeak: boolean;
  format: string;
  updatedAt: number | null;
}

export interface SpeechPreview {
  mode: "browser" | "audio";
  provider: "browser" | "openai" | "elevenlabs";
  botId: string;
  text?: string;
  audioUrl?: string;
  cacheId?: string;
  mime?: string;
  voiceId: string;
  speed?: number;
  pitch?: number;
  chars: number;
  costUsd: number;
  costLabel: string;
  currency: string;
  messageId?: string | null;
  note?: string;
}
