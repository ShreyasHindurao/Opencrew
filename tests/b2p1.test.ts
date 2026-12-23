import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenCrewServer, type OpenCrewServer } from "../server/index.ts";
import { runProcess, type EnvironmentInputAction, type EnvironmentProvider, type ProviderContext, type ProviderFileEntry, type ProviderMetrics } from "../server/environments.ts";
import { assertSafeBrowserUrl } from "../server/browser.ts";
import { TestClient, startTestApp } from "./helpers.ts";

const PNG_1X1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

interface FakeResource {
  state: string;
  files: Map<string, string>;
  snapshots: Map<string, Map<string, string>>;
  inputLog: Record<string, unknown>[];
  startCount: number;
}

class FakeProvider implements EnvironmentProvider {
  kind: string;
  label: string;
  hourly: number | null;
  failCreate = false;
  resources = new Map<string, FakeResource>();

  constructor(kind: string, opts: { hourly?: number | null } = {}) {
    this.kind = kind;
    this.label = `Fake ${kind} provider`;
    this.hourly = opts.hourly === undefined ? 0 : opts.hourly;
  }

  capabilities() {
    return { desktop: true, shell: true, screenshot: true, input: true, browser: true, persistentDisk: true, snapshot: true, metrics: true };
  }
  async probe() {
    return { available: true, reason: "Fake provider is ready." };
  }
  costEstimate() {
    return { hourlyUsd: this.hourly, source: this.hourly === null ? ("unknown" as const) : ("rate-card" as const) };
  }
  async create(ctx: ProviderContext) {
    if (this.failCreate) throw new Error("Simulated provider failure");
    this.resources.set(ctx.env.id, { state: "running", files: new Map(), snapshots: new Map(), inputLog: [], startCount: 0 });
    return { externalId: `fake-${ctx.env.id}`, endpoint: "127.0.0.1", previewUrl: null };
  }
  async start(ctx: ProviderContext) {
    const r = this.resources.get(ctx.env.id)!;
    r.state = "running";
    r.startCount += 1;
  }
  async stop(ctx: ProviderContext) {
    const r = this.resources.get(ctx.env.id);
    if (r) r.state = "stopped";
  }
  async destroy(ctx: ProviderContext) {
    this.resources.delete(ctx.env.id);
  }
  async status(ctx: ProviderContext) {
    return { state: this.resources.get(ctx.env.id)?.state ?? "missing" };
  }
  async snapshot(ctx: ProviderContext) {
    const r = this.resources.get(ctx.env.id)!;
    const id = `snap-${r.snapshots.size + 1}`;
    r.snapshots.set(id, new Map(r.files));
    return { snapshotId: id };
  }
  async restore(ctx: ProviderContext, snapshotId: string) {
    const r = this.resources.get(ctx.env.id)!;
    const snap = r.snapshots.get(snapshotId);
    if (!snap) throw new Error("Snapshot missing in fake provider");
    r.files = new Map(snap);
    r.state = "running";
    return {};
  }
  async screenshot() {
    return { dataUrl: PNG_1X1, width: 1, height: 1 };
  }
  async input(ctx: ProviderContext, action: EnvironmentInputAction) {
    this.resources.get(ctx.env.id)!.inputLog.push(action as unknown as Record<string, unknown>);
  }
  async exec(ctx: ProviderContext, command: string[]) {
    return { output: `fake:${command.join(" ")}` };
  }
  async fileList(ctx: ProviderContext): Promise<ProviderFileEntry[]> {
    const r = this.resources.get(ctx.env.id)!;
    return [...r.files.keys()].map((path) => ({ name: path.split("/").pop() ?? path, path, type: "file" as const, size: 1 }));
  }
  async fileRead(ctx: ProviderContext, path: string) {
    const value = this.resources.get(ctx.env.id)!.files.get(path);
    if (value === undefined) throw new Error("File not found");
    return value;
  }
  async fileWrite(ctx: ProviderContext, path: string, content: string) {
    this.resources.get(ctx.env.id)!.files.set(path, content);
  }
  async fileDelete(ctx: ProviderContext, path: string) {
    this.resources.get(ctx.env.id)!.files.delete(path);
  }
  async metrics(): Promise<ProviderMetrics> {
    return { cpuPercent: 2, memoryMb: 256, diskMb: 1024 };
  }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function boot() {
  const ctx = await startTestApp();
  cleanups.push(() => ctx.cleanup());
  const client = new TestClient(ctx.url);
  await client.setup();
  return { ...ctx, client };
}

async function createBot(client: TestClient, name = "Field Agent") {
  return client.createBot(name, { role: "Researcher", soul: "Helpful." });
}

function fakeContainer(app: OpenCrewServer, opts: { hourly?: number | null } = {}) {
  const fake = new FakeProvider("container", opts);
  app.environments.registerProvider(fake);
  return fake;
}

describe("Batch 2 Part 1 — environment API and security", () => {
  it("guards environment routes with auth and CSRF, and blocks local use until opt-in", async () => {
    const { app, client } = await boot();
    const anon = new TestClient(client.baseUrl);
    expect((await anon.request("GET", "/api/environments")).status).toBe(401);
    expect((await anon.request("GET", "/api/environments/settings")).status).toBe(401);
    expect((await anon.request("GET", "/api/browser-profiles")).status).toBe(401);

    expect((await client.request("POST", "/api/environments", { name: "No csrf", kind: "local" }, { csrf: false })).status).toBe(403);

    const settings = await client.request("GET", "/api/environments/settings");
    expect(settings.status).toBe(200);
    expect(settings.data.settings.localEnabled).toBe(false);
    const kinds = settings.data.providers.map((p: any) => p.kind);
    expect(kinds).toEqual(expect.arrayContaining(["local", "container", "cloud", "vps"]));

    const blocked = await client.request("POST", "/api/environments", { name: "Host desktop", kind: "local" });
    expect(blocked.status).toBe(409);
    expect(blocked.data.error.message).toMatch(/off|opt-in/i);

    const enabled = await client.request("PUT", "/api/environments/settings", { localEnabled: true });
    expect(enabled.data.settings.localEnabled).toBe(true);
    const probes = await client.request("GET", "/api/environments/providers");
    const local = probes.data.providers.find((p: any) => p.kind === "local");
    expect(local.requiresOptIn).toBe(true);
    expect(typeof local.reason).toBe("string");
  });

  it("runs the full container lifecycle, snapshot, restore and reset through the provider contract", async () => {
    const { app, client } = await boot();
    const fake = fakeContainer(app);
    const bot = await createBot(client);

    const created = await client.request("POST", "/api/environments", {
      name: "Design desktop",
      kind: "container",
      botId: bot.id,
      spec: { memoryMb: 2048, cpus: 1 },
      idleStopMinutes: 0,
    });
    expect(created.status).toBe(201);
    const env = created.data.environment;
    expect(env.status).toBe("running");
    expect(env.botId).toBe(bot.id);
    expect(env.costEstimateUsdPerHour).toBe(0);
    expect(existsSync(env.workspaceDir)).toBe(true);

    const detail = await client.request("GET", `/api/environments/${env.id}`);
    expect(detail.data.detail.environment.id).toBe(env.id);
    expect(detail.data.detail.events.some((e: any) => e.type === "created")).toBe(true);

    const shot = await client.request("GET", `/api/environments/${env.id}/screenshot`);
    expect(shot.status).toBe(200);
    expect(shot.data.screenshot.dataUrl).toBe(PNG_1X1);

    // Workspace reset deletes files in the environment folder.
    writeFileSync(join(env.workspaceDir, "scratch.txt"), "temporary");
    const reset = await client.request("POST", `/api/environments/${env.id}/reset`, { scope: "workspace" });
    expect(reset.status).toBe(200);
    expect(existsSync(join(env.workspaceDir, "scratch.txt"))).toBe(false);

    // Snapshot and restore.
    await fake.fileWrite({ env: { ...env, spec: {}, externalId: env.externalId, endpoint: null, previewUrl: null, persistentVolumeId: null }, dataDir: "", secrets: {} }, "report.txt", "version one");
    const snap = await client.request("POST", `/api/environments/${env.id}/snapshot`, { label: "Before edits" });
    expect(snap.status).toBe(201);
    await fake.fileWrite({ env: { ...env, spec: {}, externalId: env.externalId, endpoint: null, previewUrl: null, persistentVolumeId: null }, dataDir: "", secrets: {} }, "report.txt", "version two");
    const restored = await client.request("POST", `/api/environments/${env.id}/restore`, { snapshotId: snap.data.snapshot.id });
    expect(restored.status).toBe(200);
    expect(await fake.fileRead({ env: { ...env, spec: {}, externalId: env.externalId, endpoint: null, previewUrl: null, persistentVolumeId: null }, dataDir: "", secrets: {} }, "report.txt")).toBe("version one");

    // Stop, start, restart, metrics.
    expect((await client.request("POST", `/api/environments/${env.id}/stop`, {})).data.environment.status).toBe("stopped");
    expect((await client.request("POST", `/api/environments/${env.id}/start`, {})).data.environment.status).toBe("running");
    expect((await client.request("POST", `/api/environments/${env.id}/restart`, {})).data.environment.status).toBe("running");
    expect(fake.resources.get(env.id)!.startCount).toBeGreaterThanOrEqual(2);
    const metrics = await client.request("GET", `/api/environments/${env.id}/metrics`);
    expect(metrics.data.metrics.memoryMb).toBe(256);

    // Full reset keeps the recorded operation trail and restarts a running environment.
    const full = await client.request("POST", `/api/environments/${env.id}/reset`, { scope: "full" });
    expect(full.data.environment.status).toBe("running");
    expect(full.data.environment.spec.resetAt).toBeTypeOf("number");

    // Audit trail has lifecycle events.
    const audits = app.environments.db.prepare(`SELECT type FROM audit_events WHERE type LIKE 'env.%'`).all() as { type: string }[];
    const types = audits.map((a) => a.type);
    expect(types).toEqual(expect.arrayContaining(["env.created", "env.stopped", "env.snapshot", "env.restored", "env.reset", "env.started"]));

    const del = await client.request("DELETE", `/api/environments/${env.id}`);
    expect(del.status).toBe(200);
    expect(fake.resources.has(env.id)).toBe(false);
    expect((await client.request("GET", `/api/environments/${env.id}`)).status).toBe(404);
  });

  it("keeps environments after a server restart", async () => {
    const { app, client, dataDir } = await boot();
    fakeContainer(app);
    const created = await client.request("POST", "/api/environments", { name: "Persistent desktop", kind: "container", idleStopMinutes: 0 });
    expect(created.status).toBe(201);
    const id = created.data.environment.id;
    await app.close();

    const app2 = createOpenCrewServer({ dataDir, port: 0 });
    cleanups.push(() => app2.close());
    const { url } = await app2.listen(0, "127.0.0.1");
    const client2 = new TestClient(url);
    await client2.login();
    const list = await client2.request("GET", "/api/environments");
    expect(list.status).toBe(200);
    const row = list.data.environments.find((e: any) => e.id === id);
    expect(row).toBeTruthy();
    expect(row.name).toBe("Persistent desktop");
    // The workspace folder survived the restart.
    expect(existsSync(row.workspaceDir)).toBe(true);
  });

  it("uses one-time, environment-bound viewer tokens and enforces takeover control lock", async () => {
    const { app, client } = await boot();
    fakeContainer(app);
    const created = await client.request("POST", "/api/environments", { name: "Preview desktop", kind: "container", idleStopMinutes: 0 });
    const env = created.data.environment;
    const other = (await client.request("POST", "/api/environments", { name: "Other desktop", kind: "container", idleStopMinutes: 0 })).data.environment;

    const issued = await client.request("POST", `/api/environments/${env.id}/viewer-token`, {});
    expect(issued.status).toBe(201);
    const token = issued.data.token;
    // The raw token is never stored.
    const tokenRows = app.environments.db.prepare(`SELECT token_hash FROM viewer_tokens WHERE environment_id = ?`).all(env.id) as { token_hash: string }[];
    expect(tokenRows.length).toBe(1);
    expect(tokenRows[0].token_hash).not.toBe(token);

    // Wrong environment: rejected.
    expect((await client.request("POST", `/api/environments/${other.id}/preview-claim`, { token })).status).toBe(401);
    // Correct environment: one-time use succeeds then the same token fails.
    const claimed = await client.request("POST", `/api/environments/${env.id}/preview-claim`, { token });
    expect(claimed.status).toBe(200);
    expect(claimed.data.preview.environment.id).toBe(env.id);
    expect((await client.request("POST", `/api/environments/${env.id}/preview-claim`, { token })).status).toBe(401);

    // Expired token is rejected.
    const issued2 = await client.request("POST", `/api/environments/${env.id}/viewer-token`, {});
    app.environments.db.prepare(`UPDATE viewer_tokens SET expires_at = ? WHERE used_at IS NULL`).run(Date.now() - 1000);
    expect((await client.request("POST", `/api/environments/${env.id}/preview-claim`, { token: issued2.data.token })).status).toBe(401);

    // Agent input works while no person has control.
    const fake = app.environments.getProvider("container") as FakeProvider;
    await expect(app.environments.input(env.id, { type: "click", x: 1, y: 1 }, { asAgent: true })).resolves.toEqual({ ok: true });

    // A person cannot send input from the view-only preview.
    const viewOnly = await client.request("POST", `/api/environments/${env.id}/input`, { action: { type: "click", x: 3, y: 4 } });
    expect(viewOnly.status).toBe(409);
    expect(viewOnly.data.error.message).toMatch(/take control/i);

    // Takeover locks control and pauses agent input.
    const takeover = await client.request("POST", `/api/environments/${env.id}/takeover`, { ttlSec: 60 });
    expect(takeover.status).toBe(200);
    expect(takeover.data.lock.owner).toBe("owner");
    await expect(app.environments.input(env.id, { type: "type", text: "hi" }, { asAgent: true })).rejects.toThrow(/paused/i);
    // Agent tools also see the pause through the tool entry point.
    app.environments.bindBot(env.id, (await createBot(client, "Paused Bot")).id);
    await expect(app.environments.runTool((app.environments.get(env.id).botId as string), "computer_action", { type: "click", x: 1, y: 1 })).rejects.toThrow(/paused/i);
    expect((await client.request("POST", `/api/environments/${env.id}/takeover`, {})).status).toBe(409);

    const humanInput = await client.request("POST", `/api/environments/${env.id}/input`, { action: { type: "click", x: 10, y: 20 } });
    expect(humanInput.status).toBe(200);
    expect(fake.resources.get(env.id)!.inputLog.at(-1)).toEqual({ type: "click", x: 10, y: 20 });

    // Screenshot during takeover refreshes the last activity time.
    const before = app.environments.get(env.id).lastActivityAt;
    await new Promise((r) => setTimeout(r, 5));
    await client.request("GET", `/api/environments/${env.id}/screenshot`);
    expect(app.environments.get(env.id).lastActivityAt).toBeGreaterThanOrEqual(before ?? 0);

    const release = await client.request("POST", `/api/environments/${env.id}/release`, {});
    expect(release.status).toBe(200);
    await expect(app.environments.input(env.id, { type: "key", key: "Enter" }, { asAgent: true })).resolves.toEqual({ ok: true });

    const auditTypes = (app.environments.db.prepare(`SELECT type FROM audit_events`).all() as { type: string }[]).map((r) => r.type);
    expect(auditTypes).toEqual(expect.arrayContaining(["env.takeover_started", "env.takeover_released"]));
  });

  it("enforces quotas, the monthly budget hard cap and provider-not-ready errors", async () => {
    const { app, client } = await boot();
    fakeContainer(app);
    const paid = new FakeProvider("cloud", { hourly: 0.01 });
    app.environments.registerProvider(paid);

    await client.request("PUT", "/api/environments/quotas", { scope: "workspace", scopeId: "", maxEnvironments: 1, monthlyBudgetUsd: 1, idleStopMinutes: 30 });
    const first = await client.request("POST", "/api/environments", { name: "Paid box", kind: "cloud", spec: { serverType: "cx22" }, idleStopMinutes: 0 });
    expect(first.status).toBe(201);
    expect(first.data.environment.costEstimateUsdPerHour).toBe(0.01);

    const overCount = await client.request("POST", "/api/environments", { name: "Second box", kind: "cloud", spec: { serverType: "cx22" }, idleStopMinutes: 0 });
    expect(overCount.status).toBe(409);
    expect(overCount.data.error.message).toMatch(/quota/i);

    // Raise the count limit but lower the budget below the 24-hour estimate.
    await client.request("PUT", "/api/environments/quotas", { scope: "workspace", scopeId: "", maxEnvironments: 5, monthlyBudgetUsd: 0.2, idleStopMinutes: 30 });
    const overBudget = await client.request("POST", "/api/environments", { name: "Budget box", kind: "cloud", spec: { serverType: "cx22" }, idleStopMinutes: 0 });
    expect(overBudget.status).toBe(402);
    expect(overBudget.data.error.message).toMatch(/budget/i);

    // Unknown rate card still counts as a paid kind and can be blocked by a spent budget.
    const unknown = new FakeProvider("vps", { hourly: null });
    app.environments.registerProvider(unknown);
    const now = Date.now();
    app.environments.db
      .prepare(`INSERT INTO vps_hosts (id, name, host, port, ssh_user, key_secret_id, host_key_fingerprint, known_hosts_path, last_check, created_at, updated_at) VALUES ('vps-test', 'Box', '192.0.2.10', 22, 'root', 'env:vps:vps-test:key', 'SHA256:test', '', '', ?, ?)`)
      .run(now, now);
    app.environments.db.prepare(`INSERT INTO environment_costs (id, environment_id, provider, period_start, period_end, estimated_usd, currency, source, created_at) VALUES (?, ?, 'vps', ?, ?, 5, 'USD', 'unknown', ?)`).run("cost-seed", first.data.environment.id, now - 1000, now, now);
    const costs = await client.request("GET", "/api/environments/costs");
    expect(costs.data.costs.budget.blocked).toBe(true);
    expect(costs.data.costs.monthUsd).toBeGreaterThanOrEqual(5);
    const blockedVps = await client.request("POST", "/api/environments", { name: "VPS box", kind: "vps", spec: { vpsHostId: "vps-test" }, idleStopMinutes: 0 });
    expect(blockedVps.status).toBe(402);

    // A provider that is not ready reports the reason instead of a fake success.
    const unavailable = new FakeProvider("local");
    unavailable.probe = async () => ({ available: false, reason: "No display session on this server." });
    app.environments.registerProvider(unavailable);
    const notReady = await client.request("POST", "/api/environments", { name: "Desktop", kind: "local" });
    expect(notReady.status).toBe(409);
    expect(notReady.data.error.message).toContain("No display session");
  });

  it("sweeps idle, expired, orphaned and billed environments", async () => {
    const { app, client } = await boot();
    fakeContainer(app);
    const paid = new FakeProvider("cloud", { hourly: 0.02 });
    app.environments.registerProvider(paid);
    const bot = await createBot(client);

    const idleEnv = (await client.request("POST", "/api/environments", { name: "Idle box", kind: "container", idleStopMinutes: 10 })).data.environment;
    const ttlEnv = (await client.request("POST", "/api/environments", { name: "TTL box", kind: "container", ttlHours: 1 })).data.environment;
    const orphanEnv = (await client.request("POST", "/api/environments", { name: "Orphan box", kind: "container", botId: bot.id, idleStopMinutes: 0 })).data.environment;
    const paidEnv = (await client.request("POST", "/api/environments", { name: "Paid box", kind: "cloud", spec: { serverType: "cx22" }, idleStopMinutes: 0 })).data.environment;

    // Move the idle environment's last activity into the past.
    app.environments.db.prepare(`UPDATE environments SET last_activity_at = ? WHERE id = ?`).run(Date.now() - 11 * 60_000, idleEnv.id);
    app.environments.db.prepare(`UPDATE environments SET expires_at = ? WHERE id = ?`).run(Date.now() - 1000, ttlEnv.id);
    // Remove the bot row to simulate a deleted bot that left its environment behind.
    app.environments.db.prepare(`DELETE FROM bots WHERE id = ?`).run(bot.id);
    // Give the paid environment two hours of running time since creation.
    app.environments.db.prepare(`UPDATE environments SET created_at = ?, last_activity_at = ? WHERE id = ?`).run(Date.now() - 2 * 3_600_000, Date.now(), paidEnv.id);
    // Leave a stale running operation behind.
    app.environments.db.prepare(`INSERT INTO environment_operations (id, environment_id, action, status, detail, started_at, finished_at) VALUES ('stale-op', ?, 'start', 'running', '', ?, NULL)`).run(idleEnv.id, Date.now() - 60 * 60_000);

    const sweep = await client.request("POST", "/api/environments/sweep", {});
    expect(sweep.status).toBe(200);
    expect(sweep.data.result.idleStopped).toBeGreaterThanOrEqual(1);
    expect(sweep.data.result.ttlDestroyed).toBeGreaterThanOrEqual(1);
    expect(sweep.data.result.orphansCleaned).toBeGreaterThanOrEqual(1);
    expect(sweep.data.result.staleOperations).toBeGreaterThanOrEqual(1);

    expect(app.environments.get(idleEnv.id).status).toBe("stopped");
    expect(() => app.environments.get(ttlEnv.id)).toThrow();
    expect(() => app.environments.get(orphanEnv.id)).toThrow();
    // The paid environment was billed and keeps running.
    expect(app.environments.get(paidEnv.id).status).toBe("running");
    const costs = await client.request("GET", "/api/environments/costs");
    expect(costs.data.costs.monthUsd).toBeGreaterThan(0);
    const paidRows = costs.data.costs.byEnvironment.find((r: any) => r.environmentId === paidEnv.id);
    expect(paidRows.usd).toBeGreaterThan(0);
  });
});

describe("Batch 2 Part 1 — provisioning pipeline", () => {
  it("previews, requires approval for paid steps, provisions idempotently and rolls back on failure", async () => {
    const { app, client } = await boot();
    fakeContainer(app);
    const paid = new FakeProvider("cloud", { hourly: 0.01 });
    app.environments.registerProvider(paid);

    const paidPlan = {
      name: "Analyst",
      role: "Data analyst",
      description: "Checks metrics.",
      environment: { kind: "cloud", serverType: "cx22" },
      browser: true,
      browserMode: "hosted",
      budgetUsd: 25,
      idleStopMinutes: 0,
    };
    const preview = await client.request("POST", "/api/provisioning/preview", paidPlan);
    expect(preview.status).toBe(200);
    expect(preview.data.preview.requiresApproval).toBe(true);
    expect(preview.data.preview.paidSteps).toContain("environment");
    expect(preview.data.preview.estimatedMonthlyUsd).toBeCloseTo(7.3, 1);
    expect(preview.data.preview.steps.map((s: any) => s.stepKey)).toEqual(expect.arrayContaining(["bot", "workspace", "environment", "browser", "budget", "health", "activate"]));

    // Hosted browser without a token is a clear blocker.
    expect(preview.data.preview.blockers.some((b: string) => /hosted browser API token/i.test(b))).toBe(true);

    const withoutApproval = await client.request("POST", "/api/provisioning/run", paidPlan);
    expect(withoutApproval.status).toBe(402);
    expect(withoutApproval.data.error.message).toMatch(/approval/i);

    // Free plan with container environment + built-in browser runs fully.
    const freePlan = { name: "Scout", role: "Scout", environment: { kind: "container", memoryMb: 1024, cpus: 1 }, browser: true, browserMode: "builtin", budgetUsd: 10, idleStopMinutes: 0, approvePaid: true };
    const freePreview = await client.request("POST", "/api/provisioning/preview", freePlan);
    const freeBlockers = freePreview.data.preview.blockers as string[];
    if (!freeBlockers.some((b) => /browser executable/i.test(b))) {
      const run = await client.request("POST", "/api/provisioning/run", freePlan);
      expect(run.status).toBe(201);
      expect(run.data.run.status).toBe("done");
      expect(run.data.run.steps.every((s: any) => s.status === "done")).toBe(true);
      expect(run.data.run.result.botId).toBeTypeOf("string");
      expect(run.data.run.result.environmentId).toBeTypeOf("string");
      expect(run.data.run.result.profileId).toBeTypeOf("string");
      // Bot, environment and browser profile exist.
      const bots = await client.request("GET", "/api/bots");
      expect(bots.data.bots.some((b: any) => b.id === run.data.run.result.botId)).toBe(true);
      const env = await client.request("GET", `/api/environments/${run.data.run.result.environmentId}`);
      expect(env.status).toBe(200);
      expect(env.data.detail.environment.botId).toBe(run.data.run.result.botId);
      const profiles = await client.request("GET", `/api/browser-profiles?botId=${run.data.run.result.botId}`);
      expect(profiles.data.profiles.length).toBe(1);
    }

    // Rollback on provider failure: the bot and environment are removed again.
    const failing = new FakeProvider("container");
    failing.failCreate = true;
    app.environments.registerProvider(failing);
    const before = (await client.request("GET", "/api/bots")).data.bots.length;
    const failed = await client.request("POST", "/api/provisioning/run", { name: "Rollback Bot", environment: { kind: "container" }, idleStopMinutes: 0 });
    expect(failed.status).toBe(201);
    expect(failed.data.run.status).toBe("rolled_back");
    expect(failed.data.run.error).toMatch(/Simulated provider failure/);
    expect(failed.data.run.steps.some((s: any) => s.stepKey === "environment" && s.status === "failed")).toBe(true);
    expect(failed.data.run.steps.some((s: any) => s.stepKey === "activate" && s.status === "skipped")).toBe(true);
    const after = (await client.request("GET", "/api/bots")).data.bots;
    expect(after.length).toBe(before);
    expect(after.some((b: any) => b.name === "Rollback Bot")).toBe(false);
    expect(app.environments.list().some((e) => e.name === "Rollback Bot computer")).toBe(false);
  });
});

describe("Batch 2 Part 1 — real hosted cloud adapter against a mock provider API", () => {
  it("creates, snapshots, rebuilds, stops and destroys a Hetzner Cloud server and keeps the token server-side", async () => {
    const { app, client } = await boot();
    const calls: { method: string; path: string; auth: string }[] = [];
    const mock: Server = createServer(async (req, res) => {
      calls.push({ method: req.method ?? "GET", path: req.url ?? "", auth: String(req.headers.authorization ?? "") });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      res.setHeader("Content-Type", "application/json");
      const url = req.url ?? "";
      if (req.method === "POST" && url.startsWith("/v1/servers") && !url.includes("/actions")) {
        res.writeHead(201);
        res.end(JSON.stringify({ server: { id: 42, status: "running", public_net: { ipv4: { ip: "203.0.113.10" } } } }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/v1/servers?") ) {
        res.writeHead(200);
        res.end(JSON.stringify({ servers: [] }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/v1/servers/42")) {
        res.writeHead(200);
        res.end(JSON.stringify({ server: { id: 42, status: "running", public_net: { ipv4: { ip: "203.0.113.10" } } } }));
        return;
      }
      if (req.method === "POST" && url === "/v1/servers/42/actions/create_image") {
        res.writeHead(201);
        res.end(JSON.stringify({ image: { id: 777 } }));
        return;
      }
      if (req.method === "POST" && /\/v1\/servers\/42\/actions\/(poweron|shutdown|rebuild)$/.test(url)) {
        res.writeHead(201);
        res.end(JSON.stringify({ action: { status: "running" } }));
        return;
      }
      if (req.method === "DELETE" && url === "/v1/servers/42") {
        res.writeHead(200);
        res.end(JSON.stringify({}));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const addr = mock.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    cleanups.push(() => new Promise<void>((resolve) => { mock.close(() => resolve()); mock.closeAllConnections?.(); }));

    const cloudToken = "hetzner-secret-token-value-123456";
    const saved = await client.request("PUT", "/api/environments/settings", { cloudBaseUrl: `http://127.0.0.1:${port}/v1`, cloudToken });
    expect(saved.status).toBe(200);
    expect(saved.data.settings.cloudTokenConfigured).toBe(true);
    // Write-only: the token never comes back through the API.
    expect(JSON.stringify(saved.data)).not.toContain(cloudToken);
    expect((await client.request("GET", "/api/environments/settings")).data.settings.cloudToken).toBeUndefined();

    const created = await client.request("POST", "/api/environments", { name: "Cloud box", kind: "cloud", spec: { serverType: "cx22", location: "helsinki" }, idleStopMinutes: 0 });
    expect(created.status).toBe(201);
    const env = created.data.environment;
    expect(env.status).toBe("running");
    expect(env.externalId).toBe("42");
    expect(env.endpoint).toBe("ssh://203.0.113.10");
    expect(env.costEstimateUsdPerHour).toBeCloseTo(0.0065, 4);

    const snap = await client.request("POST", `/api/environments/${env.id}/snapshot`, { label: "Base" });
    expect(snap.status).toBe(201);
    expect((await client.request("POST", `/api/environments/${env.id}/restore`, { snapshotId: snap.data.snapshot.id })).status).toBe(200);
    expect((await client.request("POST", `/api/environments/${env.id}/stop`, {})).data.environment.status).toBe("stopped");
    expect((await client.request("POST", `/api/environments/${env.id}/start`, {})).data.environment.status).toBe("running");
    const noScreen = await client.request("GET", `/api/environments/${env.id}/screenshot`);
    expect(noScreen.status).toBe(400);
    expect(noScreen.data.error.message).toMatch(/screen capture|no desktop/i);

    expect(calls.every((c) => c.auth === `Bearer ${cloudToken}`)).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path === "/v1/servers/42/actions/create_image")).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path === "/v1/servers/42/actions/rebuild")).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path === "/v1/servers/42/actions/shutdown")).toBe(true);

    // Delete destroys the provider resource.
    expect((await client.request("DELETE", `/api/environments/${env.id}`)).status).toBe(200);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/v1/servers/42")).toBe(true);

    // No secret value leaked into audit logs or environment rows.
    const audits = JSON.stringify(app.environments.db.prepare(`SELECT type, summary, data FROM audit_events`).all());
    expect(audits).not.toContain(cloudToken);
    const envRows = JSON.stringify(app.environments.db.prepare(`SELECT * FROM environments`).all());
    expect(envRows).not.toContain(cloudToken);
  });

  it("reports a missing cloud token as a setup state, not a fake success", async () => {
    const { client } = await boot();
    const res = await client.request("POST", "/api/environments", { name: "Cloud box", kind: "cloud", spec: { serverType: "cx22" } });
    expect(res.status).toBe(409);
    expect(res.data.error.message).toMatch(/Hetzner Cloud API token/i);
  });
});

describe("Batch 2 Part 1 — browser service, SSRF guard and profile lock", () => {
  it("blocks unsafe browser URLs and allows local URLs only with opt-in", async () => {
    await expect(assertSafeBrowserUrl("file:///etc/passwd", true)).rejects.toThrow(/http/i);
    await expect(assertSafeBrowserUrl("javascript:alert(1)", true)).rejects.toThrow(/http/i);
    await expect(assertSafeBrowserUrl("http://127.0.0.1:8080/", false)).rejects.toThrow(/blocked/i);
    await expect(assertSafeBrowserUrl("http://localhost:8080/", false)).rejects.toThrow(/blocked/i);
    await expect(assertSafeBrowserUrl("http://169.254.169.254/latest/meta-data", false)).rejects.toThrow(/blocked/i);
    await expect(assertSafeBrowserUrl("http://metadata.google.internal/", false)).rejects.toThrow(/metadata|blocked/i);
    const ok = await assertSafeBrowserUrl("http://127.0.0.1:8080/", true);
    expect(ok.hostname).toBe("127.0.0.1");
    await expect(assertSafeBrowserUrl("http://user:pass@example.com/", true)).rejects.toThrow(/user names|passwords/i);
  });

  it("creates isolated profiles, enforces the profile lock and rejects hosted mode without a token", async () => {
    const { app, client } = await boot();
    const bot = await createBot(client, "Browser Bot");
    const second = await createBot(client, "Other Bot");
    const created = await client.request("POST", "/api/browser-profiles", { botId: bot.id, name: "Work profile", mode: "builtin" });
    expect(created.status).toBe(201);
    const profile = created.data.profile;
    expect(profile.botId).toBe(bot.id);
    expect(app.browser.getProfileRow(profile.id).profile_dir).toContain("browser-profiles");
    expect(profile.status).toBe("idle");

    // Two bots cannot share the profile through the API because ownership is checked.
    await expect(app.browser.startSession(second.id, { profileId: profile.id })).rejects.toThrow(/another bot/i);

    // A held lock makes a second session fail with a conflict.
    app.browser.db.prepare(`UPDATE browser_profiles SET locked_by = 'other-session', locked_at = ? WHERE id = ?`).run(Date.now(), profile.id);
    const lockedStart = await client.request("POST", `/api/browser-profiles/${profile.id}/start`, {});
    expect(lockedStart.status).toBe(409);
    expect(lockedStart.data.error.message).toMatch(/already in use/i);
    // Reset refuses while locked too.
    expect((await client.request("POST", `/api/browser-profiles/${profile.id}/reset`, {})).status).toBe(409);
    app.browser.db.prepare(`UPDATE browser_profiles SET locked_by = NULL, locked_at = NULL WHERE id = ?`).run(profile.id);

    // Hosted mode without a token gives a setup message.
    const hosted = await client.request("POST", "/api/browser-profiles", { botId: bot.id, name: "Hosted", mode: "hosted" });
    const hostedStart = await client.request("POST", `/api/browser-profiles/${hosted.data.profile.id}/start`, {});
    expect(hostedStart.status).toBe(400);
    expect(hostedStart.data.error.message).toMatch(/hosted browser API token/i);
    expect(app.browser.getProfile(hosted.data.profile.id).status).toBe("error");
    expect(app.browser.getProfileRow(hosted.data.profile.id).locked_by).toBeNull();

    // Reset clears profile data; delete removes the folder and the row.
    const dir = app.browser.profileDirFor(profile.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Cookies"), "stale");
    expect((await client.request("POST", `/api/browser-profiles/${profile.id}/reset`, {})).data.profile.status).toBe("idle");
    expect(existsSync(join(dir, "Cookies"))).toBe(false);
    expect((await client.request("DELETE", `/api/browser-profiles/${profile.id}`)).status).toBe(200);
    expect(existsSync(dir)).toBe(false);
    expect((await client.request("GET", `/api/browser-profiles/${profile.id}`)).status).toBe(404);
  });

  it("runs the built-in browser tool set against a real Chromium when one is installed", async (testCtx) => {
    const { app, client } = await boot();
    if (!app.browser.browserExecutable()) {
      testCtx.skip();
      return;
    }
    const bot = await createBot(client, "Web Bot");
    await client.request("PUT", "/api/environments/settings", { allowLocalUrls: true });

    // Local page served for the browser test.
    const site: Server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>OpenCrew test page</title></head><body><h1>Hello browser</h1><button id="btn" onclick="document.getElementById('out').textContent='Clicked OK'">Press</button><div id="out">Not clicked</div><a href="/next">Next page</a></body></html>`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const addr = site.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    cleanups.push(() => new Promise<void>((resolve) => { site.close(() => resolve()); site.closeAllConnections?.(); }));

    const profile = (await client.request("POST", "/api/browser-profiles", { botId: bot.id, name: "Test profile", mode: "builtin" })).data.profile;
    const startedRes = await client.request("POST", `/api/browser-profiles/${profile.id}/start`, {});
    expect(startedRes.status).toBe(200);
    expect(startedRes.data.profile.status).toBe("running");
    expect(startedRes.data.profile.session).toBeTruthy();

    // A second start on the same locked profile fails.
    expect((await client.request("POST", `/api/browser-profiles/${profile.id}/start`, {})).status).toBe(409);

    // Tools require an active session and run through the broker permission list too.
    const open = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_open", args: { url: `http://127.0.0.1:${port}/` } });
    expect(open.status).toBe(200);
    const read = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_read", args: {} });
    expect(read.status).toBe(200);
    const parsed = JSON.parse(read.data.result.output);
    expect(parsed.title).toBe("OpenCrew test page");
    expect(parsed.text).toContain("Hello browser");
    const links = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_links", args: {} });
    expect(links.data.result.output).toContain("/next");
    const click = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_click", args: { selector: "#btn" } });
    expect(click.status).toBe(200);
    const afterClick = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_read", args: { selector: "#out" } });
    expect(JSON.parse(afterClick.data.result.output).text).toContain("Clicked OK");
    const tabs = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_tabs", args: { action: "list" } });
    expect(JSON.parse(tabs.data.result.output).length).toBeGreaterThanOrEqual(1);
    const shot = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_screenshot", args: { label: "Page shot" } });
    const shotOut = JSON.parse(shot.data.result.output);
    expect(shotOut.artifactId).toBeTypeOf("string");
    const art = app.artifacts.get(shotOut.artifactId);
    expect(art.name).toMatch(/page-shot.*\.png$/i);
    expect(art.size).toBeGreaterThan(100);

    // SSRF guard also blocks private targets in the real session unless allowed.
    await client.request("PUT", "/api/environments/settings", { allowLocalUrls: false });
    const blocked = await client.request("POST", `/api/browser-profiles/${profile.id}/action`, { name: "browser_open", args: { url: `http://127.0.0.1:${port}/` } });
    expect(blocked.status).toBe(403);
    await client.request("PUT", "/api/environments/settings", { allowLocalUrls: true });

    // Stop clears the lock and records the stop.
    const stopped = await client.request("POST", `/api/browser-profiles/${profile.id}/stop`, {});
    expect(stopped.status).toBe(200);
    expect(stopped.data.profile.status).toBe("idle");
    expect(stopped.data.profile.session).toBeNull();
    expect(app.browser.getProfileRow(profile.id).locked_by).toBeNull();
    const sessionRows = app.browser.db.prepare(`SELECT status FROM browser_sessions WHERE profile_id = ?`).all(profile.id) as { status: string }[];
    expect(sessionRows.some((r) => r.status === "stopped")).toBe(true);

    // Agent tool without an active session explains the state instead of failing silently.
    const tool = await app.environments.runTool(bot.id, "browser_open", { url: "https://example.com/" });
    expect(tool.output).toMatch(/No browser session/i);
  }, 60_000);

  it("exposes computer and browser tools in the tool catalog with correct permissions", async () => {
    const { app, client } = await boot();
    const bot = await createBot(client);
    const tools = await client.request("GET", `/api/bots/${bot.id}/tools`);
    expect(tools.status).toBe(200);
    const names = tools.data.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["computer_screenshot", "computer_action", "browser_open", "browser_read", "browser_click", "browser_screenshot"]));
    const catalog = app.broker.botTools(bot.id).tools;
    const read = catalog.find((t) => t.name === "computer_screenshot")!;
    const action = catalog.find((t) => t.name === "computer_action")!;
    expect(read.allowed).toBe(true);
    expect(action.allowed).toBe(false);
    const defs = app.broker.toolsForBot(bot.id).map((d) => d.function.name);
    expect(defs).toContain("browser_open");
    expect(defs).not.toContain("browser_click");
    app.broker.setPermission(bot.id, "browser_click", true);
    expect(app.broker.toolsForBot(bot.id).map((d) => d.function.name)).toContain("browser_click");
  });

  it("rejects empty container commands and missing VPS hosts with clear errors", async () => {
    const { app, client } = await boot();
    fakeContainer(app);
    const env = (await client.request("POST", "/api/environments", { name: "Exec box", kind: "container", idleStopMinutes: 0 })).data.environment;
    const empty = await client.request("POST", `/api/environments/${env.id}/exec`, { command: [] });
    expect(empty.status).toBe(400);
    const missingHost = await client.request("POST", "/api/environments", { name: "VPS box", kind: "vps", spec: {} });
    expect(missingHost.status).toBe(400);
    expect(missingHost.data.error.message).toMatch(/VPS host/i);
    // SSH tools presence check for the real VPS adapter probe.
    const ssh = await runProcess("ssh", ["-V"], { timeoutMs: 4000 });
    expect(ssh.stderr.toLowerCase().includes("openssh") || ssh.code === 0 || ssh.code === 255).toBe(true);
  });
});
