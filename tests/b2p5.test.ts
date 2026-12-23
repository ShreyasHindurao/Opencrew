import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeChannelInstructions,
  boardColumnForStatus,
  boardStatusForColumn,
  canMoveBoardColumn,
  sanitizeLayout,
  defaultLayout,
} from "../server/workspace.ts";
import { ipMatches, normalizeIp, parseOriginList, parseProxyList } from "../server/remote.ts";
import { decryptPushPayload, encryptPushPayload, inQuietHours } from "../server/push.ts";
import { startTestApp, startMockProvider, TestClient, waitFor, type MockProvider } from "./helpers.ts";

const b64url = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function rawFetch(
  baseUrl: string,
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string | Buffer; cookie?: string | null; csrf?: string | null } = {},
): Promise<{ status: number; headers: Headers; text: string; data: any }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.csrf && method !== "GET") headers["X-CSRF-Token"] = opts.csrf;
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: opts.body as any });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, headers: res.headers, text, data };
}

function listFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

function makePushKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey();
  const d = ecdh.getPrivateKey();
  const p256dh = b64url(pub);
  const auth = b64url(randomBytes(16));
  const jwk = { d: b64url(d), x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) };
  return { p256dh, auth, jwk };
}

describe("Batch 2 Part 5 — unit helpers", () => {
  it("composes channel, room and bot instructions in a fixed precedence", () => {
    const out = composeChannelInstructions({
      channel: { name: "Ops", instructions: "Channel rule" },
      room: { name: "Desk", instructions: "Room rule" },
      bot: { name: "Ada", personality: "Calm", soul: "Soul rule" },
    });
    expect(out.sources.map((s) => s.source)).toEqual(["channel", "room", "bot"]);
    expect(out.text.indexOf("Channel rule")).toBeLessThan(out.text.indexOf("Room rule"));
    expect(out.text.indexOf("Room rule")).toBeLessThan(out.text.indexOf("Soul rule"));
    expect(composeChannelInstructions({ channel: { name: "Empty", instructions: "  " } }).sources).toEqual([]);
  });

  it("maps board columns to task statuses and enforces transitions", () => {
    expect(boardColumnForStatus("pending")).toBe("backlog");
    expect(boardColumnForStatus("running")).toBe("doing");
    expect(boardColumnForStatus("cancelled")).toBe("failed");
    expect(boardStatusForColumn("backlog")).toBe("pending");
    expect(boardStatusForColumn("doing")).toBe("running");
    expect(() => boardStatusForColumn("nope")).toThrow();
    expect(canMoveBoardColumn("backlog", "ready")).toBe(true);
    expect(canMoveBoardColumn("done", "backlog")).toBe(false);
    expect(canMoveBoardColumn("review", "doing")).toBe(true);
  });

  it("sanitizes layouts: stale IDs, duplicates, bad panes and width limits", () => {
    const valid = { threads: new Set(["t1", "t2"]), rooms: new Set(["r1"]), artifacts: new Set(["a1"]) };
    const clean = sanitizeLayout(
      {
        pinnedThreadIds: ["t1", "missing", "t1", "t2"],
        tabs: [
          { id: "x", type: "thread", refId: "t1", title: "One" },
          { id: "x", type: "thread", refId: "missing", title: "Gone" },
          { id: "y", type: "room", refId: "r1", title: "Room" },
          { id: "z", type: "artifact", refId: "a1", title: "Art" },
          { id: "i", type: "inspector", refId: "ignored", title: "" },
          { id: "bad", type: "bogus", refId: "t1", title: "Bad" },
        ],
        activeTabId: "missing",
        splitPane: { type: "thread", refId: "t2", title: "Two" },
        pinnedPanel: "nope",
        sidebarWidth: 9999,
      },
      valid,
    );
    expect(clean.pinnedThreadIds).toEqual(["t1", "t2"]);
    expect(clean.tabs.map((t) => t.type)).toEqual(["thread", "room", "artifact", "inspector"]);
    expect(new Set(clean.tabs.map((t) => t.id)).size).toBe(4);
    expect(clean.activeTabId).toBe(clean.tabs[0].id);
    expect(clean.splitPane?.refId).toBe("t2");
    expect(clean.pinnedPanel).toBeNull();
    expect(clean.sidebarWidth).toBe(420);
    const stale = sanitizeLayout({ splitPane: { type: "artifact", refId: "gone" }, pinnedPanel: "inbox" }, valid);
    expect(stale.splitPane).toBeNull();
    expect(stale.pinnedPanel).toBe("inbox");
    expect(defaultLayout().tabs).toEqual([]);
  });

  it("matches IPs and CIDRs and validates proxy and origin lists", () => {
    expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("::1")).toBe("127.0.0.1");
    expect(ipMatches("127.0.0.1", "127.0.0.1")).toBe(true);
    expect(ipMatches("10.20.30.40", "10.0.0.0/8")).toBe(true);
    expect(ipMatches("11.20.30.40", "10.0.0.0/8")).toBe(false);
    expect(ipMatches("192.168.1.5", "192.168.1.0/24")).toBe(true);
    expect(ipMatches("192.168.2.5", "192.168.1.0/24")).toBe(false);
    expect(ipMatches("2001:db8::1", "2001:db8::/32")).toBe(true);
    expect(ipMatches("2001:db9::1", "2001:db8::/32")).toBe(false);
    expect(parseProxyList("127.0.0.1, 10.0.0.0/8\n172.16.0.1")).toEqual(["127.0.0.1", "10.0.0.0/8", "172.16.0.1"]);
    expect(() => parseProxyList("not-an-ip")).toThrow();
    expect(() => parseProxyList("10.0.0.1/99")).toThrow();
    expect(parseOriginList("https://app.example.com, https://app.example.com/")).toEqual(["https://app.example.com"]);
    expect(() => parseOriginList("ftp://x")).toThrow();
    expect(() => parseOriginList("nonsense")).toThrow();
  });

  it("encrypts and decrypts Web Push payloads and detects quiet hours", () => {
    const keys = makePushKeys();
    const { body } = encryptPushPayload(JSON.stringify({ title: "Hi", id: "1" }), keys.p256dh, keys.auth);
    expect(body.subarray(21, 21 + 65)[0]).toBe(4);
    const text = decryptPushPayload(body, keys.jwk, keys.p256dh, keys.auth);
    expect(JSON.parse(text)).toEqual({ title: "Hi", id: "1" });
    expect(body.toString("utf8")).not.toContain("Hi");
    const at = (h: number, m = 0) => new Date(2026, 0, 5, h, m, 0).getTime();
    expect(inQuietHours(at(23), "22:00", "07:00")).toBe(true);
    expect(inQuietHours(at(6, 59), "22:00", "07:00")).toBe(true);
    expect(inQuietHours(at(7), "22:00", "07:00")).toBe(false);
    expect(inQuietHours(at(12), "12:00", "13:00")).toBe(true);
    expect(inQuietHours(at(12), "", "")).toBe(false);
    expect(inQuietHours(at(12), "bad", "13:00")).toBe(false);
  });
});

describe("Batch 2 Part 5 — channels, board and map", () => {
  it("enforces channel context precedence, folder grants for the roster, room ownership and single channel membership", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const botA = await client.createBot("Ada", { soul: "Soul says: act safe." });
      const botB = await client.createBot("Grace");
      const chDefaults = await client.request("GET", "/api/channels");
      expect(chDefaults.status).toBe(200);
      expect(chDefaults.data.channels[0].isDefault).toBe(true);
      expect(chDefaults.data.channels[0].name).toBe("General");

      const room = (await client.request("POST", "/api/rooms", { name: "Ops desk", instructions: "Room says: be brief." })).data.room;
      const legacyRoom = (await client.request("POST", "/api/rooms", { name: "Legacy room" })).data.room;
      const chRes = await client.request("POST", "/api/channels", {
        name: "Ops",
        description: "Operations channel",
        instructions: "Channel says: follow the runbook.",
        workingFolder: "workspace/ops",
        roomIds: [room.id],
        botIds: [botA.id],
        knowledgeScope: "memory",
        knowledgeRef: "ops-notes",
      });
      expect(chRes.status).toBe(201);
      const channel = chRes.data.channel;
      expect(channel.memberIds).toEqual([botA.id]);
      expect(channel.rooms.map((r: any) => r.id)).toEqual([room.id]);
      expect(channel.knowledge.some((k: any) => k.refId === "ops-notes")).toBe(true);

      // A room can belong to one channel only.
      const ch2 = (await client.request("POST", "/api/channels", { name: "Second" })).data.channel;
      const conflict = await client.request("POST", `/api/channels/${ch2.id}/rooms`, { roomId: room.id });
      expect(conflict.status).toBe(409);

      // Threads in a channel room get channel context only when the bot is in the roster.
      const denied = await client.request("POST", `/api/bots/${botB.id}/threads`, { title: "Nope", roomId: room.id });
      expect(denied.status).toBe(403);
      const created = await client.request("POST", `/api/bots/${botA.id}/threads`, { title: "Ops thread", roomId: room.id });
      expect(created.status).toBe(201);
      const thread = created.data.thread;
      const stored = ctx.app.workspace.db.prepare(`SELECT channel_id FROM threads WHERE id = ?`).get(thread.id) as any;
      expect(stored.channel_id).toBe(channel.id);

      const ctxA = (await client.request("GET", `/api/context?threadId=${thread.id}`)).data.context;
      expect(ctxA.channel.name).toBe("Ops");
      expect(ctxA.room.name).toBe("Ops desk");
      expect(ctxA.inRoster).toBe(true);
      expect(ctxA.folderGranted).toBe(true);
      expect(ctxA.workingFolder).toBe("workspace/ops");
      expect(ctxA.knowledgeScope).toEqual({ scope: "memory", ref: "ops-notes" });
      expect(ctxA.instructions.indexOf("Channel says")).toBeLessThan(ctxA.instructions.indexOf("Room says"));
      expect(ctxA.instructions.indexOf("Room says")).toBeLessThan(ctxA.instructions.indexOf("Soul says"));

      const ctxB = (await client.request("GET", `/api/context?roomId=${room.id}&botId=${botB.id}`)).data.context;
      expect(ctxB.inRoster).toBe(false);
      expect(ctxB.restricted).toBe(true);
      expect(ctxB.folderGranted).toBe(false);
      expect(ctxB.workingFolder).toBe("");
      expect(ctxB.instructions).not.toContain("Channel says");
      expect(ctxB.instructions).toContain("Room says");
      expect(ctxB.reason).toContain("roster");

      const ctxLegacy = (await client.request("GET", `/api/context?roomId=${legacyRoom.id}&botId=${botB.id}`)).data.context;
      expect(ctxLegacy.channel.name).toBe("General");
      expect(ctxLegacy.channel.isDefault).toBe(true);
      expect(ctxLegacy.folderGranted).toBe(false);

      // An empty roster lets every bot use the channel context and folder.
      const ch3 = (await client.request("POST", "/api/channels", { name: "Open", workingFolder: "shared/open", botIds: [] })).data.channel;
      const room3 = (await client.request("POST", "/api/rooms", { name: "Open room" })).data.room;
      expect((await client.request("POST", `/api/channels/${ch3.id}/rooms`, { roomId: room3.id })).status).toBe(200);
      const ctxOpen = (await client.request("GET", `/api/context?roomId=${room3.id}&botId=${botB.id}`)).data.context;
      expect(ctxOpen.inRoster).toBe(true);
      expect(ctxOpen.folderGranted).toBe(true);
      expect(ctxOpen.workingFolder).toBe("shared/open");

      // Knowledge add/remove, member changes, archive and delete.
      const kn = await client.request("POST", `/api/channels/${channel.id}/knowledge`, { kind: "memory", refId: "extra-notes", label: "Extra notes" });
      expect(kn.data.channel.knowledge.some((k: any) => k.refId === "extra-notes")).toBe(true);
      const knDel = await client.request("DELETE", `/api/channels/${channel.id}/knowledge/memory/extra-notes`);
      expect(knDel.data.channel.knowledge.some((k: any) => k.refId === "extra-notes")).toBe(false);
      expect((await client.request("DELETE", `/api/channels/${channel.id}/members/${botA.id}`)).data.channel.memberIds).toEqual([]);
      expect((await client.request("POST", `/api/channels/${channel.id}/members`, { botId: botA.id })).data.channel.memberIds).toEqual([botA.id]);
      expect((await client.request("PUT", `/api/channels/${channel.id}/members`, { botIds: [botA.id, botB.id] })).data.channel.memberIds.sort()).toEqual([botA.id, botB.id].sort());
      expect((await client.request("PATCH", `/api/channels/${channel.id}`, { archived: true })).data.channel.archived).toBe(true);
      const activeList = (await client.request("GET", "/api/channels")).data.channels;
      expect(activeList.some((c: any) => c.id === channel.id)).toBe(false);
      const allList = (await client.request("GET", "/api/channels?includeArchived=1")).data.channels;
      expect(allList.some((c: any) => c.id === channel.id)).toBe(true);
      const defaultId = activeList.find((c: any) => c.isDefault).id;
      expect((await client.request("DELETE", `/api/channels/${defaultId}`)).status).toBe(400);
      const del = await client.request("DELETE", `/api/channels/${channel.id}`);
      expect(del.status).toBe(200);
      expect(del.data.movedRoomsTo).toBe(defaultId);
      expect((await client.request("POST", `/api/channels/${ch2.id}/rooms`, { roomId: room.id })).status).toBe(200);
      expect((await client.request("GET", `/api/context?roomId=${room.id}&botId=${botB.id}`)).data.context.channel.name).toBe("Second");
    } finally {
      await ctx.cleanup();
    }
  });

  it("moves real tasks on the Team Board with dependency blocking and shows the Team Map workload", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const botB = await client.createBot("Grace");
      const t0 = ctx.app.tasks.createTask({ title: "Base task", status: "pending" });
      const t1 = ctx.app.tasks.createTask({ title: "Blocked task", status: "pending", dependsOn: [t0.id] });
      const board0 = (await client.request("GET", "/api/team-board")).data;
      expect(board0.columns.map((c: any) => c.key)).toEqual(["backlog", "ready", "doing", "review", "done", "failed"]);
      const backlog = board0.columns.find((c: any) => c.key === "backlog");
      const card1 = backlog.cards.find((c: any) => c.id === t1.id);
      expect(card1.blocked).toBe(true);
      expect(card1.blockedBy.map((b: any) => b.id)).toEqual([t0.id]);
      expect(card1.cost).toMatchObject({ ownUsd: 0, rollupUsd: 0 });

      expect((await client.request("POST", `/api/team-board/${t1.id}`, { column: "ready" })).status).toBe(400);
      expect((await client.request("POST", `/api/team-board/${t0.id}`, { column: "ready" })).data.task.status).toBe("ready");
      expect((await client.request("POST", `/api/team-board/${t0.id}`, { column: "doing" })).data.task.status).toBe("running");
      expect((await client.request("POST", `/api/team-board/${t0.id}`, { column: "done" })).data.task.status).toBe("done");
      const invalid = await client.request("POST", `/api/team-board/${t0.id}`, { column: "backlog" });
      expect(invalid.status).toBe(400);
      expect(invalid.data.error.message).toContain("cannot move");

      // Dependencies are done, so the blocked task can now move and be assigned.
      const moved = await client.request("POST", `/api/team-board/${t1.id}`, { column: "ready", assigneeBotId: botB.id });
      expect(moved.status).toBe(200);
      expect(moved.data.task.status).toBe("ready");
      expect(moved.data.task.assigneeBotId).toBe(botB.id);
      const doing = await client.request("POST", `/api/team-board/${t1.id}`, { column: "doing" });
      expect(doing.data.task.status).toBe("running");
      const filtered = (await client.request("GET", `/api/team-board?assigneeBotId=${botB.id}`)).data;
      const allCards = filtered.columns.flatMap((c: any) => c.cards);
      expect(allCards.every((c: any) => c.assigneeBotId === botB.id)).toBe(true);
      expect(allCards.some((c: any) => c.id === t1.id && c.column === "doing")).toBe(true);
      expect((await client.request("POST", `/api/team-board/${t1.id}`, { column: "nonsense" })).status).toBe(400);

      // Team Map reads departments, reporting lines and workload.
      const dept = ctx.app.crew.createDepartment({ name: "Ops", leadBotId: botA.id });
      ctx.app.crew.addDepartmentMember(dept.id, botA.id);
      const map0 = (await client.request("GET", "/api/team-map")).data;
      expect(map0.departments.some((d: any) => d.id === dept.id && d.leadBotId === botA.id)).toBe(true);
      expect(map0.edges.some((e: any) => e.kind === "leads" && e.from === botA.id && e.to === dept.id)).toBe(true);
      const nodeA = map0.bots.find((b: any) => b.id === botA.id);
      expect(nodeA.status.key).toBe("active");
      expect(nodeA.departmentIds).toContain(dept.id);

      const report = await client.request("PATCH", "/api/team-map/reporting", { botId: botB.id, managerBotId: botA.id });
      expect(report.status).toBe(200);
      expect(report.data.map.edges.some((e: any) => e.kind === "reports_to" && e.from === botB.id && e.to === botA.id)).toBe(true);
      expect((await client.request("PATCH", "/api/team-map/reporting", { botId: botA.id, managerBotId: botB.id })).status).toBe(400);
      expect((await client.request("PATCH", "/api/team-map/reporting", { botId: botA.id, managerBotId: botA.id })).status).toBe(400);
      expect((await client.request("PATCH", "/api/team-map/reporting", { botId: botB.id, managerBotId: null })).status).toBe(200);

      // Workload statuses: busy, waiting and overloaded.
      for (let i = 0; i < 3; i++) ctx.app.tasks.createTask({ title: `Run ${i}`, status: "running", assigneeBotId: botA.id });
      const map1 = (await client.request("GET", "/api/team-map")).data;
      expect(map1.bots.find((b: any) => b.id === botA.id).status.key).toBe("overloaded");
      const single = ctx.app.tasks.createTask({ title: "One running", status: "running", assigneeBotId: botB.id });
      ctx.app.tasks.updateTask(single.id, { status: "running" });
      const map2 = (await client.request("GET", "/api/team-map")).data;
      expect(map2.bots.find((b: any) => b.id === botB.id).status.key).toBe("busy");
      const th = ctx.app.store.createThread(botB.id, "Approval thread");
      ctx.app.approvals.create({ threadId: th.id, turnJobId: null, runId: null, toolCallId: "tc-map", toolName: "shell_run", arguments: { command: "echo hi" }, risk: "write", parentId: null, resumeState: {} });
      const map3 = (await client.request("GET", "/api/team-map")).data;
      const nodeB = map3.bots.find((b: any) => b.id === botB.id);
      expect(nodeB.status.key).toBe("waiting");
      expect(nodeB.status.pendingApprovals).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("Batch 2 Part 5 — Bot API, screenshots and cost visibility", () => {
  it("issues hashed scoped Bot API keys and serves scoped send/wait/read/run endpoints with idempotency, limits and audit", async () => {
    const provider = await startMockProvider(() => ({ deltas: ["API ", "reply"], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
    const ctx = await startTestApp({ modelProvider: provider });
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const botB = await client.createBot("Grace");

      const created = await client.request("POST", `/api/bots/${botA.id}/api-keys`, { label: "CI key", scopes: ["messages:write", "threads:read", "messages:read", "runs:read"] });
      expect(created.status).toBe(201);
      const secret: string = created.data.secret;
      const key = created.data.key;
      expect(secret.startsWith(`ocb_${key.prefix}_`)).toBe(true);
      expect(JSON.stringify(created.data)).toContain("shown once");
      expect(created.data.endpoint.localOnly).toBe(true);
      expect(created.data.endpoint.warning).toContain("Local-only");
      const listed = await client.request("GET", `/api/bots/${botA.id}/api-keys`);
      expect(listed.data.keys.length).toBe(1);
      expect(JSON.stringify(listed.data)).not.toContain(secret);
      expect(JSON.stringify(listed.data)).not.toContain("key_hash");
      const dbRow = ctx.app.botApi.db.prepare(`SELECT key_hash, scopes, revoked_at FROM bot_api_keys WHERE id = ?`).get(key.id) as any;
      expect(dbRow.key_hash).not.toContain(secret);
      expect(dbRow.key_hash.length).toBe(64);
      expect(JSON.parse(dbRow.scopes)).toContain("messages:write");

      // Invalid scopes, expiry and missing keys.
      expect((await client.request("POST", `/api/bots/${botA.id}/api-keys`, { scopes: ["admin:all"] })).status).toBe(400);
      expect((await client.request("POST", `/api/bots/${botA.id}/api-keys`, { expiresAt: Date.now() - 1000 })).status).toBe(400);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`)).status).toBe(401);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`, { headers: { Authorization: "Bearer ocb_wrong_key" } })).status).toBe(401);

      // Send + wait with idempotency.
      const before = provider.requests.length;
      const send = await rawFetch(ctx.url, "POST", `/api/v1/bots/${botA.id}/messages`, {
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "Idempotency-Key": "msg-1" },
        body: JSON.stringify({ content: "Hello through the API", wait: true }),
      });
      expect(send.status).toBe(200);
      expect(send.data.status).toBe("completed");
      expect(send.data.threadId).toBeTruthy();
      expect(send.data.message.content).toBe("API reply");
      expect(provider.requests.length).toBe(before + 1);
      const replay = await rawFetch(ctx.url, "POST", `/api/v1/bots/${botA.id}/messages`, {
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "Idempotency-Key": "msg-1" },
        body: JSON.stringify({ content: "Hello through the API", wait: true }),
      });
      expect(replay.status).toBe(200);
      expect(replay.data.idempotentReplay).toBe(true);
      expect(replay.data.threadId).toBe(send.data.threadId);
      expect(provider.requests.length).toBe(before + 1);

      // Read threads, messages and the run receipt.
      const threads = await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`, { headers: { Authorization: `Bearer ${secret}` } });
      expect(threads.status).toBe(200);
      expect(threads.data.threads.some((t: any) => t.id === send.data.threadId)).toBe(true);
      const messages = await rawFetch(ctx.url, "GET", `/api/v1/threads/${send.data.threadId}/messages`, { headers: { Authorization: `Bearer ${secret}` } });
      expect(messages.status).toBe(200);
      expect(messages.data.messages.some((m: any) => m.content === "API reply")).toBe(true);
      await waitFor(() => ctx.app.receipts.list({ threadId: send.data.threadId }).runs.length > 0, 4000, "receipt");
      const runId = ctx.app.receipts.list({ threadId: send.data.threadId }).runs[0].id;
      const run = await rawFetch(ctx.url, "GET", `/api/v1/runs/${runId}`, { headers: { Authorization: `Bearer ${secret}` } });
      expect(run.status).toBe(200);
      expect(run.data.run.id).toBe(runId);
      expect(run.data.run.botId).toBe(botA.id);

      // Cross-bot access is denied and scopes are enforced.
      expect((await rawFetch(ctx.url, "POST", `/api/v1/bots/${botB.id}/messages`, { headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ content: "Hi" }) })).status).toBe(403);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/threads/${send.data.threadId}/messages`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(200);
      const threadB = await client.createThread(botB.id, "Secret thread");
      expect((await rawFetch(ctx.url, "GET", `/api/v1/threads/${threadB.id}/messages`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(403);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/runs/${runId}`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(200);
      const otherKey = await client.request("POST", `/api/bots/${botA.id}/api-keys`, { label: "Read only", scopes: ["threads:read"] });
      expect((await rawFetch(ctx.url, "POST", `/api/v1/bots/${botA.id}/messages`, { headers: { Authorization: `Bearer ${otherKey.data.secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ content: "Denied" }) })).status).toBe(403);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/threads/${send.data.threadId}/messages`, { headers: { Authorization: `Bearer ${otherKey.data.secret}` } })).status).toBe(403);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/bots/${botB.id}/threads`, { headers: { Authorization: `Bearer ${otherKey.data.secret}` } })).status).toBe(403);
      const botBBad = await rawFetch(ctx.url, "GET", `/api/v1/threads/${threadB.id}/messages`, { headers: { Authorization: `Bearer ${secret}` } });
      expect(botBBad.status).toBe(403);

      // Body cap (1 MB) and rate limit.
      const huge = await rawFetch(ctx.url, "POST", `/api/v1/bots/${botA.id}/messages`, {
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "x".repeat(1024 * 1024 + 10) }),
      });
      expect(huge.status).toBe(413);
      ctx.app.store.setSetting("botapi.rate_limit_per_min", "2");
      const rateKey = await client.request("POST", `/api/bots/${botA.id}/api-keys`, { label: "Rate key", scopes: ["threads:read"] });
      const r1 = await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`, { headers: { Authorization: `Bearer ${rateKey.data.secret}` } });
      const r2 = await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`, { headers: { Authorization: `Bearer ${rateKey.data.secret}` } });
      const r3 = await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`, { headers: { Authorization: `Bearer ${rateKey.data.secret}` } });
      expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 429]);
      ctx.app.store.setSetting("botapi.rate_limit_per_min", "60");

      // Revocation stops the key.
      expect((await client.request("POST", `/api/bots/${botA.id}/api-keys/${key.id}/revoke`)).status).toBe(200);
      expect((await rawFetch(ctx.url, "GET", `/api/v1/bots/${botA.id}/threads`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(401);

      // Audit and logs never contain the secret or message content.
      const audit = await client.request("GET", "/api/audit?action=bot_api");
      expect(audit.data.entries.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(audit.data.entries)).not.toContain(secret);
      expect(JSON.stringify(audit.data.entries)).toContain("bot_api.request");
      const logs = ctx.app.botApi.db.prepare(`SELECT * FROM api_request_log`).all() as any[];
      expect(JSON.stringify(logs)).not.toContain(secret);
      expect(JSON.stringify(logs)).not.toContain("Hello through the API");

      // External requests are blocked until an https public URL exists.
      const externalReq = { socket: { remoteAddress: "203.0.113.9" }, headers: {} } as any;
      const { botApiTransportAllowed } = await import("../server/botApi.ts");
      expect(botApiTransportAllowed(ctx.app.remote, externalReq).ok).toBe(false);
      const savedRemote = await client.request("PUT", "/api/settings/remote-access", { publicUrl: "https://crew.example.com", trustedProxies: "127.0.0.1", allowedOrigins: "https://app.example.com" });
      expect(savedRemote.status).toBe(200);
      const info = await client.request("GET", `/api/bots/${botA.id}/api-info`);
      expect(info.data.localOnly).toBe(false);
      expect(info.data.activeBaseUrl).toBe("https://crew.example.com");
      expect(info.data.endpoints.sendMessage).toBe(`POST https://crew.example.com/api/v1/bots/${botA.id}/messages`);
      expect(botApiTransportAllowed(ctx.app.remote, externalReq).ok).toBe(false);
      const proxiedReq = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", host: "crew.example.com" } } as any;
      expect(botApiTransportAllowed(ctx.app.remote, proxiedReq).ok).toBe(true);
      const plainProxiedReq = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.9", host: "crew.example.com" } } as any;
      expect(botApiTransportAllowed(ctx.app.remote, plainProxiedReq).ok).toBe(false);
      const openapi = await client.request("GET", "/api/bot-api/openapi.json");
      expect(openapi.status).toBe(200);
      expect(openapi.data.openapi).toBe("3.1.0");
    } finally {
      await provider.close();
      await ctx.cleanup();
    }
  });

  it("posts screenshots into chat with artifact metadata, warnings and permission checks", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const botB = await client.createBot("Grace");
      const thread = await client.createThread(botA.id, "Screenshot thread");
      const otherThread = await client.createThread(botB.id, "Other thread");
      const now = Date.now();
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3a4QAAAABJRU5ErkJggg==", "base64");
      (ctx.app.environments as any).screenshot = async () => ({ dataUrl: `data:image/png;base64,${png.toString("base64")}`, width: 800, height: 600, capturedAt: Date.now() });

      // No environment assigned to the thread's bot -> clear 400.
      const noEnv = await client.request("POST", `/api/threads/${otherThread.id}/screenshots`, {});
      expect(noEnv.status).toBe(400);
      expect(noEnv.data.error.message).toContain("no assigned computer");
      ctx.app.workspace.db.prepare(`INSERT INTO environments (id, name, kind, bot_id, status, created_at, updated_at) VALUES (?, ?, 'local', ?, 'running', ?, ?)`).run("env-a", "Ada desktop", botA.id, now, now);
      ctx.app.workspace.db.prepare(`INSERT INTO environments (id, name, kind, bot_id, status, created_at, updated_at) VALUES (?, ?, 'local', ?, 'running', ?, ?)`).run("env-b", "Grace desktop", botB.id, now, now);

      // Capture through the thread bot's environment.
      const cap = await client.request("POST", `/api/threads/${thread.id}/screenshot`, { label: "Checkout page", environmentId: "env-a" });
      expect(cap.status).toBe(201);
      const shot = cap.data.screenshot;
      expect(shot.source).toBe("computer");
      expect(shot.environmentId).toBe("env-a");
      expect(shot.viewport).toBe("800x600");
      expect(shot.sensitive).toBe(true);
      expect(shot.warning).toContain("secrets");
      expect(shot.capturedAt).toBeGreaterThan(0);
      expect(cap.data.message.kind).toBe("attachment");
      expect(cap.data.message.content).toContain("Screenshot: Checkout page");
      const artifactId = shot.artifactId;
      expect(artifactId).toBeTruthy();

      // Metadata shows on messages and on the screenshot list.
      const msgs = await client.messages(thread.id);
      const shotMessage = msgs.messages.find((m: any) => m.id === cap.data.message.id);
      expect(shotMessage.screenshots.length).toBe(1);
      expect(shotMessage.screenshots[0].artifactId).toBe(artifactId);
      expect(shotMessage.screenshots[0].previewUrl).toContain(`/api/artifacts/${artifactId}/download?inline=1`);
      const list = await client.request("GET", `/api/threads/${thread.id}/screenshots`);
      expect(list.data.screenshots.length).toBe(1);
      const art = await client.request("GET", `/api/artifacts/${artifactId}`);
      expect(art.status).toBe(200);
      expect(art.data.artifact.mime).toBe("image/png");
      // The artifact can be fetched inline for the chat preview.
      const raw = await rawFetch(ctx.url, "GET", `/api/artifacts/${artifactId}/download?inline=1`, { cookie: client.cookie });
      expect(raw.status).toBe(200);
      expect(raw.headers.get("content-type")).toBe("image/png");

      // Another bot's environment or thread is rejected.
      expect((await client.request("POST", `/api/threads/${thread.id}/screenshots`, { environmentId: "env-b" })).status).toBe(403);
      expect((await client.request("POST", `/api/threads/${thread.id}/screenshots`, { botId: botB.id })).status).toBe(403);

      // The runtime hook turns a browser_screenshot tool result into a chat card.
      const hook = ctx.app.workspace.recordToolScreenshot({ botId: botA.id, threadId: thread.id, toolName: "browser_screenshot", output: JSON.stringify({ artifactId, artifactName: shot.artifactName }) });
      expect(hook?.screenshot.source).toBe("browser");
      expect(hook?.screenshot.capturedBy).toBe("bot");
      const list2 = await client.request("GET", `/api/threads/${thread.id}/screenshots`);
      expect(list2.data.screenshots.length).toBe(2);

      // Audit records captures without binary data.
      const audit = await client.request("GET", "/api/audit?action=screenshot.captured");
      expect(audit.data.entries.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(audit.data.entries)).not.toContain(png.toString("base64"));
    } finally {
      await ctx.cleanup();
    }
  });

  it("attributes token and cost data to tasks (own vs rollup), rooms, bots and models with export and drill-down", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const room = (await client.request("POST", "/api/rooms", { name: "Cost room" })).data.room;
      const thread1 = await client.createThread(botA.id, "Cost thread 1");
      const thread2 = await client.createThread(botA.id, "Cost thread 2");
      const now = Date.now();
      ctx.app.workspace.db.prepare(`INSERT INTO projects (id, name, description, instructions, status, owner_bot_id, folder_path, knowledge_scope, created_at, updated_at) VALUES ('proj-cost', 'Cost project', '', '', 'active', ?, '', 'project', ?, ?)`).run(botA.id, now, now);
      ctx.app.workspace.db.prepare(`UPDATE threads SET room_id = ?, project_id = 'proj-cost' WHERE id IN (?, ?)`).run(room.id, thread1.id, thread2.id);
      const task1 = ctx.app.tasks.createTask({ title: "Parent task", status: "running", assigneeBotId: botA.id, roomId: room.id });
      const task2 = ctx.app.tasks.createTask({ title: "Child task", status: "running", assigneeBotId: botA.id, parentTaskId: task1.id, roomId: room.id });
      ctx.app.tasks.updateTask(task1.id, { threadId: thread1.id });
      ctx.app.tasks.updateTask(task2.id, { threadId: thread2.id });
      const ins = ctx.app.workspace.db.prepare(
        `INSERT INTO usage_events (id, bot_id, thread_id, model, prompt_tokens, completion_tokens, cost_usd, created_at, provider_id, provider_name, purpose, cost_known, task_id, room_id, project_id, cached_tokens, kind, tool_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prov', 'Mock', 'chat', ?, NULL, ?, ?, 0, ?, ?)`,
      );
      ins.run("ev-1", botA.id, thread1.id, "mock-model", 100, 50, 0.012, now, 1, room.id, "proj-cost", "model", null);
      ins.run("ev-2", botA.id, thread2.id, null, 0, 0, 0, now + 1, 1, room.id, "proj-cost", "tool", "file_read");
      ins.run("ev-3", botA.id, thread2.id, "unknown-model", 40, 10, 0, now + 2, 0, room.id, "proj-cost", "model", null);

      const summary = (await client.request("GET", "/api/costs/summary")).data;
      expect(summary.currency).toBe("USD");
      expect(summary.totals.tokens).toBe(200);
      expect(summary.totals.costUsd).toBeCloseTo(0.012, 6);
      expect(summary.totals.unknownCalls).toBe(1);
      expect(summary.totals.estimated).toBe(true);
      expect(summary.totals.costLabel).toBe("partial (some prices unknown)");
      expect(summary.totals.calls).toBe(3);
      expect(summary.totals.toolCalls).toBe(1);
      const roomBucket = summary.byRoom.find((b: any) => b.key === room.id);
      expect(roomBucket.label).toBe("Cost room");
      expect(roomBucket.tokens).toBe(200);
      expect(roomBucket.costUsd).toBeCloseTo(0.012, 6);
      expect(roomBucket.unknownCalls).toBe(1);
      const botBucket = summary.byBot.find((b: any) => b.key === botA.id);
      expect(botBucket.tokens).toBe(200);
      const projBucket = summary.byProject.find((b: any) => b.key === "proj-cost");
      expect(projBucket.tokens).toBe(200);
      const parent = summary.byTask.find((t: any) => t.taskId === task1.id);
      const child = summary.byTask.find((t: any) => t.taskId === task2.id);
      expect(parent).toBeTruthy();
      expect(child).toBeTruthy();
      expect(parent.ownUsd).toBeCloseTo(0.012, 6);
      expect(parent.ownTokens).toBe(150);
      expect(parent.rollupTokens).toBe(200);
      expect(parent.rollupUsd).toBeCloseTo(0.012, 6);
      expect(parent.rollupUnknownCalls).toBe(1);
      expect(parent.note).toContain("delegated");
      expect(child.ownUsd).toBe(0);
      expect(child.rollupTokens).toBe(50);
      expect(child.unknownCalls).toBe(1);
      expect(child.costLabel).toContain("unknown");
      const models = summary.byModel;
      expect(models.find((m: any) => m.key === "tool:file_read").toolCalls).toBe(1);
      expect(summary.costNote).toContain("never guessed");

      const filtered = (await client.request("GET", `/api/costs/summary?taskId=${task1.id}`)).data;
      expect(filtered.totals.tokens).toBe(200);
      const threadCost = (await client.request("GET", `/api/threads/${thread1.id}/cost`)).data;
      expect(threadCost.totals.tokens).toBe(150);
      expect(threadCost.totals.costUsd).toBeCloseTo(0.012, 6);

      const events = (await client.request("GET", `/api/costs/events?roomId=${room.id}`)).data;
      expect(events.events.length).toBe(3);
      const byId = new Map(events.events.map((e: any) => [e.id, e]));
      expect((byId.get("ev-1") as any).costLabel).toBe("recorded (price table)");
      expect((byId.get("ev-2") as any).costLabel).toContain("no direct price");
      expect((byId.get("ev-3") as any).costLabel).toContain("unknown");
      expect((byId.get("ev-3") as any).estimated).toBe(true);
      const taskEvents = (await client.request("GET", `/api/costs/events?taskId=${task1.id}`)).data;
      expect(taskEvents.events.length).toBe(3);

      const csv = await rawFetch(ctx.url, "GET", `/api/costs/export?format=csv&raw=1`, { cookie: client.cookie });
      expect(csv.status).toBe(200);
      expect(csv.headers.get("content-type")).toContain("text/csv");
      expect(csv.text).toContain("scope,key,label");
      expect(csv.text).toContain("Parent task");
      expect(csv.text).toContain("partial (some prices unknown)");
      const exported = (await client.request("GET", "/api/costs/export?format=json")).data.export;
      expect(exported.format).toBe("json");
      expect(JSON.parse(exported.content).currency).toBe("USD");
      expect(JSON.parse(exported.content).byTask.length).toBeGreaterThanOrEqual(2);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("Batch 2 Part 5 — inbox, notifications, push and layout", () => {
  it("aggregates inbox items from approvals, reviews, follow-ups, proposals, hiring, routines and provider health, then resolves and dismisses them", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const thread = await client.createThread(botA.id, "Approval thread");
      const approval = ctx.app.approvals.create({ threadId: thread.id, turnJobId: null, runId: null, toolCallId: "tc-1", toolName: "shell_run", arguments: { command: "echo hi" }, risk: "write", parentId: thread.activeLeafId, resumeState: {} }).approval;
      const reviewTask = ctx.app.tasks.createTask({ title: "Needs review", status: "review", assigneeBotId: botA.id });
      const followUp = ctx.app.proactive.createFollowUp({ botId: botA.id, title: "Ping about report", dueAt: Date.now() - 5000, createdBy: "owner" });
      const proposal = ctx.app.autonomy.createProposal({ kind: "soul", botId: botA.id, title: "Sharper soul", rationale: "Clearer steps", afterText: `${botA.soul}\nBe brief.` });
      expect(proposal.status).toBe("pending_approval");
      const hiring = ctx.app.autonomy.createHiring({ name: "Researcher", role: "Research", reason: "More capacity" });
      const now = Date.now();
      ctx.app.workspace.db.prepare(`INSERT INTO routines (id, name, prompt, bot_id, status, created_at, updated_at) VALUES ('rt-inbox', 'Daily report', 'Summarize', ?, 'active', ?, ?)`).run(botA.id, now, now);
      ctx.app.workspace.db.prepare(`INSERT INTO routine_misses (id, routine_id, scheduled_for, detected_at, policy, action) VALUES ('miss-1', 'rt-inbox', ?, ?, 'none', 'skipped')`).run(now - 60_000, now - 50_000);
      ctx.app.workspace.db.prepare(`INSERT INTO routine_runs (id, routine_id, status, trigger, started_at, finished_at, thread_id, created_at) VALUES ('rr-inbox', 'rt-inbox', 'done', 'schedule', ?, ?, ?, ?)`).run(now - 40_000, now - 30_000, thread.id, now - 40_000);
      ctx.app.workspace.db.prepare(`INSERT INTO provider_health (provider_id, status, message, checked_at) VALUES ('prov-x', 'error', 'Bad key sk-secretkey1234567890', ?)`).run(now);

      const needs = (await client.request("GET", "/api/inbox?filter=needs_you")).data;
      expect(needs.items.length).toBeGreaterThanOrEqual(6);
      const kinds = needs.items.map((i: any) => i.kind);
      expect(kinds).toContain("approval");
      expect(kinds).toContain("review_request");
      expect(kinds).toContain("follow_up");
      expect(kinds).toContain("proposal");
      expect(kinds).toContain("hiring");
      expect(kinds).toContain("provider_failure");
      expect(needs.counts.needsYou).toBe(needs.items.length);
      expect(needs.counts.unreadNeedsYou).toBe(needs.items.length);
      const approvalItem = needs.items.find((i: any) => i.kind === "approval");
      expect(approvalItem.deepLink).toMatchObject({ view: "chat", threadId: thread.id, approvalId: approval.id });
      expect(approvalItem.title).toContain("shell_run");
      const providerItem = needs.items.find((i: any) => i.kind === "provider_failure");
      expect(JSON.stringify(providerItem)).not.toContain("sk-secretkey1234567890");
      expect(providerItem.body).toContain("[redacted]");

      const info = (await client.request("GET", "/api/inbox?filter=for_info")).data;
      expect(info.items.some((i: any) => i.kind === "missed_routine" && i.deepLink.tab === "runs")).toBe(true);
      expect(info.items.some((i: any) => i.kind === "routine_report" && i.deepLink.threadId === thread.id)).toBe(true);

      // Dedupe: a second sync creates nothing new.
      const synced = await client.request("POST", "/api/inbox/sync");
      expect(synced.data.result.created).toBe(0);
      expect(synced.data.counts.needsYou).toBe(needs.counts.needsYou);

      // Read, unread, done, restore, dismiss.
      const reviewItem = needs.items.find((i: any) => i.kind === "review_request");
      expect((await client.request("POST", `/api/inbox/${reviewItem.id}/read`)).data.item.read).toBe(true);
      expect((await client.request("POST", `/api/inbox/${reviewItem.id}/unread`)).data.item.read).toBe(false);
      expect((await client.request("POST", `/api/inbox/${reviewItem.id}/done`)).data.item.done).toBe(true);
      expect(ctx.app.tasks.getTask(reviewTask.id).title).toBe("Needs review");
      const done = (await client.request("GET", "/api/inbox?filter=done")).data;
      expect(done.items.some((i: any) => i.id === reviewItem.id)).toBe(true);
      expect((await client.request("POST", `/api/inbox/${reviewItem.id}/restore`)).data.item.done).toBe(false);
      const followItem = needs.items.find((i: any) => i.kind === "follow_up");
      await client.request("POST", `/api/inbox/${followItem.id}/dismiss`);
      const afterDismiss = (await client.request("GET", "/api/inbox?filter=needs_you")).data;
      expect(afterDismiss.items.some((i: any) => i.id === followItem.id)).toBe(false);
      // Dismissing does not delete the underlying follow-up.
      expect(ctx.app.proactive.getFollowUp(followUp.id).status).toBe("pending");

      // Deciding the approval resolves its inbox item.
      ctx.app.approvals.decide(approval.id, "deny", "Not now");
      const afterDecide = (await client.request("GET", "/api/inbox?filter=needs_you")).data;
      expect(afterDecide.items.some((i: any) => i.id === approvalItem.id)).toBe(false);
      const done2 = (await client.request("GET", "/api/inbox?filter=done")).data;
      const resolvedApproval = done2.items.find((i: any) => i.id === approvalItem.id);
      expect(resolvedApproval.done).toBe(true);
      expect(resolvedApproval.resolved).toBe(true);
      expect(hiring.status).toBe("pending_approval");
      expect((await client.request("GET", "/api/inbox/does-not-exist/read")).status).toBe(404);
      expect((await client.request("POST", "/api/inbox/does-not-exist/read")).status).toBe(404);
    } finally {
      await ctx.cleanup();
    }
  });

  it("stores push subscriptions, sends encrypted minimal payloads, obeys dedupe/quiet hours and supports revocation", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    const pushed: { headers: any; body: Buffer }[] = [];
    const pushServer: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      pushed.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => pushServer.listen(0, "127.0.0.1", resolve));
    const pushPort = (pushServer.address() as any).port;
    const endpoint = `http://127.0.0.1:${pushPort}/push`;
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const keys = makePushKeys();

      // Validation: endpoint scheme/host and key shapes.
      expect((await client.request("POST", "/api/notifications/subscribe", { endpoint: "http://example.com/push", p256dh: keys.p256dh, auth: keys.auth })).status).toBe(400);
      expect((await client.request("POST", "/api/notifications/subscribe", { endpoint: "https://10.0.0.5/push", p256dh: keys.p256dh, auth: keys.auth })).status).toBe(400);
      expect((await client.request("POST", "/api/notifications/subscribe", { endpoint, p256dh: "bad", auth: keys.auth })).status).toBe(400);
      expect((await client.request("POST", "/api/notifications/subscribe", { endpoint, p256dh: keys.p256dh, auth: "short" })).status).toBe(400);

      const sub = await client.request("POST", "/api/notifications/subscribe", { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, label: "Test phone" });
      expect(sub.status).toBe(201);
      expect(sub.data.vapidPublicKey.length).toBeGreaterThan(40);
      expect(sub.data.subscription.endpointHost).toBe(`127.0.0.1:${pushPort}`);
      expect(sub.data.subscription.local).toBe(true);
      expect(JSON.stringify(sub.data)).not.toContain(keys.p256dh);
      expect(JSON.stringify(sub.data)).not.toContain(keys.auth);
      const subs = await client.request("GET", "/api/notifications/subscriptions");
      expect(subs.data.subscriptions.length).toBe(1);
      expect(JSON.stringify(subs.data)).not.toContain(keys.p256dh);

      // Preferences validation and defaults.
      const prefs0 = await client.request("GET", "/api/notifications/preferences");
      expect(prefs0.data.preferences).toMatchObject({ inApp: true, browser: true, push: false });
      expect((await client.request("PUT", "/api/notifications/preferences", { quietStart: "25:99" })).status).toBe(400);
      const prefs = await client.request("PUT", "/api/notifications/preferences", { push: true, browser: true, quietStart: "", quietEnd: "" });
      expect(prefs.data.preferences.push).toBe(true);

      // A new review request triggers one encrypted push with a minimal payload.
      const task1 = ctx.app.tasks.createTask({ title: "Review push item", status: "review", assigneeBotId: botA.id });
      await client.request("GET", "/api/inbox?filter=needs_you");
      await waitFor(() => pushed.length === 1, 4000, "push delivery");
      const headers = pushed[0].headers;
      expect(String(headers.authorization)).toMatch(/^vapid t=.+, k=.+$/);
      expect(headers["content-encoding"]).toBe("aes128gcm");
      expect(headers.ttl).toBe("3600");
      const plaintext = decryptPushPayload(pushed[0].body, keys.jwk, keys.p256dh, keys.auth);
      const payload = JSON.parse(plaintext);
      expect(payload.type).toBe("needs_you");
      expect(payload.kind).toBe("review_request");
      expect(payload.title).toContain("Review push item");
      expect(payload.body).toBeUndefined();
      expect(plaintext).not.toContain("sk-");

      // Dedupe: syncing again sends no new push.
      await ctx.app.workspace.syncInbox();
      expect(pushed.length).toBe(1);

      // Quiet hours suppress push for new items.
      const h = new Date().getHours();
      const start = `${String(h).padStart(2, "0")}:00`;
      const end = `${String((h + 1) % 24).padStart(2, "0")}:00`;
      await client.request("PUT", "/api/notifications/preferences", { push: true, quietStart: start, quietEnd: end });
      ctx.app.tasks.createTask({ title: "Quiet review item", status: "review", assigneeBotId: botA.id });
      const quietSync = await client.request("GET", "/api/inbox?filter=needs_you");
      expect(quietSync.data.items.some((i: any) => i.title.includes("Quiet review"))).toBe(true);
      expect(pushed.length).toBe(1);
      await client.request("PUT", "/api/notifications/preferences", { push: true, quietStart: "", quietEnd: "" });

      // Test push endpoint and revocation.
      const testSend = await client.request("POST", "/api/notifications/test", {});
      expect(testSend.data.sent).toBe(1);
      await waitFor(() => pushed.length === 2, 4000, "test push");
      const testPayload = JSON.parse(decryptPushPayload(pushed[1].body, keys.jwk, keys.p256dh, keys.auth));
      expect(testPayload).toMatchObject({ type: "test", title: "OpenCrew test notification" });
      expect((await client.request("DELETE", `/api/notifications/subscribe/${sub.data.subscription.id}`)).status).toBe(200);
      const subsAfter = await client.request("GET", "/api/notifications/subscriptions");
      expect(subsAfter.data.subscriptions[0].active).toBe(false);
      const afterRevoke = await client.request("POST", "/api/notifications/test", {});
      expect(afterRevoke.data.sent).toBe(0);
      expect(ctx.app.tasks.getTask(task1.id).title).toBe("Review push item");
    } finally {
      await new Promise<void>((resolve) => pushServer.close(() => resolve()));
      await ctx.cleanup();
    }
  });

  it("persists layout tabs, split pane, pinned threads and panel, and drops stale IDs", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const bot = await client.createBot("Ada");
      const t1 = await client.createThread(bot.id, "Layout one");
      const t2 = await client.createThread(bot.id, "Layout two");
      const room = (await client.request("POST", "/api/rooms", { name: "Layout room" })).data.room;
      const art = ctx.app.artifacts.create({ name: "layout-note.txt", data: Buffer.from("hello"), mime: "text/plain" });
      const fresh = await client.request("GET", "/api/layout");
      expect(fresh.data.layout).toMatchObject({ tabs: [], pinnedThreadIds: [], splitPane: null, pinnedPanel: null });
      expect(fresh.data.layout.sidebarWidth).toBe(272);

      const save = await client.request("PUT", "/api/layout", {
        pinnedThreadIds: [t1.id, "ghost"],
        tabs: [
          { id: "tab-1", type: "thread", refId: t1.id, title: "Layout one" },
          { id: "tab-ghost", type: "thread", refId: "ghost", title: "Gone" },
          { id: "tab-room", type: "room", refId: room.id, title: "Layout room" },
          { id: "tab-art", type: "artifact", refId: art.id, title: "layout-note.txt" },
          { id: "tab-inbox", type: "inbox", refId: "", title: "" },
        ],
        activeTabId: "tab-art",
        splitPane: { type: "thread", refId: t2.id, title: "Layout two" },
        pinnedPanel: "inspector",
        sidebarWidth: 9999,
      });
      expect(save.status).toBe(200);
      const layout = save.data.layout;
      expect(layout.tabs.map((t: any) => t.id)).toEqual(["tab-1", "tab-room", "tab-art", "tab-inbox"]);
      expect(layout.activeTabId).toBe("tab-art");
      expect(layout.splitPane).toMatchObject({ type: "thread", refId: t2.id });
      expect(layout.pinnedThreadIds).toEqual([t1.id]);
      expect(layout.pinnedPanel).toBe("inspector");
      expect(layout.sidebarWidth).toBe(420);
      const pins = ctx.app.workspace.db.prepare(`SELECT thread_id FROM pinned_threads WHERE user_id = 'owner'`).all() as any[];
      expect(pins.map((p) => p.thread_id)).toEqual([t1.id]);

      const reload = await client.request("GET", "/api/layout");
      expect(reload.data.layout).toEqual(layout);

      // Pinning through the thread endpoint updates the layout.
      const pinned = await client.request("POST", `/api/threads/${t2.id}/pin`, { pinned: true });
      expect(pinned.data.layout.pinnedThreadIds).toContain(t2.id);
      const unpinned = await client.request("POST", `/api/threads/${t2.id}/pin`, { pinned: false });
      expect(unpinned.data.layout.pinnedThreadIds).not.toContain(t2.id);
      await client.request("POST", `/api/threads/${t2.id}/pin`, { pinned: true });

      // Invalid pane types are dropped; stale IDs are cleaned after a thread is deleted.
      const invalidPane = await client.request("PUT", "/api/layout", { splitPane: { type: "bogus", refId: "x" } });
      expect(invalidPane.data.layout.splitPane).toBeNull();
      await client.request("PUT", "/api/layout", { splitPane: { type: "artifact", refId: art.id, title: "layout-note.txt" } });
      await client.request("DELETE", `/api/threads/${t2.id}`);
      const afterDelete = await client.request("GET", "/api/layout");
      expect(afterDelete.data.layout.pinnedThreadIds).not.toContain(t2.id);
      expect(afterDelete.data.layout.splitPane).toMatchObject({ type: "artifact", refId: art.id });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("Batch 2 Part 5 — voice, dictation and remote access", () => {
  it("speaks with browser and server providers, enforces cache ownership, redacts secrets and transcribes dictation with limits", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    const ttsRequests: any[] = [];
    const sttRequests: any[] = [];
    const mock: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      if (req.url?.endsWith("/audio/speech")) {
        const body = JSON.parse(raw.toString("utf8"));
        ttsRequests.push({ headers: req.headers, body });
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end(Buffer.alloc(256, 7));
        return;
      }
      if (req.url?.endsWith("/audio/transcriptions")) {
        sttRequests.push({ headers: req.headers, body: raw.toString("latin1") });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "hello from speech" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const mockUrl = `http://127.0.0.1:${(mock.address() as any).port}/v1`;
    const ttsKey = "sk-voice-secret-123456789";
    const sttKey = "sk-stt-secret-987654321";
    try {
      await client.setup();
      const botA = await client.createBot("Ada");
      const botB = await client.createBot("Grace");
      const status0 = await client.request("GET", "/api/tts/providers");
      expect(status0.data.providers.find((p: any) => p.id === "browser").ready).toBe(true);
      expect(status0.data.providers.find((p: any) => p.id === "openai").ready).toBe(false);
      expect(status0.data.stt.available).toBe(false);
      expect(JSON.stringify(status0.data)).not.toContain("apiKey");

      // No STT configured: clear setup error and browser fallback note.
      expect((await client.request("POST", "/api/dictation", { audioBase64: Buffer.from("abc").toString("base64"), mime: "audio/webm", durationMs: 1000 })).status).toBe(503);
      expect((await client.request("GET", "/api/dictation/status")).data.setup).toContain("Add an OpenAI-compatible");

      // Configure providers; keys are never echoed back.
      const setup = await client.request("PUT", "/api/tts/setup", { provider: "openai", apiKey: ttsKey, baseUrl: mockUrl, model: "tts-1" });
      expect(setup.status).toBe(200);
      expect(setup.data.providers.find((p: any) => p.id === "openai").ready).toBe(true);
      expect(JSON.stringify(setup.data)).not.toContain(ttsKey);
      const sttSetup = await client.request("PUT", "/api/stt/setup", { apiKey: sttKey, baseUrl: mockUrl, model: "whisper-1" });
      expect(sttSetup.status).toBe(200);
      expect(sttSetup.data.available).toBe(true);
      expect(JSON.stringify(sttSetup.data)).not.toContain(sttKey);
      expect((await client.request("PUT", "/api/tts/setup", { provider: "openai", baseUrl: "ftp://bad" })).status).toBe(400);

      // Voice profile validation and save.
      const profile = await client.request("PUT", `/api/bots/${botA.id}/voice`, { provider: "openai", voiceId: "alloy", speed: 1.1, pitch: 1.2, autoSpeak: true });
      expect(profile.status).toBe(200);
      expect(profile.data.profile).toMatchObject({ botId: botA.id, provider: "openai", voiceId: "alloy", speed: 1.1, pitch: 1.2, autoSpeak: true });
      expect((await client.request("PUT", `/api/bots/${botA.id}/voice`, { provider: "fake" })).status).toBe(400);
      expect((await client.request("PUT", `/api/bots/${botA.id}/voice`, { speed: 9 })).status).toBe(400);
      expect((await client.request("PUT", `/api/bots/${botA.id}/voice`, { pitch: 0.1 })).status).toBe(400);
      expect((await client.request("GET", `/api/bots/${botA.id}/voice`)).data.profile.autoSpeak).toBe(true);

      // Server speech: secrets are redacted before the provider call, audio is cached and owner-checked.
      const preview = await client.request("POST", "/api/tts/preview", { botId: botA.id, text: "Hello. Token is sk-secretkey1234567890 and password=hunter2" });
      expect(preview.status).toBe(200);
      const pv = preview.data.preview;
      expect(pv.mode).toBe("audio");
      expect(pv.provider).toBe("openai");
      expect(pv.costUsd).toBeGreaterThan(0);
      expect(pv.costLabel).toContain("estimated");
      expect(pv.note).toContain("redacted");
      expect(pv.audioUrl).toContain(`/api/tts/audio/`);
      expect(ttsRequests.length).toBe(1);
      expect(ttsRequests[0].body.input).toContain("[redacted]");
      expect(ttsRequests[0].body.input).not.toContain("sk-secretkey1234567890");
      expect(ttsRequests[0].body.input).not.toContain("hunter2");
      expect(ttsRequests[0].headers.authorization).toBe(`Bearer ${ttsKey}`);
      expect(ttsRequests[0].body.voice).toBe("alloy");
      const audio = await rawFetch(ctx.url, "GET", pv.audioUrl, { cookie: client.cookie });
      expect(audio.status).toBe(200);
      expect(audio.headers.get("content-type")).toBe("audio/mpeg");
      expect(audio.text.length).toBeGreaterThan(100);
      // Ownership checks: other bot, missing botId and expired cache entries.
      expect((await rawFetch(ctx.url, "GET", `/api/tts/audio/${pv.cacheId}?botId=${botB.id}`, { cookie: client.cookie })).status).toBe(403);
      expect((await rawFetch(ctx.url, "GET", `/api/tts/audio/${pv.cacheId}`, { cookie: client.cookie })).status).toBe(400);
      expect((await rawFetch(ctx.url, "GET", pv.audioUrl, {})).status).toBe(401);
      const cacheFile = join(ctx.dataDir, "tts-cache", `${pv.cacheId}.mp3`);
      expect(existsSync(cacheFile)).toBe(true);
      ctx.app.voice.db.prepare(`UPDATE speech_cache SET expires_at = ? WHERE id = ?`).run(Date.now() - 1000, pv.cacheId);
      expect((await rawFetch(ctx.url, "GET", pv.audioUrl, { cookie: client.cookie })).status).toBe(404);
      expect(existsSync(cacheFile)).toBe(false);

      // Browser speech returns text + voice settings after redaction and needs no provider.
      const beforeTts = ttsRequests.length;
      const browserProfile = await client.request("PUT", `/api/bots/${botA.id}/voice`, { provider: "browser", voiceId: "en-US-Female", speed: 0.9, pitch: 1.1, autoSpeak: false });
      expect(browserProfile.data.profile.provider).toBe("browser");
      const browserPreview = await client.request("POST", "/api/tts/preview", { botId: botA.id, text: "Secret sk-secretkey1234567890 here" });
      expect(browserPreview.status).toBe(200);
      expect(browserPreview.data.preview).toMatchObject({ mode: "browser", provider: "browser", costUsd: 0, costLabel: "browser speech is free", voiceId: "en-US-Female", speed: 0.9, pitch: 1.1 });
      expect(browserPreview.data.preview.text).toContain("[redacted]");
      expect(browserPreview.data.preview.text).not.toContain("sk-secretkey1234567890");
      expect(ttsRequests.length).toBe(beforeTts);
      const voiceTest = await client.request("POST", `/api/bots/${botA.id}/voice/test`, {});
      expect(voiceTest.status).toBe(200);
      expect(voiceTest.data.preview.mode).toBe("browser");

      // Missing server key gives an honest setup error instead of a fake call.
      await client.request("PUT", "/api/tts/setup", { provider: "openai", clearKey: true });
      await client.request("PUT", `/api/bots/${botA.id}/voice`, { provider: "openai" });
      const noKey = await client.request("POST", "/api/tts/preview", { botId: botA.id, text: "Hello" });
      expect(noKey.status).toBe(400);
      expect(noKey.data.error.message).toContain("No OpenAI speech key");
      expect(JSON.stringify(await client.request("GET", "/api/audit?action=voice"))).not.toContain(ttsKey);
      expect(JSON.stringify(await client.request("GET", "/api/audit?action=voice"))).not.toContain(sttKey);

      // Dictation: raw upload with limits, transcript returned for editing, audio and transcript not stored.
      const raw = await rawFetch(ctx.url, "POST", "/api/dictation", {
        headers: { "Content-Type": "application/octet-stream", "x-audio-mime": "audio/webm", "x-audio-language": "en", "x-audio-duration-ms": "30000" },
        body: Buffer.from("fake-audio-bytes"),
        cookie: client.cookie,
        csrf: client.csrf,
      });
      expect(raw.status).toBe(200);
      expect(raw.data.transcript).toBe("hello from speech");
      expect(raw.data.audioDeleted).toBe(true);
      expect(raw.data.storedTranscript).toBe(false);
      expect(raw.data.costUsd).toBeGreaterThan(0);
      expect(raw.data.costLabel).toContain("estimated");
      expect(sttRequests.length).toBe(1);
      expect(sttRequests[0].headers.authorization).toBe(`Bearer ${sttKey}`);
      expect(sttRequests[0].body).toContain('name="model"');
      expect(sttRequests[0].body).toContain("whisper-1");
      expect(sttRequests[0].body).toContain("fake-audio-bytes");
      const diskFiles = listFiles(ctx.dataDir);
      expect(diskFiles.some((f) => f.endsWith(".webm"))).toBe(false);
      const jobs = await client.request("GET", "/api/dictation/jobs");
      expect(jobs.data.jobs.some((j: any) => j.status === "done" && j.provider === "openai-compatible")).toBe(true);
      expect(jobs.data.jobs.some((j: any) => j.status === "unavailable")).toBe(true);
      expect(JSON.stringify(jobs.data.jobs)).not.toContain("hello from speech");
      expect(JSON.stringify(jobs.data.jobs)).not.toContain("fake-audio-bytes");

      // Input limits.
      expect((await client.request("POST", "/api/dictation", { audioBase64: Buffer.from("x").toString("base64"), mime: "audio/webm", durationMs: 130000 })).status).toBe(400);
      expect((await client.request("POST", "/api/dictation", { audioBase64: Buffer.from("x").toString("base64"), mime: "text/plain", durationMs: 1000 })).status).toBe(400);
      expect((await client.request("POST", "/api/dictation", { audioBase64: "", mime: "audio/webm", durationMs: 1000 })).status).toBe(400);
      const tooBig = await rawFetch(ctx.url, "POST", "/api/dictation", { headers: { "Content-Type": "application/octet-stream", "x-audio-mime": "audio/webm" }, body: Buffer.alloc(26 * 1024 * 1024), cookie: client.cookie, csrf: client.csrf });
      expect(tooBig.status).toBe(413);
      // Mutating dictation without CSRF is rejected.
      const noCsrf = await rawFetch(ctx.url, "POST", "/api/dictation", { headers: { "Content-Type": "application/octet-stream", "x-audio-mime": "audio/webm" }, body: Buffer.from("abc"), cookie: client.cookie });
      expect(noCsrf.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      await ctx.cleanup();
    }
  });

  it("diagnoses remote access, trusts forwarded headers only from configured proxies, secures cookies and enforces origins and CORS", async () => {
    const ctx = await startTestApp();
    const client = new TestClient(ctx.url);
    try {
      await client.setup();
      const bot = await client.createBot("Ada");
      const cfg0 = await client.request("GET", "/api/settings/remote-access");
      expect(cfg0.status).toBe(200);
      expect(cfg0.data.config).toMatchObject({ bindHost: "127.0.0.1", localOnly: true, httpsReady: false, trustedProxies: [], allowedOrigins: [] });
      expect(cfg0.data.config.warnings.join(" ")).toContain("local-only");
      const diag0 = await client.request("GET", "/api/diagnostics/remote-access");
      expect(diag0.status).toBe(200);
      expect(diag0.data.testLinks.localOnly).toBe(true);
      expect(diag0.data.testLinks.app).toMatch(/^http:\/\/127\.0\.0\.1:/);
      expect(diag0.data.instructions.tailscale).toContain("tailscale serve");
      expect(diag0.data.instructions.caddy).toContain("reverse_proxy 127.0.0.1:");
      expect(diag0.data.instructions.nginx).toContain("X-Forwarded-Proto");
      expect(diag0.data.instructions.firewall).toContain("Do not expose");
      expect(diag0.data.checks.some((c: any) => c.id === "robots" && c.status === "ok")).toBe(true);
      expect(diag0.data.checks.some((c: any) => c.id === "public-url" && c.status === "warn")).toBe(true);
      expect(JSON.stringify(diag0.data)).not.toContain("privateKey");

      // Validation.
      expect((await client.request("PUT", "/api/settings/remote-access", { publicUrl: "ftp://crew.example.com" })).status).toBe(400);
      expect((await client.request("PUT", "/api/settings/remote-access", { publicUrl: "https://user:pass@crew.example.com" })).status).toBe(400);
      expect((await client.request("PUT", "/api/settings/remote-access", { trustedProxies: "not-an-ip" })).status).toBe(400);
      expect((await client.request("PUT", "/api/settings/remote-access", { allowedOrigins: "not an origin" })).status).toBe(400);

      // http public URL is stored with a warning but is never used for public links.
      const httpCfg = await client.request("PUT", "/api/settings/remote-access", { publicUrl: "http://crew.example.com" });
      expect(httpCfg.status).toBe(200);
      expect(httpCfg.data.config.httpsReady).toBe(false);
      expect(httpCfg.data.config.warnings.join(" ")).toContain("http");
      expect(ctx.app.store.getSetting("remote.public_base_url")).toBe("");
      expect(ctx.app.remote.publicBaseUrl()).toBeNull();
      const diagHttp = await client.request("GET", "/api/diagnostics/remote-access");
      expect(diagHttp.data.testLinks.localOnly).toBe(true);
      expect(diagHttp.data.testLinks.app).toBe(ctx.app.remote.localBaseUrl());

      // Valid https public URL + trusted proxies + allowed origins.
      const saved = await client.request("PUT", "/api/settings/remote-access", {
        publicUrl: "https://crew.example.com/",
        trustedProxies: "127.0.0.1, 10.0.0.0/8",
        allowedOrigins: "https://app.example.com",
      });
      expect(saved.status).toBe(200);
      expect(saved.data.config).toMatchObject({ publicUrl: "https://crew.example.com", httpsReady: true, localOnly: false, trustedProxies: ["127.0.0.1", "10.0.0.0/8"], allowedOrigins: ["https://app.example.com"] });
      expect(ctx.app.store.getSetting("remote.public_base_url")).toBe("https://crew.example.com");
      const diag = await client.request("GET", "/api/diagnostics/remote-access");
      expect(diag.data.testLinks.localOnly).toBe(false);
      expect(diag.data.testLinks.app).toBe("https://crew.example.com");
      expect(diag.data.testLinks.botApi).toBe("https://crew.example.com/api/v1");
      expect(diag.data.checks.find((c: any) => c.id === "public-url").status).toBe("ok");

      // Proxy spoofing: direct requests to the server ignore forwarded headers.
      const direct = await rawFetch(ctx.url, "GET", "/api/settings/remote-access", {
        cookie: client.cookie,
        headers: { Origin: `http://127.0.0.1:${new URL(ctx.url).port}`, "X-Forwarded-For": "203.0.113.50", "X-Forwarded-Host": "crew.example.com", "X-Forwarded-Proto": "https" },
      });
      expect(direct.status).toBe(200);
      const directInfo = ctx.app.remote.resolveClient({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.50", "x-forwarded-proto": "https", "x-forwarded-host": "crew.example.com", host: "127.0.0.1:8799" } } as any);
      // The loopback proxy is trusted here, so the forwarded chain is honored.
      expect(directInfo.clientIp).toBe("203.0.113.50");
      expect(directInfo.proto).toBe("https");
      expect(directInfo.secure).toBe(true);
      expect(directInfo.viaTrustedProxy).toBe(true);
      expect(directInfo.host).toBe("crew.example.com");
      // An untrusted peer is never affected by forwarded headers.
      const savedNoProxy = await client.request("PUT", "/api/settings/remote-access", { trustedProxies: "10.1.2.3" });
      expect(savedNoProxy.data.config.trustedProxies).toEqual(["10.1.2.3"]);
      const untrusted = ctx.app.remote.resolveClient({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "203.0.113.50", "x-forwarded-proto": "https", "x-forwarded-host": "crew.example.com", host: "127.0.0.1:8799" } } as any);
      expect(untrusted.viaTrustedProxy).toBe(false);
      expect(untrusted.clientIp).toBe("127.0.0.1");
      expect(untrusted.proto).toBe("http");
      expect(untrusted.host).toBe("127.0.0.1:8799");
      // Restore trusted loopback proxy.
      await client.request("PUT", "/api/settings/remote-access", { trustedProxies: "127.0.0.1" });

      // Secure cookie only when a trusted proxy reports https.
      const loginSecure = await rawFetch(ctx.url, "POST", "/api/auth/login", {
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.9", "X-Forwarded-Proto": "https" },
        body: JSON.stringify({ password: "correct-horse-battery" }),
      });
      expect(loginSecure.status).toBe(200);
      expect(loginSecure.headers.get("set-cookie") ?? "").toContain("Secure");
      const loginPlain = await rawFetch(ctx.url, "POST", "/api/auth/login", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "correct-horse-battery" }),
      });
      expect(loginPlain.status).toBe(200);
      expect(loginPlain.headers.get("set-cookie") ?? "").not.toContain("Secure");

      // Origin checks for cookie APIs.
      const localOrigin = `http://127.0.0.1:${new URL(ctx.url).port}`;
      const evil = await rawFetch(ctx.url, "PUT", "/api/layout", { headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ sidebarWidth: 300 }), cookie: client.cookie, csrf: client.csrf });
      expect(evil.status).toBe(403);
      const sameOrigin = await rawFetch(ctx.url, "PUT", "/api/layout", { headers: { "Content-Type": "application/json", Origin: localOrigin }, body: JSON.stringify({ sidebarWidth: 300 }), cookie: client.cookie, csrf: client.csrf });
      expect(sameOrigin.status).toBe(200);
      const allowedOrigin = await rawFetch(ctx.url, "PUT", "/api/layout", { headers: { "Content-Type": "application/json", Origin: "https://app.example.com" }, body: JSON.stringify({ sidebarWidth: 310 }), cookie: client.cookie, csrf: client.csrf });
      expect(allowedOrigin.status).toBe(200);
      const badSse = await rawFetch(ctx.url, "GET", "/api/events", { headers: { Origin: "https://evil.example" }, cookie: client.cookie });
      expect(badSse.status).toBe(403);

      // CORS preflight is allowlisted for the public Bot API only.
      const preflightOk = await rawFetch(ctx.url, "OPTIONS", `/api/v1/bots/${bot.id}/messages`, { headers: { Origin: "https://app.example.com", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, idempotency-key" } });
      expect(preflightOk.status).toBe(204);
      expect(preflightOk.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
      expect(preflightOk.headers.get("access-control-allow-headers")).toContain("Idempotency-Key");
      const preflightBad = await rawFetch(ctx.url, "OPTIONS", `/api/v1/bots/${bot.id}/messages`, { headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
      expect(preflightBad.status).toBe(204);
      expect(preflightBad.headers.get("access-control-allow-origin")).toBeNull();

      // Robots header on app and API responses.
      const health = await rawFetch(ctx.url, "GET", "/api/health");
      expect(health.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      const html = await rawFetch(ctx.url, "GET", "/");
      expect(html.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    } finally {
      await ctx.cleanup();
    }
  });
});
