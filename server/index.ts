import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.ts";
import { EventHub } from "./events.ts";
import { AppError, Store } from "./store.ts";
import { TurnRuntime } from "./runtime.ts";
import { ModelNotConfiguredError, ProviderError, viewModelConfig, type ModelConfig } from "./model.ts";
import {
  MAX_UPLOAD_BYTES,
  UploadError,
  attachmentPath,
  parseMultipart,
  storeUpload,
  validateAndSniff,
} from "./attachments.ts";
import { redactSecrets } from "./redact.ts";
import { ActivityService } from "./activity.ts";
import { CrewService } from "./crew.ts";
import { TaskService } from "./tasks.ts";
import { Scheduler } from "./scheduler.ts";
import { Orchestrator } from "./orchestrator.ts";
import { Vault, VaultError } from "./vault.ts";
import { ProviderRegistry } from "./providers.ts";
import { ModelGateway } from "./gateway.ts";
import { ContextStore } from "./context.ts";
import { PermissionBroker, TOOL_GROUPS, BUILTIN_TOOLS } from "./broker.ts";
import { ApprovalService } from "./approvals.ts";
import { McpService } from "./mcp.ts";
import { SkillsService } from "./skills.ts";
import { ArtifactService } from "./artifacts.ts";
import { MemoryService } from "./memory.ts";
import { FileService } from "./files.ts";
import { ProjectService } from "./projects.ts";
import { Logger } from "./logger.ts";
import { PolicyService } from "./policy.ts";
import { UsageService } from "./usage.ts";
import { CredentialService } from "./credentials.ts";
import { PresetService } from "./presets.ts";
import { BackupService } from "./backups.ts";
import { DiagnosticsService } from "./diagnostics.ts";
import { InspectorService } from "./inspector.ts";
import { generateSetupOptions } from "./wizard.ts";
import { BrowserError, BrowserService } from "./browser.ts";
import { EnvError, EnvironmentService } from "./environments.ts";
import { TeamPackageService } from "./teamImport.ts";
import { VaultCenterService } from "./secretsCenter.ts";
import { WebError, WebService } from "./web.ts";
import { MeetingService } from "./meetingNotes.ts";
import { ConnectorService } from "./connectors.ts";
import { KnowledgeVaultService } from "./obsidian.ts";
import { AppService } from "./apps.ts";
import { PauseService, RoutineService, WebhookService } from "./automation.ts";
import { AuditLogService } from "./audit.ts";
import { RunReceiptService } from "./receipts.ts";
import { ProactiveService } from "./proactive.ts";
import { AutonomyService } from "./autonomy.ts";
import { EvalService } from "./evals.ts";
import { AnalyticsService } from "./analytics.ts";
import { RemoteAccessService } from "./remote.ts";
import { WebPushService } from "./push.ts";
import { WorkspaceService } from "./workspace.ts";
import { BotApiService, botApiTransportAllowed } from "./botApi.ts";
import { VoiceService } from "./voice.ts";
import { ChiefService } from "./chief.ts";

export interface ServerOptions {
  dataDir?: string;
  host?: string;
  port?: number;
  modelEnv?: { baseUrl?: string; apiKey?: string; model?: string };
}

export interface OpenCrewServer {
  server: Server;
  store: Store;
  runtime: TurnRuntime;
  events: EventHub;
  chief: ChiefService;
  dataDir: string;
  activity: ActivityService;
  crew: CrewService;
  tasks: TaskService;
  scheduler: Scheduler;
  orchestrator: Orchestrator;
  vault: Vault;
  providers: ProviderRegistry;
  gateway: ModelGateway;
  contextStore: ContextStore;
  broker: PermissionBroker;
  approvals: ApprovalService;
  mcp: McpService;
  skills: SkillsService;
  artifacts: ArtifactService;
  memory: MemoryService;
  files: FileService;
  projects: ProjectService;
  logger: Logger;
  policy: PolicyService;
  usage: UsageService;
  credentials: CredentialService;
  presets: PresetService;
  backups: BackupService;
  diagnostics: DiagnosticsService;
  inspector: InspectorService;
  browser: BrowserService;
  environments: EnvironmentService;
  teamPackages: TeamPackageService;
  vaultCenter: VaultCenterService;
  web: WebService;
  meetings: MeetingService;
  connectors: ConnectorService;
  knowledgeVaults: KnowledgeVaultService;
  appService: AppService;
  pause: PauseService;
  routines: RoutineService;
  webhooks: WebhookService;
  auditLog: AuditLogService;
  receipts: RunReceiptService;
  proactive: ProactiveService;
  autonomy: AutonomyService;
  evals: EvalService;
  analytics: AnalyticsService;
  remote: RemoteAccessService;
  push: WebPushService;
  workspace: WorkspaceService;
  botApi: BotApiService;
  voice: VoiceService;
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
};

const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

function json(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new AppError(413, "The request body is too large.");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError(400, "The request body was not valid JSON.");
  }
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  let hardCap = false;
  for await (const chunk of req) {
    const len = (chunk as Buffer).length;
    size += len;
    if (size > limit) tooLarge = true;
    if (!tooLarge) chunks.push(chunk as Buffer);
    // Drain moderate oversized bodies so the client receives a clean 413 instead of a reset connection.
    if (size > 32 * 1024 * 1024) {
      hardCap = true;
      break;
    }
  }
  if (tooLarge) throw new AppError(413, hardCap ? "The request body is much too large." : "The request body is too large.");
  return Buffer.concat(chunks);
}

function clientKey(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

export function createOpenCrewServer(options: ServerOptions = {}): OpenCrewServer {
  const dataDir = options.dataDir ?? process.env.OPENCREW_DATA_DIR ?? join(process.cwd(), ".opencrew-data");
  const db = openDb(dataDir);
  const logger = new Logger(dataDir);
  const auditSecurity = (type: string, summary: string, data: Record<string, unknown> = {}) => {
    try {
      db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(
        randomUUID(),
        type,
        summary,
        JSON.stringify(data),
        Date.now(),
      );
    } catch {
      // audit must not break the request
    }
  };
  const events = new EventHub(db);
  const store = new Store(db, dataDir, events);
  const auditLog = new AuditLogService({ db, events });
  const receipts = new RunReceiptService({ db, store, events, dataDir });
  const auth = null;
  const modelEnv = options.modelEnv ?? {
    baseUrl: process.env.OPENCREW_MODEL_BASE_URL,
    apiKey: process.env.OPENCREW_MODEL_API_KEY,
    model: process.env.OPENCREW_MODEL_NAME,
  };

  const getModelConfig = (): ModelConfig | null => {
    if (modelEnv.baseUrl && modelEnv.model) {
      return { baseUrl: modelEnv.baseUrl, apiKey: modelEnv.apiKey ?? "", model: modelEnv.model };
    }
    const raw = store.getSetting("model_config");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ModelConfig>;
      if (!parsed.baseUrl || !parsed.model) return null;
      return { baseUrl: parsed.baseUrl, apiKey: parsed.apiKey ?? "", model: parsed.model };
    } catch {
      return null;
    }
  };
  const modelSource = (): "env" | "settings" | "none" => {
    if (modelEnv.baseUrl && modelEnv.model) return "env";
    return store.getSetting("model_config") ? "settings" : "none";
  };

  const vault = new Vault(db, dataDir);
  logger.setSecretValues(() => {
    try {
      return vault.allSecretValues();
    } catch {
      return [];
    }
  });
  const providers = new ProviderRegistry(db, store, events, vault);
  // Use OPENCREW_MODEL_* env vars or a saved legacy model_config as the bootstrap provider.
  providers.ensureBootstrap({ baseUrl: modelEnv.baseUrl, apiKey: modelEnv.apiKey, model: modelEnv.model });
  const usage = new UsageService({ db, store, events, providers, logger });
  const modelGateway = new ModelGateway({ db, store, events, registry: providers, usage });
  const contextStore = new ContextStore(db);
  const approvals = new ApprovalService(db, store, events);
  const broker = new PermissionBroker(db, store, events);
  const mcp = new McpService(db, store, events, vault);
  broker.setMcp(mcp);
  const skills = new SkillsService(db, store, events, dataDir);
  const artifacts = new ArtifactService(db, dataDir, events);
  const memory = new MemoryService({ db, store, dataDir, events, secretValues: () => vault.allSecretValues(), gateway: modelGateway });
  const projects = new ProjectService({ db, store, dataDir, events });
  const files = new FileService({ db, store, dataDir, events, artifacts });
  const policy = new PolicyService({ db, store, events, providers, logger });
  const credentials = new CredentialService({ db, store, events, vault, providers, logger });
  const presets = new PresetService({ db, store, events, broker, policy, logger });
  const backups = new BackupService({ db, store, events, vault, logger, dataDir });
  let environments: EnvironmentService;
  const browser = new BrowserService({
    db,
    dataDir,
    store,
    events,
    vault,
    logger,
    saveScreenshot: (input) => environments.saveScreenshotArtifact(input),
  });
  environments = new EnvironmentService({ db, store, events, dataDir, vault, artifacts, logger, browser });
  const activity = new ActivityService(db, events);
  const crew = new CrewService(db, store, events, activity);
  const tasks = new TaskService(db, store, events, activity);
  // ── Batch 2 Part 2: knowledge, research and integrations ──
  const auditRow = (type: string, summary: string, data: Record<string, unknown>) => {
    try {
      db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(
        randomUUID(),
        type,
        summary,
        JSON.stringify(data),
        Date.now(),
      );
    } catch {
      // audit must not break the request
    }
  };
  const teamPackages = new TeamPackageService({
    db,
    store,
    events,
    crew,
    skills,
    resolveModel: (ref) => providers.resolveRef(ref)?.ref ?? null,
    audit: auditRow,
  });
  const vaultCenter = new VaultCenterService({ db, store, events, vault });
  const web = new WebService({ db, store, events, vault, artifacts, audit: auditRow });
  const connectors = new ConnectorService({ db, store, events, vault, vaultCenter, audit: auditRow });
  vaultCenter.setExternalResolver(async (ref) => (ref.startsWith("bitwarden:") ? vaultCenter.resolveBitwardenRef(ref) : null));
  const knowledgeVaults = new KnowledgeVaultService({ db, store, events, dataDir, memory, audit: auditRow });
  const meetings = new MeetingService({ db, store, events, vault, artifacts, tasks, gateway: modelGateway, audit: auditRow });
  // ── Batch 2 Part 3: connected apps and automation ──
  const listenPort = options.port ?? (Number(process.env.OPENCREW_PORT) || 8799);
  const pause = new PauseService({ db, store, events });
  const appService = new AppService({ db, store, events, vault, port: listenPort });
  let workspaceRef: WorkspaceService | null = null;
  const runtime = new TurnRuntime({
    db,
    store,
    events,
    dataDir,
    gateway: modelGateway,
    broker,
    approvals,
    contextStore,
    skills,
    mcp,
    memory,
    projects,
    artifacts,
    files,
    policy,
    usage,
    logger,
    environments,
    web,
    connectors,
    vaults: knowledgeVaults,
    apps: appService,
    receipts,
    pauseCheck: (botId: string) => pause.effective(botId),
    channelContext: (threadId: string) => {
      if (!workspaceRef) return null;
      const ctx = workspaceRef.resolveContext({ threadId });
      const channelSource = (ctx.sources as { source: string; text: string }[]).find((s) => s.source === "channel");
      return { text: channelSource?.text ?? "", workingFolder: ctx.workingFolder ?? "" };
    },
    onScreenshot: (input: { botId: string; threadId: string; toolName: string; output: string }) => {
      try {
        workspaceRef?.recordToolScreenshot(input);
      } catch {
        // Screenshot cards must not fail the tool result.
      }
    },
  });
  const routines = new RoutineService({ db, store, events, runtime, pause });
  const webhooks = new WebhookService({ db, store, events, runtime, pause });
  const proactive = new ProactiveService({ db, store, events, runtime, pauseCheck: (botId: string) => pause.effective(botId), audit: auditLog, receipts });
  const autonomy = new AutonomyService({ db, store, events, audit: auditLog, runtime, environments });
  const evals = new EvalService({ db, store, events, dataDir, gateway: modelGateway, audit: auditLog });
  const analytics = new AnalyticsService({ db, store });
  const chief = new ChiefService({ db, store, events, broker, policy, skills, audit: (action, summary, data) => auditLog.record({ action, summary, after: data ?? {} }) });
  // ── Chief bot: on first open, offer to install with instructions and skills ──
  const auditP5 = (action: string, summary: string, data: Record<string, unknown> = {}) => {
    try {
      auditLog.record({ action, summary, after: data });
    } catch {
      // audit must not break the request
    }
  };
  const remote = new RemoteAccessService({
    db,
    store,
    events,
    port: listenPort,
    bindHost: options.host ?? process.env.OPENCREW_HOST ?? "127.0.0.1",
    logger,
    audit: auditP5,
  });
  const push = new WebPushService({ db, store, events, vault, logger, audit: auditP5 });
  const workspace = new WorkspaceService({
    db,
    store,
    events,
    dataDir,
    crew,
    tasks,
    artifacts,
    environments,
    approvals,
    proactive,
    autonomy,
    push,
    logger,
    audit: auditP5,
  });
  workspaceRef = workspace;
  const voice = new VoiceService({ db, store, events, dataDir, vault, logger, audit: auditP5 });
  const botApi = new BotApiService({ db, store, events, runtime, receipts, remote, port: listenPort, audit: auditP5, secretValues: () => vault.allSecretValues(), logger });
  try {
    voice.pruneCache();
  } catch {
    // cache cleanup is best effort
  }
  const scheduler = new Scheduler(db);
  const orchestrator = new Orchestrator({ db, store, events, runtime, crew, tasks, scheduler, activity, gateway: modelGateway, artifacts, scheduleFollowUp: (input) => proactive.createFollowUp({ ...input, createdBy: "agent" }), proposeHiring: (input) => autonomy.createHiring(input) });
  const diagnostics = new DiagnosticsService({ db, store, dataDir, vault, providers, mcp, scheduler, logger, broker, policy });
  const inspector = new InspectorService({ db, store, vault, runtime, gateway: modelGateway });
  runtime.setOrchestrator(orchestrator);
  runtime.recoverInterrupted();
  orchestrator.recoverInterrupted();
  orchestrator.ensureBriefSchedule();
  scheduler.register("memory_upkeep", async (job) => {
    const botId = job.refId;
    if (!memory.isUpkeepEnabled(botId)) return;
    try {
      await memory.runUpkeep(botId, { apply: true });
    } catch (err) {
      console.error("[opencrew] memory upkeep job failed:", err);
    }
    if (memory.isUpkeepEnabled(botId)) scheduler.enqueue("memory_upkeep", botId, Date.now() + 24 * 3600_000, {});
  });
  scheduler.register("backup", async () => {
    try {
      backups.createBackup({ kind: "scheduled" });
    } catch (err) {
      logger.error("Scheduled backup failed", { error: err instanceof Error ? err.message : String(err) });
    }
    const s = backups.settings();
    if (s.schedule !== "off") {
      const next = backups.scheduleNextAt(s.schedule);
      if (next) {
        store.setSetting("backup_next_run", String(next));
        scheduler.enqueue("backup", "scheduled", next, {});
      }
    }
  });
  backups.bindScheduler(
    (kind, refId, runAt, payload) => scheduler.enqueue(kind, refId, runAt, payload),
    (kind, refId) => scheduler.cancelPending(kind, refId),
  );
  backups.applySchedule();
  browser.recoverInterrupted();
  void environments.recoverInterrupted();
  environments.startSweeper();
  knowledgeVaults.startWatcher();
  routines.start();
  const proactiveTickRaw = Number(store.getSetting("proactive.tick_ms"));
  const proactiveTimer = setInterval(() => {
    try {
      proactive.tick();
    } catch (err) {
      logger.error("Proactive tick failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }, Number.isFinite(proactiveTickRaw) && proactiveTickRaw >= 100 ? Math.min(proactiveTickRaw, 60_000) : 30_000);
  proactiveTimer.unref?.();
  const inboxTimer = setInterval(() => {
    void workspace.syncInbox().catch((err) => logger.warn("Inbox sync failed", { error: err instanceof Error ? err.message : String(err) }));
  }, 15_000);
  inboxTimer.unref?.();
  void workspace.syncInbox().catch(() => undefined);
  try {
    receipts.prune();
  } catch {
    // retention cleanup is best effort
  }
  scheduler.start();
  logger.info("Server started", { schemaVersion: diagnostics.report().schemaVersion });
  void auditSecurity;
  for (const bot of store.listBots({})) {
    if (memory.isUpkeepEnabled(bot.id) && !scheduler.findPending("memory_upkeep", bot.id)) {
      scheduler.enqueue("memory_upkeep", bot.id, Date.now() + 24 * 3600_000, {});
    }
  }

  const distDir = resolve(fileURLToPath(new URL("../dist", import.meta.url)));

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    try {
      if (pathname === "/api/health" && method === "GET") {
        return json(res, 200, { ok: true, app: "opencrew", time: Date.now() });
      }

      // Public webhook ingress: no owner session; the per-trigger bearer secret and rate limits protect it.
      const publicHook = /^\/hooks\/([A-Za-z0-9_-]{4,80})$/.exec(pathname);
      if (publicHook) {
        const rawBody = await readRawBody(req, 2 * 1024 * 1024 + 1);
        const out = await webhooks.ingest(publicHook[1], {
          method,
          headers: req.headers,
          rawBody,
          sourceIp: clientKey(req),
          queryToken: url.searchParams.get("token") ?? undefined,
        });
        return json(res, out.status, out.body);
      }

      if (!pathname.startsWith("/api/")) {
        return serveStatic(req, res, pathname, distDir);
      }

      // ── Part 5: public Bot API (/api/v1). Bearer key auth, no cookies, allowlisted CORS only. ──
      if (pathname.startsWith("/api/v1/")) {
        const cors = remote.corsHeaders(req);
        if (method === "OPTIONS") {
          res.writeHead(204, { ...SECURITY_HEADERS, ...cors });
          res.end();
          return;
        }
        let keyId: string | null = null;
        let botIdForLog: string | null = null;
        let idemForLog: string | null = null;
        let requestHash = "";
        try {
          const transport = botApiTransportAllowed(remote, req);
          if (!transport.ok) throw new AppError(403, transport.reason);
          const authInfo = botApi.authenticate(req);
          keyId = authInfo.key.id;
          botIdForLog = authInfo.botId;
          botApi.checkRateLimit(keyId);
          let out: unknown = null;
          const v1Send = /^\/api\/v1\/bots\/([^/]+)\/messages$/.exec(pathname);
          const v1Threads = /^\/api\/v1\/bots\/([^/]+)\/threads$/.exec(pathname);
          const v1Messages = /^\/api\/v1\/threads\/([^/]+)\/messages$/.exec(pathname);
          const v1Run = /^\/api\/v1\/runs\/([^/]+)$/.exec(pathname);
          if (v1Send && method === "POST") {
            const raw = await readRawBody(req, 1024 * 1024 + 1);
            let body: any = {};
            if (raw.length) {
              try {
                body = JSON.parse(raw.toString("utf8"));
              } catch {
                throw new AppError(400, "The request body was not valid JSON.");
              }
            }
            if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError(400, "The request body must be a JSON object.");
            requestHash = createHash("sha256").update(raw).digest("hex");
            const headerIdem = String(req.headers["idempotency-key"] ?? "").trim().slice(0, 120);
            idemForLog = headerIdem || (typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim().slice(0, 120) : "") || null;
            out = await botApi.sendMessage(authInfo.key, v1Send[1], body, { idempotencyKey: idemForLog ?? undefined });
          } else if (v1Threads && method === "GET") {
            out = botApi.listThreads(authInfo.key, v1Threads[1]);
          } else if (v1Messages && method === "GET") {
            out = botApi.threadMessages(authInfo.key, v1Messages[1]);
          } else if (v1Run && method === "GET") {
            out = botApi.getRun(authInfo.key, v1Run[1]);
          } else {
            throw new AppError(404, "Not found.");
          }
          // Only message sends keep a response summary (for idempotent replay); read endpoints never write message content to the log.
          botApi.logRequest({ keyId, botId: botIdForLog, method, path: pathname, status: 200, idempotencyKey: idemForLog, requestHash, responseSummary: v1Send ? out : undefined });
          try {
            auditLog.record({ actor: "bot_api", action: "bot_api.request", targetType: "bot", targetId: botIdForLog ?? "", summary: `Bot API ${method} ${pathname} succeeded.`, after: { keyId, prefix: authInfo.key.prefix, path: pathname } });
          } catch {
            // audit must not break the response
          }
          return json(res, 200, out, cors);
        } catch (err) {
          let status = 500;
          let message = "Something went wrong on the server. Try again.";
          if (err instanceof AppError) {
            status = err.status;
            message = err.message;
          } else if (err instanceof ProviderError) {
            status = 502;
            message = err.message;
          } else if (err instanceof ModelNotConfiguredError) {
            status = 400;
            message = err.message;
          } else {
            console.error(`[opencrew] v1 ${requestId} ${method} ${pathname} failed:`, err);
          }
          const safe = redactSecrets(message);
          botApi.logRequest({ keyId, botId: botIdForLog, method, path: pathname, status, requestHash });
          return json(res, status, { error: { message: safe, requestId } }, cors);
        }
      }

      // ── Local single-user mode: no login or password is needed ──
      if (pathname === "/api/me" && method === "GET") {
        return json(res, 200, {
          authenticated: true,
          needsSetup: false,
          csrfToken: null,
          localMode: true,
        });
      }

      if (pathname === "/api/auth/logout" && method === "POST") {
        return json(res, 200, { ok: true });
      }

      // Public share snapshot.
      const shareGet = /^\/api\/shares\/([^/]+)$/.exec(pathname);
      if (shareGet && method === "GET" && !isHttpMethodMutation(method)) {
        const snapshot = store.getShareByToken(shareGet[1]);
        if (!snapshot) throw new AppError(404, "This share link is not valid or has expired.");
        return json(res, 200, { share: snapshot });
      }
      // Public read-only team package share link (expiring, revocable).
      const publicShareLink = /^\/api\/share-links\/public\/([^/]+)$/.exec(pathname);
      if (publicShareLink && method === "GET") {
        return json(res, 200, teamPackages.getPublicShare(publicShareLink[1]));
      }
      // Public OAuth redirect landing route: state + PKCE are checked in the service.
      const publicOAuthCallback = pathname === "/api/connectors/oauth/callback";
      if (publicOAuthCallback && method === "GET") {
        // The callback still requires an owner session so a stranger cannot bind an account.
      }

      // ── Local single-user mode: no sign-in or CSRF session is needed ──
      const mutating = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
      if (mutating) {
        remote.checkRequestOrigin(req);
      }

      // ── Events SSE ───────────────────────────────────────────
      if (pathname === "/api/events" && method === "GET") {
        remote.checkRequestOrigin(req);
        const headerLast = Number(req.headers["last-event-id"] ?? 0) || 0;
        const queryLast = Number(url.searchParams.get("lastEventId") ?? 0) || 0;
        const lastId = Math.max(headerLast, queryLast);
        res.setHeader("X-Accel-Buffering", "no");
        const unsubscribe = events.subscribe(res, lastId);
        req.on("close", unsubscribe);
        return;
      }

      // ── Batch 2 Part 1: agent computers, browsers, provisioning ──
      if (pathname === "/api/environments/settings" && method === "GET") {
        return json(res, 200, { settings: environments.settings(), providers: await environments.providerStatuses(), browser: { executable: browser.browserExecutable(), hostedConfigured: Boolean(browser.hostedBrowserConfig().token), hostedUrl: browser.hostedBrowserConfig().url } });
      }
      if (pathname === "/api/environments/settings" && (method === "PUT" || method === "PATCH")) {
        return json(res, 200, { settings: environments.updateSettings(await readJsonBody(req)) });
      }
      if (pathname === "/api/environments/providers" && method === "GET") {
        return json(res, 200, { providers: await environments.providerStatuses() });
      }
      if (pathname === "/api/environments/quotas" && method === "GET") {
        return json(res, 200, { quotas: environments.listQuotas(), workspaceQuota: environments.getQuota("workspace", "") });
      }
      if (pathname === "/api/environments/quotas" && (method === "PUT" || method === "POST")) {
        const body = await readJsonBody(req);
        return json(res, 200, { quota: environments.setQuota(body), quotas: environments.listQuotas() });
      }
      if (pathname === "/api/environments/costs" && method === "GET") {
        return json(res, 200, { costs: environments.costSummary(), quota: environments.getQuota("workspace", "") });
      }
      if (pathname === "/api/environments/sweep" && method === "POST") {
        return json(res, 200, { result: await environments.sweep() });
      }
      if (pathname === "/api/environments" && method === "GET") {
        return json(res, 200, {
          environments: environments.list({
            botId: url.searchParams.get("botId") || undefined,
            kind: url.searchParams.get("kind") || undefined,
            status: url.searchParams.get("status") || undefined,
          }),
        });
      }
      if (pathname === "/api/environments" && method === "POST") {
        const environment = await environments.create(await readJsonBody(req));
        return json(res, 201, { environment });
      }
      const envActionMatch = /^\/api\/environments\/([^/]+)\/([a-z-]+)$/.exec(pathname);
      if (envActionMatch) {
        const envId = envActionMatch[1];
        const action = envActionMatch[2];
        if (action === "start" && method === "POST") return json(res, 200, { environment: await environments.start(envId) });
        if (action === "stop" && method === "POST") return json(res, 200, { environment: await environments.stop(envId) });
        if (action === "restart" && method === "POST") return json(res, 200, { environment: await environments.restart(envId) });
        if (action === "reset" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, { environment: await environments.reset(envId, String(body.scope ?? "workspace")) });
        }
        if (action === "snapshot" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, { snapshot: await environments.snapshot(envId, String(body.label ?? "")) });
        }
        if (action === "restore" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, { environment: await environments.restore(envId, String(body.snapshotId ?? "")) });
        }
        if (action === "metrics" && method === "GET") return json(res, 200, { metrics: await environments.metrics(envId) });
        if (action === "screenshot" && method === "GET") return json(res, 200, { screenshot: await environments.screenshot(envId) });
        if (action === "bind" && method === "POST") {
          const body = await readJsonBody(req);
          environments.bindBot(envId, String(body.botId ?? ""), body.makeDefault !== false);
          return json(res, 200, { environment: environments.get(envId) });
        }
        if (action === "viewer-token" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, environments.issueViewerToken(envId, Number(body.ttlSec) || 120));
        }
        if (action === "preview-claim" && method === "POST") {
          const body = await readJsonBody(req);
          const claim = environments.claimViewerToken(envId, String(body.token ?? ""));
          if (!claim) throw new AppError(401, "This preview link is not valid, has expired, or was already used. Get a new preview link.");
          const view = environments.previewView(envId);
          return json(res, 200, { preview: { ...view, tokenExpiresAt: claim.expiresAt }, token: envId ? undefined : undefined });
        }
        if (action === "takeover" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, environments.acquireTakeover(envId, Number(body.ttlSec) || 120));
        }
        if (action === "release" && method === "POST") return json(res, 200, environments.releaseTakeover(envId));
        if (action === "input" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, await environments.input(envId, body.action && typeof body.action === "object" ? body.action : body));
        }
        if (action === "exec" && method === "POST") {
          const body = await readJsonBody(req);
          const command = Array.isArray(body.command) ? body.command.map(String) : [];
          return json(res, 200, await environments.exec(envId, command));
        }
      }
      const envDetailMatch = /^\/api\/environments\/([^/]+)$/.exec(pathname);
      if (envDetailMatch) {
        const envId = envDetailMatch[1];
        if (method === "GET") return json(res, 200, { detail: environments.detail(envId) });
        if (method === "DELETE") return json(res, 200, await environments.destroy(envId));
      }

      // Browser profiles and sessions
      if (pathname === "/api/browser-profiles" && method === "GET") {
        return json(res, 200, {
          profiles: browser.listProfiles({ botId: url.searchParams.get("botId") || undefined }),
          browser: { executable: browser.browserExecutable(), hostedConfigured: Boolean(browser.hostedBrowserConfig().token), hostedUrl: browser.hostedBrowserConfig().url },
        });
      }
      if (pathname === "/api/browser-profiles" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { profile: browser.createProfile(String(body.botId ?? ""), { name: body.name, mode: body.mode }) });
      }
      const browserProfileAction = /^\/api\/browser-profiles\/([^/]+)\/(reset|start|stop|action)$/.exec(pathname);
      if (browserProfileAction && method === "POST") {
        const profileId = browserProfileAction[1];
        const action = browserProfileAction[2];
        const profile = browser.getProfile(profileId);
        if (action === "reset") return json(res, 200, { profile: browser.resetProfile(profileId) });
        if (action === "start") return json(res, 200, { profile: await browser.startSession(profile.botId, { profileId }) });
        if (action === "stop") {
          await browser.stopSession(undefined, { profileId });
          return json(res, 200, { profile: browser.getProfile(profileId) });
        }
        const body = await readJsonBody(req);
        const toolName = String(body.name ?? "");
        const allowedTools = ["browser_open", "browser_read", "browser_links", "browser_click", "browser_type", "browser_key", "browser_scroll", "browser_screenshot", "browser_tabs"];
        if (!allowedTools.includes(toolName)) throw new AppError(400, "Unknown browser action.");
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : body;
        return json(res, 200, { result: await browser.runTool(profile.botId, toolName, args) });
      }
      const browserProfileMatch = /^\/api\/browser-profiles\/([^/]+)$/.exec(pathname);
      if (browserProfileMatch) {
        const profileId = browserProfileMatch[1];
        if (method === "GET") return json(res, 200, { profile: browser.getProfile(profileId) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { profile: browser.updateProfile(profileId, await readJsonBody(req)) });
        if (method === "DELETE") {
          browser.deleteProfile(profileId);
          return json(res, 200, { ok: true });
        }
      }
      const browserSessionMatch = /^\/api\/browsers\/([^/]+)\/session$/.exec(pathname);
      if (browserSessionMatch) {
        const profile = browser.getProfile(browserSessionMatch[1]);
        if (method === "GET") return json(res, 200, { profile });
        if (method === "POST") return json(res, 200, { profile: await browser.startSession(profile.botId, { profileId: profile.id }) });
        if (method === "DELETE") {
          await browser.stopSession(undefined, { profileId: profile.id });
          return json(res, 200, { profile: browser.getProfile(profile.id) });
        }
      }

      // VPS hosts
      if (pathname === "/api/vps-hosts" && method === "GET") {
        return json(res, 200, { hosts: environments.listVpsHosts() });
      }
      if (pathname === "/api/vps-hosts" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { host: await environments.addVpsHost(body) });
      }
      const vpsActionMatch = /^\/api\/vps-hosts\/([^/]+)\/(test)$/.exec(pathname);
      if (vpsActionMatch && method === "POST") {
        return json(res, 200, await environments.testVpsHost(vpsActionMatch[1]));
      }
      const vpsHostMatch = /^\/api\/vps-hosts\/([^/]+)$/.exec(pathname);
      if (vpsHostMatch && method === "DELETE") {
        return json(res, 200, environments.deleteVpsHost(vpsHostMatch[1]));
      }

      // Provisioning pipeline
      if (pathname === "/api/provisioning/preview" && method === "POST") {
        return json(res, 200, { preview: await environments.provisioningPreview(await readJsonBody(req)) });
      }
      if (pathname === "/api/provisioning/run" && method === "POST") {
        return json(res, 201, { run: await environments.provisioningRun(await readJsonBody(req)) });
      }
      if (pathname === "/api/provisioning" && method === "GET") {
        return json(res, 200, { runs: environments.listProvisioningRuns() });
      }
      const provRunMatch = /^\/api\/provisioning\/([^/]+)$/.exec(pathname);
      if (provRunMatch && method === "GET") {
        return json(res, 200, { run: environments.getProvisioningRun(provRunMatch[1]) });
      }

      // ── Batch 2 Part 2: knowledge, research and integrations ──
      // Team Markdown import and export
      if (pathname === "/api/teams/import/preview" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { plan: teamPackages.preview(String(body.markdown ?? body.content ?? "")) });
      }
      if (pathname === "/api/teams/import" && method === "POST") {
        const body = await readJsonBody(req);
        const out = teamPackages.importTeam(String(body.markdown ?? body.content ?? ""), { source: typeof body.source === "string" ? body.source : "markdown" });
        return json(res, 201, out);
      }
      if (pathname === "/api/teams/import/package" && method === "POST") {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        return json(res, 201, teamPackages.importPackage({ zipBase64: body.zipBase64, files: body.files, source: typeof body.source === "string" ? body.source : "package" }));
      }
      if (pathname === "/api/teams/imports" && method === "GET") {
        return json(res, 200, { imports: teamPackages.listImports() });
      }
      const teamImportMatch = /^\/api\/teams\/imports\/([^/]+)$/.exec(pathname);
      if (teamImportMatch && method === "GET") {
        return json(res, 200, { receipt: teamPackages.getImport(teamImportMatch[1]) });
      }
      const teamExportMatch = /^\/api\/teams\/([^/]+)\/export$/.exec(pathname);
      if (teamExportMatch && (method === "GET" || method === "POST")) {
        const id = teamExportMatch[1];
        const body = method === "POST" ? await readJsonBody(req) : {};
        const queryScope = url.searchParams.get("scope") || url.searchParams.get("format");
        let scope = typeof body.scope === "string" && body.scope ? body.scope : url.searchParams.get("scope") || "";
        let targetId: string | null = body.targetId ? String(body.targetId) : null;
        if (!scope) {
          if (id === "team" || id === "workspace") scope = "team";
          else if (db.prepare(`SELECT 1 AS x FROM departments WHERE id = ?`).get(id)) {
            scope = "department";
            targetId = id;
          } else if (db.prepare(`SELECT 1 AS x FROM bots WHERE id = ?`).get(id)) {
            scope = "bot";
            targetId = id;
          } else throw new AppError(404, "Team export target not found.");
        } else if (!targetId && id !== "team" && id !== "workspace") targetId = id;
        void queryScope;
        return json(res, 200, teamPackages.exportPackage({ scope, targetId, format: typeof body.format === "string" ? body.format : url.searchParams.get("format") || undefined }));
      }
      if (pathname === "/api/share-links" && method === "GET") {
        const publicBaseUrl = store.getSetting("remote.public_base_url") || "";
        return json(res, 200, { shareLinks: teamPackages.listShareLinks(), publicBaseUrl, localOnly: !publicBaseUrl });
      }
      if (pathname === "/api/share-links" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, teamPackages.createShareLink({ scope: body.scope, targetId: body.targetId ?? null, packageId: body.packageId, label: body.label, expiresInHours: body.expiresInHours }));
      }
      const shareLinkAction = /^\/api\/share-links\/([^/]+)\/(import)$/.exec(pathname);
      if (shareLinkAction && method === "POST") {
        return json(res, 201, teamPackages.importShareLink(shareLinkAction[1]));
      }
      const shareLinkMatch = /^\/api\/share-links\/([^/]+)$/.exec(pathname);
      if (shareLinkMatch && method === "DELETE") {
        return json(res, 200, teamPackages.revokeShareLink(shareLinkMatch[1]));
      }
      const sharePackageMatch = /^\/api\/share-packages\/([^/]+)$/.exec(pathname);
      if (sharePackageMatch && method === "GET") {
        return json(res, 200, teamPackages.getPackage(sharePackageMatch[1]));
      }

      // Vault items and Bitwarden
      if (pathname === "/api/vault/items" && method === "GET") {
        return json(res, 200, { items: vaultCenter.list({ scope: url.searchParams.get("scope") || undefined, scopeId: url.searchParams.get("scopeId") || undefined }) });
      }
      if (pathname === "/api/vault/items" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { item: vaultCenter.create(body) });
      }
      const vaultItemAction = /^\/api\/vault\/items\/([^/]+)\/(rotate|test)$/.exec(pathname);
      if (vaultItemAction && method === "POST") {
        if (vaultItemAction[2] === "rotate") {
          const body = await readJsonBody(req);
          return json(res, 200, { item: vaultCenter.rotate(vaultItemAction[1], body.value) });
        }
        return json(res, 200, { result: vaultCenter.test(vaultItemAction[1]) });
      }
      const vaultItemMatch = /^\/api\/vault\/items\/([^/]+)$/.exec(pathname);
      if (vaultItemMatch) {
        const id = vaultItemMatch[1];
        if (method === "GET") return json(res, 200, { item: vaultCenter.get(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { item: vaultCenter.update(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, vaultCenter.delete(id));
      }
      if (pathname === "/api/vault/bitwarden" && method === "GET") {
        return json(res, 200, { connections: vaultCenter.listBitwarden() });
      }
      if (pathname === "/api/vault/bitwarden/connect" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { connection: vaultCenter.connectBitwarden(body) });
      }
      if (pathname === "/api/vault/bitwarden/items" && method === "GET") {
        const connectionId = url.searchParams.get("connectionId") || "";
        if (!connectionId) throw new AppError(400, "connectionId is required.");
        return json(res, 200, await vaultCenter.listBitwardenItems(connectionId, { refresh: url.searchParams.get("refresh") === "1", q: url.searchParams.get("q") || undefined }));
      }
      const bitwardenMap = /^\/api\/vault\/bitwarden\/items\/([^/]+)\/map$/.exec(pathname);
      if (bitwardenMap && method === "POST") {
        const body = await readJsonBody(req);
        const connectionId = String(body.connectionId ?? "");
        if (!connectionId) throw new AppError(400, "connectionId is required.");
        return json(res, 201, { item: await vaultCenter.mapBitwardenItem(connectionId, bitwardenMap[1], body) });
      }
      const bitwardenAction = /^\/api\/vault\/bitwarden\/([^/]+)\/(test|items)$/.exec(pathname);
      if (bitwardenAction) {
        const id = bitwardenAction[1];
        if (bitwardenAction[2] === "test" && method === "POST") return json(res, 200, { connection: await vaultCenter.testBitwarden(id) });
        if (bitwardenAction[2] === "items" && method === "GET") return json(res, 200, await vaultCenter.listBitwardenItems(id, { refresh: url.searchParams.get("refresh") === "1", q: url.searchParams.get("q") || undefined }));
      }
      const bitwardenMatch = /^\/api\/vault\/bitwarden\/([^/]+)$/.exec(pathname);
      if (bitwardenMatch) {
        if (method === "GET") return json(res, 200, { connection: vaultCenter.getBitwarden(bitwardenMatch[1]) });
        if (method === "DELETE") return json(res, 200, vaultCenter.deleteBitwarden(bitwardenMatch[1]));
      }

      // Meeting notes
      if (pathname === "/api/meetings/settings" && method === "GET") return json(res, 200, { settings: meetings.settings() });
      if (pathname === "/api/meetings/settings" && (method === "PUT" || method === "PATCH")) return json(res, 200, { settings: meetings.updateSettings(await readJsonBody(req)) });
      if (pathname === "/api/meetings" && method === "GET") return json(res, 200, { meetings: meetings.list({ projectId: url.searchParams.get("projectId") || undefined }) });
      if (pathname === "/api/meetings" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { meeting: await meetings.create(body) });
      }
      const meetingAction = /^\/api\/meetings\/([^/]+)\/(notes|transcribe|tasks|artifact|live-join)$/.exec(pathname);
      if (meetingAction) {
        const id = meetingAction[1];
        const action = meetingAction[2];
        if (action === "notes" && (method === "POST" || method === "PUT")) {
          const body = await readJsonBody(req);
          const hasEdits = ["summary", "decisions", "actionItems", "risks", "openQuestions"].some((k) => body[k] !== undefined);
          if (method === "PUT" || hasEdits) return json(res, 200, { meeting: meetings.saveNotes(id, body) });
          return json(res, 200, { meeting: await meetings.extractNotes(id, { useModel: body.useModel === true, saveArtifact: true }) });
        }
        if (action === "transcribe" && method === "POST") {
          const body = await readJsonBody(req, 16 * 1024 * 1024);
          return json(res, 200, { meeting: await meetings.transcribe(id, body) });
        }
        if (action === "tasks" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, meetings.createTasks(id, { itemIds: Array.isArray(body.itemIds) ? body.itemIds.map(String) : undefined, projectId: body.projectId ?? null }));
        }
        if (action === "artifact" && method === "POST") return json(res, 201, meetings.saveArtifact(id));
        if (action === "live-join" && method === "POST") return json(res, 400, meetings.liveJoin());
      }
      const meetingMatch = /^\/api\/meetings\/([^/]+)$/.exec(pathname);
      if (meetingMatch) {
        const id = meetingMatch[1];
        if (method === "GET") return json(res, 200, { meeting: meetings.get(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { meeting: meetings.update(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, meetings.delete(id));
      }

      // Web fetch, search, realtime and research engine
      if (pathname === "/api/research/settings" && method === "GET") return json(res, 200, { settings: web.settings() });
      if (pathname === "/api/research/settings" && (method === "PUT" || method === "PATCH")) return json(res, 200, { settings: web.updateSettings(await readJsonBody(req)) });
      if (pathname === "/api/research/search" && method === "GET") {
        return json(res, 200, await web.search(url.searchParams.get("q") ?? "", { limit: Number(url.searchParams.get("limit") ?? 8) || 8 }));
      }
      if (pathname === "/api/realtime" && method === "GET") {
        return json(res, 200, await web.realtime(url.searchParams.get("q") ?? "", {
          freshness: url.searchParams.get("freshness") || "any",
          limit: Number(url.searchParams.get("limit") ?? 8) || 8,
          includeX: url.searchParams.get("includeX") !== "0",
        }));
      }
      if (pathname === "/api/fetch" && method === "POST") {
        const body = await readJsonBody(req);
        const page = await web.fetchUrl(String(body.url ?? ""), { save: body.save === true, projectId: body.projectId || null });
        return json(res, 200, { fetch: { ...page, text: page.text.slice(0, 50_000) } });
      }
      if (pathname === "/api/web/sources" && method === "GET") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 30) || 30, 1), 100);
        const rows = db.prepare(`SELECT id, url, final_url, title, author, publisher, snippet, published_at, fetched_at, content_hash, mime, size, provider, query, artifact_id, created_at FROM web_sources ORDER BY fetched_at DESC LIMIT ?`).all(limit) as Record<string, any>[];
        return json(res, 200, {
          sources: rows.map((r) => ({
            id: r.id,
            url: r.url,
            finalUrl: r.final_url,
            title: r.title,
            author: r.author,
            publisher: r.publisher,
            snippet: r.snippet,
            publishedAt: r.published_at ?? null,
            fetchedAt: r.fetched_at,
            hash: r.content_hash,
            mime: r.mime,
            size: r.size,
            provider: r.provider,
            query: r.query,
            artifactId: r.artifact_id ?? null,
            createdAt: r.created_at,
          })),
        });
      }
      if (pathname === "/api/research/runs" && method === "GET") return json(res, 200, { runs: web.listRuns() });
      if (pathname === "/api/research/runs" && method === "POST") return json(res, 201, { run: web.createRun(await readJsonBody(req)) });
      const researchAction = /^\/api\/research\/runs\/([^/]+)\/(start|pause|resume|stop)$/.exec(pathname);
      if (researchAction && method === "POST") {
        const id = researchAction[1];
        const action = researchAction[2];
        if (action === "start") return json(res, 200, { run: web.startRun(id) });
        if (action === "pause") return json(res, 200, { run: web.pauseRun(id) });
        if (action === "resume") return json(res, 200, { run: web.resumeRun(id) });
        return json(res, 200, { run: web.stopRun(id) });
      }
      const researchRunMatch = /^\/api\/research\/runs\/([^/]+)$/.exec(pathname);
      if (researchRunMatch && method === "GET") return json(res, 200, { run: web.getRun(researchRunMatch[1]) });
      if (pathname === "/api/research/sources" && method === "GET") {
        const runId = url.searchParams.get("runId") || "";
        const rows = (runId
          ? db.prepare(`SELECT * FROM research_sources WHERE run_id = ? ORDER BY created_at ASC, rowid ASC`).all(runId)
          : db.prepare(`SELECT * FROM research_sources ORDER BY created_at DESC LIMIT 100`).all()) as Record<string, any>[];
        return json(res, 200, {
          sources: rows.map((s) => ({
            id: s.id,
            runId: s.run_id,
            url: s.url,
            finalUrl: s.final_url,
            title: s.title,
            author: s.author,
            publisher: s.publisher,
            publishedAt: s.published_at ?? null,
            fetchedAt: s.fetched_at,
            freshness: s.freshness,
            contentHash: s.content_hash,
            snippet: s.snippet,
            text: String(s.text ?? "").slice(0, 2000),
            query: s.query,
            provider: s.provider,
            quality: s.quality,
            error: s.error,
            createdAt: s.created_at,
          })),
        });
      }

      // Custom connectors and MCP apps
      if (pathname === "/api/connectors/mcp-apps" && method === "GET") return json(res, 200, { apps: connectors.listMcpApps(url.searchParams.get("serverId") || undefined) });
      const mcpAppMatch = /^\/api\/connectors\/mcp-apps\/([^/]+)$/.exec(pathname);
      if (mcpAppMatch && method === "GET") return json(res, 200, { app: connectors.getMcpApp(mcpAppMatch[1]) });
      if (pathname === "/api/connectors/oauth/callback" && method === "GET") {
        const connector = await connectors.oauthCallback(url.searchParams.get("code") ?? "", url.searchParams.get("state") ?? "");
        return json(res, 200, { connector });
      }
      if (pathname === "/api/connectors" && method === "GET") return json(res, 200, { connectors: connectors.listConnectors() });
      if (pathname === "/api/connectors" && method === "POST") return json(res, 201, { connector: connectors.createConnector(await readJsonBody(req)) });
      const connectorAction = /^\/api\/connectors\/([^/]+)\/actions\/([^/]+)\/run$/.exec(pathname);
      if (connectorAction && method === "POST") {
        const body = await readJsonBody(req);
        const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : body;
        return json(res, 200, { result: await connectors.runAction(connectorAction[1], connectorAction[2], params, { actor: "owner" }) });
      }
      const connectorSub = /^\/api\/connectors\/([^/]+)\/(test|oauth\/start)$/.exec(pathname);
      if (connectorSub && method === "POST") {
        if (connectorSub[2] === "test") return json(res, 200, await connectors.testConnector(connectorSub[1]));
        return json(res, 200, { oauth: connectors.oauthStart(connectorSub[1]) });
      }
      const connectorMatch = /^\/api\/connectors\/([^/]+)$/.exec(pathname);
      if (connectorMatch) {
        const id = connectorMatch[1];
        if (method === "GET") return json(res, 200, { connector: connectors.getConnector(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { connector: connectors.updateConnector(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, connectors.deleteConnector(id));
      }

      // Obsidian knowledge vaults
      if (pathname === "/api/knowledge-vaults" && method === "GET") return json(res, 200, { vaults: knowledgeVaults.listVaults() });
      if (pathname === "/api/knowledge-vaults" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { vault: knowledgeVaults.createVault(body) });
      }
      const kvSync = /^\/api\/knowledge-vaults\/([^/]+)\/sync$/.exec(pathname);
      if (kvSync && method === "POST") return json(res, 200, { result: knowledgeVaults.syncVault(kvSync[1]) });
      const kvSearch = /^\/api\/knowledge-vaults\/([^/]+)\/search$/.exec(pathname);
      if (kvSearch && method === "GET") return json(res, 200, knowledgeVaults.search(kvSearch[1], url.searchParams.get("q") ?? "", { limit: Number(url.searchParams.get("limit") ?? 20) || 20 }));
      const kvDocs = /^\/api\/knowledge-vaults\/([^/]+)\/docs$/.exec(pathname);
      if (kvDocs) {
        if (method === "GET") return json(res, 200, { docs: knowledgeVaults.listDocs(kvDocs[1], { q: url.searchParams.get("q") || undefined, includeMissing: url.searchParams.get("includeMissing") === "1" }) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, knowledgeVaults.writeDoc(kvDocs[1], String(body.path ?? ""), body.content, { expectedHash: body.expectedHash ?? null, force: body.force === true, actor: "owner", reason: typeof body.reason === "string" ? body.reason : "Saved in vault editor" }));
        }
      }
      const kvNote = /^\/api\/knowledge-vaults\/([^/]+)\/note$/.exec(pathname);
      if (kvNote) {
        if (method === "GET") return json(res, 200, knowledgeVaults.getDoc(kvNote[1], url.searchParams.get("path") ?? ""));
        if (method === "PUT" || method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, knowledgeVaults.writeDoc(kvNote[1], String(body.path ?? ""), body.content, { expectedHash: body.expectedHash ?? null, force: body.force === true, actor: "owner", reason: typeof body.reason === "string" ? body.reason : "Saved in vault editor" }));
        }
      }
      const kvJournal = /^\/api\/knowledge-vaults\/([^/]+)\/journal$/.exec(pathname);
      if (kvJournal && method === "GET") return json(res, 200, { journal: knowledgeVaults.listJournal(kvJournal[1]) });
      const kvConflicts = /^\/api\/knowledge-vaults\/([^/]+)\/conflicts$/.exec(pathname);
      if (kvConflicts && method === "GET") return json(res, 200, { conflicts: knowledgeVaults.listConflicts(kvConflicts[1]) });
      const kvConflictResolve = /^\/api\/knowledge-vaults\/([^/]+)\/conflicts\/([^/]+)\/resolve$/.exec(pathname);
      if (kvConflictResolve && method === "POST") return json(res, 200, knowledgeVaults.resolveConflict(kvConflictResolve[1], kvConflictResolve[2]));
      const kvOrganize = /^\/api\/knowledge-vaults\/([^/]+)\/organize$/.exec(pathname);
      if (kvOrganize && method === "POST") return json(res, 200, knowledgeVaults.organize(kvOrganize[1]));
      const kvProposals = /^\/api\/knowledge-vaults\/([^/]+)\/proposals$/.exec(pathname);
      if (kvProposals) {
        if (method === "GET") return json(res, 200, { proposals: knowledgeVaults.listProposals(kvProposals[1], url.searchParams.get("status") || undefined) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, { proposal: knowledgeVaults.proposeMove(kvProposals[1], String(body.from ?? ""), String(body.to ?? ""), typeof body.reason === "string" ? body.reason : "Memory Manager move") });
        }
      }
      const kvProposalDecide = /^\/api\/knowledge-vaults\/([^/]+)\/proposals\/([^/]+)\/decide$/.exec(pathname);
      if (kvProposalDecide && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, knowledgeVaults.approveProposal(kvProposalDecide[1], kvProposalDecide[2], { approve: body.approve !== false }));
      }
      const kvHistory = /^\/api\/knowledge-vaults\/([^/]+)\/history$/.exec(pathname);
      if (kvHistory && method === "GET") return json(res, 200, { history: knowledgeVaults.history(kvHistory[1], url.searchParams.get("path") ?? "") });
      const kvPromote = /^\/api\/knowledge-vaults\/([^/]+)\/promote$/.exec(pathname);
      if (kvPromote && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, knowledgeVaults.promoteMemory(kvPromote[1], body));
      }
      const kvMatch = /^\/api\/knowledge-vaults\/([^/]+)$/.exec(pathname);
      if (kvMatch) {
        const id = kvMatch[1];
        if (method === "GET") return json(res, 200, { vault: knowledgeVaults.getVault(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { vault: knowledgeVaults.updateVault(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, knowledgeVaults.deleteVault(id));
      }

      // ── Part 5: settings, security, usage, backups, diagnostics ──
      // Setup wizard: returns editable choices only. No bot is created here.
      if (pathname === "/api/bots/setup-options" && method === "POST") {
        const body = await readJsonBody(req);
        const result = await generateSetupOptions(
          { role: body.role, description: body.description, workspaceContext: body.workspaceContext },
          { gateway: modelGateway, providers, logger },
        );
        return json(res, 200, { result });
      }
      const botModelMatch = /^\/api\/bots\/([^/]+)\/model$/.exec(pathname);
      if (botModelMatch && (method === "PATCH" || method === "PUT")) {
        const botId = botModelMatch[1];
        const body = await readJsonBody(req);
        let model: string | null = null;
        if (body.model !== null && body.model !== undefined && String(body.model).trim() !== "") {
          const resolved = providers.resolveRef(String(body.model));
          if (!resolved) throw new AppError(400, "That model is not in the model catalog. Refresh the provider models and try again.");
          model = resolved.ref;
        }
        const bot = store.updateBot(botId, { model });
        db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'model.bot_changed', 'owner', ?, ?, ?)`).run(
          randomUUID(),
          `Bot model set to ${model ?? "workspace default"}.`,
          JSON.stringify({ botId, model }),
          Date.now(),
        );
        logger.info("Bot model changed", { botId, model });
        return json(res, 200, { bot, appliesToNextTurn: true });
      }
      const botPolicyMatch = /^\/api\/bots\/([^/]+)\/approval-policy$/.exec(pathname);
      if (botPolicyMatch) {
        const botId = botPolicyMatch[1];
        if (method === "GET") return json(res, 200, { policy: policy.getPolicy(botId) });
        if (method === "PUT" || method === "PATCH") return json(res, 200, { policy: policy.setPolicy(botId, await readJsonBody(req)) });
      }
      const botPermissionsMatch = /^\/api\/bots\/([^/]+)\/permissions$/.exec(pathname);
      if (botPermissionsMatch) {
        const botId = botPermissionsMatch[1];
        if (method === "GET") {
          return json(res, 200, {
            permissions: policy.getPermissions(botId),
            policy: policy.getPolicy(botId),
            toolGroups: TOOL_GROUPS,
          });
        }
        if (method === "PUT" || method === "PATCH") return json(res, 200, { permissions: policy.setPermissions(botId, await readJsonBody(req)) });
      }
      if (pathname === "/api/always-allow" && method === "GET") {
        return json(res, 200, {
          rules: policy.listRules({
            botId: url.searchParams.get("botId") || undefined,
            threadId: url.searchParams.get("threadId") || undefined,
            search: url.searchParams.get("q") || undefined,
            includeInactive: url.searchParams.get("all") === "1",
          }),
        });
      }
      if (pathname === "/api/always-allow" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { rule: policy.createRule(body) });
      }
      if (pathname === "/api/always-allow/revoke-all" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, policy.revokeAllRules({ botId: body.botId || null, threadId: body.threadId || null }));
      }
      const alwaysAllowMatch = /^\/api\/always-allow\/([^/]+)$/.exec(pathname);
      if (alwaysAllowMatch) {
        const id = alwaysAllowMatch[1];
        if (method === "PATCH" || method === "PUT") return json(res, 200, { rule: policy.updateRule(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, policy.revokeRule(id));
      }
      // Presets
      if (pathname === "/api/presets" && method === "GET") {
        return json(res, 200, presets.list({ category: url.searchParams.get("category") || undefined, q: url.searchParams.get("q") || undefined }));
      }
      if (pathname === "/api/presets/export" && method === "GET") {
        return json(res, 200, presets.exportPack());
      }
      const presetInstall = /^\/api\/presets\/([^/]+)\/install$/.exec(pathname);
      if (presetInstall && method === "POST") {
        const body = await readJsonBody(req);
        const bot = presets.install(presetInstall[1], { name: body.name, model: body.model ?? null });
        return json(res, 201, { bot, preset: presets.get(presetInstall[1]) });
      }
      // Chief bot: install on first open, with instructions and skills ready.
      if (pathname === "/api/chief" && method === "GET") {
        return json(res, 200, chief.view());
      }
      if (pathname === "/api/chief" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, chief.install({ name: body?.name, model: body?.model ?? null }));
      }
      // Inspector and active model
      const threadInspectorMatch = /^\/api\/threads\/([^/]+)\/inspector$/.exec(pathname);
      if (threadInspectorMatch && method === "GET") {
        return json(res, 200, {
          inspector: inspector.threadInspector(threadInspectorMatch[1], {
            limit: Number(url.searchParams.get("limit") ?? 10) || 10,
            before: Number(url.searchParams.get("before") ?? 0) || undefined,
          }),
        });
      }
      const threadActiveModel = /^\/api\/threads\/([^/]+)\/active-model$/.exec(pathname);
      if (threadActiveModel && method === "GET") {
        return json(res, 200, { active: runtime.getActiveModel(threadActiveModel[1]) });
      }
      const turnInspectorMatch = /^\/api\/turns\/([^/]+)\/inspector$/.exec(pathname);
      if (turnInspectorMatch && method === "GET") {
        return json(res, 200, { inspector: inspector.turnInspector(turnInspectorMatch[1]) });
      }
      // Credentials (write-only fields; metadata only on reads)
      if (pathname === "/api/credentials" && method === "GET") {
        return json(res, 200, { credentials: credentials.list(), masterKey: credentials.masterKeyStatus() });
      }
      if (pathname === "/api/credentials" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { credential: credentials.add(body) });
      }
      if (pathname === "/api/credentials/history" && method === "GET") {
        return json(res, 200, { history: credentials.history(url.searchParams.get("credentialId") || undefined) });
      }
      const credentialMatch = /^\/api\/credentials\/([^/]+)$/.exec(pathname);
      if (credentialMatch && method === "GET") {
        return json(res, 200, { credential: credentials.get(credentialMatch[1]) });
      }
      const credentialAction = /^\/api\/credentials\/([^/]+)\/(rotate|revoke|test)$/.exec(pathname);
      if (credentialAction) {
        const id = credentialAction[1];
        const action = credentialAction[2];
        if (action === "rotate" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, { credential: credentials.rotate(id, body.value) });
        }
        if (action === "revoke" && method === "POST") return json(res, 200, credentials.revoke(id));
        if (action === "test" && method === "POST") {
          const health = await credentials.test(id);
          return json(res, 200, { health, credential: credentials.get(id) });
        }
      }
      if (pathname === "/api/settings/master-key" && method === "GET") {
        return json(res, 200, { status: credentials.masterKeyStatus() });
      }
      if (pathname === "/api/settings/master-key/rotate" && method === "POST") {
        const body = await readJsonBody(req);
        const out = credentials.rotateMasterKey(typeof body.newKey === "string" ? body.newKey : undefined);
        return json(res, 200, out);
      }
      // Storage and backups
      if (pathname === "/api/storage" && method === "GET") {
        return json(res, 200, { storage: backups.storageInfo() });
      }
      if (pathname === "/api/storage" && method === "PUT") {
        return json(res, 200, { backupSettings: backups.updateSettings(await readJsonBody(req)) });
      }
      if (pathname === "/api/storage/cleanup" && method === "POST") {
        return json(res, 200, { cleanup: backups.cleanup(await readJsonBody(req)) });
      }
      if (pathname === "/api/backups" && method === "GET") {
        return json(res, 200, { backups: backups.listBackups() });
      }
      if (pathname === "/api/backups" && method === "POST") {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const backup = backups.createBackup({
          includeCredentials: body.includeCredentials === true,
          passphrase: typeof body.passphrase === "string" ? body.passphrase : undefined,
          name: typeof body.name === "string" ? body.name : undefined,
        });
        return json(res, 201, { backup });
      }
      if (pathname === "/api/backups/import" && method === "POST") {
        const body = await readJsonBody(req, 280 * 1024 * 1024);
        const backup = backups.importBackup({ base64: body.base64, filename: body.filename });
        return json(res, 201, { backup });
      }
      const backupMatch = /^\/api\/backups\/([^/]+)$/.exec(pathname);
      if (backupMatch) {
        const id = backupMatch[1];
        if (method === "GET") return json(res, 200, { backup: backups.getBackup(id), preview: backups.previewRestore(id) });
        if (method === "DELETE") return json(res, 200, backups.deleteBackup(id));
      }
      const backupAction = /^\/api\/backups\/([^/]+)\/(preview|restore|download)$/.exec(pathname);
      if (backupAction) {
        const id = backupAction[1];
        const action = backupAction[2];
        if (action === "preview" && method === "GET") return json(res, 200, { preview: backups.previewRestore(id) });
        if (action === "restore" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, backups.restore(id, { confirm: body.confirm === true, passphrase: body.passphrase, restoreCredentials: body.restoreCredentials === true }));
        }
        if (action === "download" && method === "GET") {
          const { filePath, fileName } = backups.downloadPath(id);
          const data = readFileSync(filePath);
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": data.length,
            "Content-Disposition": `attachment; filename="${fileName}"`,
            "Cache-Control": "no-store",
            ...SECURITY_HEADERS,
          });
          res.end(data);
          return;
        }
      }
      // Usage, caps and prices
      if (pathname === "/api/usage/caps" && method === "GET") {
        return json(res, 200, { caps: usage.listCaps() });
      }
      if (pathname === "/api/usage/caps" && (method === "PUT" || method === "POST")) {
        const body = await readJsonBody(req);
        if (Array.isArray(body.caps)) {
          for (const cap of body.caps) usage.upsertCap(cap);
        } else {
          usage.upsertCap(body);
        }
        return json(res, 200, { caps: usage.listCaps() });
      }
      const usageCapMatch = /^\/api\/usage\/caps\/([^/]+)$/.exec(pathname);
      if (usageCapMatch && method === "DELETE") return json(res, 200, usage.deleteCap(usageCapMatch[1]));
      if (pathname === "/api/usage/summary" && method === "GET") {
        return json(res, 200, {
          summary: usage.summary({ period: url.searchParams.get("period") === "monthly" ? "monthly" : "daily" }),
        });
      }
      if (pathname === "/api/usage/prices" && method === "GET") {
        return json(res, 200, { prices: usage.prices() });
      }
      if (pathname === "/api/usage/prices" && (method === "PUT" || method === "POST")) {
        const body = await readJsonBody(req);
        return json(res, 200, { prices: usage.setPrices(Array.isArray(body.prices) ? body.prices : []) });
      }
      // Diagnostics and logs
      if (pathname === "/api/diagnostics" && method === "GET") {
        return json(res, 200, { report: diagnostics.report() });
      }
      if (pathname === "/api/diagnostics/export" && method === "GET") {
        const out = diagnostics.exportBundle({ includeTranscripts: url.searchParams.get("transcripts") === "1" });
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Length": out.buffer.length,
          "Content-Disposition": `attachment; filename="${out.fileName}"`,
          "Cache-Control": "no-store",
          ...SECURITY_HEADERS,
        });
        res.end(out.buffer);
        return;
      }
      if (pathname === "/api/diagnostics/test-tool" && method === "POST") {
        const body = await readJsonBody(req);
        const botId = String(body.botId ?? "");
        const toolName = String(body.toolName ?? "");
        if (!botId || !toolName) throw new AppError(400, "botId and toolName are required.");
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
        return json(res, 200, { result: diagnostics.testTool(botId, toolName, args) });
      }
      if (pathname === "/api/logs" && method === "GET") {
        return json(res, 200, diagnostics.logs({
          level: url.searchParams.get("level") || undefined,
          q: url.searchParams.get("q") || undefined,
          limit: Number(url.searchParams.get("limit") ?? 200) || 200,
        }));
      }

      // ── Model config ─────────────────────────────────────────
      if (pathname === "/api/model-config" && method === "GET") {
        return json(res, 200, { config: viewModelConfig(getModelConfig(), modelSource()) });
      }
      if (pathname === "/api/model-config" && method === "PUT") {
        if (modelEnv.baseUrl && modelEnv.model) {
          throw new AppError(400, "Model settings come from environment variables on this server.");
        }
        const body = await readJsonBody(req);
        const existing = (() => {
          try {
            return JSON.parse(store.getSetting("model_config") ?? "{}") as Partial<ModelConfig>;
          } catch {
            return {} as Partial<ModelConfig>;
          }
        })();
        const baseUrl = String(body.baseUrl ?? "").trim().replace(/\/+$/, "");
        const model = String(body.model ?? "").trim();
        if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new AppError(400, "Base URL must start with http:// or https://.");
        if (model.length > 200) throw new AppError(400, "Use a shorter model name.");
        let apiKey = existing.apiKey ?? "";
        if (body.clearKey === true) apiKey = "";
        else if (typeof body.apiKey === "string" && body.apiKey.trim()) apiKey = body.apiKey.trim();
        store.setSetting("model_config", JSON.stringify({ baseUrl, model, apiKey }));
        if (baseUrl && model) providers.applyLegacyConfig({ baseUrl, model, apiKey });
        return json(res, 200, { config: viewModelConfig(baseUrl && model ? { baseUrl, model, apiKey } : null, "settings") });
      }

      // ── Bots ─────────────────────────────────────────────────
      if (pathname === "/api/bots" && method === "GET") {
        const bots = store.listBots({
          hidden: url.searchParams.get("hidden") === "1",
          archived: url.searchParams.get("archived") === "1",
          deleted: url.searchParams.get("deleted") === "1",
        });
        return json(res, 200, { bots });
      }
      if (pathname === "/api/bots" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { bot: store.createBot(body) });
      }
      const botMatch = /^\/api\/bots\/([^/]+)$/.exec(pathname);
      if (botMatch) {
        const id = botMatch[1];
        if (method === "GET") return json(res, 200, { bot: store.getBot(id), threads: store.listThreads(id) });
        if (method === "PATCH") return json(res, 200, { bot: store.updateBot(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, { bot: store.botAction(id, "delete").bot });
      }
      const botAction = /^\/api\/bots\/([^/]+)\/actions$/.exec(pathname);
      if (botAction && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, store.botAction(botAction[1], String(body.action ?? ""), body));
      }
      const botVersions = /^\/api\/bots\/([^/]+)\/versions$/.exec(pathname);
      if (botVersions && method === "GET") {
        store.getBot(botVersions[1]);
        return json(res, 200, { versions: store.listVersions(botVersions[1]) });
      }
      const botThreads = /^\/api\/bots\/([^/]+)\/threads$/.exec(pathname);
      if (botThreads) {
        if (method === "GET") return json(res, 200, { threads: store.listThreads(botThreads[1]) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          const roomId = body.roomId ? String(body.roomId) : null;
          const channelId = body.channelId ? String(body.channelId) : null;
          if (roomId || channelId) workspace.enforceChannelAccess({ roomId, channelId, botId: botThreads[1] });
          const thread = store.createThread(botThreads[1], body.title ?? "New thread", roomId);
          if (roomId || channelId) {
            const ctx = workspace.resolveContext({ roomId, channelId, botId: botThreads[1] });
            if (ctx.channel?.id) {
              db.prepare(`UPDATE threads SET channel_id = ? WHERE id = ?`).run(ctx.channel.id, thread.id);
              return json(res, 201, { thread: store.getThread(thread.id) });
            }
          }
          return json(res, 201, { thread });
        }
      }

      // ── Threads ──────────────────────────────────────────────
      const threadMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
      if (threadMatch) {
        const id = threadMatch[1];
        if (method === "GET") return json(res, 200, { thread: store.getThread(id) });
        if (method === "PATCH") return json(res, 200, { thread: store.updateThread(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          runtime.stop(id);
          store.deleteThread(id);
          return json(res, 200, { ok: true });
        }
      }
      const threadMessages = /^\/api\/threads\/([^/]+)\/messages$/.exec(pathname);
      if (threadMessages) {
        const id = threadMessages[1];
        if (method === "GET") {
          const data = store.getThreadMessages(id);
          return json(res, 200, { ...data, messages: workspace.decorateMessages(id, data.messages as unknown as Record<string, any>[]) });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          try {
            const out = runtime.enqueueUserMessage({
              threadId: id,
              content: body.content ?? "",
              attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds.map(String) : [],
              mode: body.mode,
            });
            return json(res, 201, out);
          } catch (err) {
            if (err instanceof AppError) throw err;
            throw new AppError(400, (err as Error).message);
          }
        }
      }
      const threadStop = /^\/api\/threads\/([^/]+)\/stop$/.exec(pathname);
      if (threadStop && method === "POST") {
        return json(res, 200, runtime.stop(threadStop[1]));
      }
      const threadSteer = /^\/api\/threads\/([^/]+)\/steer$/.exec(pathname);
      if (threadSteer && method === "POST") {
        const body = await readJsonBody(req);
        try {
          return json(res, 200, runtime.steer(threadSteer[1], body.text));
        } catch (err) {
          throw new AppError(400, (err as Error).message);
        }
      }
      const threadQueue = /^\/api\/threads\/([^/]+)\/queue\/([^/]+)$/.exec(pathname);
      if (threadQueue && method === "DELETE") {
        try {
          return json(res, 200, runtime.removeQueued(threadQueue[1], threadQueue[2]));
        } catch (err) {
          throw new AppError(400, (err as Error).message);
        }
      }
      const threadExport = /^\/api\/threads\/([^/]+)\/export$/.exec(pathname);
      if (threadExport && method === "POST") {
        const thread = store.getThread(threadExport[1]);
        const markdown = store.exportThreadMarkdown(threadExport[1]);
        try {
          artifacts.ingestChatExport({ threadId: thread.id, botId: thread.botId, title: thread.title, markdown });
        } catch {
          // Export must still succeed if artifact indexing fails.
        }
        return json(res, 200, { markdown });
      }
      const threadShares = /^\/api\/threads\/([^/]+)\/shares$/.exec(pathname);
      if (threadShares && method === "GET") {
        return json(res, 200, { shares: store.listSharesForThread(threadShares[1]) });
      }

      // ── Part 3: providers, models, routing ─────────────────
      if (pathname === "/api/provider-presets" && method === "GET") {
        return json(res, 200, { presets: providers.presets() });
      }
      if (pathname === "/api/providers" && method === "GET") {
        return json(res, 200, { providers: providers.listProviders() });
      }
      if (pathname === "/api/providers" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { provider: providers.createProvider(body) });
      }
      const providerMatch = /^\/api\/providers\/([^/]+)$/.exec(pathname);
      if (providerMatch) {
        const id = providerMatch[1];
        if (method === "GET") return json(res, 200, { provider: providers.getProvider(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { provider: providers.updateProvider(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          providers.deleteProvider(id);
          return json(res, 200, { ok: true });
        }
      }
      const providerAction = /^\/api\/providers\/([^/]+)\/([a-z-]+)$/.exec(pathname);
      if (providerAction) {
        const id = providerAction[1];
        const action = providerAction[2];
        if (action === "validate" && method === "POST") {
          return json(res, 200, { health: await providers.validate(id), provider: providers.getProvider(id) });
        }
        if (action === "models" && method === "GET") {
          providers.getProvider(id);
          return json(res, 200, { models: providers.listModels({ providerId: id, requireTools: false }) });
        }
        if (action === "models" && method === "POST") {
          return json(res, 200, { models: await providers.refreshModels(id), provider: providers.getProvider(id) });
        }
      }
      if (pathname === "/api/models" && method === "GET") {
        const requireTools = url.searchParams.get("tools") !== "0";
        return json(res, 200, {
          models: providers.listModels({ requireTools }),
          defaultModel: store.getSetting("default_model") || null,
        });
      }
      if (pathname === "/api/models/default" && method === "POST") {
        const body = await readJsonBody(req);
        const resolved = providers.resolveRef(String(body.model ?? ""));
        if (!resolved) throw new AppError(400, "That model is not in the model catalog.");
        store.setSetting("default_model", resolved.ref);
        events.publish("models.updated", { defaultModel: resolved.ref });
        return json(res, 200, { ok: true, defaultModel: resolved.ref });
      }
      const threadModelSettings = /^\/api\/threads\/([^/]+)\/model-settings$/.exec(pathname);
      if (threadModelSettings) {
        const id = threadModelSettings[1];
        if (method === "GET") {
          store.getThread(id);
          return json(res, 200, { settings: modelGateway.getThreadModelSettings(id) });
        }
        if (method === "PUT" || method === "PATCH") {
          const body = await readJsonBody(req);
          const settings = modelGateway.saveThreadModelSettings(id, body);
          return json(res, 200, { settings, appliesToNextTurn: true });
        }
      }
      const threadContext = /^\/api\/threads\/([^/]+)\/context$/.exec(pathname);
      if (threadContext && method === "GET") {
        return json(res, 200, { context: runtime.getContextInfo(threadContext[1]) });
      }
      const threadCompact = /^\/api\/threads\/([^/]+)\/compact$/.exec(pathname);
      if (threadCompact && method === "POST") {
        return json(res, 200, { context: await runtime.compactThread(threadCompact[1]) });
      }
      if (pathname === "/api/routing-settings" && method === "GET") {
        return json(res, 200, { settings: orchestrator.getRoutingSettings() });
      }
      if (pathname === "/api/routing-settings" && (method === "PUT" || method === "PATCH")) {
        return json(res, 200, { settings: orchestrator.updateRoutingSettings(await readJsonBody(req)) });
      }
      if (pathname === "/api/decisions" && method === "GET") {
        return json(res, 200, { decisions: orchestrator.listDecisions(Number(url.searchParams.get("limit") ?? 50) || 50) });
      }

      // ── Part 3: tools, approvals, MCP, skills ────────────────
      if (pathname === "/api/tools" && method === "GET") {
        return json(res, 200, { tools: broker.catalog(), groups: TOOL_GROUPS, defaults: BUILTIN_TOOLS });
      }
      const botTools = /^\/api\/bots\/([^/]+)\/tools$/.exec(pathname);
      if (botTools) {
        const botId = botTools[1];
        if (method === "GET") return json(res, 200, broker.botTools(botId));
        if (method === "PUT" || method === "PATCH") {
          const body = await readJsonBody(req);
          if (typeof body.bridgeEnabled === "boolean") broker.setBridgeEnabled(botId, body.bridgeEnabled);
          if (typeof body.toolName === "string") {
            broker.setPermission(botId, body.toolName, Boolean(body.allowed));
          } else if (body.tools && typeof body.tools === "object" && !Array.isArray(body.tools)) {
            for (const [name, allowed] of Object.entries(body.tools as Record<string, unknown>)) {
              broker.setPermission(botId, name, Boolean(allowed));
            }
          }
          return json(res, 200, broker.botTools(botId));
        }
      }
      if (pathname === "/api/approvals" && method === "GET") {
        return json(res, 200, {
          approvals: approvals.list({
            status: url.searchParams.get("status") || undefined,
            threadId: url.searchParams.get("threadId") || undefined,
            limit: Number(url.searchParams.get("limit") ?? 50) || 50,
          }),
        });
      }
      const approvalDecide = /^\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
      if (approvalDecide && method === "POST") {
        const body = await readJsonBody(req);
        const decision = String(body.decision ?? "").toLowerCase();
        if (decision !== "allow" && decision !== "deny") throw new AppError(400, "decision must be allow or deny.");
        const out = await runtime.decideApproval(approvalDecide[1], decision, typeof body.note === "string" ? body.note : "");
        return json(res, 200, { approval: approvals.get(approvalDecide[1]), resumed: out.resumed, messageId: out.messageId });
      }
      if (pathname === "/api/mcp-servers" && method === "GET") {
        return json(res, 200, { servers: mcp.listServers() });
      }
      if (pathname === "/api/mcp-servers" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { server: mcp.createServer(body) });
      }
      const mcpMatch = /^\/api\/mcp-servers\/([^/]+)$/.exec(pathname);
      if (mcpMatch) {
        const id = mcpMatch[1];
        if (method === "GET") return json(res, 200, { server: mcp.getServer(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { server: mcp.updateServer(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          mcp.deleteServer(id);
          return json(res, 200, { ok: true });
        }
      }
      const mcpAction = /^\/api\/mcp-servers\/([^/]+)\/(test|restart)$/.exec(pathname);
      if (mcpAction && method === "POST") {
        const server = mcpAction[2] === "test" ? await mcp.testServer(mcpAction[1]) : await mcp.restartServer(mcpAction[1]);
        return json(res, 200, { server });
      }
      if (pathname === "/api/skills" && method === "GET") {
        return json(res, 200, {
          skills: skills.list({
            q: url.searchParams.get("q") || undefined,
            status: url.searchParams.get("status") || undefined,
            scope: url.searchParams.get("scope") || undefined,
            tag: url.searchParams.get("tag") || undefined,
            botId: url.searchParams.get("botId") || undefined,
          }),
        });
      }
      if (pathname === "/api/skills" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { skill: skills.create(body) });
      }
      if (pathname === "/api/skills/import" && method === "POST") {
        const body = await readJsonBody(req, 8 * 1024 * 1024);
        let created;
        if (typeof body.zipBase64 === "string") {
          const buf = Buffer.from(body.zipBase64, "base64");
          created = skills.importZip(buf);
        } else {
          created = skills.importFiles(body.files, typeof body.note === "string" ? body.note : "");
        }
        return json(res, 201, { skills: created });
      }
      const skillMatch = /^\/api\/skills\/([^/]+)$/.exec(pathname);
      if (skillMatch) {
        const id = skillMatch[1];
        if (method === "GET") return json(res, 200, { skill: skills.get(id), versions: skills.versions(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { skill: skills.update(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          skills.delete(id);
          return json(res, 200, { ok: true });
        }
      }
      const skillAction = /^\/api\/skills\/([^/]+)\/(publish|versions|export)$/.exec(pathname);
      if (skillAction) {
        const id = skillAction[1];
        const action = skillAction[2];
        if (action === "publish" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, { skill: skills.publish(id, String(body.note ?? "")) });
        }
        if (action === "versions" && method === "GET") return json(res, 200, { versions: skills.versions(id) });
        if (action === "export" && method === "GET") return json(res, 200, skills.exportBundle(id));
      }
      const botSkills = /^\/api\/bots\/([^/]+)\/skills$/.exec(pathname);
      if (botSkills) {
        const botId = botSkills[1];
        if (method === "GET") {
          store.getBot(botId);
          return json(res, 200, { skills: skills.listForBot(botId) });
        }
        if (method === "PUT" || method === "PATCH") {
          const body = await readJsonBody(req);
          return json(res, 200, { skillIds: skills.assignBot(botId, Array.isArray(body.skillIds) ? body.skillIds : []) });
        }
      }
      const deptSkills = /^\/api\/departments\/([^/]+)\/skills$/.exec(pathname);
      if (deptSkills && (method === "PUT" || method === "PATCH")) {
        const deptId = deptSkills[1];
        crew.getDepartment(deptId);
        const body = await readJsonBody(req);
        const rawIds: unknown[] = Array.isArray(body.skillIds) ? body.skillIds : [];
        const mapped: string[] = rawIds.map((x) => String(x));
        const ids: string[] = mapped.filter((v, i) => mapped.indexOf(v) === i);
        for (const sid of ids) skills.get(sid);
        db.prepare(`DELETE FROM department_skills WHERE department_id = ?`).run(deptId);
        for (const sid of ids) {
          db.prepare(`INSERT OR IGNORE INTO department_skills (department_id, skill_id, created_at) VALUES (?, ?, ?)`).run(deptId, sid, Date.now());
        }
        events.publish("skills.updated", { departmentId: deptId });
        return json(res, 200, { skillIds: ids });
      }

      // ── Part 4: folders, memory, artifacts, projects ────────
      // Bot working folder
      const botFolderMatch = /^\/api\/bots\/([^/]+)\/folder$/.exec(pathname);
      if (botFolderMatch) {
        const botId = botFolderMatch[1];
        if (method === "GET") return json(res, 200, { folder: files.botFolder(botId, url.searchParams.get("path") ?? "") });
        if (method === "PUT" || method === "PATCH") {
          const body = await readJsonBody(req);
          return json(res, 200, { folder: files.mountBotFolder(botId, String(body.path ?? "")) });
        }
        if (method === "DELETE") return json(res, 200, { folder: files.unmountBotFolder(botId) });
      }
      const botFolderClear = /^\/api\/bots\/([^/]+)\/folder\/clear$/.exec(pathname);
      if (botFolderClear && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { folder: files.clearBotFolder(botFolderClear[1], body.confirm === true) });
      }
      const botFolderEntries = /^\/api\/bots\/([^/]+)\/folder\/files$/.exec(pathname);
      if (botFolderEntries) {
        const botId = botFolderEntries[1];
        if (method === "GET") return json(res, 200, { folder: files.botFolder(botId, url.searchParams.get("path") ?? "") });
        if (method === "POST") {
          let parsed;
          try {
            parsed = await parseMultipart(req, MAX_UPLOAD_BYTES + 2 * 1024 * 1024);
          } catch (err) {
            throw new AppError(400, (err as Error).message);
          }
          if (!parsed.file) throw new AppError(400, "No file was sent.");
          const out = files.botFileWriteUpload(botId, parsed.fields.path ?? "", parsed.file.filename, parsed.file.data);
          return json(res, 201, out);
        }
        if (method === "DELETE") return json(res, 200, files.botDelete(botId, url.searchParams.get("path") ?? ""));
      }
      const botFolderFile = /^\/api\/bots\/([^/]+)\/folder\/file$/.exec(pathname);
      if (botFolderFile && method === "GET") {
        return json(res, 200, { file: files.botFileRead(botFolderFile[1], url.searchParams.get("path") ?? "") });
      }
      const botFolderMkdir = /^\/api\/bots\/([^/]+)\/folder\/folders$/.exec(pathname);
      if (botFolderMkdir && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { folder: files.botFolder(botFolderMkdir[1], files.botMkdir(botFolderMkdir[1], String(body.path ?? "")).path) });
      }

      // Thread task folder binding
      const threadFolderMatch = /^\/api\/threads\/([^/]+)\/folder$/.exec(pathname);
      if (threadFolderMatch) {
        const threadId = threadFolderMatch[1];
        if (method === "GET") return json(res, 200, { folder: files.threadFolder(threadId) });
        if (method === "PUT" || method === "PATCH") {
          const body = await readJsonBody(req);
          return json(res, 200, { folder: files.setThreadFolder(threadId, body) });
        }
        if (method === "DELETE") return json(res, 200, { folder: files.clearThreadFolder(threadId) });
      }

      // Team Files
      if (pathname === "/api/team-files" && method === "GET") {
        return json(res, 200, { folders: files.listTeamFolders() });
      }
      if (pathname === "/api/team-files" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { folder: files.createTeamFolder(body) });
      }
      const teamMatch = /^\/api\/team-files\/([^/]+)$/.exec(pathname);
      if (teamMatch) {
        const id = teamMatch[1];
        if (method === "GET") {
          const folder = files.getTeamFolder(id);
          const entries = files.listTeamEntries(id, url.searchParams.get("path") ?? "");
          return json(res, 200, { folder, entries, activity: files.recentTeamActivity(id, 20) });
        }
        if (method === "PATCH") return json(res, 200, { folder: files.updateTeamFolder(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, files.deleteTeamFolder(id, url.searchParams.get("confirm") === "1"));
      }
      const teamGrants = /^\/api\/team-files\/([^/]+)\/grants$/.exec(pathname);
      if (teamGrants) {
        const id = teamGrants[1];
        if (method === "GET") return json(res, 200, { grants: files.getTeamFolder(id).grants });
        if (method === "POST") return json(res, 200, { folder: files.setGrant(id, await readJsonBody(req)) });
      }
      const teamGrant = /^\/api\/team-files\/([^/]+)\/grants\/([^/]+)$/.exec(pathname);
      if (teamGrant && method === "DELETE") return json(res, 200, { folder: files.removeGrant(teamGrant[1], teamGrant[2]) });
      const teamEntries = /^\/api\/team-files\/([^/]+)\/entries$/.exec(pathname);
      if (teamEntries && method === "GET") {
        return json(res, 200, { entries: files.listTeamEntries(teamEntries[1], url.searchParams.get("path") ?? "") });
      }
      const teamUpload = /^\/api\/team-files\/([^/]+)\/upload$/.exec(pathname);
      if (teamUpload && method === "POST") {
        let parsed;
        try {
          parsed = await parseMultipart(req, MAX_UPLOAD_BYTES + 2 * 1024 * 1024);
        } catch (err) {
          throw new AppError(400, (err as Error).message);
        }
        if (!parsed.file) throw new AppError(400, "No file was sent.");
        return json(res, 201, files.uploadTeamFile(teamUpload[1], parsed.fields.path ?? "", parsed.file.filename, parsed.file.data));
      }
      const teamFolders = /^\/api\/team-files\/([^/]+)\/folders$/.exec(pathname);
      if (teamFolders && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, files.mkdirTeam(teamFolders[1], String(body.path ?? "")));
      }
      const teamFile = /^\/api\/team-files\/([^/]+)\/file$/.exec(pathname);
      if (teamFile) {
        const id = teamFile[1];
        if (method === "GET") return json(res, 200, { file: files.readTeamFile(id, url.searchParams.get("path") ?? "") });
        if (method === "DELETE") return json(res, 200, files.deleteTeamPath(id, url.searchParams.get("path") ?? ""));
      }
      const teamDownload = /^\/api\/team-files\/([^/]+)\/download$/.exec(pathname);
      if (teamDownload && method === "GET") {
        const raw = files.readTeamFileRaw(teamDownload[1], url.searchParams.get("path") ?? "");
        const data = readFileSync(raw.full);
        const inlineSafe = url.searchParams.get("inline") === "1" && ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(raw.mime);
        const safeName = raw.name.replace(/[^\w.\- ]/g, "_");
        res.writeHead(200, {
          "Content-Type": inlineSafe ? raw.mime : "application/octet-stream",
          "Content-Length": data.length,
          "Content-Disposition": `${inlineSafe ? "inline" : "attachment"}; filename="${safeName}"`,
          "Cache-Control": "private, no-store",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...SECURITY_HEADERS,
        });
        res.end(data);
        return;
      }
      const teamMove = /^\/api\/team-files\/([^/]+)\/move$/.exec(pathname);
      if (teamMove && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, files.moveTeamFile(teamMove[1], String(body.from ?? ""), String(body.to ?? "")));
      }
      const teamActivity = /^\/api\/team-files\/([^/]+)\/activity$/.exec(pathname);
      if (teamActivity && method === "GET") {
        files.getTeamFolder(teamActivity[1]);
        return json(res, 200, { activity: files.recentTeamActivity(teamActivity[1], Number(url.searchParams.get("limit") ?? 20) || 20) });
      }

      // Memory
      const botMemory = /^\/api\/bots\/([^/]+)\/memory$/.exec(pathname);
      if (botMemory && method === "GET") {
        const botId = botMemory[1];
        return json(res, 200, {
          files: memory.listFiles(botId),
          upkeepEnabled: memory.isUpkeepEnabled(botId),
          jobs: memory.upkeepJobs(botId, 10),
        });
      }
      const botMemoryFile = /^\/api\/bots\/([^/]+)\/memory\/file$/.exec(pathname);
      if (botMemoryFile) {
        const botId = botMemoryFile[1];
        if (method === "GET") return json(res, 200, { file: memory.readFile(botId, url.searchParams.get("path") ?? "") });
        if (method === "PUT" || method === "POST") {
          const body = await readJsonBody(req);
          const saved = memory.saveFile(botId, String(body.path ?? "MEMORY.md"), body.content, {
            expectedHash: typeof body.expectedHash === "string" ? body.expectedHash : undefined,
            actor: "owner",
            reason: typeof body.reason === "string" ? body.reason : "Edited in memory editor",
          });
          return json(res, 200, { saved, file: memory.readFile(botId, saved.path) });
        }
        if (method === "DELETE") {
          const path = url.searchParams.get("path") ?? "";
          const expectedHash = url.searchParams.get("expectedHash") ?? undefined;
          return json(res, 200, memory.deleteFile(botId, path, { expectedHash, actor: "owner", reason: "Deleted in memory editor" }));
        }
      }
      const botMemoryRename = /^\/api\/bots\/([^/]+)\/memory\/rename$/.exec(pathname);
      if (botMemoryRename && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, memory.renameFile(botMemoryRename[1], String(body.from ?? ""), String(body.to ?? ""), { actor: "owner", reason: "Renamed in memory editor" }));
      }
      const botMemoryHistory = /^\/api\/bots\/([^/]+)\/memory\/history$/.exec(pathname);
      if (botMemoryHistory && method === "GET") {
        const path = url.searchParams.get("path") || undefined;
        const limit = Number(url.searchParams.get("limit") ?? 50) || 50;
        return json(res, 200, { entries: memory.history(botMemoryHistory[1], path, limit, url.searchParams.get("content") === "1") });
      }
      const botMemoryUndo = /^\/api\/bots\/([^/]+)\/memory\/undo$/.exec(pathname);
      if (botMemoryUndo && method === "POST") {
        const body = await readJsonBody(req);
        const out = memory.undo(botMemoryUndo[1], typeof body.journalId === "string" ? body.journalId : undefined);
        return json(res, 200, { ...out, file: out.restored.content !== null ? memory.readFile(botMemoryUndo[1], out.restored.path) : null });
      }
      const botMemoryRecalls = /^\/api\/bots\/([^/]+)\/memory\/recalls$/.exec(pathname);
      if (botMemoryRecalls && method === "GET") {
        store.getBot(botMemoryRecalls[1]);
        return json(res, 200, { recalls: memory.recalls(url.searchParams.get("threadId") || undefined, botMemoryRecalls[1], Number(url.searchParams.get("limit") ?? 20) || 20) });
      }
      const botMemoryUpkeep = /^\/api\/bots\/([^/]+)\/memory\/upkeep$/.exec(pathname);
      if (botMemoryUpkeep) {
        const botId = botMemoryUpkeep[1];
        if (method === "GET") {
          store.getBot(botId);
          return json(res, 200, {
            enabled: memory.isUpkeepEnabled(botId),
            jobs: memory.upkeepJobs(botId, 20),
            nextRunAt: scheduler.findPending("memory_upkeep", botId)?.runAt ?? null,
          });
        }
        if (method === "PUT" || method === "PATCH") {
          const body = await readJsonBody(req);
          const enabled = body.enabled === true;
          memory.setUpkeepEnabled(botId, enabled);
          scheduler.cancelPending("memory_upkeep", botId);
          if (enabled) scheduler.enqueue("memory_upkeep", botId, Date.now() + 24 * 3600_000, {});
          return json(res, 200, { enabled, nextRunAt: scheduler.findPending("memory_upkeep", botId)?.runAt ?? null });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const job = await memory.runUpkeep(botId, { apply: body.apply !== false, threadId: body.threadId || undefined });
          return json(res, 200, { job });
        }
      }
      if (pathname === "/api/memory/upkeep" && method === "POST") {
        const body = await readJsonBody(req);
        const botId = String(body.botId ?? "").trim();
        if (!botId) throw new AppError(400, "botId is required.");
        const job = await memory.runUpkeep(botId, { apply: body.apply !== false, threadId: body.threadId || undefined });
        return json(res, 200, { job });
      }

      // Artifacts
      if (pathname === "/api/artifacts" && method === "GET") {
        const out = artifacts.list({
          q: url.searchParams.get("q") || undefined,
          projectId: url.searchParams.get("projectId") || undefined,
          ownerBotId: url.searchParams.get("ownerBotId") || undefined,
          taskId: url.searchParams.get("taskId") || undefined,
          threadId: url.searchParams.get("threadId") || undefined,
          kind: url.searchParams.get("kind") || undefined,
          tag: url.searchParams.get("tag") || undefined,
          lifecycle: url.searchParams.get("lifecycle") || undefined,
          from: Number(url.searchParams.get("from") ?? 0) || undefined,
          to: Number(url.searchParams.get("to") ?? 0) || undefined,
          limit: Number(url.searchParams.get("limit") ?? 50) || 50,
          offset: Number(url.searchParams.get("offset") ?? 0) || 0,
          includeDeleted: url.searchParams.get("includeDeleted") === "1",
        });
        return json(res, 200, out);
      }
      if (pathname === "/api/artifacts" && method === "POST") {
        const contentType = String(req.headers["content-type"] ?? "");
        if (contentType.startsWith("multipart/form-data")) {
          let parsed;
          try {
            parsed = await parseMultipart(req, MAX_UPLOAD_BYTES + 2 * 1024 * 1024);
          } catch (err) {
            throw new AppError(400, (err as Error).message);
          }
          if (!parsed.file) throw new AppError(400, "No file was sent.");
          const tags = parsed.fields.tags ? parsed.fields.tags.split(",").map((t) => t.trim()).filter(Boolean) : [];
          const art = artifacts.create({
            name: parsed.fields.name?.trim() || parsed.file.filename,
            data: parsed.file.data,
            ownerBotId: parsed.fields.ownerBotId || null,
            projectId: parsed.fields.projectId || null,
            threadId: parsed.fields.threadId || null,
            tags,
            note: "Uploaded to artifact hub",
          });
          return json(res, 201, { artifact: art });
        }
        const body = await readJsonBody(req, 8 * 1024 * 1024);
        let data: Buffer;
        if (typeof body.base64 === "string") data = Buffer.from(body.base64, "base64");
        else data = Buffer.from(String(body.content ?? body.text ?? ""), "utf8");
        if (data.length === 0) throw new AppError(400, "Add file content or a file to publish.");
        const art = artifacts.create({
          name: String(body.name ?? "artifact.md"),
          data,
          mime: typeof body.mime === "string" ? body.mime : undefined,
          kind: typeof body.kind === "string" ? body.kind : undefined,
          ownerBotId: body.ownerBotId || null,
          projectId: body.projectId || null,
          taskId: body.taskId || null,
          threadId: body.threadId || null,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          note: typeof body.note === "string" ? body.note : "Published by owner",
        });
        return json(res, 201, { artifact: art });
      }
      const artifactMatch = /^\/api\/artifacts\/([^/]+)$/.exec(pathname);
      if (artifactMatch) {
        const id = artifactMatch[1];
        if (method === "GET") return json(res, 200, artifacts.detail(id));
        if (method === "PATCH") return json(res, 200, { artifact: artifacts.update(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          return json(res, 200, artifacts.delete(id, { permanent: url.searchParams.get("permanent") === "1", force: url.searchParams.get("force") === "1" }));
        }
      }
      const artifactDownload = /^\/api\/artifacts\/([^/]+)\/download$/.exec(pathname);
      if (artifactDownload && method === "GET") {
        const art = artifacts.get(artifactDownload[1]);
        const data = artifacts.readBytes(art.id);
        const inlineSafe = url.searchParams.get("inline") === "1" && ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(art.mime);
        const safeName = art.name.replace(/[^\w.\- ]/g, "_") || "artifact";
        res.writeHead(200, {
          "Content-Type": inlineSafe ? art.mime : "application/octet-stream",
          "Content-Length": data.length,
          "Content-Disposition": `${inlineSafe ? "inline" : "attachment"}; filename="${safeName}"`,
          "Cache-Control": "private, no-store",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...SECURITY_HEADERS,
        });
        res.end(data);
        return;
      }
      const artifactLinks = /^\/api\/artifacts\/([^/]+)\/links$/.exec(pathname);
      if (artifactLinks) {
        const id = artifactLinks[1];
        if (method === "GET") return json(res, 200, { links: artifacts.get(id).links });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, { artifact: artifacts.addLink(id, String(body.kind ?? ""), String(body.refId ?? "")) });
        }
        if (method === "DELETE") return json(res, 200, { artifact: artifacts.removeLink(id, url.searchParams.get("linkId") ?? "") });
      }
      const artifactTags = /^\/api\/artifacts\/([^/]+)\/tags$/.exec(pathname);
      if (artifactTags && (method === "PUT" || method === "POST")) {
        const body = await readJsonBody(req);
        const tags = Array.isArray(body.tags) ? body.tags.map(String) : [];
        return json(res, 200, { artifact: artifacts.setTags(artifactTags[1], tags) });
      }
      const artifactVersions = /^\/api\/artifacts\/([^/]+)\/versions$/.exec(pathname);
      if (artifactVersions) {
        const id = artifactVersions[1];
        if (method === "GET") return json(res, 200, { versions: artifacts.listVersions(id) });
        if (method === "POST") {
          const contentType = String(req.headers["content-type"] ?? "");
          if (contentType.startsWith("multipart/form-data")) {
            const parsed = await parseMultipart(req, MAX_UPLOAD_BYTES + 2 * 1024 * 1024);
            if (!parsed.file) throw new AppError(400, "No file was sent.");
            return json(res, 201, {
              artifact: artifacts.addVersion(id, parsed.file.data, {
                note: parsed.fields.note ?? "New version",
                label: parsed.fields.label ?? "",
                createdBy: "owner",
                sourceTurnId: parsed.fields.sourceTurnId ?? null,
                sourceTool: parsed.fields.sourceTool ?? null,
                sourceMessageId: parsed.fields.sourceMessageId ?? null,
              }),
            });
          }
          const body = await readJsonBody(req, 8 * 1024 * 1024);
          const data = typeof body.base64 === "string" ? Buffer.from(body.base64, "base64") : Buffer.from(String(body.content ?? body.text ?? ""), "utf8");
          if (data.length === 0) throw new AppError(400, "Add content for the new version.");
          return json(res, 201, {
            artifact: artifacts.addVersion(id, data, {
              note: typeof body.note === "string" ? body.note : "New version",
              mime: typeof body.mime === "string" ? body.mime : undefined,
              label: typeof body.label === "string" ? body.label : "",
              createdBy: typeof body.createdBy === "string" ? body.createdBy : "owner",
              sourceTurnId: typeof body.sourceTurnId === "string" ? body.sourceTurnId : null,
              sourceTool: typeof body.sourceTool === "string" ? body.sourceTool : null,
              sourceMessageId: typeof body.sourceMessageId === "string" ? body.sourceMessageId : null,
              metadata: body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata : undefined,
            }),
          });
        }
      }
      const artifactVersionDiff = /^\/api\/artifacts\/([^/]+)\/versions\/([^/]+)\/diff$/.exec(pathname);
      if (artifactVersionDiff && method === "GET") {
        return json(res, 200, {
          diff: artifacts.diffVersions(artifactVersionDiff[1], artifactVersionDiff[2], url.searchParams.get("against") || undefined),
        });
      }
      const artifactVersionDownload = /^\/api\/artifacts\/([^/]+)\/versions\/([^/]+)\/download$/.exec(pathname);
      if (artifactVersionDownload && method === "GET") {
        const { version, data } = artifacts.readVersionBytes(artifactVersionDownload[1], artifactVersionDownload[2]);
        const art = artifacts.get(artifactVersionDownload[1]);
        const safeName = (art.name || "artifact").replace(/[^\w.\- ]/g, "_") + `.v${version.version}`;
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": data.length,
          "Content-Disposition": `attachment; filename="${safeName}"`,
          "Cache-Control": "private, no-store",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...SECURITY_HEADERS,
        });
        res.end(data);
        return;
      }
      const artifactVersionMatch = /^\/api\/artifacts\/([^/]+)\/versions\/([^/]+)$/.exec(pathname);
      if (artifactVersionMatch && method === "GET") {
        const version = artifacts.getVersion(artifactVersionMatch[1], artifactVersionMatch[2]);
        const diff = url.searchParams.get("diff") === "1" ? artifacts.diffVersions(artifactVersionMatch[1], artifactVersionMatch[2], url.searchParams.get("against") || undefined) : null;
        return json(res, 200, { version, diff });
      }
      const artifactRestore = /^\/api\/artifacts\/([^/]+)\/restore$/.exec(pathname);
      if (artifactRestore && method === "POST") {
        const body = await readJsonBody(req);
        const versionId = String(body.versionId ?? "");
        if (!versionId) throw new AppError(400, "versionId is required.");
        return json(res, 200, artifacts.restoreVersion(artifactRestore[1], versionId, { restoredBy: "owner" }));
      }

      // Projects
      if (pathname === "/api/projects" && method === "GET") {
        return json(res, 200, { projects: projects.list() });
      }
      if (pathname === "/api/projects" && method === "POST") {
        return json(res, 201, { project: projects.create(await readJsonBody(req)) });
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
      if (projectMatch) {
        const id = projectMatch[1];
        if (method === "GET") {
          const project = projects.get(id);
          return json(res, 200, {
            project,
            threads: project.threadIds.map((tid) => {
              try {
                return store.getThread(tid);
              } catch {
                return null;
              }
            }).filter(Boolean),
            tasks: tasks.listTasks({ projectId: id, limit: 200 }),
            artifacts: artifacts.list({ projectId: id, limit: 100 }).artifacts,
            activity: activity.list({ projectId: id, limit: 50 }),
          });
        }
        if (method === "PATCH") return json(res, 200, { project: projects.update(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, projects.delete(id, url.searchParams.get("confirm") === "1"));
      }
      const projectAgents = /^\/api\/projects\/([^/]+)\/agents$/.exec(pathname);
      if (projectAgents) {
        const id = projectAgents[1];
        if (method === "GET") {
          const project = projects.get(id);
          return json(res, 200, { memberBotIds: project.memberBotIds, memberDepartmentIds: project.memberDepartmentIds });
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, { project: projects.addMember(id, String(body.subjectType ?? "bot"), String(body.botId ?? body.subjectId ?? "")) });
        }
        if (method === "DELETE") {
          return json(res, 200, { project: projects.removeMember(id, String(url.searchParams.get("subjectType") ?? "bot"), url.searchParams.get("botId") ?? url.searchParams.get("subjectId") ?? "") });
        }
      }
      const projectThreads = /^\/api\/projects\/([^/]+)\/threads$/.exec(pathname);
      if (projectThreads) {
        const id = projectThreads[1];
        if (method === "POST") {
          const body = await readJsonBody(req);
          let threadId = typeof body.threadId === "string" ? body.threadId : "";
          if (!threadId) {
            const botId = String(body.botId ?? "").trim();
            if (!botId) throw new AppError(400, "Give a threadId or a botId to create a thread.");
            projects.get(id);
            const thread = store.createThread(botId, typeof body.title === "string" && body.title.trim() ? body.title : "Project thread");
            threadId = thread.id;
          }
          const project = projects.addThread(id, threadId);
          return json(res, 201, { project, thread: store.getThread(threadId) });
        }
        if (method === "DELETE") return json(res, 200, { project: projects.removeThread(id, url.searchParams.get("threadId") ?? "") });
      }
      const projectTasks = /^\/api\/projects\/([^/]+)\/tasks$/.exec(pathname);
      if (projectTasks) {
        const id = projectTasks[1];
        if (method === "GET") return json(res, 200, { tasks: tasks.listTasks({ projectId: id, limit: 200 }) });
        if (method === "POST") {
          projects.get(id);
          const body = await readJsonBody(req);
          const task = tasks.createTask({ ...body, title: String(body.title ?? "").trim() || "Project task" });
          projects.addTask(id, task.id);
          return json(res, 201, { task: tasks.getTask(task.id) });
        }
        if (method === "DELETE") return json(res, 200, { project: projects.removeTask(id, url.searchParams.get("taskId") ?? "") });
      }
      const projectArtifacts = /^\/api\/projects\/([^/]+)\/artifacts$/.exec(pathname);
      if (projectArtifacts) {
        const id = projectArtifacts[1];
        if (method === "GET") return json(res, 200, { artifacts: artifacts.list({ projectId: id, limit: 100 }).artifacts });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, { project: projects.addArtifact(id, String(body.artifactId ?? "")) });
        }
        if (method === "DELETE") return json(res, 200, { project: projects.removeArtifact(id, url.searchParams.get("artifactId") ?? "") });
      }
      const projectKnowledge = /^\/api\/projects\/([^/]+)\/knowledge$/.exec(pathname);
      if (projectKnowledge) {
        const id = projectKnowledge[1];
        if (method === "POST") return json(res, 201, { project: projects.addKnowledge(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, { project: projects.removeKnowledge(id, url.searchParams.get("knowledgeId") ?? "") });
      }

      // ── Messages ─────────────────────────────────────────────
      const msgMatch = /^\/api\/messages\/([^/]+)$/.exec(pathname);
      if (msgMatch && method === "PATCH") {
        const body = await readJsonBody(req);
        if (typeof body.content !== "string" || !body.content.trim()) throw new AppError(400, "A message cannot be empty.");
        return json(res, 200, { message: store.editMessage(msgMatch[1], body.content) });
      }
      const msgBranch = /^\/api\/messages\/([^/]+)\/branch$/.exec(pathname);
      if (msgBranch && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { message: store.branchMessage(msgBranch[1], typeof body.content === "string" ? body.content : undefined) });
      }
      const msgRewind = /^\/api\/messages\/([^/]+)\/rewind$/.exec(pathname);
      if (msgRewind && method === "POST") {
        return json(res, 200, { thread: store.rewindTo(msgRewind[1]) });
      }
      const msgPin = /^\/api\/messages\/([^/]+)\/pin$/.exec(pathname);
      if (msgPin && method === "POST") {
        return json(res, 200, { message: store.togglePin(msgPin[1]) });
      }
      const msgReaction = /^\/api\/messages\/([^/]+)\/reactions$/.exec(pathname);
      if (msgReaction && method === "POST") {
        const body = await readJsonBody(req);
        try {
          return json(res, 200, { message: store.toggleReaction(msgReaction[1], String(body.emoji ?? "")) });
        } catch (err) {
          if (err instanceof AppError) throw err;
          throw new AppError(400, "Invalid reaction.");
        }
      }

      // ── Uploads & attachments ────────────────────────────────
      if (pathname === "/api/uploads" && method === "POST") {
        let parsed;
        try {
          parsed = await parseMultipart(req, MAX_UPLOAD_BYTES + 2 * 1024 * 1024);
        } catch (err) {
          throw new AppError(400, (err as Error).message);
        }
        if (!parsed.file) throw new AppError(400, "No file was sent.");
        const botId = parsed.fields.botId;
        const threadId = parsed.fields.threadId || null;
        if (!botId) throw new AppError(400, "Missing bot id.");
        store.getBot(botId);
        if (threadId) {
          const t = store.getThread(threadId);
          if (t.botId !== botId) throw new AppError(400, "That thread belongs to another bot.");
        }
        try {
          const { mime, ext } = validateAndSniff(parsed.file.filename, parsed.file.data);
          const attachment = storeUpload(db, dataDir, {
            botId,
            threadId,
            buffer: parsed.file.data,
            filename: parsed.file.filename,
            mime,
            ext,
          });
          try {
            artifacts.ingestUpload({ botId, threadId, filename: parsed.file.filename, buffer: parsed.file.data, mime });
          } catch {
            // Upload must still succeed if artifact indexing fails.
          }
          return json(res, 201, { attachment });
        } catch (err) {
          if (err instanceof UploadError) throw new AppError(400, err.message);
          throw err;
        }
      }
      const attMatch = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
      if (attMatch && method === "GET") {
        const row = db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(attMatch[1]) as Record<string, any> | undefined;
        if (!row) throw new AppError(404, "Attachment not found.");
        const file = attachmentPath(dataDir, { botId: row.bot_id, threadId: row.thread_id, storedName: row.stored_name });
        if (!existsSync(file)) throw new AppError(404, "Attachment file is missing.");
        const data = readFileSync(file);
        const inline = row.mime.startsWith("image/") && row.mime !== "image/svg+xml";
        const safeName = String(row.filename).replace(/[^\w.\- ]/g, "_");
        res.writeHead(200, {
          "Content-Type": row.mime,
          "Content-Length": data.length,
          "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`,
          "Cache-Control": "private, max-age=300",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...SECURITY_HEADERS,
        });
        res.end(data);
        return;
      }

      // ── Departments, reporting and org ───────────────────────
      if (pathname === "/api/departments" && method === "GET") {
        return json(res, 200, { departments: crew.listDepartments() });
      }
      if (pathname === "/api/departments" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { department: crew.createDepartment(body) });
      }
      const deptMatch = /^\/api\/departments\/([^/]+)$/.exec(pathname);
      if (deptMatch) {
        const id = deptMatch[1];
        if (method === "GET") return json(res, 200, { department: crew.getDepartment(id) });
        if (method === "PATCH") return json(res, 200, { department: crew.updateDepartment(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          crew.deleteDepartment(id);
          return json(res, 200, { ok: true });
        }
      }
      const deptMembers = /^\/api\/departments\/([^/]+)\/members$/.exec(pathname);
      if (deptMembers && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { department: crew.addDepartmentMember(deptMembers[1], String(body.botId ?? "")) });
      }
      const deptMember = /^\/api\/departments\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
      if (deptMember && method === "DELETE") {
        return json(res, 200, { department: crew.removeDepartmentMember(deptMember[1], deptMember[2]) });
      }

      // ── Rooms ────────────────────────────────────────────────
      if (pathname === "/api/rooms" && method === "GET") {
        return json(res, 200, { rooms: crew.listRooms() });
      }
      if (pathname === "/api/rooms" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { room: crew.createRoom(body) });
      }
      const roomMatch = /^\/api\/rooms\/([^/]+)$/.exec(pathname);
      if (roomMatch) {
        const id = roomMatch[1];
        if (method === "GET") {
          const room = crew.getRoom(id);
          const members = room.memberIds
            .map((botId) => {
              try {
                return store.getBot(botId);
              } catch {
                return null;
              }
            })
            .filter(Boolean);
          return json(res, 200, { room, members, messages: crew.listRoomMessages(id), tasks: tasks.listTasks({ roomId: id }) });
        }
        if (method === "PATCH") return json(res, 200, { room: crew.updateRoom(id, await readJsonBody(req)) });
        if (method === "DELETE") {
          crew.deleteRoom(id);
          return json(res, 200, { ok: true });
        }
      }
      const roomMembers = /^\/api\/rooms\/([^/]+)\/members$/.exec(pathname);
      if (roomMembers && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { room: crew.addRoomMember(roomMembers[1], String(body.botId ?? "")) });
      }
      const roomMember = /^\/api\/rooms\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
      if (roomMember && method === "DELETE") {
        return json(res, 200, { room: crew.removeRoomMember(roomMember[1], roomMember[2]) });
      }
      const roomMessages = /^\/api\/rooms\/([^/]+)\/messages$/.exec(pathname);
      if (roomMessages) {
        const id = roomMessages[1];
        if (method === "GET") return json(res, 200, { messages: crew.listRoomMessages(id) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, await orchestrator.sendRoomMessage(id, String(body.content ?? "")));
        }
      }

      // ── Tasks ────────────────────────────────────────────────
      if (pathname === "/api/tasks" && method === "GET") {
        return json(res, 200, {
          tasks: tasks.listTasks({
            rootId: url.searchParams.get("rootId") || undefined,
            status: url.searchParams.get("status") || undefined,
            assigneeBotId: url.searchParams.get("assigneeBotId") || undefined,
            roomId: url.searchParams.get("roomId") || undefined,
            departmentId: url.searchParams.get("departmentId") || undefined,
          }),
        });
      }
      if (pathname === "/api/tasks" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { task: tasks.createTask(body) });
      }
      if (pathname === "/api/tasks/run-ready" && method === "POST") {
        orchestrator.syncReadiness();
        orchestrator.schedule();
        return json(res, 200, { ok: true });
      }
      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (taskMatch) {
        const id = taskMatch[1];
        if (method === "GET") {
          const task = tasks.getTask(id);
          return json(res, 200, {
            task,
            children: tasks.childrenOf(id),
            reviews: tasks.listReviews(id),
            checkpoints: tasks.listCheckpoints(id),
            assignments: tasks.listAssignments(id),
            handoffs: tasks.listHandoffs({ taskId: id }),
            blockedBy: tasks.blockedBy(task),
            candidates: tasks.rankCandidates(task, { allowChief: true }),
          });
        }
        if (method === "PATCH") return json(res, 200, { task: tasks.updateTask(id, await readJsonBody(req)) });
      }
      const taskSub = /^\/api\/tasks\/([^/]+)\/([a-z-]+)$/.exec(pathname);
      if (taskSub) {
        const id = taskSub[1];
        const action = taskSub[2];
        if (action === "candidates" && method === "GET") {
          const task = tasks.getTask(id);
          return json(res, 200, { candidates: tasks.rankCandidates(task, { allowChief: true }) });
        }
        if (action === "reviews" && method === "GET") return json(res, 200, { reviews: tasks.listReviews(id) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          if (action === "plan") return json(res, 200, await orchestrator.planGoal(id, { chiefBotId: body.chiefBotId }));
          if (action === "run") return json(res, 200, orchestrator.runTaskNow(id));
          if (action === "stop") return json(res, 200, { task: orchestrator.stopTask(id) });
          if (action === "resume") return json(res, 200, orchestrator.resumeTask(id, { confirmUnsafe: Boolean(body.confirmUnsafe) }));
          if (action === "abandon") return json(res, 200, { task: orchestrator.abandonTask(id) });
          if (action === "assign") return json(res, 200, { task: tasks.setAssignee(id, String(body.botId ?? ""), { manual: true }) });
          if (action === "reviews") {
            return json(res, 200, { task: orchestrator.manualReview(id, { verdict: String(body.verdict ?? ""), comments: body.comments, rubric: body.rubric }) });
          }
          if (action === "dependencies") {
            return json(res, 200, { task: tasks.addDependency(id, String(body.dependsOnTaskId ?? "")) });
          }
        }
        if (action === "dependencies" && method === "DELETE") {
          return json(res, 200, { task: tasks.removeDependency(id, url.searchParams.get("dependsOnId") ?? "") });
        }
      }

      // ── Handoffs ─────────────────────────────────────────────
      if (pathname === "/api/handoffs" && method === "GET") {
        return json(res, 200, {
          handoffs: tasks.listHandoffs({
            threadId: url.searchParams.get("threadId") || undefined,
            taskId: url.searchParams.get("taskId") || undefined,
            status: url.searchParams.get("status") || undefined,
          }),
        });
      }
      const handoffAction = /^\/api\/handoffs\/([^/]+)\/(accept|decline)$/.exec(pathname);
      if (handoffAction && method === "POST") {
        if (handoffAction[2] === "accept") return json(res, 200, orchestrator.acceptHandoff(handoffAction[1]));
        return json(res, 200, { handoff: orchestrator.declineHandoff(handoffAction[1]) });
      }

      // ── Briefs and morning schedule ──────────────────────────
      if (pathname === "/api/briefs" && method === "GET") {
        return json(res, 200, {
          briefs: crew.listBriefs(),
          settings: crew.getBriefSettings(),
          nextRunAt: scheduler.findPending("morning_brief", "daily")?.runAt ?? null,
        });
      }
      if (pathname === "/api/briefs/settings" && method === "GET") {
        return json(res, 200, {
          settings: crew.getBriefSettings(),
          nextRunAt: scheduler.findPending("morning_brief", "daily")?.runAt ?? null,
        });
      }
      if (pathname === "/api/briefs/settings" && method === "PUT") {
        const body = await readJsonBody(req);
        return json(res, 200, orchestrator.updateBriefSettings(body));
      }
      if (pathname === "/api/briefs/preview" && method === "POST") {
        const out = orchestrator.runMorningBriefNow({ preview: true });
        return json(res, 200, { markdown: out.markdown, chief: out.chief });
      }
      if (pathname === "/api/briefs/run" && method === "POST") {
        const out = orchestrator.runMorningBriefNow();
        return json(res, 201, { brief: out.brief, markdown: out.markdown, chief: out.chief });
      }

      // ── Activity timeline ────────────────────────────────────
      if (pathname === "/api/activity" && method === "GET") {
        const result = activity.list({
          actorBotId: url.searchParams.get("actorBotId") || undefined,
          taskId: url.searchParams.get("taskId") || undefined,
          roomId: url.searchParams.get("roomId") || undefined,
          projectId: url.searchParams.get("projectId") || undefined,
          type: url.searchParams.get("type") || undefined,
          departmentId: url.searchParams.get("departmentId") || undefined,
          from: Number(url.searchParams.get("from") ?? 0) || undefined,
          to: Number(url.searchParams.get("to") ?? 0) || undefined,
          limit: Number(url.searchParams.get("limit") ?? 0) || undefined,
          offset: Number(url.searchParams.get("offset") ?? 0) || undefined,
        });
        return json(res, 200, result);
      }

      // ── Search ───────────────────────────────────────────────
      if (pathname === "/api/search/messages" && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const hits = store.searchMessages({
          q,
          botId: url.searchParams.get("botId") || undefined,
          threadId: url.searchParams.get("threadId") || undefined,
          role: url.searchParams.get("role") || undefined,
          from: Number(url.searchParams.get("from") ?? 0) || undefined,
          to: Number(url.searchParams.get("to") ?? 0) || undefined,
        });
        return json(res, 200, { hits });
      }

      // ── Batch 2 Part 3: connected apps and automation ───────
      const stopBot = (botId: string) => {
        const threads = db.prepare(`SELECT id FROM threads WHERE bot_id = ?`).all(botId) as { id: string }[];
        for (const t of threads) {
          try { runtime.stop(t.id); } catch { /* ignore */ }
        }
      };
      const applyPause = (input: Record<string, unknown>) => pause.set(input, { stopBot });

      // Connected apps setup and accounts
      if (pathname === "/api/apps" && method === "GET") {
        return json(res, 200, appService.integrationStatus());
      }
      if (pathname === "/api/apps/setup") {
        if (method === "GET") return json(res, 200, appService.setupStatus());
        if (method === "POST" || method === "PUT") return json(res, 200, appService.configure(await readJsonBody(req)));
      }
      if (pathname === "/api/apps/accounts" && method === "GET") {
        return json(res, 200, { accounts: appService.listAccounts({ provider: url.searchParams.get("provider") || undefined }) });
      }
      if (pathname === "/api/apps/oauth/begin" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, appService.beginOAuth(String(body.provider ?? ""), body));
      }
      if (pathname === "/api/apps/oauth/callback" && method === "GET") {
        const wantsJson = url.searchParams.get("format") === "json" || String(req.headers.accept ?? "").includes("application/json");
        const redirectTo = (params: Record<string, string>) => {
          const target = new URLSearchParams({ view: "automation", ...params });
          res.writeHead(302, { Location: `/?${target.toString()}`, "Cache-Control": "no-store", ...SECURITY_HEADERS });
          res.end();
          return;
        };
        const providerParam = url.searchParams.get("provider") ?? "";
        const oauthError = url.searchParams.get("error") ?? "";
        if (oauthError) {
          const description = url.searchParams.get("error_description") || oauthError;
          if (wantsJson) throw new AppError(400, `Sign-in was not completed: ${description}.`);
          return redirectTo({ oauth: "error", provider: providerParam, message: description.slice(0, 180) });
        }
        try {
          const out = await appService.completeOAuth(providerParam, url.searchParams.get("state") ?? "", url.searchParams.get("code") ?? "");
          if (wantsJson) return json(res, 200, out);
          return redirectTo({ oauth: "success", provider: out.provider });
        } catch (err) {
          if (wantsJson) throw err;
          const message = err instanceof Error ? err.message : "Connection failed.";
          return redirectTo({ oauth: "error", provider: providerParam, message: message.slice(0, 180) });
        }
      }
      const appProviderConnect = /^\/api\/apps\/(google|slack|teams)\/connect$/.exec(pathname);
      if (appProviderConnect && method === "POST") {
        return json(res, 200, appService.beginOAuth(appProviderConnect[1], await readJsonBody(req)));
      }
      if (pathname === "/api/apps/composio/connect" && method === "POST") {
        return json(res, 200, await appService.composioConnectAsync(await readJsonBody(req)));
      }
      if (pathname === "/api/apps/composio/tools" && method === "GET") {
        return json(res, 200, { tools: await appService.composioTools(url.searchParams.get("toolkit") ?? "", url.searchParams.get("refresh") === "1") });
      }
      if (pathname === "/api/apps/run" && method === "POST") {
        return json(res, 200, await appService.runTool(await readJsonBody(req)));
      }
      const appAccountAction = /^\/api\/apps\/accounts\/([^/]+)\/(default|reconnect|revoke|sync)$/.exec(pathname);
      if (appAccountAction && method === "POST") {
        const id = appAccountAction[1];
        const action = appAccountAction[2];
        if (action === "default") return json(res, 200, { account: appService.renameAccount(id, { isDefault: true }) });
        if (action === "revoke") return json(res, 200, appService.revokeAccount(id));
        if (action === "sync") return json(res, 200, { account: await appService.composioSyncAccount(id) });
        const account = appService.getAccount(id);
        const body = await readJsonBody(req);
        if (account.provider === "composio") return json(res, 200, await appService.composioConnectAsync({ ...body, accountId: id }));
        return json(res, 200, appService.beginOAuth(account.provider, { ...body, accountId: id }));
      }
      const appAccount = /^\/api\/apps\/accounts\/([^/]+)$/.exec(pathname);
      if (appAccount) {
        const id = appAccount[1];
        if (method === "GET") return json(res, 200, { account: appService.getAccount(id) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { account: appService.renameAccount(id, await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, appService.revokeAccount(id));
      }

      // Gmail
      if (pathname === "/api/gmail/rules" && method === "GET") return json(res, 200, { rules: appService.gmailRules() });
      if (pathname === "/api/gmail/rules" && method === "POST") return json(res, 201, { rule: appService.saveGmailRule(await readJsonBody(req)) });
      const gmailRule = /^\/api\/gmail\/rules\/([^/]+)$/.exec(pathname);
      if (gmailRule) {
        if (method === "PATCH" || method === "PUT") return json(res, 200, { rule: appService.saveGmailRule(await readJsonBody(req), gmailRule[1]) });
        if (method === "DELETE") return json(res, 200, appService.deleteGmailRule(gmailRule[1]));
      }
      if ((pathname === "/api/gmail/inbox" || pathname === "/api/gmail/threads") && method === "GET") {
        return json(res, 200, await appService.gmailSync({ accountId: url.searchParams.get("accountId") || undefined, maxResults: Number(url.searchParams.get("maxResults") ?? 20) || 20, q: url.searchParams.get("q") || undefined }));
      }
      if (pathname === "/api/gmail/actions" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, await appService.gmailApplyRule(body.accountId, String(body.messageId ?? body.id ?? ""), { archive: body.archive === true || body.action === "archive", markRead: body.markRead === true || body.action === "markRead" || body.action === "mark_read", approve: body.approve === true }));
      }
      const gmailApply = /^\/api\/gmail\/messages\/([^/]+)\/apply-rule$/.exec(pathname);
      if (gmailApply && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, await appService.gmailApplyRule(body.accountId, gmailApply[1], { archive: body.archive === true, markRead: body.markRead === true, approve: body.approve === true }));
      }
      const gmailMessage = /^\/api\/gmail\/messages\/([^/]+)$/.exec(pathname);
      if (gmailMessage && method === "GET") {
        return json(res, 200, await appService.gmailGetMessage(url.searchParams.get("accountId") || undefined, gmailMessage[1]));
      }
      if (pathname === "/api/gmail/drafts" && method === "GET") return json(res, 200, { drafts: appService.gmailDrafts() });
      if (pathname === "/api/gmail/drafts" && method === "POST") return json(res, 201, await appService.gmailCreateDraft(await readJsonBody(req)));
      const gmailDraftSend = /^\/api\/gmail\/drafts\/([^/]+)\/send$/.exec(pathname);
      if (gmailDraftSend && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, await appService.gmailSendDraft(gmailDraftSend[1], { approve: body.approve === true }));
      }
      const gmailDraft = /^\/api\/gmail\/drafts\/([^/]+)$/.exec(pathname);
      if (gmailDraft) {
        if (method === "PATCH" || method === "PUT") return json(res, 200, { draft: appService.gmailUpdateDraft(gmailDraft[1], await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, await appService.gmailDeleteDraft(gmailDraft[1]));
      }

      // Calendars (Google Calendar and iCloud CalDAV)
      if (pathname === "/api/calendars" && method === "GET") return json(res, 200, { calendars: appService.calendarList() });
      if (pathname === "/api/calendars/icloud" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, await appService.configureCaldav(body));
      }
      const calReconnect = /^\/api\/calendars\/([^/]+)\/reconnect$/.exec(pathname);
      if (calReconnect && method === "POST") {
        const body = await readJsonBody(req);
        const cal = appService.calendarList().find((c: any) => c.id === calReconnect[1]);
        if (!cal) throw new AppError(404, "Calendar not found.");
        if (cal.provider === "google") {
          if (!cal.accountId) throw new AppError(400, "This Google calendar has no linked account.");
          return json(res, 200, appService.beginOAuth("google", { ...body, accountId: cal.accountId }));
        }
        return json(res, 200, await appService.configureCaldav({ ...body, label: body.label ?? cal.label, caldavUrl: body.caldavUrl ?? cal.caldavUrl, username: body.username ?? cal.username, timezone: body.timezone ?? cal.timezone }, cal.id));
      }
      const calEventDelete = /^\/api\/calendars\/([^/]+)\/events\/([^/]+)\/delete$/.exec(pathname);
      if (calEventDelete && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, await appService.calendarDeleteEvent(calEventDelete[1], calEventDelete[2], { etag: String(body.etag ?? ""), approve: body.approve === true }));
      }
      const calEvents = /^\/api\/calendars\/([^/]+)\/events$/.exec(pathname);
      if (calEvents) {
        if (method === "GET") return json(res, 200, await appService.calendarListEvents(calEvents[1], { from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined }));
        if (method === "POST") return json(res, 201, await appService.calendarCreateEvent(calEvents[1], await readJsonBody(req)));
      }
      const calEvent = /^\/api\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(pathname);
      if (calEvent) {
        if (method === "PATCH" || method === "PUT") return json(res, 200, await appService.calendarUpdateEvent(calEvent[1], calEvent[2], await readJsonBody(req)));
        if (method === "DELETE") {
          return json(res, 200, await appService.calendarDeleteEvent(calEvent[1], calEvent[2], { etag: url.searchParams.get("etag") ?? "", approve: url.searchParams.get("approve") === "true" }));
        }
      }
      const calendar = /^\/api\/calendars\/([^/]+)$/.exec(pathname);
      if (calendar) {
        if (method === "PATCH" || method === "PUT") return json(res, 200, { calendar: appService.updateCalendar(calendar[1], await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, appService.deleteCalendar(calendar[1]));
      }

      // Chat (Slack and Teams)
      if ((pathname === "/api/chat" || pathname === "/api/chat-integrations") && method === "GET") return json(res, 200, { integrations: appService.chatList() });
      const legacyChatConnect = /^\/api\/chat-integrations\/(slack|teams)$/.exec(pathname);
      if (legacyChatConnect && method === "POST") return json(res, 200, appService.beginOAuth(legacyChatConnect[1], await readJsonBody(req)));
      const legacyChatChannels = /^\/api\/chat-integrations\/([^/]+)\/channels$/.exec(pathname);
      if (legacyChatChannels) {
        if (method === "GET") return json(res, 200, { channels: appService.getChat(legacyChatChannels[1]).channels });
        if (method === "POST") return json(res, 200, await appService.chatSyncChannels(legacyChatChannels[1]));
      }
      const chatConnect = /^\/api\/chat\/(slack|teams)\/connect$/.exec(pathname);
      if (chatConnect && method === "POST") return json(res, 200, appService.beginOAuth(chatConnect[1], await readJsonBody(req)));
      const chatChannel = /^\/api\/chat\/channels\/([^/]+)$/.exec(pathname);
      if (chatChannel && (method === "PATCH" || method === "PUT")) return json(res, 200, { channel: appService.chatUpdateChannel(chatChannel[1], await readJsonBody(req)) });
      const chatAction = /^\/api\/chat\/([^/]+)\/channels\/([^/]+)\/(read|post)$/.exec(pathname);
      if (chatAction && method === "POST") {
        const body = await readJsonBody(req);
        if (chatAction[3] === "read") return json(res, 200, await appService.chatRead(chatAction[1], chatAction[2], { limit: Number(body.limit) || 20 }));
        return json(res, 200, await appService.chatPost(chatAction[1], chatAction[2], { text: body.text, approve: body.approve === true, threadTs: body.threadTs }));
      }
      const chatSync = /^\/api\/chat\/([^/]+)\/sync-channels$/.exec(pathname);
      if (chatSync && method === "POST") return json(res, 200, { integration: await appService.chatSyncChannels(chatSync[1]) });
      const chatOne = /^\/api\/chat\/([^/]+)$/.exec(pathname);
      if (chatOne && method === "GET") return json(res, 200, { integration: appService.getChat(chatOne[1]) });

      // Routines
      if (pathname === "/api/routines/preview" && method === "POST") return json(res, 200, routines.preview(await readJsonBody(req)));
      if ((pathname === "/api/routines/runs" || pathname === "/api/routine-runs") && method === "GET") {
        return json(res, 200, { runs: routines.runs({ routineId: url.searchParams.get("routineId") || undefined, status: url.searchParams.get("status") || undefined, from: Number(url.searchParams.get("from") ?? 0) || undefined, to: Number(url.searchParams.get("to") ?? 0) || undefined, limit: Number(url.searchParams.get("limit") ?? 200) || 200 }) });
      }
      if (pathname === "/api/routines/calendar" && method === "GET") {
        return json(res, 200, routines.calendar(Number(url.searchParams.get("from") ?? 0) || undefined, Number(url.searchParams.get("to") ?? 0) || undefined));
      }
      if (pathname === "/api/routines" && method === "GET") {
        return json(res, 200, { routines: routines.list({ botId: url.searchParams.get("botId") || undefined, status: url.searchParams.get("status") || undefined }) });
      }
      if (pathname === "/api/routines" && method === "POST") return json(res, 201, { routine: routines.create(await readJsonBody(req)) });
      const routineAction = /^\/api\/routines\/([^/]+)\/(pause|resume|run|run-now|runs|events)$/.exec(pathname);
      if (routineAction) {
        const id = routineAction[1];
        const action = routineAction[2];
        if (action === "runs" && method === "GET") return json(res, 200, { runs: routines.runs({ routineId: id, status: url.searchParams.get("status") || undefined, limit: Number(url.searchParams.get("limit") ?? 100) || 100 }) });
        if (action === "events" && method === "GET") return json(res, 200, { events: webhooks.triggerEvents("routine", id, Number(url.searchParams.get("limit") ?? 50) || 50) });
        if (method === "POST") {
          if (action === "pause") return json(res, 200, { routine: routines.pause(id) });
          if (action === "resume") return json(res, 200, { routine: routines.resume(id) });
          if (action === "run" || action === "run-now") return json(res, 200, { run: routines.runNow(id) });
        }
      }
      const routineOne = /^\/api\/routines\/([^/]+)$/.exec(pathname);
      if (routineOne) {
        if (method === "GET") return json(res, 200, { routine: routines.get(routineOne[1]), runs: routines.runs({ routineId: routineOne[1], limit: 20 }) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { routine: routines.update(routineOne[1], await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, routines.delete(routineOne[1]));
      }
      const routineRun = /^\/api\/routine-runs\/([^/]+)$/.exec(pathname);
      if (routineRun && method === "GET") return json(res, 200, { run: routines.getRun(routineRun[1]) });

      // Webhook triggers
      if (pathname === "/api/webhooks" && method === "GET") return json(res, 200, { triggers: webhooks.list() });
      if (pathname === "/api/webhooks" && method === "POST") return json(res, 201, webhooks.create(await readJsonBody(req)));
      const webhookAction = /^\/api\/webhooks\/([^/]+)\/(rotate-secret|rotate|deliveries|test|events)$/.exec(pathname);
      if (webhookAction) {
        const id = webhookAction[1];
        const action = webhookAction[2];
        if (action === "deliveries" && method === "GET") return json(res, 200, { deliveries: webhooks.deliveries(id, Number(url.searchParams.get("limit") ?? 50) || 50) });
        if (action === "events" && method === "GET") return json(res, 200, { events: webhooks.triggerEvents("webhook", id, Number(url.searchParams.get("limit") ?? 50) || 50) });
        if ((action === "rotate-secret" || action === "rotate") && method === "POST") return json(res, 200, webhooks.rotate(id));
        if (action === "test" && method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 202, { delivery: webhooks.testTrigger(id, body.payload) });
        }
      }
      const webhookOne = /^\/api\/webhooks\/([^/]+)$/.exec(pathname);
      if (webhookOne) {
        if (method === "GET") return json(res, 200, { trigger: webhooks.get(webhookOne[1]) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { trigger: webhooks.update(webhookOne[1], await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, webhooks.delete(webhookOne[1]));
      }

      // Unified triggers
      if (pathname === "/api/triggers" && method === "GET") {
        const routineItems = routines.list().map((r: any) => ({
          type: "routine", id: r.id, name: r.name, enabled: r.status === "active", status: r.status, botId: r.botId, roomId: r.roomId,
          scheduleText: r.scheduleText, nextRunAt: r.nextRunAt, lastRunAt: r.lastRunAt, effectivePaused: r.effectivePaused, effectiveReason: r.effectiveReason,
          lastRunStatus: routines.runs({ routineId: r.id, limit: 1 })[0]?.status ?? null,
        }));
        const webhookItems = webhooks.list().map((w: any) => ({
          type: "webhook", id: w.id, name: w.name, enabled: w.enabled, status: w.enabled ? "active" : "disabled", botId: w.botId, roomId: w.roomId,
          path: w.path, publicUrl: w.publicUrl, localOnly: w.localOnly, lastDeliveryAt: w.lastDeliveryAt, lastDelivery: w.lastDelivery,
        }));
        const pauseState = pause.states();
        return json(res, 200, { triggers: [...routineItems, ...webhookItems], items: [...routineItems, ...webhookItems], routines: routineItems, webhooks: webhookItems, pause: pauseState.effective });
      }
      if (pathname === "/api/triggers/events" && method === "GET") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
        const events = (db.prepare(`SELECT * FROM trigger_events ORDER BY created_at DESC LIMIT ?`).all(limit) as Record<string, any>[]).map((e) => ({
          id: e.id, triggerType: e.trigger_type, triggerId: e.trigger_id, action: e.action, summary: e.summary,
          data: (() => { try { return JSON.parse(e.data ?? "{}"); } catch { return {}; } })(), createdAt: e.created_at,
        }));
        return json(res, 200, { events });
      }
      const triggerOne = /^\/api\/triggers\/(routine|webhook)\/([^/]+)$/.exec(pathname);
      if (triggerOne) {
        const type = triggerOne[1];
        const id = triggerOne[2];
        if (method === "GET") {
          if (type === "routine") {
            const r = routines.get(id);
            return json(res, 200, { type, trigger: r, runs: routines.runs({ routineId: id, limit: 20 }), events: webhooks.triggerEvents("routine", id, 50), paused: r.botId ? pause.effective(r.botId) : { paused: false } });
          }
          const w = webhooks.get(id);
          return json(res, 200, { type, trigger: w, deliveries: webhooks.deliveries(id, 20), events: webhooks.triggerEvents("webhook", id, 50), paused: w.botId ? pause.effective(w.botId) : { paused: false } });
        }
        if (method === "DELETE") return json(res, 200, type === "routine" ? routines.delete(id) : webhooks.delete(id));
      }
      const triggerAction = /^\/api\/triggers\/(routine|webhook)\/([^/]+)\/(pause|resume|run|run-now|enable|disable|rotate-secret|test)$/.exec(pathname);
      if (triggerAction && method === "POST") {
        const type = triggerAction[1];
        const id = triggerAction[2];
        const action = triggerAction[3];
        const body = await readJsonBody(req);
        if (type === "routine") {
          if (action === "pause" || action === "disable") return json(res, 200, { routine: routines.pause(id) });
          if (action === "resume" || action === "enable") return json(res, 200, { routine: routines.resume(id) });
          if (action === "run" || action === "run-now" || action === "test") return json(res, 200, { run: routines.runNow(id) });
        } else {
          if (action === "pause" || action === "disable") return json(res, 200, { trigger: webhooks.update(id, { enabled: false }) });
          if (action === "resume" || action === "enable") return json(res, 200, { trigger: webhooks.update(id, { enabled: true }) });
          if (action === "rotate-secret") return json(res, 200, webhooks.rotate(id));
          if (action === "test" || action === "run" || action === "run-now") return json(res, 202, { delivery: webhooks.testTrigger(id, body.payload) });
        }
      }

      // ── Batch 2 Part 4: receipts, proactive, proposals, lifecycle, evals, analytics, audit ──
      const numParam = (name: string): number | undefined => {
        const raw = url.searchParams.get(name);
        if (raw === null || raw === "") return undefined;
        const n = Number(raw);
        return Number.isFinite(n) ? n : undefined;
      };
      // Run receipts and logs
      if (pathname === "/api/runs" && method === "GET") {
        return json(res, 200, receipts.list({ botId: url.searchParams.get("botId") || undefined, threadId: url.searchParams.get("threadId") || undefined, status: url.searchParams.get("status") || undefined, triggerType: url.searchParams.get("triggerType") || undefined, from: numParam("from"), to: numParam("to"), q: url.searchParams.get("q") || undefined, limit: numParam("limit"), offset: numParam("offset") }));
      }
      if (pathname === "/api/runs/prune" && method === "POST") return json(res, 200, { removed: receipts.prune() });
      const runAction = /^\/api\/runs\/([^/]+)\/(log|export)$/.exec(pathname);
      if (runAction && method === "GET") {
        if (runAction[2] === "log") return json(res, 200, receipts.logText(runAction[1], { tailBytes: numParam("tailBytes") }));
        return json(res, 200, { export: receipts.exportReceipt(runAction[1]) });
      }
      const runOne = /^\/api\/runs\/([^/]+)$/.exec(pathname);
      if (runOne && method === "GET") {
        const receipt = receipts.get(runOne[1]);
        return json(res, 200, { receipt, run: receipt, log: receipts.logText(runOne[1]).log });
      }
      // Routine overrides (model, environment, lane)
      const routineOverrides = /^\/api\/routines\/([^/]+)\/overrides$/.exec(pathname);
      if (routineOverrides) {
        if (method === "GET") {
          const r = routines.get(routineOverrides[1]);
          return json(res, 200, { overrides: { modelSelection: r.modelSelection, environmentId: r.environmentId, lane: r.lane }, routine: r });
        }
        if (method === "POST" || method === "PATCH" || method === "PUT") {
          const body = await readJsonBody(req);
          const routine = routines.update(routineOverrides[1], { modelSelection: body.modelSelection, environmentId: body.environmentId, lane: body.lane });
          return json(res, 200, { overrides: { modelSelection: routine.modelSelection, environmentId: routine.environmentId, lane: routine.lane }, routine });
        }
      }
      // Proactive rules
      if (pathname === "/api/proactive-rules" && method === "GET") return json(res, 200, { rules: proactive.listRules(url.searchParams.get("botId") || undefined) });
      if (pathname === "/api/proactive-rules" && method === "POST") return json(res, 201, { rule: proactive.createRule(await readJsonBody(req)) });
      const proactiveOne = /^\/api\/proactive-rules\/([^/]+)$/.exec(pathname);
      if (proactiveOne) {
        if (method === "GET") return json(res, 200, { rule: proactive.getRule(proactiveOne[1]) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { rule: proactive.updateRule(proactiveOne[1], await readJsonBody(req)) });
        if (method === "DELETE") {
          proactive.removeRule(proactiveOne[1]);
          return json(res, 200, { ok: true });
        }
      }
      // Follow-ups
      if (pathname === "/api/follow-ups" && method === "GET") {
        return json(res, 200, { followUps: proactive.listFollowUps({ botId: url.searchParams.get("botId") || undefined, status: url.searchParams.get("status") || undefined, threadId: url.searchParams.get("threadId") || undefined, limit: numParam("limit") }) });
      }
      if (pathname === "/api/follow-ups" && method === "POST") return json(res, 201, { followUp: proactive.createFollowUp({ ...(await readJsonBody(req)), createdBy: "owner" }) });
      const followUpAction = /^\/api\/follow-ups\/([^/]+)\/(cancel|complete)$/.exec(pathname);
      if (followUpAction && method === "POST") {
        if (followUpAction[2] === "cancel") return json(res, 200, { followUp: proactive.cancelFollowUp(followUpAction[1]) });
        const body = await readJsonBody(req);
        return json(res, 200, { followUp: proactive.completeFollowUp(followUpAction[1], String(body.result ?? "")) });
      }
      const followUpOne = /^\/api\/follow-ups\/([^/]+)$/.exec(pathname);
      if (followUpOne) {
        if (method === "GET") return json(res, 200, { followUp: proactive.getFollowUp(followUpOne[1]) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { followUp: proactive.updateFollowUp(followUpOne[1], await readJsonBody(req)) });
      }
      // Improvement proposals
      if (pathname === "/api/proposals" && method === "GET") {
        return json(res, 200, { proposals: autonomy.listProposals({ botId: url.searchParams.get("botId") || undefined, status: url.searchParams.get("status") || undefined, kind: url.searchParams.get("kind") || undefined }) });
      }
      if (pathname === "/api/proposals" && method === "POST") return json(res, 201, { proposal: autonomy.createProposal(await readJsonBody(req)) });
      if (pathname === "/api/proposals/suggest" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 201, { proposal: autonomy.suggestProposal(String(body.botId ?? "")) });
      }
      const proposalAction = /^\/api\/proposals\/([^/]+)\/(approve|reject|submit|apply|rollback)$/.exec(pathname);
      if (proposalAction && method === "POST") {
        const body = await readJsonBody(req);
        const id = proposalAction[1];
        if (proposalAction[2] === "approve") return json(res, 200, { proposal: autonomy.approveProposal(id, "owner") });
        if (proposalAction[2] === "reject") return json(res, 200, { proposal: autonomy.rejectProposal(id, String(body.reason ?? ""), "owner") });
        if (proposalAction[2] === "submit") return json(res, 200, { proposal: autonomy.submitProposal(id) });
        if (proposalAction[2] === "apply") return json(res, 200, { proposal: autonomy.applyProposal(id, "owner") });
        return json(res, 200, { proposal: autonomy.rollbackProposal(id, "owner") });
      }
      const proposalOne = /^\/api\/proposals\/([^/]+)$/.exec(pathname);
      if (proposalOne && method === "GET") return json(res, 200, { proposal: autonomy.getProposal(proposalOne[1]) });
      // Hiring proposals
      if (pathname === "/api/hiring-proposals" && method === "GET") return json(res, 200, { proposals: autonomy.listHiring({ status: url.searchParams.get("status") || undefined }) });
      if (pathname === "/api/hiring-proposals" && method === "POST") return json(res, 201, { proposal: autonomy.createHiring(await readJsonBody(req)) });
      const hiringAction = /^\/api\/hiring-proposals\/([^/]+)\/(approve|reject)$/.exec(pathname);
      if (hiringAction && method === "POST") {
        const id = hiringAction[1];
        if (hiringAction[2] === "approve") return json(res, 200, { proposal: await autonomy.approveHiring(id, "owner") });
        const body = await readJsonBody(req);
        return json(res, 200, { proposal: autonomy.rejectHiring(id, String(body.reason ?? ""), "owner") });
      }
      const hiringOne = /^\/api\/hiring-proposals\/([^/]+)$/.exec(pathname);
      if (hiringOne && method === "GET") return json(res, 200, { proposal: autonomy.getHiring(hiringOne[1]) });
      // Agent lifecycle
      const botLifecycle = /^\/api\/bots\/([^/]+)\/lifecycle$/.exec(pathname);
      if (botLifecycle) {
        if (method === "GET") return json(res, 200, autonomy.lifecycle(botLifecycle[1]));
        if (method === "POST") {
          const body = await readJsonBody(req);
          const to = String(body.to ?? body.state ?? "");
          return json(res, 200, { lifecycle: autonomy.transition(botLifecycle[1], to, { actor: "owner", reason: String(body.reason ?? ""), confirm: body.confirm }) });
        }
      }
      const botTransfer = /^\/api\/bots\/([^/]+)\/transfer$/.exec(pathname);
      if (botTransfer && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, autonomy.transfer(botTransfer[1], { ...body, actor: "owner" }));
      }
      const botOffboard = /^\/api\/bots\/([^/]+)\/offboard$/.exec(pathname);
      if (botOffboard) {
        if (method === "GET") return json(res, 200, { preview: autonomy.offboardPreview(botOffboard[1]), tasks: autonomy.offboardingTasks(botOffboard[1]), lifecycle: autonomy.lifecycle(botOffboard[1]) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 200, await autonomy.offboard(botOffboard[1], { actor: "owner", reason: String(body.reason ?? "") }));
        }
      }
      // Evaluation lab
      if (pathname === "/api/evals/suites" && method === "GET") return json(res, 200, { suites: evals.listSuites() });
      if (pathname === "/api/evals/suites" && method === "POST") return json(res, 201, { suite: evals.createSuite(await readJsonBody(req)) });
      const evalSuiteCases = /^\/api\/evals\/suites\/([^/]+)\/cases$/.exec(pathname);
      if (evalSuiteCases && method === "POST") return json(res, 201, { case: evals.addCase(evalSuiteCases[1], await readJsonBody(req)) });
      const evalSuiteOne = /^\/api\/evals\/suites\/([^/]+)$/.exec(pathname);
      if (evalSuiteOne) {
        if (method === "GET") return json(res, 200, { suite: evals.getSuite(evalSuiteOne[1]) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { suite: evals.updateSuite(evalSuiteOne[1], await readJsonBody(req)) });
        if (method === "DELETE") {
          evals.deleteSuite(evalSuiteOne[1]);
          return json(res, 200, { ok: true });
        }
      }
      const evalCaseOne = /^\/api\/evals\/cases\/([^/]+)$/.exec(pathname);
      if (evalCaseOne) {
        if (method === "PATCH" || method === "PUT") return json(res, 200, { case: evals.updateCase(evalCaseOne[1], await readJsonBody(req)) });
        if (method === "DELETE") {
          evals.deleteCase(evalCaseOne[1]);
          return json(res, 200, { ok: true });
        }
      }
      if (pathname === "/api/evals/compare" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, evals.compare(body.runIds));
      }
      if (pathname === "/api/evals/runs" && method === "GET") return json(res, 200, { runs: evals.listRuns({ suiteId: url.searchParams.get("suiteId") || undefined, botId: url.searchParams.get("botId") || undefined, limit: numParam("limit") }) });
      if (pathname === "/api/evals/runs" && method === "POST") return json(res, 201, { run: await evals.runSuite(await readJsonBody(req)) });
      const evalRunAction = /^\/api\/evals\/runs\/([^/]+)\/export$/.exec(pathname);
      if (evalRunAction && method === "GET") {
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
        return json(res, 200, { export: evals.exportRun(evalRunAction[1], format) });
      }
      const evalRunOne = /^\/api\/evals\/runs\/([^/]+)$/.exec(pathname);
      if (evalRunOne && method === "GET") return json(res, 200, { run: evals.getRun(evalRunOne[1]) });
      const evalResultRate = /^\/api\/evals\/results\/([^/]+)\/rating$/.exec(pathname);
      if (evalResultRate && method === "POST") return json(res, 200, evals.rateResult(evalResultRate[1], await readJsonBody(req)));
      const evalResultOne = /^\/api\/evals\/results\/([^/]+)$/.exec(pathname);
      if (evalResultOne && method === "GET") return json(res, 200, { result: evals.getResult(evalResultOne[1]) });
      // Observability and analytics
      const analyticsFilter = (): { from?: number; to?: number; botId?: string; departmentId?: string; projectId?: string; bucket?: "hour" | "day" } => ({
        from: numParam("from"),
        to: numParam("to"),
        botId: url.searchParams.get("botId") || undefined,
        departmentId: url.searchParams.get("departmentId") || undefined,
        projectId: url.searchParams.get("projectId") || undefined,
        bucket: url.searchParams.get("bucket") === "day" ? "day" : "hour",
      });
      if (pathname === "/api/analytics/overview" && method === "GET") return json(res, 200, analytics.overview(analyticsFilter()));
      if (pathname === "/api/analytics/timeseries" && method === "GET") return json(res, 200, analytics.timeseries(analyticsFilter()));
      if (pathname === "/api/analytics/export" && method === "GET") {
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
        return json(res, 200, { export: analytics.export(analyticsFilter(), format) });
      }
      // Audit log (owner only: all /api routes are behind owner auth)
      if (pathname === "/api/audit/integrity" && method === "GET") return json(res, 200, auditLog.integrity());
      if (pathname === "/api/audit/export" && method === "GET") {
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
        return json(res, 200, { export: auditLog.export(format, { from: numParam("from"), to: numParam("to"), actor: url.searchParams.get("actor") || undefined, action: url.searchParams.get("action") || undefined, targetType: url.searchParams.get("targetType") || undefined, targetId: url.searchParams.get("targetId") || undefined, q: url.searchParams.get("q") || undefined }) });
      }
      if (pathname === "/api/audit" && method === "GET") {
        return json(res, 200, auditLog.list({ q: url.searchParams.get("q") || undefined, actor: url.searchParams.get("actor") || undefined, action: url.searchParams.get("action") || undefined, targetType: url.searchParams.get("targetType") || undefined, targetId: url.searchParams.get("targetId") || undefined, from: numParam("from"), to: numParam("to"), limit: numParam("limit"), offset: numParam("offset") }));
      }

      // ── Batch 2 Part 5: channels, board, map, layout, costs, inbox, notifications, Bot API, screenshots, voice, dictation, remote access ──
      // Channels and effective context
      if (pathname === "/api/channels" && method === "GET") return json(res, 200, { channels: workspace.listChannels(url.searchParams.get("includeArchived") === "1") });
      if (pathname === "/api/channels" && method === "POST") return json(res, 201, { channel: workspace.createChannel(await readJsonBody(req)) });
      if (pathname === "/api/context" && method === "GET") {
        return json(res, 200, { context: workspace.resolveContext({ threadId: url.searchParams.get("threadId"), roomId: url.searchParams.get("roomId"), channelId: url.searchParams.get("channelId"), botId: url.searchParams.get("botId") }) });
      }
      const channelKnowledgeDel = /^\/api\/channels\/([^/]+)\/knowledge\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (channelKnowledgeDel && method === "DELETE") return json(res, 200, { channel: workspace.removeKnowledge(channelKnowledgeDel[1], channelKnowledgeDel[2], decodeURIComponent(channelKnowledgeDel[3])) });
      const channelOne = /^\/api\/channels\/([^/]+)$/.exec(pathname);
      if (channelOne) {
        if (method === "GET") return json(res, 200, { channel: workspace.getChannel(channelOne[1]) });
        if (method === "PATCH" || method === "PUT") return json(res, 200, { channel: workspace.updateChannel(channelOne[1], await readJsonBody(req)) });
        if (method === "DELETE") return json(res, 200, workspace.deleteChannel(channelOne[1]));
      }
      const channelAction = /^\/api\/channels\/([^/]+)\/(rooms|members|knowledge)(?:\/([^/]+))?$/.exec(pathname);
      if (channelAction) {
        const cid = channelAction[1];
        const area = channelAction[2];
        const sub = channelAction[3] ? decodeURIComponent(channelAction[3]) : "";
        if (area === "rooms") {
          if (method === "POST") {
            const body = await readJsonBody(req);
            return json(res, 200, { channel: workspace.addRoom(cid, String(body.roomId ?? "")) });
          }
          if (method === "DELETE" && sub) return json(res, 200, { channel: workspace.removeRoom(cid, sub) });
        } else if (area === "members") {
          if (method === "PUT") {
            const body = await readJsonBody(req);
            return json(res, 200, { channel: workspace.setMembers(cid, Array.isArray(body.botIds) ? body.botIds.map(String) : []) });
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            return json(res, 200, { channel: workspace.addMember(cid, String(body.botId ?? "")) });
          }
          if (method === "DELETE" && sub) return json(res, 200, { channel: workspace.removeMember(cid, sub) });
        } else if (area === "knowledge") {
          if (method === "POST") return json(res, 200, { channel: workspace.addKnowledge(cid, await readJsonBody(req)) });
        }
      }

      // Team Board and Team Map
      if (pathname === "/api/team-board" && method === "GET") {
        return json(res, 200, workspace.board({ departmentId: url.searchParams.get("departmentId") || undefined, roomId: url.searchParams.get("roomId") || undefined, projectId: url.searchParams.get("projectId") || undefined, assigneeBotId: url.searchParams.get("assigneeBotId") || undefined, priority: numParam("priority"), channelId: url.searchParams.get("channelId") || undefined, q: url.searchParams.get("q") || undefined }));
      }
      const boardCard = /^\/api\/team-board\/([^/]+)$/.exec(pathname);
      if (boardCard && (method === "POST" || method === "PATCH")) {
        const body = await readJsonBody(req);
        const task = workspace.moveBoardCard(boardCard[1], { column: body.column !== undefined ? String(body.column) : undefined, status: body.status !== undefined ? String(body.status) : undefined, assigneeBotId: body.assigneeBotId !== undefined ? (body.assigneeBotId ? String(body.assigneeBotId) : null) : undefined });
        return json(res, 200, { task, board: workspace.board({}) });
      }
      if (pathname === "/api/team-map" && method === "GET") return json(res, 200, workspace.teamMap());
      if (pathname === "/api/team-map/reporting" && (method === "POST" || method === "PATCH")) {
        const body = await readJsonBody(req);
        return json(res, 200, workspace.setReportingLine(String(body.botId ?? ""), body.managerBotId ? String(body.managerBotId) : null));
      }

      // Layout and pinned threads
      if (pathname === "/api/layout" && method === "GET") return json(res, 200, { layout: workspace.getLayout("owner") });
      if (pathname === "/api/layout" && (method === "PUT" || method === "PATCH" || method === "POST")) return json(res, 200, { layout: workspace.saveLayout("owner", await readJsonBody(req)) });
      const pinThread = /^\/api\/threads\/([^/]+)\/pin$/.exec(pathname);
      if (pinThread && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { layout: workspace.setPinnedThread("owner", pinThread[1], body.pinned !== false) });
      }

      // Inbox and notifications
      if (pathname === "/api/inbox" && method === "GET") return json(res, 200, await workspace.listInbox((url.searchParams.get("filter") as "needs_you" | "for_info" | "done" | "all" | null) || "needs_you", numParam("limit") ?? 100));
      if (pathname === "/api/inbox/sync" && method === "POST") {
        const result = await workspace.syncInbox();
        const listed = await workspace.listInbox("needs_you", 1, { sync: false });
        return json(res, 200, { result, counts: listed.counts });
      }
      const inboxAction = /^\/api\/inbox\/([^/]+)\/(read|unread|done|restore|dismiss)$/.exec(pathname);
      if (inboxAction && method === "POST") return json(res, 200, { item: workspace.inboxAction(inboxAction[1], inboxAction[2] as "read" | "unread" | "done" | "restore" | "dismiss") });
      if (pathname === "/api/notifications/preferences" && method === "GET") return json(res, 200, { preferences: workspace.getNotificationPreferences() });
      if (pathname === "/api/notifications/preferences" && (method === "PUT" || method === "PATCH" || method === "POST")) return json(res, 200, { preferences: workspace.updateNotificationPreferences(await readJsonBody(req)) });
      if (pathname === "/api/notifications/subscriptions" && method === "GET") return json(res, 200, { subscriptions: push.listSubscriptions(), vapidPublicKey: push.vapidPublicKey() });
      if ((pathname === "/api/notifications/subscribe" || pathname === "/api/push/subscribe") && method === "POST") {
        const body = await readJsonBody(req);
        const out = push.subscribe({ ...body, userAgent: body.userAgent ?? req.headers["user-agent"] });
        return json(res, 201, out);
      }
      if ((pathname === "/api/notifications/subscribe" || pathname === "/api/push/subscribe") && method === "DELETE") {
        const body = await readJsonBody(req);
        return json(res, 200, push.revoke(String(body.id ?? url.searchParams.get("id") ?? "")));
      }
      const pushSubDel = /^\/api\/notifications\/subscribe\/([^/]+)$/.exec(pathname);
      if (pushSubDel && method === "DELETE") return json(res, 200, push.revoke(pushSubDel[1]));
      if (pathname === "/api/notifications/test" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, await push.send({ type: "test", title: "OpenCrew test notification", deepLink: { view: "inbox" } }, body.id ? String(body.id) : undefined));
      }

      // Bot API keys and docs (owner session)
      const botKeys = /^\/api\/bots\/([^/]+)\/api-keys$/.exec(pathname);
      if (botKeys) {
        if (method === "GET") return json(res, 200, { keys: botApi.listKeys(botKeys[1]), endpoint: botApi.endpointInfo(botKeys[1]) });
        if (method === "POST") {
          const out = botApi.createKey(botKeys[1], await readJsonBody(req));
          return json(res, 201, { ...out, endpoint: botApi.endpointInfo(botKeys[1]) });
        }
      }
      const botKeyRevoke = /^\/api\/bots\/([^/]+)\/api-keys\/([^/]+)\/revoke$/.exec(pathname);
      if (botKeyRevoke && method === "POST") return json(res, 200, botApi.revokeKey(botKeyRevoke[1], botKeyRevoke[2]));
      const botApiInfo = /^\/api\/bots\/([^/]+)\/api-info$/.exec(pathname);
      if (botApiInfo && method === "GET") return json(res, 200, botApi.endpointInfo(botApiInfo[1]));
      if (pathname === "/api/bot-api/openapi.json" && method === "GET") return json(res, 200, botApi.openapi());

      // Screenshots in chat
      const threadShots = /^\/api\/threads\/([^/]+)\/(screenshot|screenshots)$/.exec(pathname);
      if (threadShots) {
        if (method === "GET") return json(res, 200, { screenshots: workspace.screenshotsForThread(threadShots[1]) });
        if (method === "POST") {
          const body = await readJsonBody(req);
          return json(res, 201, await workspace.captureForThread(threadShots[1], { botId: body.botId, environmentId: body.environmentId, label: body.label, redact: body.redact === true }));
        }
      }

      // Cost visibility
      const costFilters = () => ({
        from: numParam("from"),
        to: numParam("to"),
        botId: url.searchParams.get("botId") || undefined,
        roomId: url.searchParams.get("roomId") || undefined,
        projectId: url.searchParams.get("projectId") || undefined,
        taskId: url.searchParams.get("taskId") || undefined,
        channelId: url.searchParams.get("channelId") || undefined,
        threadId: url.searchParams.get("threadId") || undefined,
      });
      if (pathname === "/api/costs/summary" && method === "GET") return json(res, 200, workspace.costs(costFilters()));
      if (pathname === "/api/costs/events" && method === "GET") return json(res, 200, workspace.costEvents({ ...costFilters(), limit: numParam("limit"), offset: numParam("offset") }));
      if (pathname === "/api/costs/export" && method === "GET") {
        const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
        const out = workspace.exportCosts(format, costFilters());
        if (url.searchParams.get("raw") === "1") {
          res.writeHead(200, { "Content-Type": out.mime, "Content-Disposition": `attachment; filename="${out.filename}"`, "Cache-Control": "no-store", ...SECURITY_HEADERS });
          res.end(out.content);
          return;
        }
        return json(res, 200, { export: out });
      }
      const threadCost = /^\/api\/threads\/([^/]+)\/cost$/.exec(pathname);
      if (threadCost && method === "GET") {
        store.getThread(threadCost[1]);
        return json(res, 200, workspace.costs({ threadId: threadCost[1] }));
      }

      // Voice output, dictation and speech setup
      if (pathname === "/api/tts/providers" && method === "GET") return json(res, 200, voice.setupStatus());
      if (pathname === "/api/voice/setup" && method === "GET") return json(res, 200, voice.setupStatus());
      if (pathname === "/api/tts/setup" && (method === "PUT" || method === "POST" || method === "PATCH")) {
        const body = await readJsonBody(req);
        return json(res, 200, voice.saveSetup(body.provider === "elevenlabs" ? "elevenlabs" : "openai", body));
      }
      if ((pathname === "/api/stt/setup" || pathname === "/api/dictation/setup") && (method === "PUT" || method === "POST" || method === "PATCH")) return json(res, 200, voice.saveSttSetup(await readJsonBody(req)));
      const botVoice = /^\/api\/bots\/([^/]+)\/voice$/.exec(pathname);
      if (botVoice) {
        if (method === "GET") return json(res, 200, { profile: voice.getProfile(botVoice[1]) });
        if (method === "PUT" || method === "PATCH") return json(res, 200, { profile: voice.saveProfile(botVoice[1], await readJsonBody(req)) });
      }
      const voiceTest = /^\/api\/bots\/([^/]+)\/voice\/test$/.exec(pathname);
      if (voiceTest && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { preview: await voice.preview({ botId: voiceTest[1], text: "Hello. This is a voice test from OpenCrew.", provider: body.provider, voiceId: body.voiceId }) });
      }
      if (pathname === "/api/tts/preview" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, { preview: await voice.preview({ botId: String(body.botId ?? ""), text: typeof body.text === "string" ? body.text : undefined, messageId: body.messageId ? String(body.messageId) : undefined, provider: body.provider ? String(body.provider) : undefined, voiceId: body.voiceId ? String(body.voiceId) : undefined }) });
      }
      const ttsAudio = /^\/api\/tts\/audio\/([^/]+)$/.exec(pathname);
      if (ttsAudio && method === "GET") {
        const clip = voice.audio(ttsAudio[1], url.searchParams.get("botId") ?? "");
        res.writeHead(200, { "Content-Type": clip.mime, "Content-Length": clip.data.length, "Cache-Control": "private, no-store", "Content-Disposition": `inline; filename="speech-${clip.fileName}"`, ...SECURITY_HEADERS });
        res.end(clip.data);
        return;
      }
      if (pathname === "/api/dictation/status" && method === "GET") return json(res, 200, voice.sttStatus());
      if (pathname === "/api/dictation/jobs" && method === "GET") return json(res, 200, { jobs: voice.listJobs(numParam("limit") ?? 20) });
      if (pathname === "/api/dictation" && method === "POST") {
        const ct = String(req.headers["content-type"] ?? "");
        const raw = await readRawBody(req, 35 * 1024 * 1024);
        let audio: Buffer;
        let mime = String(req.headers["x-audio-mime"] ?? "");
        let language = String(req.headers["x-audio-language"] ?? "");
        let durationMs = Number(req.headers["x-audio-duration-ms"] ?? 0) || 0;
        if (ct.includes("application/json")) {
          let body: any;
          try {
            body = JSON.parse(raw.toString("utf8") || "{}");
          } catch {
            throw new AppError(400, "The request body was not valid JSON.");
          }
          audio = Buffer.from(String(body.audioBase64 ?? body.audio ?? ""), "base64");
          mime = String(body.mime ?? body.type ?? mime);
          language = String(body.language ?? language);
          durationMs = Number(body.durationMs ?? 0) || 0;
        } else {
          audio = raw;
        }
        return json(res, 200, await voice.dictate({ audio, mime, language, durationMs }));
      }

      // Remote access settings and diagnostics
      if (pathname === "/api/settings/remote-access" && method === "GET") return json(res, 200, { config: remote.config() });
      if (pathname === "/api/settings/remote-access" && (method === "PUT" || method === "PATCH" || method === "POST")) return json(res, 200, { config: remote.update(await readJsonBody(req)) });
      if (pathname === "/api/diagnostics/remote-access" && method === "GET") return json(res, 200, remote.diagnostics());

      // Pause controls (bot, department, all)
      if ((pathname === "/api/pause" || pathname === "/api/pause-states") && method === "GET") return json(res, 200, pause.states());
      if (pathname === "/api/pause" && method === "POST") return json(res, 200, applyPause(await readJsonBody(req)));
      if (pathname === "/api/pause/all" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, applyPause({ scope: "all", paused: body.paused !== false, reason: body.reason, stopRunning: body.stopRunning }));
      }
      if (pathname === "/api/pause/resume" && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, applyPause({ scope: body.scope ?? "all", id: body.id ?? "", paused: false, reason: "" }));
      }
      const pauseTarget = /^\/api\/pause\/(bot|department)\/([^/]+)$/.exec(pathname);
      if (pauseTarget && method === "POST") {
        const body = await readJsonBody(req);
        return json(res, 200, applyPause({ scope: pauseTarget[1], id: pauseTarget[2], paused: body.paused !== false, reason: body.reason, stopRunning: body.stopRunning }));
      }

      // ── Shares ───────────────────────────────────────────────
      if (pathname === "/api/shares" && method === "POST") {
        const body = await readJsonBody(req);
        const snapshot = store.createShare(String(body.threadId ?? ""), Number(body.expiresInHours) || 24);
        return json(res, 201, { share: snapshot });
      }
      if (shareGet && method === "DELETE") {
        store.revokeShare(shareGet[1]);
        return json(res, 200, { ok: true });
      }

      throw new AppError(404, "Not found.");
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      let status = 500;
      let message = "Something went wrong on the server. Try again.";
      if (err instanceof AppError) {
        status = err.status;
        message = err.message;
      } else if (err instanceof ProviderError) {
        status = 502;
        message = err.message;
      } else if (err instanceof ModelNotConfiguredError) {
        status = 400;
        message = err.message;
      } else if (err instanceof VaultError) {
        status = 500;
        message = err.message;
      } else if (err instanceof EnvError || err instanceof BrowserError || err instanceof WebError) {
        status = err.status;
        message = err.message;
      } else {
        console.error(`[opencrew] ${requestId} ${method} ${pathname} failed:`, err);
      }
      const safe = redactSecrets(message);
      json(res, status, { error: { message: safe, requestId } });
    }
  };

  const server = createServer((req, res) => {
    void handler(req, res);
  });

  return {
    server,
    store,
    runtime,
    events,
    dataDir,
    activity,
    crew,
    tasks,
    scheduler,
    orchestrator,
    vault,
    providers,
    gateway: modelGateway,
    contextStore,
    broker,
    approvals,
    mcp,
    skills,
    artifacts,
    memory,
    files,
    projects,
    logger,
    policy,
    usage,
    credentials,
    presets,
    backups,
    diagnostics,
    inspector,
    browser,
    environments,
    teamPackages,
    vaultCenter,
    web,
    meetings,
    connectors,
    knowledgeVaults,
    appService,
    pause,
    routines,
    webhooks,
    auditLog,
    receipts,
    proactive,
    autonomy,
    evals,
    analytics,
    chief,
    remote,
    push,
    workspace,
    botApi,
    voice,
    listen(port = options.port ?? (Number(process.env.OPENCREW_PORT) || 8799), host = options.host ?? process.env.OPENCREW_HOST ?? "127.0.0.1") {
      return new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          const realPort = typeof addr === "object" && addr ? addr.port : port;
          resolveListen({ port: realPort, url: `http://${host}:${realPort}` });
        });
      });
    },
    close() {
      orchestrator.dispose();
      runtime.dispose();
      scheduler.stop();
      environments.stopSweeper();
      browser.dispose();
      knowledgeVaults.dispose();
      routines.dispose();
      clearInterval(proactiveTimer);
      clearInterval(inboxTimer);
      return new Promise((resolveClose) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // ignore
          }
          resolveClose();
        });
        server.closeAllConnections?.();
      });
    },
  };
}

function isHttpMethodMutation(_m: string): boolean {
  return false;
}

function isSecure(req: IncomingMessage): boolean {
  return Boolean((req.socket as { encrypted?: boolean }).encrypted) || String(req.headers["x-forwarded-proto"] ?? "") === "https";
}

function checkOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const o = new URL(origin);
    if (o.host !== req.headers.host) throw new AppError(403, "Request origin is not allowed.");
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(403, "Request origin is not allowed.");
  }
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, distDir: string): void {
  if (!existsSync(distDir)) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    res.end("OpenCrew UI is not built yet. Run `npm run build` in the opencrew folder, or use `npm run dev` for the dev server.");
    return;
  }
  const safePath = resolve(distDir, "." + pathname);
  if (safePath !== distDir && !safePath.startsWith(distDir + sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    res.end("Forbidden");
    return;
  }
  let filePath = safePath;
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    // SPA fallback for app routes such as /share/<token>.
    if (pathname.startsWith("/api/")) {
      json(res, 404, { error: { message: "Not found.", requestId: randomUUID() } });
      return;
    }
    filePath = join(distDir, "index.html");
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    res.end("Not found");
    return;
  }
  const ext = extname(filePath).toLowerCase();
  const isHtml = ext === ".html";
  const body = readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": ext === ".html" ? "no-cache" : pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    ...SECURITY_HEADERS,
    ...(isHtml ? { "Content-Security-Policy": HTML_CSP } : {}),
  });
  res.end(body);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = createOpenCrewServer();
  app
    .listen()
    .then(({ url }) => {
      console.log(`[opencrew] server listening on ${url}`);
      console.log(`[opencrew] data folder: ${app.dataDir}`);
      setInterval(() => app.events.prune(), 60_000).unref();
    })
    .catch((err) => {
      console.error("[opencrew] failed to start:", err);
      process.exit(1);
    });
}
