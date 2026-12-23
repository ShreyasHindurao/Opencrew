import type {
  ActiveModelView,
  ActivityEvent,
  AlwaysAllowRule,
  Approval,
  ApprovalPolicyView,
  BackupInfo,
  BackupSettings,
  BotPermissionsView,
  BotPreset,
  CredentialAuditEntry,
  CredentialInfo,
  DiagnosticsReport,
  InspectorThreadView,
  InspectorTurnDetail,
  LogEntry,
  MasterKeyStatus,
  PriceRow,
  ProviderHealth,
  RestorePreview,
  StorageInfo,
  UsageCap,
  UsageSummary,
  WizardResult,
  Artifact,
  ArtifactDetail,
  FolderEntry,
  FolderView,
  MemoryFileInfo,
  MemoryJournalEntry,
  MemoryRecallRecord,
  MemoryUpkeepJob,
  Project,
  ProjectSummary,
  TeamFolder,
  ThreadFolderView,
  Attachment,
  Bot,
  BotToolsView,
  BotVersion,
  Brief,
  BriefSettings,
  ContextInfo,
  DecisionRecord,
  Department,
  Handoff,
  McpServer,
  MeResponse,
  Message,
  ModelConfigView,
  ModelInfo,
  ProviderInfo,
  ProviderPreset,
  Room,
  RoomMessage,
  RoutingSettings,
  SearchHit,
  ShareSnapshot,
  Skill,
  SkillVersion,
  Task,
  TaskAssignment,
  TaskCandidate,
  TaskCheckpoint,
  TaskReview,
  Thread,
  ThreadModelSettings,
  ToolCatalogItem,
  BrowserProfile,
  EnvironmentCostSummary,
  EnvironmentDetail,
  EnvironmentInfo,
  EnvironmentProviderStatus,
  EnvironmentQuota,
  EnvironmentScreenshot,
  EnvironmentSettingsView,
  ProvisioningPreview,
  ProvisioningRun,
  VpsHost,
  LayoutState,
  InboxItem,
  InboxCounts,
  ScreenshotInfo,
  VoiceProfileView,
  SpeechPreview,
} from "../../shared/types";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
  } catch {
    throw new ApiError(0, "Could not reach the OpenCrew server. Check that it is running and try again.");
  }
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const message = data?.error?.message ?? `The request failed (${res.status}).`;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

export const api = {
  me: () => request<MeResponse>("GET", "/api/me"),
  chief: () => request<{ installed: boolean; chief: Bot | null; offer: Record<string, unknown> }>("GET", "/api/chief"),
  installChief: (input: { name?: string; model?: string | null }) =>
    request<{ chief: Bot; created: boolean }>("POST", "/api/chief", input),

  modelConfig: () => request<{ config: ModelConfigView }>("GET", "/api/model-config"),
  saveModelConfig: (input: { baseUrl: string; model: string; apiKey?: string; clearKey?: boolean }) =>
    request<{ config: ModelConfigView }>("PUT", "/api/model-config", input),

  listBots: (opts: { hidden?: boolean; archived?: boolean; deleted?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.hidden) q.set("hidden", "1");
    if (opts.archived) q.set("archived", "1");
    if (opts.deleted) q.set("deleted", "1");
    return request<{ bots: Bot[] }>("GET", `/api/bots${q.toString() ? `?${q}` : ""}`);
  },
  getBot: (id: string) => request<{ bot: Bot; threads: Thread[] }>("GET", `/api/bots/${id}`),
  createBot: (input: Partial<Bot> & { name: string }) => request<{ bot: Bot }>("POST", "/api/bots", input),
  updateBot: (id: string, patch: Partial<Bot>) => request<{ bot: Bot }>("PATCH", `/api/bots/${id}`, patch),
  botAction: (id: string, action: string, extra: Record<string, unknown> = {}) =>
    request<{ bot?: Bot; ok?: boolean }>("POST", `/api/bots/${id}/actions`, { action, ...extra }),
  botVersions: (id: string) => request<{ versions: BotVersion[] }>("GET", `/api/bots/${id}/versions`),

  listThreads: (botId: string) => request<{ threads: Thread[] }>("GET", `/api/bots/${botId}/threads`),
  createThread: (botId: string, title?: string) =>
    request<{ thread: Thread }>("POST", `/api/bots/${botId}/threads`, { title }),
  updateThread: (id: string, patch: Partial<Thread>) => request<{ thread: Thread }>("PATCH", `/api/threads/${id}`, patch),
  deleteThread: (id: string) => request<{ ok: boolean }>("DELETE", `/api/threads/${id}`),
  getMessages: (threadId: string) =>
    request<{ thread: Thread; messages: Message[] }>("GET", `/api/threads/${threadId}/messages`),
  sendMessage: (threadId: string, input: { content: string; attachmentIds?: string[]; mode?: "send" | "queue" | "steer" }) =>
    request<{ message?: Message; queued?: boolean; steered?: boolean }>("POST", `/api/threads/${threadId}/messages`, input),
  stopTurn: (threadId: string) => request<{ stopped: boolean }>("POST", `/api/threads/${threadId}/stop`, {}),
  steer: (threadId: string, text: string) => request<{ ok: boolean }>("POST", `/api/threads/${threadId}/steer`, { text }),
  removeQueued: (threadId: string, messageId: string) =>
    request<{ ok: boolean }>("DELETE", `/api/threads/${threadId}/queue/${messageId}`),
  exportThread: (threadId: string) => request<{ markdown: string }>("POST", `/api/threads/${threadId}/export`, {}),

  editMessage: (id: string, content: string) => request<{ message: Message }>("PATCH", `/api/messages/${id}`, { content }),
  branchMessage: (id: string, content?: string) =>
    request<{ message: Message }>("POST", `/api/messages/${id}/branch`, content !== undefined ? { content } : {}),
  rewindTo: (id: string) => request<{ thread: Thread }>("POST", `/api/messages/${id}/rewind`, {}),
  togglePin: (id: string) => request<{ message: Message }>("POST", `/api/messages/${id}/pin`, {}),
  toggleReaction: (id: string, emoji: string) =>
    request<{ message: Message }>("POST", `/api/messages/${id}/reactions`, { emoji }),

  search: (params: { q: string; botId?: string; threadId?: string; role?: string }) => {
    const q = new URLSearchParams({ q: params.q });
    if (params.botId) q.set("botId", params.botId);
    if (params.threadId) q.set("threadId", params.threadId);
    if (params.role) q.set("role", params.role);
    return request<{ hits: SearchHit[] }>("GET", `/api/search/messages?${q}`);
  },

  upload: async (input: { botId: string; threadId?: string | null; file: File }): Promise<Attachment> => {
    const form = new FormData();
    form.set("botId", input.botId);
    if (input.threadId) form.set("threadId", input.threadId);
    form.set("file", input.file, input.file.name);
    const headers: Record<string, string> = {};
    if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
    let res: Response;
    try {
      res = await fetch("/api/uploads", { method: "POST", body: form, headers, credentials: "same-origin" });
    } catch {
      throw new ApiError(0, "Could not upload the file. Check that the server is running.");
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? `Upload failed (${res.status}).`);
    return data.attachment as Attachment;
  },

  createShare: (threadId: string, expiresInHours = 24) =>
    request<{ share: ShareSnapshot }>("POST", "/api/shares", { threadId, expiresInHours }),
  getShare: (token: string) => request<{ share: ShareSnapshot }>("GET", `/api/shares/${token}`),
  revokeShare: (id: string) => request<{ ok: boolean }>("DELETE", `/api/shares/${id}`),

  // ── Part 2: crews, rooms, tasks, briefs and activity ─────
  listDepartments: () => request<{ departments: Department[] }>("GET", "/api/departments"),
  createDepartment: (input: Partial<Department> & { name: string }) =>
    request<{ department: Department }>("POST", "/api/departments", input),
  updateDepartment: (id: string, patch: Partial<Department>) =>
    request<{ department: Department }>("PATCH", `/api/departments/${id}`, patch),
  deleteDepartment: (id: string) => request<{ ok: boolean }>("DELETE", `/api/departments/${id}`),
  addDepartmentMember: (id: string, botId: string) =>
    request<{ department: Department }>("POST", `/api/departments/${id}/members`, { botId }),
  removeDepartmentMember: (id: string, botId: string) =>
    request<{ department: Department }>("DELETE", `/api/departments/${id}/members/${botId}`),

  listRooms: () => request<{ rooms: Room[] }>("GET", "/api/rooms"),
  getRoom: (id: string) =>
    request<{ room: Room; members: Bot[]; messages: RoomMessage[]; tasks: Task[] }>("GET", `/api/rooms/${id}`),
  createRoom: (input: Partial<Room> & { name: string }) => request<{ room: Room }>("POST", "/api/rooms", input),
  updateRoom: (id: string, patch: Partial<Room>) => request<{ room: Room }>("PATCH", `/api/rooms/${id}`, patch),
  deleteRoom: (id: string) => request<{ ok: boolean }>("DELETE", `/api/rooms/${id}`),
  addRoomMember: (id: string, botId: string) => request<{ room: Room }>("POST", `/api/rooms/${id}/members`, { botId }),
  removeRoomMember: (id: string, botId: string) =>
    request<{ room: Room }>("DELETE", `/api/rooms/${id}/members/${botId}`),
  sendRoomMessage: (id: string, content: string) =>
    request<{ message: RoomMessage; targets: string[]; threadIds: string[] }>("POST", `/api/rooms/${id}/messages`, { content }),

  listTasks: (params: { status?: string; rootId?: string; assigneeBotId?: string; roomId?: string; departmentId?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    return request<{ tasks: Task[] }>("GET", `/api/tasks${q.toString() ? `?${q}` : ""}`);
  },
  createTask: (input: {
    title: string;
    objective?: string;
    acceptanceCriteria?: string;
    assigneeBotId?: string | null;
    reviewerBotId?: string | null;
    priority?: number;
    dueAt?: number | null;
    parentTaskId?: string | null;
    roomId?: string | null;
    departmentId?: string | null;
    dependsOn?: string[];
    status?: string;
  }) => request<{ task: Task }>("POST", "/api/tasks", input),
  getTask: (id: string) =>
    request<{
      task: Task;
      children: Task[];
      reviews: TaskReview[];
      checkpoints: TaskCheckpoint[];
      assignments: TaskAssignment[];
      handoffs: Handoff[];
      blockedBy: { id: string; title: string; status: string }[];
      candidates: TaskCandidate[];
    }>("GET", `/api/tasks/${id}`),
  updateTask: (id: string, patch: Partial<Task>) => request<{ task: Task }>("PATCH", `/api/tasks/${id}`, patch),
  planTask: (id: string, chiefBotId?: string) =>
    request<{ chief: Bot; tasks: Task[] }>("POST", `/api/tasks/${id}/plan`, chiefBotId ? { chiefBotId } : {}),
  runTask: (id: string) => request<{ scheduled: number; task: Task }>("POST", `/api/tasks/${id}/run`, {}),
  stopTask: (id: string) => request<{ task: Task }>("POST", `/api/tasks/${id}/stop`, {}),
  resumeTask: (id: string, confirmUnsafe = false) =>
    request<{ resumed: boolean; phase: string }>("POST", `/api/tasks/${id}/resume`, { confirmUnsafe }),
  abandonTask: (id: string) => request<{ task: Task }>("POST", `/api/tasks/${id}/abandon`, {}),
  assignTask: (id: string, botId: string) => request<{ task: Task }>("POST", `/api/tasks/${id}/assign`, { botId }),
  addTaskReview: (id: string, input: { verdict: "pass" | "rework" | "fail"; comments?: string }) =>
    request<{ task: Task }>("POST", `/api/tasks/${id}/reviews`, input),
  runReadyTasks: () => request<{ ok: boolean }>("POST", "/api/tasks/run-ready", {}),

  listHandoffs: (params: { threadId?: string; taskId?: string; status?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    return request<{ handoffs: Handoff[] }>("GET", `/api/handoffs${q.toString() ? `?${q}` : ""}`);
  },
  acceptHandoff: (id: string) => request<{ handoff: Handoff; task: Task }>("POST", `/api/handoffs/${id}/accept`, {}),
  declineHandoff: (id: string) => request<{ handoff: Handoff }>("POST", `/api/handoffs/${id}/decline`, {}),

  getBriefs: () =>
    request<{ briefs: Brief[]; settings: BriefSettings; nextRunAt: number | null }>("GET", "/api/briefs"),
  saveBriefSettings: (input: Partial<BriefSettings>) =>
    request<{ settings: BriefSettings; nextRunAt: number | null }>("PUT", "/api/briefs/settings", input),
  previewBrief: () => request<{ markdown: string; chief: Bot }>("POST", "/api/briefs/preview", {}),
  runBrief: () => request<{ brief: Brief; markdown: string; chief: Bot }>("POST", "/api/briefs/run", {}),

  listActivity: (
    params: { actorBotId?: string; taskId?: string; type?: string; departmentId?: string; from?: number; to?: number; limit?: number; offset?: number } = {},
  ) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "" && v !== 0) q.set(k, String(v));
    }
    return request<{ items: ActivityEvent[]; total: number }>("GET", `/api/activity${q.toString() ? `?${q}` : ""}`);
  },

  // ── Part 3: providers, models, routing ─────────────────
  providerPresets: () => request<{ presets: ProviderPreset[] }>("GET", "/api/provider-presets"),
  listProviders: () => request<{ providers: ProviderInfo[] }>("GET", "/api/providers"),
  createProvider: (input: { presetId?: string; name?: string; kind?: string; baseUrl?: string; apiKey?: string; keyRequired?: boolean }) =>
    request<{ provider: ProviderInfo }>("POST", "/api/providers", input),
  updateProvider: (id: string, patch: { name?: string; baseUrl?: string; enabled?: boolean; apiKey?: string; clearKey?: boolean }) =>
    request<{ provider: ProviderInfo }>("PATCH", `/api/providers/${id}`, patch),
  deleteProvider: (id: string) => request<{ ok: boolean }>("DELETE", `/api/providers/${id}`),
  validateProvider: (id: string) => request<{ health: ProviderInfo["health"]; provider: ProviderInfo }>("POST", `/api/providers/${id}/validate`, {}),
  refreshProviderModels: (id: string) => request<{ models: ModelInfo[]; provider: ProviderInfo }>("POST", `/api/providers/${id}/models`, {}),
  getProviderModels: (id: string) => request<{ models: ModelInfo[] }>("GET", `/api/providers/${id}/models`),
  listModels: (opts: { tools?: boolean } = {}) =>
    request<{ models: ModelInfo[]; defaultModel: string | null }>("GET", `/api/models${opts.tools === false ? "?tools=0" : ""}`),
  setDefaultModel: (model: string) => request<{ ok: boolean; defaultModel: string }>("POST", "/api/models/default", { model }),
  getThreadModelSettings: (threadId: string) =>
    request<{ settings: ThreadModelSettings }>("GET", `/api/threads/${threadId}/model-settings`),
  saveThreadModelSettings: (threadId: string, input: { model?: string | null; helperModel?: string | null; fallbackModels?: string[] }) =>
    request<{ settings: ThreadModelSettings; appliesToNextTurn: boolean }>("PUT", `/api/threads/${threadId}/model-settings`, input),
  getContext: (threadId: string) => request<{ context: ContextInfo }>("GET", `/api/threads/${threadId}/context`),
  compactThread: (threadId: string) => request<{ context: ContextInfo }>("POST", `/api/threads/${threadId}/compact`, {}),
  getRoutingSettings: () => request<{ settings: RoutingSettings }>("GET", "/api/routing-settings"),
  saveRoutingSettings: (input: { decisionModel?: string | null }) =>
    request<{ settings: RoutingSettings }>("PUT", "/api/routing-settings", input),
  listDecisions: (limit = 50) => request<{ decisions: DecisionRecord[] }>("GET", `/api/decisions?limit=${limit}`),

  // ── Part 3: tools, approvals, MCP, skills ──────────────
  getToolCatalog: () =>
    request<{ tools: ToolCatalogItem[]; groups: { id: string; name: string; description: string }[] }>("GET", `/api/tools`),
  getBotTools: (botId: string) => request<BotToolsView>("GET", `/api/bots/${botId}/tools`),
  saveBotTools: (botId: string, patch: { toolName?: string; allowed?: boolean; bridgeEnabled?: boolean }) =>
    request<BotToolsView>("PUT", `/api/bots/${botId}/tools`, patch),
  setBotTool: (botId: string, toolName: string, allowed: boolean) =>
    request<BotToolsView>("PUT", `/api/bots/${botId}/tools`, { toolName, allowed }),
  listApprovals: (params: { status?: string; threadId?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.status) q.set("status", params.status);
    if (params.threadId) q.set("threadId", params.threadId);
    return request<{ approvals: Approval[] }>("GET", `/api/approvals${q.toString() ? `?${q}` : ""}`);
  },
  decideApproval: (id: string, decision: "allow" | "deny", note?: string) =>
    request<{ approval: Approval; resumed: boolean; messageId: string | null }>("POST", `/api/approvals/${id}/decide`, { decision, note }),
  listMcpServers: () => request<{ servers: McpServer[] }>("GET", "/api/mcp-servers"),
  createMcpServer: (input: {
    name: string;
    transport: "stdio" | "http";
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
  }) => request<{ server: McpServer }>("POST", "/api/mcp-servers", input),
  updateMcpServer: (
    id: string,
    patch: {
      name?: string;
      transport?: "stdio" | "http";
      command?: string;
      args?: string[];
      env?: Record<string, string> | null;
      url?: string;
      headers?: Record<string, string> | null;
      enabled?: boolean;
    },
  ) => request<{ server: McpServer }>("PATCH", `/api/mcp-servers/${id}`, patch),
  deleteMcpServer: (id: string) => request<{ ok: boolean }>("DELETE", `/api/mcp-servers/${id}`),
  testMcpServer: (id: string) => request<{ server: McpServer }>("POST", `/api/mcp-servers/${id}/test`, {}),
  restartMcpServer: (id: string) => request<{ server: McpServer }>("POST", `/api/mcp-servers/${id}/restart`, {}),
  listSkills: (params: { q?: string; status?: string; scope?: string; tag?: string; botId?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    return request<{ skills: Skill[] }>("GET", `/api/skills${q.toString() ? `?${q}` : ""}`);
  },
  getSkill: (id: string) => request<{ skill: Skill; versions: SkillVersion[] }>("GET", `/api/skills/${id}`),
  createSkill: (input: { name?: string; description?: string; version?: string; tags?: string[]; useWhen?: string; content?: string; markdown?: string }) =>
    request<{ skill: Skill }>("POST", "/api/skills", input),
  updateSkill: (id: string, patch: { name?: string; description?: string; version?: string; tags?: string[]; useWhen?: string; content?: string; note?: string }) =>
    request<{ skill: Skill }>("PATCH", `/api/skills/${id}`, patch),
  deleteSkill: (id: string) => request<{ ok: boolean }>("DELETE", `/api/skills/${id}`),
  publishSkill: (id: string, note?: string) => request<{ skill: Skill }>("POST", `/api/skills/${id}/publish`, { note }),
  getSkillVersions: (id: string) => request<{ versions: SkillVersion[] }>("GET", `/api/skills/${id}/versions`),
  exportSkill: (id: string) => request<{ filename: string; mime: string; base64: string; files: { path: string; content: string }[] }>("GET", `/api/skills/${id}/export`),
  importSkills: (payload: { files?: { path: string; content: string }[]; zipBase64?: string; note?: string }) =>
    request<{ skills: Skill[] }>("POST", "/api/skills/import", payload),
  getBotSkills: (botId: string) => request<{ skills: Skill[] }>("GET", `/api/bots/${botId}/skills`),
  assignBotSkills: (botId: string, skillIds: string[]) => request<{ skillIds: string[] }>("PUT", `/api/bots/${botId}/skills`, { skillIds }),
  assignDepartmentSkills: (deptId: string, skillIds: string[]) =>
    request<{ skillIds: string[] }>("PUT", `/api/departments/${deptId}/skills`, { skillIds }),

  // ── Part 4: folders, memory, artifacts, projects ────────
  getBotFolder: (botId: string, path = "") =>
    request<{ folder: FolderView }>("GET", `/api/bots/${botId}/folder${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  mountBotFolder: (botId: string, path: string) => request<{ folder: FolderView }>("PUT", `/api/bots/${botId}/folder`, { path }),
  unmountBotFolder: (botId: string) => request<{ folder: FolderView }>("DELETE", `/api/bots/${botId}/folder`),
  clearBotFolder: (botId: string, confirm: boolean) => request<{ folder: FolderView }>("POST", `/api/bots/${botId}/folder/clear`, { confirm }),
  mkdirBotFolder: (botId: string, path: string) => request<{ folder: FolderView }>("POST", `/api/bots/${botId}/folder/folders`, { path }),
  deleteBotPath: (botId: string, path: string) => request<{ ok: boolean }>("DELETE", `/api/bots/${botId}/folder/files?path=${encodeURIComponent(path)}`),
  readBotFile: (botId: string, path: string) =>
    request<{ file: { path: string; name: string; size: number; mime: string; text: string | null; truncated: boolean; note?: string } }>(
      "GET",
      `/api/bots/${botId}/folder/file?path=${encodeURIComponent(path)}`,
    ),
  uploadBotFile: async (botId: string, path: string, file: File) => {
    const form = new FormData();
    if (path) form.set("path", path);
    form.set("file", file, file.name);
    return uploadForm<{ path: string; size: number; mime: string; artifactId: string | null }>(`/api/bots/${botId}/folder/files`, form);
  },

  getThreadFolder: (threadId: string) => request<{ folder: ThreadFolderView }>("GET", `/api/threads/${threadId}/folder`),
  setThreadFolder: (threadId: string, input: { kind: string; path?: string }) =>
    request<{ folder: ThreadFolderView }>("PUT", `/api/threads/${threadId}/folder`, input),
  clearThreadFolder: (threadId: string) => request<{ folder: ThreadFolderView }>("DELETE", `/api/threads/${threadId}/folder`),

  listTeamFolders: () => request<{ folders: TeamFolder[] }>("GET", "/api/team-files"),
  createTeamFolder: (input: { name: string; description?: string; ownerBotId?: string | null; quotaBytes?: number }) =>
    request<{ folder: TeamFolder }>("POST", "/api/team-files", input),
  getTeamFolder: (id: string, path = "") =>
    request<{ folder: TeamFolder; entries: FolderEntry[]; activity: { type: string; summary: string; createdAt: number }[] }>(
      "GET",
      `/api/team-files/${id}${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  updateTeamFolder: (id: string, patch: { name?: string; description?: string; quotaBytes?: number; ownerBotId?: string | null }) =>
    request<{ folder: TeamFolder }>("PATCH", `/api/team-files/${id}`, patch),
  deleteTeamFolder: (id: string) => request<{ ok: boolean }>("DELETE", `/api/team-files/${id}?confirm=1`),
  setTeamGrant: (id: string, input: { subjectType: string; subjectId: string; access: string }) =>
    request<{ folder: TeamFolder }>("POST", `/api/team-files/${id}/grants`, input),
  removeTeamGrant: (id: string, grantId: string) => request<{ folder: TeamFolder }>("DELETE", `/api/team-files/${id}/grants/${grantId}`),
  uploadTeamFile: (id: string, path: string, file: File) => {
    const form = new FormData();
    if (path) form.set("path", path);
    form.set("file", file, file.name);
    return uploadForm<{ path: string; size: number; artifactId: string | null; mime: string }>(`/api/team-files/${id}/upload`, form);
  },
  mkdirTeamFolder: (id: string, path: string) => request<{ path: string }>("POST", `/api/team-files/${id}/folders`, { path }),
  readTeamFile: (id: string, path: string) =>
    request<{ file: { name: string; path: string; size: number; mime: string; text: string | null; truncated: boolean } }>(
      "GET",
      `/api/team-files/${id}/file?path=${encodeURIComponent(path)}`,
    ),
  deleteTeamPath: (id: string, path: string) => request<{ ok: boolean }>("DELETE", `/api/team-files/${id}/file?path=${encodeURIComponent(path)}`),
  moveTeamPath: (id: string, from: string, to: string) => request<{ from: string; to: string }>("POST", `/api/team-files/${id}/move`, { from, to }),
  teamDownloadUrl: (id: string, path: string, inline = false) =>
    `/api/team-files/${id}/download?path=${encodeURIComponent(path)}${inline ? "&inline=1" : ""}`,

  getMemory: (botId: string) =>
    request<{ files: MemoryFileInfo[]; upkeepEnabled: boolean; jobs: MemoryUpkeepJob[] }>("GET", `/api/bots/${botId}/memory`),
  readMemoryFile: (botId: string, path: string) =>
    request<{ file: { path: string; content: string; hash: string; updatedAt: number } }>(
      "GET",
      `/api/bots/${botId}/memory/file?path=${encodeURIComponent(path)}`,
    ),
  saveMemoryFile: (botId: string, input: { path: string; content: string; expectedHash?: string; reason?: string }) =>
    request<{ saved: { path: string; hash: string; redacted: number; journalId: string; created: boolean }; file: { path: string; content: string; hash: string; updatedAt: number } }>(
      "PUT",
      `/api/bots/${botId}/memory/file`,
      input,
    ),
  deleteMemoryFile: (botId: string, path: string) =>
    request<{ ok: boolean; journalId: string }>("DELETE", `/api/bots/${botId}/memory/file?path=${encodeURIComponent(path)}`),
  renameMemoryFile: (botId: string, from: string, to: string) =>
    request<{ path: string; hash: string }>("POST", `/api/bots/${botId}/memory/rename`, { from, to }),
  memoryHistory: (botId: string, opts: { path?: string; limit?: number; content?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.path) q.set("path", opts.path);
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.content) q.set("content", "1");
    return request<{ entries: MemoryJournalEntry[] }>("GET", `/api/bots/${botId}/memory/history${q.toString() ? `?${q}` : ""}`);
  },
  undoMemory: (botId: string, journalId?: string) =>
    request<{ restored: { path: string; content: string | null }; journalId: string; file: { path: string; content: string; hash: string; updatedAt: number } | null }>(
      "POST",
      `/api/bots/${botId}/memory/undo`,
      journalId ? { journalId } : {},
    ),
  memoryRecalls: (botId: string, opts: { threadId?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.threadId) q.set("threadId", opts.threadId);
    if (opts.limit) q.set("limit", String(opts.limit));
    return request<{ recalls: MemoryRecallRecord[] }>("GET", `/api/bots/${botId}/memory/recalls${q.toString() ? `?${q}` : ""}`);
  },
  getMemoryUpkeep: (botId: string) =>
    request<{ enabled: boolean; jobs: MemoryUpkeepJob[]; nextRunAt: number | null }>("GET", `/api/bots/${botId}/memory/upkeep`),
  setMemoryUpkeep: (botId: string, enabled: boolean) =>
    request<{ enabled: boolean; nextRunAt: number | null }>("PUT", `/api/bots/${botId}/memory/upkeep`, { enabled }),
  runMemoryUpkeep: (botId: string, input: { apply?: boolean; threadId?: string } = {}) =>
    request<{ job: MemoryUpkeepJob }>("POST", `/api/bots/${botId}/memory/upkeep`, input),

  listArtifacts: (filters: {
    q?: string;
    projectId?: string;
    ownerBotId?: string;
    taskId?: string;
    threadId?: string;
    kind?: string;
    tag?: string;
    lifecycle?: string;
    limit?: number;
    offset?: number;
  } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
    return request<{ artifacts: Artifact[]; total: number }>("GET", `/api/artifacts${q.toString() ? `?${q}` : ""}`);
  },
  createArtifact: (input: { name: string; content?: string; base64?: string; mime?: string; ownerBotId?: string | null; projectId?: string | null; tags?: string[] }) =>
    request<{ artifact: Artifact }>("POST", "/api/artifacts", input),
  uploadArtifact: (file: File, extra: { name?: string; tags?: string; ownerBotId?: string; projectId?: string } = {}) => {
    const form = new FormData();
    if (extra.name) form.set("name", extra.name);
    if (extra.tags) form.set("tags", extra.tags);
    if (extra.ownerBotId) form.set("ownerBotId", extra.ownerBotId);
    if (extra.projectId) form.set("projectId", extra.projectId);
    form.set("file", file, file.name);
    return uploadForm<{ artifact: Artifact }>("/api/artifacts", form);
  },
  getArtifact: (id: string) => request<ArtifactDetail>("GET", `/api/artifacts/${id}`),
  updateArtifact: (id: string, patch: { name?: string; tags?: string[]; projectId?: string | null; visibility?: string; lifecycle?: string }) =>
    request<{ artifact: Artifact }>("PATCH", `/api/artifacts/${id}`, patch),
  deleteArtifact: (id: string, permanent = false) =>
    request<{ ok: boolean; permanent: boolean }>("DELETE", `/api/artifacts/${id}${permanent ? "?permanent=1" : ""}`),
  addArtifactLink: (id: string, kind: string, refId: string) => request<{ artifact: Artifact }>("POST", `/api/artifacts/${id}/links`, { kind, refId }),
  removeArtifactLink: (id: string, linkId: string) =>
    request<{ artifact: Artifact }>("DELETE", `/api/artifacts/${id}/links?linkId=${encodeURIComponent(linkId)}`),
  setArtifactTags: (id: string, tags: string[]) => request<{ artifact: Artifact }>("PUT", `/api/artifacts/${id}/tags`, { tags }),
  addArtifactVersion: (id: string, input: { content?: string; note?: string }) =>
    request<{ artifact: Artifact }>("POST", `/api/artifacts/${id}/versions`, input),
  artifactDownloadUrl: (id: string, inline = false) => `/api/artifacts/${id}/download${inline ? "?inline=1" : ""}`,

  listProjects: () => request<{ projects: ProjectSummary[] }>("GET", "/api/projects"),
  createProject: (input: {
    name: string;
    description?: string;
    instructions?: string;
    status?: string;
    ownerBotId?: string | null;
    deadlineAt?: number | null;
    knowledgeScope?: string;
    memberBotIds?: string[];
    memberDepartmentIds?: string[];
  }) => request<{ project: Project }>("POST", "/api/projects", input),
  getProject: (id: string) =>
    request<{ project: Project; threads: Thread[]; tasks: any[]; artifacts: Artifact[]; activity: { items: ActivityEvent[]; total: number } }>(
      "GET",
      `/api/projects/${id}`,
    ),
  updateProject: (id: string, patch: Partial<Project> & Record<string, unknown>) => request<{ project: Project }>("PATCH", `/api/projects/${id}`, patch),
  deleteProject: (id: string) => request<{ ok: boolean }>("DELETE", `/api/projects/${id}?confirm=1`),
  addProjectAgent: (id: string, botId: string) => request<{ project: Project }>("POST", `/api/projects/${id}/agents`, { botId }),
  removeProjectAgent: (id: string, botId: string) =>
    request<{ project: Project }>("DELETE", `/api/projects/${id}/agents?botId=${encodeURIComponent(botId)}`),
  addProjectThread: (id: string, input: { threadId?: string; botId?: string; title?: string }) =>
    request<{ project: Project; thread: Thread }>("POST", `/api/projects/${id}/threads`, input),
  removeProjectThread: (id: string, threadId: string) =>
    request<{ project: Project }>("DELETE", `/api/projects/${id}/threads?threadId=${encodeURIComponent(threadId)}`),
  createProjectTask: (id: string, input: { title: string; objective?: string; assigneeBotId?: string | null; dueAt?: number | null; priority?: number }) =>
    request<{ task: any }>("POST", `/api/projects/${id}/tasks`, input),
  removeProjectTask: (id: string, taskId: string) =>
    request<{ project: Project }>("DELETE", `/api/projects/${id}/tasks?taskId=${encodeURIComponent(taskId)}`),
  addProjectArtifact: (id: string, artifactId: string) => request<{ project: Project }>("POST", `/api/projects/${id}/artifacts`, { artifactId }),
  removeProjectArtifact: (id: string, artifactId: string) =>
    request<{ project: Project }>("DELETE", `/api/projects/${id}/artifacts?artifactId=${encodeURIComponent(artifactId)}`),
  addProjectKnowledge: (id: string, input: { title?: string; content?: string }) => request<{ project: Project }>("POST", `/api/projects/${id}/knowledge`, input),
  removeProjectKnowledge: (id: string, knowledgeId: string) =>
    request<{ project: Project }>("DELETE", `/api/projects/${id}/knowledge?knowledgeId=${encodeURIComponent(knowledgeId)}`),

  // ── Part 5: wizard, presets, policy, inspector, credentials, backups, usage, diagnostics ──
  generateSetupOptions: (input: { role?: string; description?: string; workspaceContext?: string }) =>
    request<{ result: WizardResult }>("POST", "/api/bots/setup-options", input),
  setBotModel: (botId: string, model: string | null) => request<{ bot: Bot; appliesToNextTurn: boolean }>("PATCH", `/api/bots/${botId}/model`, { model }),
  getApprovalPolicy: (botId: string) => request<{ policy: ApprovalPolicyView }>("GET", `/api/bots/${botId}/approval-policy`),
  saveApprovalPolicy: (botId: string, input: { level: string; custom?: Record<string, string>; confirmFull?: boolean }) =>
    request<{ policy: ApprovalPolicyView }>("PUT", `/api/bots/${botId}/approval-policy`, input),
  getBotPermissions: (botId: string) =>
    request<{ permissions: BotPermissionsView; policy: ApprovalPolicyView; toolGroups: { id: string; name: string; description: string }[] }>(
      "GET",
      `/api/bots/${botId}/permissions`,
    ),
  saveBotPermissions: (botId: string, patch: Record<string, unknown>) =>
    request<{ permissions: BotPermissionsView }>("PUT", `/api/bots/${botId}/permissions`, patch),
  listAlwaysAllow: (params: { botId?: string; threadId?: string; q?: string; all?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (params.botId) q.set("botId", params.botId);
    if (params.threadId) q.set("threadId", params.threadId);
    if (params.q) q.set("q", params.q);
    if (params.all) q.set("all", "1");
    return request<{ rules: AlwaysAllowRule[] }>("GET", `/api/always-allow${q.toString() ? `?${q}` : ""}`);
  },
  createAlwaysAllow: (input: { botId?: string | null; threadId?: string | null; toolName: string; pattern?: string; pathPrefix?: string; expiresAt?: number | null }) =>
    request<{ rule: AlwaysAllowRule }>("POST", "/api/always-allow", input),
  updateAlwaysAllow: (id: string, patch: { pattern?: string; pathPrefix?: string; expiresAt?: number | null }) =>
    request<{ rule: AlwaysAllowRule }>("PATCH", `/api/always-allow/${id}`, patch),
  revokeAlwaysAllow: (id: string) => request<{ ok?: boolean; revoked?: boolean }>("DELETE", `/api/always-allow/${id}`),
  revokeAllAlwaysAllow: (input: { botId?: string | null; threadId?: string | null }) =>
    request<{ revoked: number }>("POST", "/api/always-allow/revoke-all", input),
  listPresets: (params: { category?: string; q?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.category) q.set("category", params.category);
    if (params.q) q.set("q", params.q);
    return request<{ presets: BotPreset[]; categories: string[] }>("GET", `/api/presets${q.toString() ? `?${q}` : ""}`);
  },
  exportPresets: () => request<{ app: string; version: number; exportedAt: number; presets: BotPreset[] }>("GET", "/api/presets/export"),
  installPreset: (id: string, input: { name?: string; model?: string | null } = {}) =>
    request<{ bot: Bot; preset: BotPreset }>("POST", `/api/presets/${id}/install`, input),
  getThreadInspector: (threadId: string, opts: { limit?: number; before?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.before) q.set("before", String(opts.before));
    return request<{ inspector: InspectorThreadView }>("GET", `/api/threads/${threadId}/inspector${q.toString() ? `?${q}` : ""}`);
  },
  getTurnInspector: (messageId: string) => request<{ inspector: InspectorTurnDetail }>("GET", `/api/turns/${messageId}/inspector`),
  getActiveModel: (threadId: string) => request<{ active: ActiveModelView }>("GET", `/api/threads/${threadId}/active-model`),
  listCredentials: () => request<{ credentials: CredentialInfo[]; masterKey: MasterKeyStatus }>("GET", "/api/credentials"),
  addCredential: (input: { providerId: string; value: string; name?: string }) => request<{ credential: CredentialInfo }>("POST", "/api/credentials", input),
  rotateCredential: (id: string, value: string) => request<{ credential: CredentialInfo }>("POST", `/api/credentials/${encodeURIComponent(id)}/rotate`, { value }),
  revokeCredential: (id: string) => request<{ ok: boolean }>("POST", `/api/credentials/${encodeURIComponent(id)}/revoke`, {}),
  testCredential: (id: string) => request<{ health: ProviderHealth; credential: CredentialInfo }>("POST", `/api/credentials/${encodeURIComponent(id)}/test`, {}),
  credentialHistory: (credentialId?: string) =>
    request<{ history: CredentialAuditEntry[] }>("GET", `/api/credentials/history${credentialId ? `?credentialId=${encodeURIComponent(credentialId)}` : ""}`),
  rotateMasterKey: (newKey?: string) => request<{ keyVersion: number; records: number; backupFile: string | null }>("POST", "/api/settings/master-key/rotate", newKey ? { newKey } : {}),
  getStorage: () => request<{ storage: StorageInfo }>("GET", "/api/storage"),
  saveBackupSettings: (input: { schedule?: string; destination?: string; retention?: number }) =>
    request<{ backupSettings: BackupSettings }>("PUT", "/api/storage", input),
  storageCleanup: (input: { confirm: boolean; logsDays?: number; deletedArtifactsDays?: number; eventsDays?: number }) =>
    request<{ cleanup: { logs: number; artifacts: number; events: number; backups: number } }>("POST", "/api/storage/cleanup", input),
  listBackups: () => request<{ backups: BackupInfo[] }>("GET", "/api/backups"),
  createBackup: (input: { name?: string; includeCredentials?: boolean; passphrase?: string }) => request<{ backup: BackupInfo }>("POST", "/api/backups", input),
  importBackup: (input: { base64: string; filename: string }) => request<{ backup: BackupInfo }>("POST", "/api/backups/import", input),
  getBackup: (id: string) => request<{ backup: BackupInfo; preview: RestorePreview }>("GET", `/api/backups/${encodeURIComponent(id)}`),
  previewBackup: (id: string) => request<{ preview: RestorePreview }>("GET", `/api/backups/${encodeURIComponent(id)}/preview`),
  restoreBackup: (id: string, input: { confirm: boolean; passphrase?: string; restoreCredentials?: boolean }) =>
    request<{ ok: boolean; restored: { files: string[]; received: number }; preview: RestorePreview }>("POST", `/api/backups/${encodeURIComponent(id)}/restore`, input),
  deleteBackup: (id: string) => request<{ ok: boolean }>("DELETE", `/api/backups/${encodeURIComponent(id)}`),
  backupDownloadUrl: (id: string) => `/api/backups/${encodeURIComponent(id)}/download`,
  listUsageCaps: () => request<{ caps: UsageCap[] }>("GET", "/api/usage/caps"),
  saveUsageCap: (input: Record<string, unknown>) => request<{ caps: UsageCap[] }>("PUT", "/api/usage/caps", input),
  deleteUsageCap: (id: string) => request<{ ok: boolean }>("DELETE", `/api/usage/caps/${encodeURIComponent(id)}`),
  getUsageSummary: (period: "daily" | "monthly") => request<{ summary: UsageSummary }>("GET", `/api/usage/summary?period=${period}`),
  getPrices: () => request<{ prices: PriceRow[] }>("GET", "/api/usage/prices"),
  savePrices: (prices: { modelRef: string; inputPrice: number | null; outputPrice: number | null }[]) =>
    request<{ prices: PriceRow[] }>("PUT", "/api/usage/prices", { prices }),
  getDiagnostics: () => request<{ report: DiagnosticsReport }>("GET", "/api/diagnostics"),
  diagnosticsExportUrl: (transcripts = false) => `/api/diagnostics/export${transcripts ? "?transcripts=1" : ""}`,
  testToolPolicy: (botId: string, toolName: string, args: Record<string, unknown> = {}) =>
    request<{ result: { allowed: boolean; risk: string; action: string; reason: string; requiresApproval: boolean; ruleId?: string } }>("POST", "/api/diagnostics/test-tool", { botId, toolName, args }),
  getLogs: (params: { level?: string; q?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.level) q.set("level", params.level);
    if (params.q) q.set("q", params.q);
    if (params.limit) q.set("limit", String(params.limit));
    return request<{ entries: LogEntry[]; total: number; counts: Record<string, number> }>("GET", `/api/logs${q.toString() ? `?${q}` : ""}`);
  },

  // Batch 2 Part 1: computers, browsers and provisioning
  getEnvironmentSettings: () =>
    request<{
      settings: EnvironmentSettingsView;
      providers: EnvironmentProviderStatus[];
      browser: { executable: string | null; hostedConfigured: boolean; hostedUrl: string };
    }>("GET", "/api/environments/settings"),
  saveEnvironmentSettings: (input: Record<string, unknown>) =>
    request<{ settings: EnvironmentSettingsView }>("PUT", "/api/environments/settings", input),
  getEnvironmentProviders: () => request<{ providers: EnvironmentProviderStatus[] }>("GET", "/api/environments/providers"),
  listEnvironments: (params: { botId?: string; kind?: string; status?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.botId) q.set("botId", params.botId);
    if (params.kind) q.set("kind", params.kind);
    if (params.status) q.set("status", params.status);
    return request<{ environments: EnvironmentInfo[] }>("GET", `/api/environments${q.toString() ? `?${q}` : ""}`);
  },
  createEnvironment: (input: Record<string, unknown>) => request<{ environment: EnvironmentInfo }>("POST", "/api/environments", input),
  getEnvironment: (id: string) => request<{ detail: EnvironmentDetail }>("GET", `/api/environments/${encodeURIComponent(id)}`),
  deleteEnvironment: (id: string) => request<{ ok: boolean }>("DELETE", `/api/environments/${encodeURIComponent(id)}`),
  startEnvironment: (id: string) => request<{ environment: EnvironmentInfo }>("POST", `/api/environments/${encodeURIComponent(id)}/start`, {}),
  stopEnvironment: (id: string) => request<{ environment: EnvironmentInfo }>("POST", `/api/environments/${encodeURIComponent(id)}/stop`, {}),
  restartEnvironment: (id: string) => request<{ environment: EnvironmentInfo }>("POST", `/api/environments/${encodeURIComponent(id)}/restart`, {}),
  resetEnvironment: (id: string, scope: "workspace" | "browser" | "full") =>
    request<{ environment: EnvironmentInfo }>("POST", `/api/environments/${encodeURIComponent(id)}/reset`, { scope }),
  snapshotEnvironment: (id: string, label: string) =>
    request<{ snapshot: { id: string; label: string; createdAt: number } }>("POST", `/api/environments/${encodeURIComponent(id)}/snapshot`, { label }),
  restoreEnvironment: (id: string, snapshotId: string) =>
    request<{ environment: EnvironmentInfo }>("POST", `/api/environments/${encodeURIComponent(id)}/restore`, { snapshotId }),
  bindEnvironment: (id: string, botId: string) =>
    request<{ environment: EnvironmentInfo }>("POST", `/api/environments/${encodeURIComponent(id)}/bind`, { botId }),
  getEnvironmentScreenshot: (id: string) =>
    request<{ screenshot: EnvironmentScreenshot }>("GET", `/api/environments/${encodeURIComponent(id)}/screenshot`),
  issueViewerToken: (id: string) =>
    request<{ token: string; expiresAt: number }>("POST", `/api/environments/${encodeURIComponent(id)}/viewer-token`, {}),
  claimViewerToken: (id: string, token: string) =>
    request<{ preview: { environment: EnvironmentInfo; locked: boolean; paused: boolean; tokenExpiresAt: number } }>("POST", `/api/environments/${encodeURIComponent(id)}/preview-claim`, { token }),
  takeoverEnvironment: (id: string, ttlSec = 120) =>
    request<{ lock: { owner: string; until: number } }>("POST", `/api/environments/${encodeURIComponent(id)}/takeover`, { ttlSec }),
  releaseEnvironment: (id: string) => request<{ ok: boolean }>("POST", `/api/environments/${encodeURIComponent(id)}/release`, {}),
  environmentInput: (id: string, action: Record<string, unknown>) =>
    request<{ ok: boolean }>("POST", `/api/environments/${encodeURIComponent(id)}/input`, { action }),
  getEnvironmentQuotas: () => request<{ quotas: EnvironmentQuota[]; workspaceQuota: EnvironmentQuota }>("GET", "/api/environments/quotas"),
  saveEnvironmentQuota: (input: Partial<EnvironmentQuota>) => request<{ quota: EnvironmentQuota; quotas: EnvironmentQuota[] }>("PUT", "/api/environments/quotas", input),
  getEnvironmentCosts: () => request<{ costs: EnvironmentCostSummary; quota: EnvironmentQuota }>("GET", "/api/environments/costs"),
  sweepEnvironments: () => request<{ result: { idleStopped: number; ttlDestroyed: number; orphansCleaned: number; staleOperations: number; billed: number } }>("POST", "/api/environments/sweep", {}),
  listBrowserProfiles: (botId?: string) =>
    request<{ profiles: BrowserProfile[]; browser: { executable: string | null; hostedConfigured: boolean; hostedUrl: string } }>(
      "GET",
      `/api/browser-profiles${botId ? `?botId=${encodeURIComponent(botId)}` : ""}`,
    ),
  createBrowserProfile: (input: { botId: string; name?: string; mode?: string }) =>
    request<{ profile: BrowserProfile }>("POST", "/api/browser-profiles", input),
  updateBrowserProfile: (id: string, input: { name?: string; mode?: string }) =>
    request<{ profile: BrowserProfile }>("PATCH", `/api/browser-profiles/${encodeURIComponent(id)}`, input),
  deleteBrowserProfile: (id: string) => request<{ ok: boolean }>("DELETE", `/api/browser-profiles/${encodeURIComponent(id)}`),
  resetBrowserProfile: (id: string) => request<{ profile: BrowserProfile }>("POST", `/api/browser-profiles/${encodeURIComponent(id)}/reset`, {}),
  startBrowserProfile: (id: string) => request<{ profile: BrowserProfile }>("POST", `/api/browser-profiles/${encodeURIComponent(id)}/start`, {}),
  stopBrowserProfile: (id: string) => request<{ profile: BrowserProfile }>("POST", `/api/browser-profiles/${encodeURIComponent(id)}/stop`, {}),
  browserAction: (id: string, name: string, args: Record<string, unknown> = {}) =>
    request<{ result: { output: string; summary: string } }>("POST", `/api/browser-profiles/${encodeURIComponent(id)}/action`, { name, args }),
  listVpsHosts: () => request<{ hosts: VpsHost[] }>("GET", "/api/vps-hosts"),
  addVpsHost: (input: Record<string, unknown>) => request<{ host: VpsHost }>("POST", "/api/vps-hosts", input),
  testVpsHost: (id: string) => request<{ ok: boolean; detail: string }>("POST", `/api/vps-hosts/${encodeURIComponent(id)}/test`, {}),
  deleteVpsHost: (id: string) => request<{ ok: boolean }>("DELETE", `/api/vps-hosts/${encodeURIComponent(id)}`),
  previewProvisioning: (plan: Record<string, unknown>) => request<{ preview: ProvisioningPreview }>("POST", "/api/provisioning/preview", plan),
  runProvisioning: (plan: Record<string, unknown>) => request<{ run: ProvisioningRun }>("POST", "/api/provisioning/run", plan),
  listProvisioningRuns: () => request<{ runs: ProvisioningRun[] }>("GET", "/api/provisioning"),
  getProvisioningRun: (id: string) => request<{ run: ProvisioningRun }>("GET", `/api/provisioning/${encodeURIComponent(id)}`),

  // Batch 2 Part 2: knowledge, research and integrations
  previewTeamImport: (markdown: string) => request<{ plan: any }>("POST", "/api/teams/import/preview", { markdown }),
  importTeam: (markdown: string) => request<{ receipt: any; plan: any }>("POST", "/api/teams/import", { markdown }),
  importTeamPackage: (input: { zipBase64?: string; files?: { path: string; content: string }[] }) =>
    request<{ receipt: any; plan: any }>("POST", "/api/teams/import/package", input),
  listTeamImports: () => request<{ imports: any[] }>("GET", "/api/teams/imports"),
  exportTeamPackage: (target = "team", scope = "") => request<{ package: any }>("GET", `/api/teams/${encodeURIComponent(target)}/export${scope ? `?scope=${encodeURIComponent(scope)}` : ""}`),
  listShareLinks: () => request<{ shareLinks: any[]; publicBaseUrl: string; localOnly: boolean }>("GET", "/api/share-links"),
  createShareLink: (input: { scope?: string; targetId?: string | null; label?: string; expiresInHours?: number }) =>
    request<{ shareLink: any }>("POST", "/api/share-links", input),
  revokeShareLink: (id: string) => request<{ ok: boolean }>("DELETE", `/api/share-links/${encodeURIComponent(id)}`),
  importShareLink: (id: string) => request<{ receipt: any; plan: any }>("POST", `/api/share-links/${encodeURIComponent(id)}/import`, {}),

  listVaultItems: () => request<{ items: any[] }>("GET", "/api/vault/items"),
  createVaultItem: (input: { name: string; description?: string; scope?: string; scopeId?: string | null; value: string }) =>
    request<{ item: any }>("POST", "/api/vault/items", input),
  rotateVaultItem: (id: string, value: string) => request<{ item: any }>("POST", `/api/vault/items/${encodeURIComponent(id)}/rotate`, { value }),
  testVaultItem: (id: string) => request<{ result: any }>("POST", `/api/vault/items/${encodeURIComponent(id)}/test`, {}),
  deleteVaultItem: (id: string) => request<{ ok: boolean }>("DELETE", `/api/vault/items/${encodeURIComponent(id)}`),
  listBitwarden: () => request<{ connections: any[] }>("GET", "/api/vault/bitwarden"),
  connectBitwarden: (input: Record<string, unknown>) => request<{ connection: any }>("POST", "/api/vault/bitwarden/connect", input),
  testBitwarden: (id: string) => request<{ connection: any }>("POST", `/api/vault/bitwarden/${encodeURIComponent(id)}/test`, {}),
  deleteBitwarden: (id: string) => request<{ ok: boolean }>("DELETE", `/api/vault/bitwarden/${encodeURIComponent(id)}`),
  listBitwardenItems: (connectionId: string, refresh = false) =>
    request<{ items: any[]; partial: boolean; cached: boolean }>("GET", `/api/vault/bitwarden/items?connectionId=${encodeURIComponent(connectionId)}${refresh ? "&refresh=1" : ""}`),
  mapBitwardenItem: (connectionId: string, itemId: string, input: { name?: string; scope?: string }) =>
    request<{ item: any }>("POST", `/api/vault/bitwarden/items/${encodeURIComponent(itemId)}/map`, { connectionId, ...input }),

  getMeetingSettings: () => request<{ settings: any }>("GET", "/api/meetings/settings"),
  saveMeetingSettings: (input: Record<string, unknown>) => request<{ settings: any }>("PUT", "/api/meetings/settings", input),
  listMeetings: () => request<{ meetings: any[] }>("GET", "/api/meetings"),
  createMeeting: (input: { title: string; transcript?: string; participants?: string[] }) => request<{ meeting: any }>("POST", "/api/meetings", input),
  getMeeting: (id: string) => request<{ meeting: any }>("GET", `/api/meetings/${encodeURIComponent(id)}`),
  saveMeetingNotes: (id: string, patch: Record<string, unknown>) => request<{ meeting: any }>("PUT", `/api/meetings/${encodeURIComponent(id)}/notes`, patch),
  createMeetingTasks: (id: string) => request<{ meeting: any; tasks: any[] }>("POST", `/api/meetings/${encodeURIComponent(id)}/tasks`, {}),
  saveMeetingArtifact: (id: string) => request<{ artifact?: any; artifactId?: string }>("POST", `/api/meetings/${encodeURIComponent(id)}/artifact`, {}),
  deleteMeeting: (id: string) => request<{ ok: boolean }>("DELETE", `/api/meetings/${encodeURIComponent(id)}`),

  getResearchSettings: () => request<{ settings: any }>("GET", "/api/research/settings"),
  saveResearchSettings: (input: Record<string, unknown>) => request<{ settings: any }>("PUT", "/api/research/settings", input),
  webSearch: (q: string) => request<any>("GET", `/api/research/search?q=${encodeURIComponent(q)}`),
  realtimeInfo: (q: string, freshness = "any") => request<any>("GET", `/api/realtime?q=${encodeURIComponent(q)}&freshness=${encodeURIComponent(freshness)}`),
  fetchWebPage: (url: string, save = false) => request<{ fetch: any }>("POST", "/api/fetch", { url, save }),
  listWebSources: () => request<{ sources: any[] }>("GET", "/api/web/sources"),
  listResearchRuns: () => request<{ runs: any[] }>("GET", "/api/research/runs"),
  createResearchRun: (input: { question: string; seedUrls?: string[]; budget?: Record<string, number>; autoStart?: boolean }) =>
    request<{ run: any }>("POST", "/api/research/runs", input),
  getResearchRun: (id: string) => request<{ run: any }>("GET", `/api/research/runs/${encodeURIComponent(id)}`),
  researchAction: (id: string, action: "start" | "pause" | "resume" | "stop") =>
    request<{ run: any }>("POST", `/api/research/runs/${encodeURIComponent(id)}/${action}`, {}),

  listConnectors: () => request<{ connectors: any[] }>("GET", "/api/connectors"),
  createConnector: (input: Record<string, unknown>) => request<{ connector: any }>("POST", "/api/connectors", input),
  updateConnector: (id: string, patch: Record<string, unknown>) => request<{ connector: any }>("PATCH", `/api/connectors/${encodeURIComponent(id)}`, patch),
  deleteConnector: (id: string) => request<{ ok: boolean }>("DELETE", `/api/connectors/${encodeURIComponent(id)}`),
  testConnector: (id: string) => request<{ connector: any; test: any }>("POST", `/api/connectors/${encodeURIComponent(id)}/test`, {}),
  oauthStart: (id: string) => request<{ oauth: { authorizeUrl: string; state: string; redirectUri: string } }>("POST", `/api/connectors/${encodeURIComponent(id)}/oauth/start`, {}),
  runConnectorAction: (id: string, actionKey: string, params: Record<string, unknown>) =>
    request<{ result: any }>("POST", `/api/connectors/${encodeURIComponent(id)}/actions/${encodeURIComponent(actionKey)}/run`, { params }),
  listMcpApps: () => request<{ apps: any[] }>("GET", "/api/connectors/mcp-apps"),

  listKnowledgeVaults: () => request<{ vaults: any[] }>("GET", "/api/knowledge-vaults"),
  createKnowledgeVault: (input: { name: string; path: string; obsidianName?: string; layers?: string[]; acl?: any[] }) =>
    request<{ vault: any }>("POST", "/api/knowledge-vaults", input),
  updateKnowledgeVault: (id: string, patch: Record<string, unknown>) => request<{ vault: any }>("PATCH", `/api/knowledge-vaults/${encodeURIComponent(id)}`, patch),
  deleteKnowledgeVault: (id: string) => request<{ ok: boolean; note?: string }>("DELETE", `/api/knowledge-vaults/${encodeURIComponent(id)}`),
  syncKnowledgeVault: (id: string) => request<{ result: any }>("POST", `/api/knowledge-vaults/${encodeURIComponent(id)}/sync`, {}),
  searchKnowledgeVault: (id: string, q: string) => request<{ hits: any[] }>("GET", `/api/knowledge-vaults/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q)}`),
  listKnowledgeDocs: (id: string) => request<{ docs: any[] }>("GET", `/api/knowledge-vaults/${encodeURIComponent(id)}/docs`),
  getKnowledgeNote: (id: string, path: string) => request<{ doc: any; content: string; history: any[] }>("GET", `/api/knowledge-vaults/${encodeURIComponent(id)}/note?path=${encodeURIComponent(path)}`),
  writeKnowledgeDoc: (id: string, input: { path: string; content: string; expectedHash?: string | null; force?: boolean }) =>
    request<{ doc: any; hash: string }>("POST", `/api/knowledge-vaults/${encodeURIComponent(id)}/docs`, input),
  listKnowledgeConflicts: (id: string) => request<{ conflicts: any[] }>("GET", `/api/knowledge-vaults/${encodeURIComponent(id)}/conflicts`),
  resolveKnowledgeConflict: (id: string, conflictId: string) => request<any>("POST", `/api/knowledge-vaults/${encodeURIComponent(id)}/conflicts/${encodeURIComponent(conflictId)}/resolve`, {}),
  listKnowledgeProposals: (id: string, status = "pending") => request<{ proposals: any[] }>("GET", `/api/knowledge-vaults/${encodeURIComponent(id)}/proposals?status=${encodeURIComponent(status)}`),
  organizeKnowledgeVault: (id: string) => request<{ proposals: any[]; groups: any[] }>("POST", `/api/knowledge-vaults/${encodeURIComponent(id)}/organize`, {}),
  decideKnowledgeProposal: (id: string, proposalId: string, approve: boolean) =>
    request<any>("POST", `/api/knowledge-vaults/${encodeURIComponent(id)}/proposals/${encodeURIComponent(proposalId)}/decide`, { approve }),

  listArtifactVersions: (id: string) => request<{ versions: any[] }>("GET", `/api/artifacts/${encodeURIComponent(id)}/versions`),
  getArtifactVersion: (id: string, versionId: string, against?: string) =>
    request<{ version: any; diff: any }>("GET", `/api/artifacts/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}?diff=1${against ? `&against=${encodeURIComponent(against)}` : ""}`),
  restoreArtifactVersion: (id: string, versionId: string) => request<any>("POST", `/api/artifacts/${encodeURIComponent(id)}/restore`, { versionId }),
  artifactVersionDownloadUrl: (id: string, versionId: string) => `/api/artifacts/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/download`,

  // Batch 2 Part 3: connected apps and automation
  getApps: () => request<any>("GET", "/api/apps"),
  getAppSetup: () => request<any>("GET", "/api/apps/setup"),
  saveAppSetup: (input: Record<string, unknown>) => request<any>("POST", "/api/apps/setup", input),
  beginAppOAuth: (provider: string, input: Record<string, unknown> = {}) => request<any>("POST", `/api/apps/${encodeURIComponent(provider)}/connect`, input),
  listAppAccounts: () => request<{ accounts: any[] }>("GET", "/api/apps/accounts"),
  renameAppAccount: (id: string, patch: Record<string, unknown>) => request<{ account: any }>("PATCH", `/api/apps/accounts/${encodeURIComponent(id)}`, patch),
  defaultAppAccount: (id: string) => request<{ account: any }>("POST", `/api/apps/accounts/${encodeURIComponent(id)}/default`, {}),
  reconnectAppAccount: (id: string) => request<any>("POST", `/api/apps/accounts/${encodeURIComponent(id)}/reconnect`, {}),
  revokeAppAccount: (id: string) => request<any>("POST", `/api/apps/accounts/${encodeURIComponent(id)}/revoke`, {}),
  composioConnect: (input: Record<string, unknown>) => request<any>("POST", "/api/apps/composio/connect", input),
  composioTools: (toolkit: string) => request<{ tools: any[] }>("GET", `/api/apps/composio/tools?refresh=1&toolkit=${encodeURIComponent(toolkit)}`),
  runAppAction: (input: Record<string, unknown>) => request<any>("POST", "/api/apps/run", input),
  listGmailRules: () => request<{ rules: any[] }>("GET", "/api/gmail/rules"),
  saveGmailRule: (input: Record<string, unknown>, id?: string) => request<{ rule: any }>(id ? "PATCH" : "POST", id ? `/api/gmail/rules/${encodeURIComponent(id)}` : "/api/gmail/rules", input),
  deleteGmailRule: (id: string) => request<any>("DELETE", `/api/gmail/rules/${encodeURIComponent(id)}`),
  gmailInbox: (params: { accountId?: string; q?: string; maxResults?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.accountId) q.set("accountId", params.accountId);
    if (params.q) q.set("q", params.q);
    if (params.maxResults) q.set("maxResults", String(params.maxResults));
    return request<any>("GET", `/api/gmail/inbox${q.toString() ? `?${q}` : ""}`);
  },
  getGmailMessage: (id: string, accountId?: string) => request<any>("GET", `/api/gmail/messages/${encodeURIComponent(id)}${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ""}`),
  gmailApplyRule: (id: string, input: Record<string, unknown>) => request<any>("POST", `/api/gmail/messages/${encodeURIComponent(id)}/apply-rule`, input),
  listGmailDrafts: () => request<{ drafts: any[] }>("GET", "/api/gmail/drafts"),
  createGmailDraft: (input: Record<string, unknown>) => request<any>("POST", "/api/gmail/drafts", input),
  updateGmailDraft: (id: string, input: Record<string, unknown>) => request<{ draft: any }>("PATCH", `/api/gmail/drafts/${encodeURIComponent(id)}`, input),
  deleteGmailDraft: (id: string) => request<any>("DELETE", `/api/gmail/drafts/${encodeURIComponent(id)}`),
  sendGmailDraft: (id: string, approve: boolean) => request<any>("POST", `/api/gmail/drafts/${encodeURIComponent(id)}/send`, { approve }),
  listCalendars: () => request<{ calendars: any[] }>("GET", "/api/calendars"),
  connectIcloudCalendar: (input: Record<string, unknown>) => request<{ calendar: any }>("POST", "/api/calendars/icloud", input),
  updateCalendar: (id: string, patch: Record<string, unknown>) => request<{ calendar: any }>("PATCH", `/api/calendars/${encodeURIComponent(id)}`, patch),
  deleteCalendar: (id: string) => request<any>("DELETE", `/api/calendars/${encodeURIComponent(id)}`),
  listCalendarEvents: (id: string, from?: number, to?: number) => {
    const q = new URLSearchParams();
    if (from) q.set("from", String(from));
    if (to) q.set("to", String(to));
    return request<any>("GET", `/api/calendars/${encodeURIComponent(id)}/events${q.toString() ? `?${q}` : ""}`);
  },
  createCalendarEvent: (id: string, input: Record<string, unknown>) => request<any>("POST", `/api/calendars/${encodeURIComponent(id)}/events`, input),
  updateCalendarEvent: (id: string, eventId: string, input: Record<string, unknown>) => request<any>("PATCH", `/api/calendars/${encodeURIComponent(id)}/events/${encodeURIComponent(eventId)}`, input),
  deleteCalendarEvent: (id: string, eventId: string, input: { etag: string; approve: boolean }) => request<any>("POST", `/api/calendars/${encodeURIComponent(id)}/events/${encodeURIComponent(eventId)}/delete`, input),
  listChatIntegrations: () => request<{ integrations: any[] }>("GET", "/api/chat"),
  syncChatChannels: (id: string) => request<{ integration: any }>("POST", `/api/chat/${encodeURIComponent(id)}/sync-channels`, {}),
  updateChatChannel: (channelId: string, patch: Record<string, unknown>) => request<{ channel: any }>("PATCH", `/api/chat/channels/${encodeURIComponent(channelId)}`, patch),
  readChatChannel: (integrationId: string, channelId: string, limit = 20) => request<any>("POST", `/api/chat/${encodeURIComponent(integrationId)}/channels/${encodeURIComponent(channelId)}/read`, { limit }),
  postChatChannel: (integrationId: string, channelId: string, text: string, approve: boolean) => request<any>("POST", `/api/chat/${encodeURIComponent(integrationId)}/channels/${encodeURIComponent(channelId)}/post`, { text, approve }),
  listRoutines: () => request<{ routines: any[] }>("GET", "/api/routines"),
  previewRoutine: (input: Record<string, unknown>) => request<any>("POST", "/api/routines/preview", input),
  createRoutine: (input: Record<string, unknown>) => request<{ routine: any }>("POST", "/api/routines", input),
  updateRoutine: (id: string, patch: Record<string, unknown>) => request<{ routine: any }>("PATCH", `/api/routines/${encodeURIComponent(id)}`, patch),
  deleteRoutine: (id: string) => request<any>("DELETE", `/api/routines/${encodeURIComponent(id)}`),
  routineAction: (id: string, action: "pause" | "resume" | "run-now") => request<any>("POST", `/api/routines/${encodeURIComponent(id)}/${action}`, {}),
  routineRuns: (routineId?: string) => request<{ runs: any[] }>("GET", `/api/routines/runs${routineId ? `?routineId=${encodeURIComponent(routineId)}` : ""}`),
  routineCalendar: (from?: number, to?: number) => request<any>("GET", `/api/routines/calendar?from=${from ?? ""}&to=${to ?? ""}`),
  getRoutineRun: (id: string) => request<{ run: any }>("GET", `/api/routine-runs/${encodeURIComponent(id)}`),
  listWebhooks: () => request<{ triggers: any[] }>("GET", "/api/webhooks"),
  createWebhook: (input: Record<string, unknown>) => request<any>("POST", "/api/webhooks", input),
  getWebhook: (id: string) => request<{ trigger: any }>("GET", `/api/webhooks/${encodeURIComponent(id)}`),
  updateWebhook: (id: string, patch: Record<string, unknown>) => request<{ trigger: any }>("PATCH", `/api/webhooks/${encodeURIComponent(id)}`, patch),
  deleteWebhook: (id: string) => request<any>("DELETE", `/api/webhooks/${encodeURIComponent(id)}`),
  rotateWebhook: (id: string) => request<any>("POST", `/api/webhooks/${encodeURIComponent(id)}/rotate-secret`, {}),
  webhookDeliveries: (id: string) => request<{ deliveries: any[] }>("GET", `/api/webhooks/${encodeURIComponent(id)}/deliveries`),
  testWebhook: (id: string, payload?: unknown) => request<any>("POST", `/api/webhooks/${encodeURIComponent(id)}/test`, { payload }),
  getTriggers: () => request<any>("GET", "/api/triggers"),
  triggerAction: (type: string, id: string, action: string, body: Record<string, unknown> = {}) => request<any>("POST", `/api/triggers/${type}/${encodeURIComponent(id)}/${action}`, body),
  deleteTrigger: (type: string, id: string) => request<any>("DELETE", `/api/triggers/${type}/${encodeURIComponent(id)}`),
  getPauseStates: () => request<any>("GET", "/api/pause-states"),
  setPause: (input: Record<string, unknown>) => request<any>("POST", "/api/pause", input),
  // Batch 2 Part 4: receipts, proactive, proposals, lifecycle, evals, analytics, audit
  listRuns: (params: Record<string, unknown> = {}) => request<{ runs: any[]; total: number }>("GET", `/api/runs${queryOf(params)}`),
  getRun: (id: string) => request<{ receipt: any; run: any; log: string }>("GET", `/api/runs/${encodeURIComponent(id)}`),
  getRunLog: (id: string, tailBytes?: number) => request<{ runId: string; log: string; lines: number; rotated: boolean }>("GET", `/api/runs/${encodeURIComponent(id)}/log${tailBytes ? `?tailBytes=${tailBytes}` : ""}`),
  exportRun: (id: string) => request<{ export: any }>("GET", `/api/runs/${encodeURIComponent(id)}/export`),
  pruneRuns: () => request<{ removed: number }>("POST", "/api/runs/prune", {}),
  getRoutineOverrides: (id: string) => request<{ overrides: any; routine: any }>("GET", `/api/routines/${encodeURIComponent(id)}/overrides`),
  setRoutineOverrides: (id: string, patch: Record<string, unknown>) => request<{ overrides: any; routine: any }>("PATCH", `/api/routines/${encodeURIComponent(id)}/overrides`, patch),
  listProactiveRules: (botId?: string) => request<{ rules: any[] }>("GET", `/api/proactive-rules${botId ? `?botId=${encodeURIComponent(botId)}` : ""}`),
  createProactiveRule: (input: Record<string, unknown>) => request<{ rule: any }>("POST", "/api/proactive-rules", input),
  updateProactiveRule: (id: string, patch: Record<string, unknown>) => request<{ rule: any }>("PATCH", `/api/proactive-rules/${encodeURIComponent(id)}`, patch),
  deleteProactiveRule: (id: string) => request<any>("DELETE", `/api/proactive-rules/${encodeURIComponent(id)}`),
  listFollowUps: (params: Record<string, unknown> = {}) => request<{ followUps: any[] }>("GET", `/api/follow-ups${queryOf(params)}`),
  createFollowUp: (input: Record<string, unknown>) => request<{ followUp: any }>("POST", "/api/follow-ups", input),
  updateFollowUp: (id: string, patch: Record<string, unknown>) => request<{ followUp: any }>("PATCH", `/api/follow-ups/${encodeURIComponent(id)}`, patch),
  followUpAction: (id: string, action: "cancel" | "complete", body: Record<string, unknown> = {}) => request<{ followUp: any }>("POST", `/api/follow-ups/${encodeURIComponent(id)}/${action}`, body),
  listProposals: (params: Record<string, unknown> = {}) => request<{ proposals: any[] }>("GET", `/api/proposals${queryOf(params)}`),
  createProposal: (input: Record<string, unknown>) => request<{ proposal: any }>("POST", "/api/proposals", input),
  suggestProposal: (botId: string) => request<{ proposal: any }>("POST", "/api/proposals/suggest", { botId }),
  getProposal: (id: string) => request<{ proposal: any }>("GET", `/api/proposals/${encodeURIComponent(id)}`),
  proposalAction: (id: string, action: "approve" | "reject" | "submit" | "apply" | "rollback", body: Record<string, unknown> = {}) => request<{ proposal: any }>("POST", `/api/proposals/${encodeURIComponent(id)}/${action}`, body),
  listHiring: (params: Record<string, unknown> = {}) => request<{ proposals: any[] }>("GET", `/api/hiring-proposals${queryOf(params)}`),
  createHiring: (input: Record<string, unknown>) => request<{ proposal: any }>("POST", "/api/hiring-proposals", input),
  getHiring: (id: string) => request<{ proposal: any }>("GET", `/api/hiring-proposals/${encodeURIComponent(id)}`),
  hiringAction: (id: string, action: "approve" | "reject", body: Record<string, unknown> = {}) => request<{ proposal: any }>("POST", `/api/hiring-proposals/${encodeURIComponent(id)}/${action}`, body),
  botLifecycle: (id: string) => request<any>("GET", `/api/bots/${encodeURIComponent(id)}/lifecycle`),
  botLifecycleAction: (id: string, to: string, body: Record<string, unknown> = {}) => request<{ lifecycle: any }>("POST", `/api/bots/${encodeURIComponent(id)}/lifecycle`, { to, ...body }),
  botTransfer: (id: string, body: Record<string, unknown>) => request<any>("POST", `/api/bots/${encodeURIComponent(id)}/transfer`, body),
  botOffboardPreview: (id: string) => request<any>("GET", `/api/bots/${encodeURIComponent(id)}/offboard`),
  botOffboard: (id: string, body: Record<string, unknown> = {}) => request<any>("POST", `/api/bots/${encodeURIComponent(id)}/offboard`, body),
  listEvalSuites: () => request<{ suites: any[] }>("GET", "/api/evals/suites"),
  createEvalSuite: (input: Record<string, unknown>) => request<{ suite: any }>("POST", "/api/evals/suites", input),
  getEvalSuite: (id: string) => request<{ suite: any }>("GET", `/api/evals/suites/${encodeURIComponent(id)}`),
  updateEvalSuite: (id: string, patch: Record<string, unknown>) => request<{ suite: any }>("PATCH", `/api/evals/suites/${encodeURIComponent(id)}`, patch),
  deleteEvalSuite: (id: string) => request<any>("DELETE", `/api/evals/suites/${encodeURIComponent(id)}`),
  addEvalCase: (suiteId: string, input: Record<string, unknown>) => request<{ case: any }>("POST", `/api/evals/suites/${encodeURIComponent(suiteId)}/cases`, input),
  updateEvalCase: (id: string, patch: Record<string, unknown>) => request<{ case: any }>("PATCH", `/api/evals/cases/${encodeURIComponent(id)}`, patch),
  deleteEvalCase: (id: string) => request<any>("DELETE", `/api/evals/cases/${encodeURIComponent(id)}`),
  listEvalRuns: (params: Record<string, unknown> = {}) => request<{ runs: any[] }>("GET", `/api/evals/runs${queryOf(params)}`),
  runEval: (input: Record<string, unknown>) => request<{ run: any }>("POST", "/api/evals/runs", input),
  getEvalRun: (id: string) => request<{ run: any }>("GET", `/api/evals/runs/${encodeURIComponent(id)}`),
  exportEvalRun: (id: string, format: "json" | "csv") => request<{ export: any }>("GET", `/api/evals/runs/${encodeURIComponent(id)}/export?format=${format}`),
  getEvalResult: (id: string) => request<{ result: any }>("GET", `/api/evals/results/${encodeURIComponent(id)}`),
  rateEvalResult: (id: string, input: Record<string, unknown>) => request<any>("POST", `/api/evals/results/${encodeURIComponent(id)}/rating`, input),
  compareEvals: (runIds: string[]) => request<any>("POST", "/api/evals/compare", { runIds }),
  analyticsOverview: (params: Record<string, unknown> = {}) => request<any>("GET", `/api/analytics/overview${queryOf(params)}`),
  analyticsTimeseries: (params: Record<string, unknown> = {}) => request<any>("GET", `/api/analytics/timeseries${queryOf(params)}`),
  analyticsExport: (params: Record<string, unknown>, format: "json" | "csv") => request<{ export: any }>("GET", `/api/analytics/export${queryOf({ ...params, format })}`),
  listAudit: (params: Record<string, unknown> = {}) => request<{ entries: any[]; total: number }>("GET", `/api/audit${queryOf(params)}`),
  auditIntegrity: () => request<any>("GET", "/api/audit/integrity"),
  auditExport: (params: Record<string, unknown>, format: "json" | "csv") => request<{ export: any }>("GET", `/api/audit/export${queryOf({ ...params, format })}`),

  // Batch 2 Part 5: channels, board, map, layout, inbox, costs, Bot API, voice, remote access
  getWorkspaceContext: (params: { threadId?: string; roomId?: string; channelId?: string; botId?: string }) =>
    request<{ context: any }>("GET", `/api/context${queryOf(params)}`),
  listChannels: (includeArchived = false) => request<{ channels: any[] }>("GET", `/api/channels${includeArchived ? "?includeArchived=1" : ""}`),
  createChannel: (input: Record<string, unknown>) => request<{ channel: any }>("POST", "/api/channels", input),
  updateChannel: (id: string, patch: Record<string, unknown>) => request<{ channel: any }>("PATCH", `/api/channels/${encodeURIComponent(id)}`, patch),
  deleteChannel: (id: string) => request<{ ok: boolean; movedRoomsTo: string }>("DELETE", `/api/channels/${encodeURIComponent(id)}`),
  addChannelRoom: (id: string, roomId: string) => request<{ channel: any }>("POST", `/api/channels/${encodeURIComponent(id)}/rooms`, { roomId }),
  removeChannelRoom: (id: string, roomId: string) => request<{ channel: any }>("DELETE", `/api/channels/${encodeURIComponent(id)}/rooms/${encodeURIComponent(roomId)}`),
  setChannelMembers: (id: string, botIds: string[]) => request<{ channel: any }>("PUT", `/api/channels/${encodeURIComponent(id)}/members`, { botIds }),
  addChannelKnowledge: (id: string, input: Record<string, unknown>) => request<{ channel: any }>("POST", `/api/channels/${encodeURIComponent(id)}/knowledge`, input),
  removeChannelKnowledge: (id: string, kind: string, refId: string) => request<{ channel: any }>("DELETE", `/api/channels/${encodeURIComponent(id)}/knowledge/${encodeURIComponent(kind)}/${encodeURIComponent(refId)}`),
  teamBoard: (params: Record<string, unknown> = {}) => request<{ columns: any[]; total: number; filters: any; note: string }>("GET", `/api/team-board${queryOf(params)}`),
  moveBoardCard: (taskId: string, input: { column?: string; assigneeBotId?: string | null }) => request<{ task: any; board: any }>("POST", `/api/team-board/${encodeURIComponent(taskId)}`, input),
  teamMap: () => request<{ departments: any[]; bots: any[]; edges: any[]; notes: string[]; generatedAt: number }>("GET", "/api/team-map"),
  setReportingLine: (botId: string, managerBotId: string | null) => request<{ bot: any; map: any }>("PATCH", "/api/team-map/reporting", { botId, managerBotId }),
  getLayout: () => request<{ layout: LayoutState }>("GET", "/api/layout"),
  saveLayout: (patch: Partial<LayoutState>) => request<{ layout: LayoutState }>("PUT", "/api/layout", patch),
  pinThread: (threadId: string, pinned: boolean) => request<{ layout: LayoutState }>("POST", `/api/threads/${encodeURIComponent(threadId)}/pin`, { pinned }),
  listInbox: (filter: "needs_you" | "for_info" | "done" | "all" = "needs_you", limit = 100) =>
    request<{ items: InboxItem[]; counts: InboxCounts; filter: string; types: string[] }>("GET", `/api/inbox?filter=${filter}&limit=${limit}`),
  syncInbox: () => request<{ result: any; counts: InboxCounts }>("POST", "/api/inbox/sync", {}),
  inboxAction: (id: string, action: "read" | "unread" | "done" | "restore" | "dismiss") =>
    request<{ item: InboxItem }>("POST", `/api/inbox/${encodeURIComponent(id)}/${action}`, {}),
  getNotificationPrefs: () => request<{ preferences: any }>("GET", "/api/notifications/preferences"),
  saveNotificationPrefs: (patch: Record<string, unknown>) => request<{ preferences: any }>("PUT", "/api/notifications/preferences", patch),
  pushSubscriptions: () => request<{ subscriptions: any[]; vapidPublicKey: string }>("GET", "/api/notifications/subscriptions"),
  subscribePush: (input: Record<string, unknown>) => request<{ subscription: any; vapidPublicKey: string }>("POST", "/api/notifications/subscribe", input),
  revokePush: (id: string) => request<any>("DELETE", `/api/notifications/subscribe/${encodeURIComponent(id)}`),
  testPush: (id?: string) => request<{ sent: number; failed: number }>("POST", "/api/notifications/test", id ? { id } : {}),
  botKeys: (botId: string) => request<{ keys: any[]; endpoint: any }>("GET", `/api/bots/${encodeURIComponent(botId)}/api-keys`),
  createBotKey: (botId: string, input: Record<string, unknown>) => request<{ key: any; secret: string; endpoint: any; warning?: string }>("POST", `/api/bots/${encodeURIComponent(botId)}/api-keys`, input),
  revokeBotKey: (botId: string, keyId: string) => request<any>("POST", `/api/bots/${encodeURIComponent(botId)}/api-keys/${encodeURIComponent(keyId)}/revoke`, {}),
  botApiInfo: (botId: string) => request<any>("GET", `/api/bots/${encodeURIComponent(botId)}/api-info`),
  botApiOpenapi: () => request<any>("GET", "/api/bot-api/openapi.json"),
  captureScreenshot: (threadId: string, input: { label?: string; environmentId?: string; redact?: boolean } = {}) =>
    request<{ screenshot: ScreenshotInfo; message: any }>("POST", `/api/threads/${encodeURIComponent(threadId)}/${input.label !== undefined ? "screenshot" : "screenshots"}`, input),
  threadScreenshots: (threadId: string) => request<{ screenshots: ScreenshotInfo[] }>("GET", `/api/threads/${encodeURIComponent(threadId)}/screenshots`),
  threadCost: (threadId: string) => request<any>("GET", `/api/threads/${encodeURIComponent(threadId)}/cost`),
  costSummary: (params: Record<string, unknown> = {}) => request<any>("GET", `/api/costs/summary${queryOf(params)}`),
  costEvents: (params: Record<string, unknown> = {}) => request<{ events: any[]; limit: number; offset: number; currency: string }>("GET", `/api/costs/events${queryOf(params)}`),
  costExport: (params: Record<string, unknown>, format: "json" | "csv") => request<{ export: { filename: string; mime: string; content: string; format: string } }>("GET", `/api/costs/export${queryOf({ ...params, format })}`),
  costExportUrl: (params: Record<string, unknown>, format: "json" | "csv") => `/api/costs/export${queryOf({ ...params, format, raw: 1 })}`,
  voiceProviders: () => request<any>("GET", "/api/tts/providers"),
  saveTtsSetup: (input: Record<string, unknown>) => request<any>("PUT", "/api/tts/setup", input),
  saveSttSetup: (input: Record<string, unknown>) => request<any>("PUT", "/api/stt/setup", input),
  getVoiceProfile: (botId: string) => request<{ profile: VoiceProfileView }>("GET", `/api/bots/${encodeURIComponent(botId)}/voice`),
  saveVoiceProfile: (botId: string, input: Record<string, unknown>) => request<{ profile: VoiceProfileView }>("PUT", `/api/bots/${encodeURIComponent(botId)}/voice`, input),
  testVoice: (botId: string, input: { provider?: string; voiceId?: string } = {}) => request<{ preview: SpeechPreview }>("POST", `/api/bots/${encodeURIComponent(botId)}/voice/test`, input),
  ttsPreview: (input: Record<string, unknown>) => request<{ preview: SpeechPreview }>("POST", "/api/tts/preview", input),
  dictationStatus: () => request<any>("GET", "/api/dictation/status"),
  dictationJobs: (limit = 20) => request<{ jobs: any[] }>("GET", `/api/dictation/jobs?limit=${limit}`),
  dictateAudio: async (blob: Blob, mime: string, durationMs: number, language = ""): Promise<any> => {
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream", "x-audio-mime": mime, "x-audio-duration-ms": String(Math.round(durationMs)) };
    if (language) headers["x-audio-language"] = language;
    const csrf = csrfToken;
    if (csrf) headers["X-CSRF-Token"] = csrf;
    let res: Response;
    try {
      res = await fetch("/api/dictation", { method: "POST", headers, body: blob, credentials: "same-origin" });
    } catch {
      throw new ApiError(0, "Could not reach the OpenCrew server for dictation.");
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? `Dictation failed (${res.status}).`);
    return data;
  },
  remoteConfig: () => request<{ config: any }>("GET", "/api/settings/remote-access"),
  saveRemoteConfig: (input: { publicUrl?: string; trustedProxies?: string; allowedOrigins?: string }) => request<{ config: any }>("PUT", "/api/settings/remote-access", input),
  remoteDiagnostics: () => request<any>("GET", "/api/diagnostics/remote-access"),
};

function queryOf(params: Record<string, unknown>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

async function uploadForm<T>(path: string, form: FormData): Promise<T> {
  const headers: Record<string, string> = {};
  if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
  let res: Response;
  try {
    res = await fetch(path, { method: "POST", body: form, headers, credentials: "same-origin" });
  } catch {
    throw new ApiError(0, "Could not upload the file. Check that the server is running.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? `Upload failed (${res.status}).`);
  return data as T;
}
