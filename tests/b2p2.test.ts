import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sanitizeMcpAppHtml } from "../server/connectors.ts";
import { TestClient, startTestApp, waitFor } from "./helpers.ts";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string, url: URL) => void | Promise<void>;

async function startMockHttp(handler: Handler) {
  const requests: { method: string; path: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ method: req.method ?? "GET", path: url.pathname + url.search, headers: req.headers, body });
    try {
      await handler(req, res, body, url);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

function jsonRes(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

const TEAM_MD = `---
format: opencrew-team
version: 1
name: Atlas Team
description: Small research team for tests
departments:
  - key: research
    name: Research
    description: Finds facts
bots:
  - key: scout
    name: Scout
    role: Researcher
    description: Finds sources
    department: research
    tools: [web_search]
skills:
  - key: brief
    name: Brief
    description: Short brief
    content: Write a short brief with sources.
    bots: [scout]
routines:
  - name: Morning brief
    schedule: "0 9 * * 1-5"
    prompt: Summarize overnight news.
    bot: scout
rooms:
  - name: Newsroom
    members: [scout]
connectors:
  - name: GitHub
    note: Connect later
---
# Atlas Team
`;

describe("Batch 2 Part 2 — knowledge, research and integrations", () => {
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let mock: Awaited<ReturnType<typeof startMockHttp>>;
  let vaultDir: string;
  let tokenBody: Record<string, unknown> = {};
  let echoHeaders: IncomingMessage["headers"] = {};
  let echoBody = "";

  beforeAll(async () => {
    mock = await startMockHttp(async (req, res, body, url) => {
      if (url.pathname === "/page1") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><head><title>OpenCrew Launch</title><meta name=\"author\" content=\"Ada\"></head><body><article><h1>OpenCrew Launch</h1><p>OpenCrew ships the knowledge release on Friday, December 18, 2026. The release includes vault notes, connector actions and research reports.</p><p>Teams can search shared notes and keep source citations for every claim.</p></article></body></html>");
        return;
      }
      if (url.pathname === "/page2") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><head><title>Launch Checklist</title></head><body><main><p>The launch checklist confirms that the knowledge release ships on Friday, December 18, 2026 with rollback steps and named owners.</p><p>Every action item has a due date and a test record.</p></main></body></html>");
        return;
      }
      if (url.pathname === "/redirect-ok") {
        res.writeHead(302, { Location: "/page2" });
        res.end();
        return;
      }
      if (url.pathname === "/redirect-bad") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (url.pathname === "/search") {
        jsonRes(res, 200, {
          results: [
            { title: "OpenCrew Launch", url: `${mock.base}/page1`, content: "OpenCrew ships the knowledge release on Friday.", published_date: "2026-12-18T08:00:00Z" },
            { title: "Launch Checklist", url: `${mock.base}/page2`, content: "The launch checklist confirms the release date.", published_date: "2026-12-18T09:00:00Z" },
          ],
        });
        return;
      }
      if (url.pathname === "/2/tweets/search/recent") {
        if (req.headers.authorization !== "Bearer x-secret-token-123") {
          jsonRes(res, 401, { title: "Unauthorized" });
          return;
        }
        jsonRes(res, 200, {
          data: [
            { id: "123456", author_id: "u1", text: "OpenCrew knowledge release is live today with research reports.", created_at: "2026-12-18T10:00:00Z" },
          ],
          includes: { users: [{ id: "u1", username: "opencrew", name: "OpenCrew" }] },
        });
        return;
      }
      if (url.pathname === "/secrets") {
        if (req.headers.authorization !== "Bearer bw-token-123") {
          jsonRes(res, 401, { message: "bad token" });
          return;
        }
        jsonRes(res, 200, { data: [{ id: "sec-1", key: "MOCK_API_KEY", value: "mock-bitwarden-secret-value", revisionDate: "2026-12-01T00:00:00Z" }] });
        return;
      }
      if (url.pathname === "/echo") {
        echoHeaders = req.headers;
        echoBody = body;
        jsonRes(res, 200, { ok: true, received: JSON.parse(body || "{}"), auth: req.headers.authorization ?? null });
        return;
      }
      if (url.pathname === "/authorize") {
        jsonRes(res, 200, { authorize: true });
        return;
      }
      if (url.pathname === "/token") {
        const params = new URLSearchParams(body);
        tokenBody = Object.fromEntries(params.entries());
        jsonRes(res, 200, { access_token: "oauth-access-token-1", refresh_token: "oauth-refresh-1", expires_in: 3600, token_type: "Bearer", scope: "read" });
        return;
      }
      if (url.pathname === "/v1/audio/transcriptions") {
        if (req.headers.authorization !== "Bearer stt-secret-key") {
          jsonRes(res, 401, { error: { message: "bad key" } });
          return;
        }
        jsonRes(res, 200, { text: "[00:00:01] Alice: We decided to ship version two.\n[00:00:04] Bob: Alice will send the release notes by Wednesday.\n" });
        return;
      }
      jsonRes(res, 404, { error: "not found" });
    });
    ctx = await startTestApp();
    client = new TestClient(ctx.url);
    await client.setup();
    vaultDir = mkdtempSync(join(tmpdir(), "opencrew-vault-"));
  });

  afterAll(async () => {
    await ctx.cleanup();
    await mock.close();
    rmSync(vaultDir, { recursive: true, force: true });
  });

  it("imports, previews and exports team Markdown with validation, secret rejection and paused routines", async () => {
    const preview = await client.request("POST", "/api/teams/import/preview", { markdown: TEAM_MD });
    expect(preview.status).toBe(200);
    expect(preview.data.plan.valid).toBe(true);
    expect(preview.data.plan.departments[0].name).toBe("Research");
    expect(preview.data.plan.bots[0].name).toBe("Scout");
    expect(preview.data.plan.warnings.join(" ")).toContain("paused");

    const bad = await client.request("POST", "/api/teams/import/preview", { markdown: "---\nformat: opencrew-team\nversion: 1\nname: Bad\nbots:\n  - name: Bad Bot\n    role: Helper\n    api_key: sk-should-not-be-here\n---\n" });
    expect(bad.status).toBe(200);
    expect(bad.data.plan.valid).toBe(false);
    expect(JSON.stringify(bad.data.plan.errors)).toContain("credentials");

    const broken = await client.request("POST", "/api/teams/import/preview", { markdown: "---\nformat: opencrew-team\nversion: 1\nname: Broken\nbots:\n  - name: One\n    role: Helper\n    role: Again\n---\n" });
    expect(broken.data.plan.valid).toBe(false);
    expect(broken.data.plan.errors.length).toBeGreaterThan(0);
    expect(broken.data.plan.errors[0].message).toContain("Duplicate");
    expect(broken.data.plan.errors[0].line).toBeGreaterThan(1);

    const imported = await client.request("POST", "/api/teams/import", { markdown: TEAM_MD });
    expect(imported.status).toBe(201);
    expect(JSON.stringify(imported.data)).toContain("paused");
    const bots = await client.request("GET", "/api/bots");
    expect(bots.data.bots.some((b: any) => b.name === "Scout")).toBe(true);
    const receipts = await client.request("GET", "/api/teams/imports");
    expect(receipts.data.imports.length).toBe(1);
    expect((await client.request("GET", `/api/teams/imports/${imported.data.receipt.id}`)).status).toBe(200);

    // Duplicate import gets name suffixes and does not fail.
    const again = await client.request("POST", "/api/teams/import", { markdown: TEAM_MD });
    expect(again.status).toBe(201);
    const bots2 = await client.request("GET", "/api/bots");
    expect(bots2.data.bots.filter((b: any) => b.name.startsWith("Scout")).length).toBeGreaterThanOrEqual(1);

    // Export and re-import a package.
    const exported = await client.request("GET", "/api/teams/team/export");
    expect(exported.status).toBe(200);
    const pkg = exported.data.package;
    expect(pkg.manifest.excluded.length).toBeGreaterThan(0);
    expect(Buffer.from(pkg.zipBase64, "base64").length).toBeGreaterThan(20);
    const reimport = await client.request("POST", "/api/teams/import/package", { zipBase64: pkg.zipBase64 });
    expect(reimport.status).toBe(201);
    expect(reimport.data.plan.valid).toBe(true);

    // Tampered package gets rejected.
    const badFiles = [...pkg.files, { path: "../evil.md", content: "x" }];
    expect((await client.request("POST", "/api/teams/import/package", { files: badFiles })).status).toBe(400);

    // Share link: public snapshot, import, revoke.
    const link = await client.request("POST", "/api/share-links", { scope: "team", targetId: null, label: "Public team", expiresInHours: 24 });
    expect(link.status).toBe(201);
    expect(link.data.shareLink.localOnly).toBe(true);
    expect(link.data.shareLink.url).toContain("/api/share-links/public/");
    const token = link.data.shareLink.token;
    const anon = new TestClient(ctx.url);
    const pub = await anon.request("GET", `/api/share-links/public/${token}`);
    expect(pub.status).toBe(200);
    expect(pub.data.share.readOnly).toBe(true);
    expect(pub.data.share.files.some((f: any) => f.path === "team.md")).toBe(true);
    const fromLink = await client.request("POST", `/api/share-links/${link.data.shareLink.id}/import`);
    expect(fromLink.status).toBe(201);
    const revoked = await client.request("DELETE", `/api/share-links/${link.data.shareLink.id}`);
    expect(revoked.status).toBe(200);
    expect((await anon.request("GET", `/api/share-links/public/${token}`)).status).toBe(404);
    expect((await client.request("POST", `/api/share-links/${link.data.shareLink.id}/import`)).status).toBe(410);
    // Auth and CSRF still guard the new routes.
    expect((await anon.request("GET", "/api/vault/items")).status).toBe(401);
    expect((await client.request("POST", "/api/vault/items", { name: "No CSRF", value: "x" }, { csrf: false })).status).toBe(403);
  });

  it("stores vault items with scopes, rotates secrets, tests and resolves Bitwarden Secrets Manager and CLI modes", async () => {
    const created = await client.request("POST", "/api/vault/items", { name: "Deploy token", scope: "workspace", value: "vault-secret-value-1", description: "CI token" });
    expect(created.status).toBe(201);
    const item = created.data.item;
    expect(item.name).toBe("Deploy token");
    expect(JSON.stringify(created.data)).not.toContain("vault-secret-value-1");
    const tested = await client.request("POST", `/api/vault/items/${item.id}/test`);
    expect(tested.status).toBe(200);
    expect(tested.data.result.configured).toBe(true);
    expect(JSON.stringify(tested.data)).not.toContain("vault-secret-value-1");
    const rotated = await client.request("POST", `/api/vault/items/${item.id}/rotate`, { value: "vault-secret-value-2" });
    expect(rotated.status).toBe(200);
    expect(JSON.stringify(rotated.data)).not.toContain("vault-secret-value-2");
    expect((await client.request("PATCH", `/api/vault/items/${item.id}`, { name: "Deploy token 2" })).data.item.name).toBe("Deploy token 2");
    // Invalid scope rejected.
    expect((await client.request("POST", "/api/vault/items", { name: "Bad", scope: "root", value: "x" })).status).toBe(400);
    // Bot resolution respects ACL scope.
    const scopedBot = await client.createBot("Vault Bot");
    const scopeItem = await client.request("POST", "/api/vault/items", { name: "Bot key", scope: "bot", scopeId: scopedBot.id, value: "bot-only-secret" });
    expect(scopeItem.status).toBe(201);
    const otherBot = await client.createBot("Other Bot");
    expect(() => ctx.app.vaultCenter.resolveForBot(scopedBot.id, "Bot key")).not.toThrow();
    expect(() => ctx.app.vaultCenter.resolveForBot(otherBot.id, "Bot key")).toThrow();
    expect(JSON.stringify((await client.request("GET", "/api/vault/items")).data)).not.toContain("bot-only-secret");
    expect((await client.request("DELETE", `/api/vault/items/${item.id}`)).status).toBe(200);

    // Bitwarden Secrets Manager against a loopback mock.
    const bw = await client.request("POST", "/api/vault/bitwarden/connect", { name: "Mock BW", mode: "secrets_manager", serverUrl: mock.base, token: "bw-token-123" });
    expect(bw.status).toBe(201);
    expect(JSON.stringify(bw.data)).not.toContain("bw-token-123");
    const bwTest = await client.request("POST", `/api/vault/bitwarden/${bw.data.connection.id}/test`);
    expect(bwTest.status).toBe(200);
    expect(bwTest.data.connection.status).toBe("healthy");
    const bwItems = await client.request("GET", `/api/vault/bitwarden/items?connectionId=${bw.data.connection.id}`);
    expect(bwItems.status).toBe(200);
    expect(bwItems.data.items.length).toBe(1);
    expect(bwItems.data.items[0].key).toBe("MOCK_API_KEY");
    expect(JSON.stringify(bwItems.data)).not.toContain("mock-bitwarden-secret-value");
    const mapped = await client.request("POST", `/api/vault/bitwarden/items/sec-1/map`, { connectionId: bw.data.connection.id, name: "Mapped key", scope: "workspace" });
    expect(mapped.status).toBe(201);
    expect(mapped.data.item.provider).toBe("bitwarden");
    expect(JSON.stringify(mapped.data)).not.toContain("mock-bitwarden-secret-value");
    // Bad token becomes auth_needed, not a crash.
    const badBw = await client.request("POST", "/api/vault/bitwarden/connect", { name: "Bad BW", mode: "secrets_manager", serverUrl: mock.base, token: "wrong-token" });
    const badTest = await client.request("POST", `/api/vault/bitwarden/${badBw.data.connection.id}/test`);
    expect(badTest.data.connection.status).toBe("auth_needed");
    expect((await client.request("DELETE", `/api/vault/bitwarden/${bw.data.connection.id}`)).status).toBe(200);

    // Bitwarden CLI mode uses a fake bw binary.
    const fakeBin = join(tmpdir(), `opencrew-fake-bw-${Date.now()}.cmd`);
    writeFileSync(fakeBin, [
      "@echo off",
      "if \"%1\"==\"--version\" (echo 2026.1.0 & exit /b 0)",
      "if \"%1\"==\"status\" (echo {\"status\":\"unauthenticated\"} & exit /b 0)",
      "if \"%1\"==\"login\" (echo logged-in-session & exit /b 0)",
      "if \"%1\"==\"unlock\" (echo cli-session-token & exit /b 0)",
      "if \"%1\"==\"list\" (echo [{\"id\":\"cli-1\",\"name\":\"CLI Key\",\"login\":{\"password\":\"cli-secret-value\"}}] & exit /b 0)",
      "exit /b 1",
      "",
    ].join("\r\n"), "utf8");
    await client.request("PUT", "/api/settings", { "bitwarden.bin": fakeBin });
    const cliBw = await client.request("POST", "/api/vault/bitwarden/connect", { name: "CLI BW", mode: "cli", email: "owner@example.com", password: "cli-password-1" });
    expect(cliBw.status).toBe(201);
    const cliTest = await client.request("POST", `/api/vault/bitwarden/${cliBw.data.connection.id}/test`);
    if (cliTest.data.connection.status === "cli_missing") {
      // Fake script could not run on this host; keep the reason honest.
      expect(cliTest.data.connection.lastError.length).toBeGreaterThan(0);
    } else {
      expect(cliTest.data.connection.status).toBe("healthy");
      const list = await client.request("GET", `/api/vault/bitwarden/${cliBw.data.connection.id}/items`);
      expect(list.data.items[0].key).toBe("CLI Key");
      expect(JSON.stringify(list.data)).not.toContain("cli-secret-value");
    }
    rmSync(fakeBin, { force: true });
  });

  it("extracts meeting notes, edits them, creates tasks, saves an artifact and transcribes audio through a mock STT server", async () => {
    const unavailable = await client.request("POST", "/api/meetings/anything/live-join", {});
    expect(unavailable.status).toBe(400);
    const settings = await client.request("GET", "/api/meetings/settings");
    expect(settings.data.settings.liveJoin.available).toBe(false);
    expect(settings.data.settings.calendar.available).toBe(false);
    expect(settings.data.settings.stt.configured).toBe(false);

    const transcript = [
      "[00:00:05] Alice: We decided to launch the beta on Friday.",
      "[00:00:20] Bob: Alice will send the release notes by Wednesday.",
      "[00:00:35] Alice: Risk: the payment provider may fail under load.",
      "[00:00:50] Bob: Do we have a rollback plan?",
    ].join("\n");
    const created = await client.request("POST", "/api/meetings", { title: "Launch sync", transcript, participants: ["Alice", "Bob"] });
    expect(created.status).toBe(201);
    const meeting = created.data.meeting;
    expect(meeting.decisions.length).toBeGreaterThanOrEqual(1);
    expect(meeting.actionItems.length).toBeGreaterThanOrEqual(1);
    expect(meeting.actionItems[0].owner).toBe("Alice");
    expect(meeting.risks.length).toBeGreaterThanOrEqual(1);
    expect(meeting.openQuestions.length).toBeGreaterThanOrEqual(1);

    const edited = await client.request("PUT", `/api/meetings/${meeting.id}/notes`, { summary: "Edited summary", decisions: [{ text: "Ship Friday", quote: "", timestamp: "00:00:05", speaker: "Alice" }] });
    expect(edited.status).toBe(200);
    expect(edited.data.meeting.summary).toBe("Edited summary");

    const tasks = await client.request("POST", `/api/meetings/${meeting.id}/tasks`, {});
    expect(tasks.status).toBe(201);
    expect(tasks.data.tasks.length).toBeGreaterThanOrEqual(1);

    const art = await client.request("POST", `/api/meetings/${meeting.id}/artifact`, {});
    expect(art.status).toBe(201);
    expect(art.data.artifact || art.data.artifactId).toBeTruthy();

    // STT setup + transcription.
    const configured = await client.request("PUT", "/api/meetings/settings", { sttBaseUrl: `${mock.base}/v1`, sttModel: "whisper-1", sttKey: "stt-secret-key" });
    expect(configured.status).toBe(200);
    expect(configured.data.settings.stt.configured).toBe(true);
    expect(JSON.stringify(configured.data)).not.toContain("stt-secret-key");
    const audioMeeting = await client.request("POST", "/api/meetings", { title: "Recorded call", extract: false });
    const transcribed = await client.request("POST", `/api/meetings/${audioMeeting.data.meeting.id}/transcribe`, { base64: Buffer.from("fake-audio-bytes").toString("base64"), filename: "call.mp3", mime: "audio/mpeg" });
    expect(transcribed.status).toBe(200);
    expect(transcribed.data.meeting.transcript).toContain("version two");
    expect(transcribed.data.meeting.decisions.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(transcribed.data)).not.toContain("stt-secret-key");
    const sttCalls = mock.requests.filter((r) => r.path === "/v1/audio/transcriptions");
    expect(sttCalls.length).toBe(1);
    expect(sttCalls[0].headers.authorization).toBe("Bearer stt-secret-key");
    await client.request("PUT", "/api/meetings/settings", { clearSttKey: true });
  });

  it("blocks SSRF, fetches pages with pinned redirects, searches, and returns real-time results with X and source metadata", async () => {
    // Default policy: loopback is blocked and metadata always is.
    expect((await client.request("POST", "/api/fetch", { url: `${mock.base}/page1` })).status).toBe(400);
    expect((await client.request("POST", "/api/fetch", { url: "http://169.254.169.254/latest/meta-data/" })).status).toBe(400);
    expect((await client.request("POST", "/api/fetch", { url: "file:///etc/passwd" })).status).toBe(400);
    expect((await client.request("POST", "/api/fetch", { url: "http://[::1]:1/" })).status).toBe(400);

    const set = await client.request("PUT", "/api/research/settings", { allowLocalUrls: "loopback", searchProvider: "none" });
    expect(set.status).toBe(200);
    expect(set.data.settings.allowLocalUrls).toBe("loopback");

    // Search without provider reports setup, not fake results.
    const noSearch = await client.request("GET", "/api/research/search?q=friday");
    expect(noSearch.status).toBe(200);
    expect(noSearch.data.setupRequired).toBe(true);
    expect(noSearch.data.results).toEqual([]);

    // Fetch works, saves an artifact, and blocks redirects to metadata.
    const fetched = await client.request("POST", "/api/fetch", { url: `${mock.base}/page1`, save: true });
    expect(fetched.status).toBe(200);
    expect(fetched.data.fetch.title).toBe("OpenCrew Launch");
    expect(fetched.data.fetch.text).toContain("knowledge release");
    expect(fetched.data.fetch.artifactId).toBeTruthy();
    const second = await client.request("POST", "/api/fetch", { url: `${mock.base}/page1` });
    expect(second.status).toBe(200);
    const redirOk = await client.request("POST", "/api/fetch", { url: `${mock.base}/redirect-ok` });
    expect(redirOk.status).toBe(200);
    expect(redirOk.data.fetch.title).toBe("Launch Checklist");
    const redirBad = await client.request("POST", "/api/fetch", { url: `${mock.base}/redirect-bad` });
    expect(redirBad.status).toBe(400);
    expect((await client.request("POST", "/api/fetch", { url: "http://10.0.0.1/" })).status).toBe(400);
    const sources = await client.request("GET", "/api/web/sources");
    expect(sources.data.sources.length).toBeGreaterThanOrEqual(1);
    expect(sources.data.sources.some((s: any) => s.url.includes("/page1"))).toBe(true);

    // SearXNG over loopback.
    const searchCfg = await client.request("PUT", "/api/research/settings", { searchProvider: "searxng", searchBaseUrl: mock.base });
    expect(searchCfg.status).toBe(200);
    expect(searchCfg.data.settings.setup.search.configured).toBe(true);
    const search = await client.request("GET", "/api/research/search?q=friday");
    expect(search.status).toBe(200);
    expect(search.data.setupRequired).toBe(false);
    expect(search.data.results.length).toBe(2);
    expect(search.data.results[0].provider).toBe("searxng");

    // Brave key is never returned.
    const brave = await client.request("PUT", "/api/research/settings", { searchProvider: "brave", searchKey: "brave-secret-key-1", searchBaseUrl: mock.base });
    expect(brave.status).toBe(200);
    expect(brave.data.settings.searchKeyConfigured).toBe(true);
    expect(JSON.stringify(brave.data)).not.toContain("brave-secret-key-1");
    expect((await client.request("PUT", "/api/research/settings", { searchBaseUrl: "ftp://bad" })).status).toBe(400);

    // X requires opt-in + token, uses official API only.
    await client.request("PUT", "/api/research/settings", { searchProvider: "searxng", searchBaseUrl: mock.base, xEnabled: true, xBaseUrl: mock.base, xToken: "x-secret-token-123" });
    const rt = await client.request("GET", "/api/realtime?q=OpenCrew%20release&freshness=any");
    expect(rt.status).toBe(200);
    expect(rt.data.results.some((r: any) => r.provider === "x")).toBe(true);
    expect(rt.data.results.some((r: any) => r.provider === "searxng")).toBe(true);
    expect(rt.data.results.every((r: any) => r.fetchedAt && r.url)).toBe(true);
    expect(JSON.stringify(rt.data)).not.toContain("x-secret-token-123");
    // Freshness filter excludes old items when window is too narrow (mock items are dated Dec 18, 2026; date is Dec 20, 2026).
    const fresh = await client.request("GET", "/api/realtime?q=OpenCrew%20release&freshness=1h");
    expect(fresh.status).toBe(200);
    expect(fresh.data.results.length).toBe(0);
    const xCalls = mock.requests.filter((r) => r.path.startsWith("/2/tweets/search/recent"));
    expect(xCalls[xCalls.length - 1].headers.authorization).toBe("Bearer x-secret-token-123");
  });

  it("runs the research engine with seed URLs to a cited report artifact and supports stop/resume controls", async () => {
    await client.request("PUT", "/api/research/settings", { allowLocalUrls: "loopback", searchProvider: "searxng", searchBaseUrl: mock.base, xEnabled: false });
    const created = await client.request("POST", "/api/research/runs", { question: "When does the OpenCrew knowledge release ship?", seedUrls: [`${mock.base}/page2`, `${mock.base}/page1`], budget: { maxSources: 2, maxQueries: 1, maxFetch: 2 } });
    expect(created.status).toBe(201);
    const runId = created.data.run.id;
    const started = await client.request("POST", `/api/research/runs/${runId}/start`, {});
    expect(started.status).toBe(200);
    await waitFor(async () => {
      const r = await client.request("GET", `/api/research/runs/${runId}`);
      return ["completed", "failed"].includes(r.data.run.status);
    }, 10000, "research run to finish");
    const done = await client.request("GET", `/api/research/runs/${runId}`);
    expect(done.data.run.status).toBe("completed");
    expect(done.data.run.sources.length).toBeGreaterThanOrEqual(1);
    expect(done.data.run.claims.length).toBeGreaterThanOrEqual(1);
    expect(done.data.run.claims.every((c: any) => Array.isArray(c.sourceIds) && c.sourceIds.length > 0)).toBe(true);
    expect(done.data.run.report.toLowerCase()).toContain("sources");
    const artifactId = done.data.run.artifactId;
    expect(artifactId).toBeTruthy();
    const art = await client.request("GET", `/api/artifacts/${artifactId}`);
    expect(art.status).toBe(200);
    const list = await client.request("GET", `/api/research/runs`);
    expect(list.data.runs.some((r: any) => r.id === runId)).toBe(true);
    const srcs = await client.request("GET", `/api/research/sources?runId=${runId}`);
    expect(srcs.data.sources.length).toBeGreaterThanOrEqual(1);
    expect(srcs.data.sources[0].contentHash.length).toBe(64);

    // Seed URLs without a search provider still work.
    await client.request("PUT", "/api/research/settings", { searchProvider: "none" });
    const seedOnly = await client.request("POST", "/api/research/runs", { question: "List the launch steps.", seedUrls: [`${mock.base}/page1`], budget: { maxSources: 1 }, autoStart: true });
    expect(seedOnly.status).toBe(201);
    await waitFor(async () => {
      const r = await client.request("GET", `/api/research/runs/${seedOnly.data.run.id}`);
      return ["completed", "failed"].includes(r.data.run.status);
    }, 10000, "seed-only research run");
    expect((await client.request("GET", `/api/research/runs/${seedOnly.data.run.id}`)).data.run.status).toBe("completed");

    // Run with no provider and no seed URLs fails honestly.
    const failedRun = await client.request("POST", "/api/research/runs", { question: "What is the weather?", autoStart: true });
    await waitFor(async () => {
      const r = await client.request("GET", `/api/research/runs/${failedRun.data.run.id}`);
      return ["completed", "failed"].includes(r.data.run.status);
    }, 10000, "research failure");
    const failed = await client.request("GET", `/api/research/runs/${failedRun.data.run.id}`);
    expect(failed.data.run.status).toBe("failed");
    expect(failed.data.run.error).toContain("not configured");
  });

  it("runs connector actions with host allowlist, auth injection, templates, OAuth2 PKCE and MCP app HTML sanitizing", async () => {
    const badPath = await client.request("POST", "/api/connectors", {
      name: "Bad",
      baseUrl: mock.base,
      actions: [{ key: "bad", method: "GET", path: "/../secret" }],
    });
    expect(badPath.status).toBe(400);
    const badHost = await client.request("POST", "/api/connectors", { name: "BadHost", baseUrl: mock.base, allowedHosts: ["example.com"] });
    expect(badHost.status).toBe(400);

    const created = await client.request("POST", "/api/connectors", {
      name: "Echo API",
      baseUrl: mock.base,
      authType: "bearer",
      authConfig: { value: "connector-secret-123" },
      allowedHosts: ["127.0.0.1"],
      actions: [
        {
          key: "echo",
          name: "Echo",
          method: "POST",
          path: "/echo",
          parameters: { type: "object", properties: { message: { type: "string" }, pathPart: { type: "string" } }, required: ["message"] },
          bodyTemplate: { msg: "{{message}}" },
          risk: "read",
        },
      ],
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.data)).not.toContain("connector-secret-123");
    const id = created.data.connector.id;
    const ran = await client.request("POST", `/api/connectors/${id}/actions/echo/run`, { params: { message: "hello crew" } });
    expect(ran.status).toBe(200);
    expect(echoHeaders.authorization).toBe("Bearer connector-secret-123");
    expect(JSON.parse(echoBody).msg).toBe("hello crew");
    expect(JSON.stringify(ran.data)).not.toContain("connector-secret-123");
    expect((await client.request("POST", `/api/connectors/${id}/actions/echo/run`, { params: {} })).status).toBe(400);
    const tested = await client.request("POST", `/api/connectors/${id}/test`);
    expect(tested.status).toBe(200);
    expect(tested.data.test.status).toBe("healthy");

    // Connector auth from a vault secret ref.
    const refItem = await client.request("POST", "/api/vault/items", { name: "Connector ref secret", scope: "workspace", value: "ref-secret-456" });
    expect(refItem.status).toBe(201);
    const refConn = await client.request("POST", "/api/connectors", {
      name: "Ref API",
      baseUrl: mock.base,
      authType: "api_key",
      authConfig: { headerName: "X-API-Key", secretRef: `vault:${refItem.data.item.id}` },
      actions: [{ key: "echo", method: "POST", path: "/echo", parameters: { type: "object", properties: { message: { type: "string" } } }, bodyTemplate: { msg: "{{message}}" } }],
    });
    expect(refConn.status).toBe(201);
    const refRun = await client.request("POST", `/api/connectors/${refConn.data.connector.id}/actions/echo/run`, { params: { message: "with ref" } });
    expect(refRun.status).toBe(200);
    expect(echoHeaders["x-api-key"]).toBe("ref-secret-456");
    expect(JSON.stringify(refRun.data)).not.toContain("ref-secret-456");

    // OAuth2 authorization code + PKCE.
    const oauth = await client.request("POST", "/api/connectors", {
      name: "OAuth API",
      baseUrl: mock.base,
      authType: "oauth2",
      oauth: { authorizeUrl: `${mock.base}/authorize`, tokenUrl: `${mock.base}/token`, clientId: "client-abc", clientSecret: "oauth-client-secret", redirectUri: `${ctx.url}/api/connectors/oauth/callback` },
      actions: [{ key: "echo", method: "POST", path: "/echo", parameters: { type: "object", properties: { message: { type: "string" } } }, bodyTemplate: { msg: "{{message}}" } }],
    });
    expect(oauth.status).toBe(201);
    expect(JSON.stringify(oauth.data)).not.toContain("oauth-client-secret");
    const oauthId = oauth.data.connector.id;
    expect((await client.request("POST", `/api/connectors/${oauthId}/actions/echo/run`, { params: { message: "x" } })).status).toBe(400);
    const start = await client.request("POST", `/api/connectors/${oauthId}/oauth/start`, {});
    expect(start.status).toBe(200);
    const authUrl = new URL(start.data.oauth.authorizeUrl);
    expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("state")).toBeTruthy();
    const state = start.data.oauth.state;
    const cb = await client.request("GET", `/api/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(200);
    expect(cb.data.connector.configured).toBe(true);
    expect(tokenBody.code).toBe("code-1");
    expect(tokenBody.code_verifier).toBeTruthy();
    expect(tokenBody.client_secret).toBe("oauth-client-secret");
    // State is single use.
    expect((await client.request("GET", `/api/connectors/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`)).status).toBe(400);
    expect((await client.request("GET", `/api/connectors/oauth/callback?code=code-1&state=bogus`)).status).toBe(400);
    const oauthRun = await client.request("POST", `/api/connectors/${oauthId}/actions/echo/run`, { params: { message: "oauth call" } });
    expect(oauthRun.status).toBe(200);
    expect(echoHeaders.authorization).toBe("Bearer oauth-access-token-1");

    // MCP app HTML sanitizer strips active content.
    const dirty = '<div onclick="steal()">Hi<script>alert(1)</script><iframe src="https://evil.test"></iframe><a href="javascript:alert(2)">link</a><img src=x onerror="hack()"></div>';
    const clean = sanitizeMcpAppHtml(dirty);
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toMatch(/onclick/i);
    expect(clean).not.toMatch(/onerror/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).toContain("Hi");
    expect((await client.request("GET", "/api/connectors/mcp-apps")).status).toBe(200);
    expect((await client.request("DELETE", `/api/connectors/${id}`)).status).toBe(200);
  });

  it("manages an Obsidian knowledge vault: sync, FTS search, safe writes with hash conflicts, external edits, bot ACL, proposals and memory promotion", async () => {
    const bot = await client.createBot("Vault Reader");
    const outsider = await client.createBot("No Access Bot");

    // Vault inside the data folder is rejected.
    expect((await client.request("POST", "/api/knowledge-vaults", { name: "Inside", path: join(ctx.dataDir, "vault") })).status).toBe(400);
    expect((await client.request("POST", "/api/knowledge-vaults", { name: "Relative", path: "vault" })).status).toBe(400);

    // Seed files before creating the vault.
    mkdirSync(join(vaultDir, "company"), { recursive: true });
    writeFileSync(join(vaultDir, "company", "seed.md"), "# Seed Note\n\nOpenCrew knowledge search finds unique-token-xyz in this shared company note.\n", "utf8");
    writeFileSync(join(vaultDir, "company", "dup-a.md"), "# Duplicate\n\nSame body for duplicate detection test.\n", "utf8");
    writeFileSync(join(vaultDir, "company", "dup-b.md"), "# Duplicate\n\nSame body for duplicate detection test.\n", "utf8");

    const created = await client.request("POST", "/api/knowledge-vaults", {
      name: "Team Vault",
      path: vaultDir,
      obsidianName: "TeamVault",
      layers: ["company", "projects", "agents"],
      acl: [{ subjectType: "bot", subjectId: bot.id, access: "read" }],
    });
    expect(created.status).toBe(201);
    const vault = created.data.vault;
    expect(vault.status).toBe("active");
    expect(vault.obsidianUri).toContain("obsidian://open");
    expect(existsSync(join(vaultDir, "company"))).toBe(true);

    const sync = await client.request("POST", `/api/knowledge-vaults/${vault.id}/sync`, {});
    expect(sync.status).toBe(200);

    const docs = await client.request("GET", `/api/knowledge-vaults/${vault.id}/docs`);
    expect(docs.data.docs.length).toBeGreaterThanOrEqual(3);
    expect(docs.data.docs.some((d: any) => d.relPath === "company/seed.md")).toBe(true);
    const search = await client.request("GET", `/api/knowledge-vaults/${vault.id}/search?q=unique-token-xyz`);
    expect(search.status).toBe(200);
    expect(search.data.hits.length).toBeGreaterThanOrEqual(1);
    expect(search.data.hits[0].relPath).toBe("company/seed.md");

    // Path traversal and symlink escapes are rejected.
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: "company/../evil.md", content: "x" })).status).toBe(400);
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: "outside/evil.md", content: "x" })).status).toBe(400);
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: "company/evil.txt", content: "x" })).status).toBe(400);

    // Create a note, then update requires expectedHash.
    const notePath = "projects/launch.md";
    const wrote = await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: notePath, content: "# Launch Plan\n\nFirst version of the launch plan.\n" });
    expect(wrote.status).toBe(200);
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: notePath, content: "Second version without hash.\n" })).status).toBe(409);
    // Stale hash creates a conflict copy and does not overwrite.
    const stale = await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: notePath, content: "Stale text that must not win.\n", expectedHash: "0".repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.text).toContain(".conflicts");
    const conflicts = await client.request("GET", `/api/knowledge-vaults/${vault.id}/conflicts`);
    expect(conflicts.data.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(vaultDir, conflicts.data.conflicts[0].conflictPath))).toBe(true);
    expect(readFileSync(join(vaultDir, notePath), "utf8")).toContain("First version");
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/conflicts/${conflicts.data.conflicts[0].id}/resolve`, {})).status).toBe(200);

    const note = await client.request("GET", `/api/knowledge-vaults/${vault.id}/note?path=${encodeURIComponent(notePath)}`);
    expect(note.status).toBe(200);
    const currentHash = note.data.doc.contentHash;
    expect(currentHash.length).toBe(64);
    const updated = await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: notePath, content: "# Launch Plan\n\nSecond approved version.\n", expectedHash: currentHash });
    expect(updated.status).toBe(200);
    expect(readFileSync(join(vaultDir, notePath), "utf8")).toContain("Second approved version");
    const history = await client.request("GET", `/api/knowledge-vaults/${vault.id}/history?path=${encodeURIComponent(notePath)}`);
    expect(history.data.history.length).toBeGreaterThanOrEqual(1);
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: notePath, content: "Force replace.\n", force: true })).status).toBe(200);

    // External edit is detected and journaled; missing file is marked, never deleted.
    writeFileSync(join(vaultDir, "company", "seed.md"), "# Seed Note\n\nEdited outside OpenCrew with unique-token-xyz and external-token-abc.\n", "utf8");
    writeFileSync(join(vaultDir, "company", "dup-b.md"), "# Duplicate\n\nSame body for duplicate detection test.\n", "utf8");
    const sync2 = await client.request("POST", `/api/knowledge-vaults/${vault.id}/sync`, {});
    expect(sync2.data.result.externalEdits).toBeGreaterThanOrEqual(1);
    const journal = await client.request("GET", `/api/knowledge-vaults/${vault.id}/journal`);
    expect(JSON.stringify(journal.data.journal)).toContain("external");
    expect((await client.request("GET", `/api/knowledge-vaults/${vault.id}/search?q=external-token-abc`)).data.hits.length).toBeGreaterThanOrEqual(1);

    rmSync(join(vaultDir, "company", "seed.md"));
    const sync3 = await client.request("POST", `/api/knowledge-vaults/${vault.id}/sync`, {});
    expect(sync3.data.result.missing).toBeGreaterThanOrEqual(1);
    const docsMissing = await client.request("GET", `/api/knowledge-vaults/${vault.id}/docs?includeMissing=1`);
    expect(docsMissing.data.docs.some((d: any) => d.relPath === "company/seed.md" && d.missing)).toBe(true);
    // Restore the seed file and reconnect sync.
    writeFileSync(join(vaultDir, "company", "seed.md"), "# Seed Note\n\nBack again unique-token-xyz.\n", "utf8");
    expect((await client.request("POST", `/api/knowledge-vaults/${vault.id}/sync`, {})).status).toBe(200);

    // Bot ACL: allowed bot can search and read, but cannot write.
    expect(() => ctx.app.knowledgeVaults.botSearch(bot.id, vault.id, "unique-token-xyz")).not.toThrow();
    expect(ctx.app.knowledgeVaults.botRead(bot.id, vault.id, "company/seed.md").content).toContain("Back again");
    expect(() => ctx.app.knowledgeVaults.botWrite(bot.id, vault.id, "company/bot.md", "Bot text")).toThrow();
    expect(() => ctx.app.knowledgeVaults.botSearch(outsider.id, vault.id, "unique-token-xyz")).toThrow();
    expect(() => ctx.app.knowledgeVaults.botRead(outsider.id, vault.id, "company/seed.md")).toThrow();

    // Dedupe proposals need explicit approval.
    const organized = await client.request("POST", `/api/knowledge-vaults/${vault.id}/organize`, {});
    expect(organized.status).toBe(200);
    expect(organized.data.proposals.length).toBeGreaterThanOrEqual(1);
    const pending = await client.request("GET", `/api/knowledge-vaults/${vault.id}/proposals?status=pending`);
    const dedupe = pending.data.proposals.find((p: any) => p.action === "proposal_dedupe");
    expect(dedupe).toBeTruthy();
    // Nothing moved before approval.
    expect(existsSync(join(vaultDir, "company", "dup-b.md"))).toBe(true);
    const approved = await client.request("POST", `/api/knowledge-vaults/${vault.id}/proposals/${dedupe.id}/decide`, { approve: true });
    expect(approved.status).toBe(200);
    expect(approved.data.status).toBe("approved");
    expect(existsSync(join(vaultDir, "company", "dup-b.md"))).toBe(false);
    expect(approved.data.applied[0].to).toContain(".archive");

    // Explicit move proposal.
    await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: "company/move-me.md", content: "# Move Me\n\nOwner note.\n", actor: "owner", expectedHash: "" });
    const moveNote = await client.request("POST", `/api/knowledge-vaults/${vault.id}/docs`, { path: "company/move-me.md", content: "# Move Me\n\nOwner note.\n", force: true });
    expect(moveNote.status).toBe(200);
    const move = await client.request("POST", `/api/knowledge-vaults/${vault.id}/proposals`, { from: "company/move-me.md", to: "projects/move-me.md", reason: "Test move" });
    expect(move.status).toBe(201);
    const moved = await client.request("POST", `/api/knowledge-vaults/${vault.id}/proposals/${move.data.proposal.id}/decide`, { approve: true });
    expect(moved.status).toBe(200);
    expect(existsSync(join(vaultDir, "projects", "move-me.md"))).toBe(true);
    expect(existsSync(join(vaultDir, "company", "move-me.md"))).toBe(false);
    const afterMove = await client.request("GET", `/api/knowledge-vaults/${vault.id}/search?q=Owner%20note`);
    expect(afterMove.data.hits.some((h: any) => h.relPath === "projects/move-me.md")).toBe(true);

    // Promote a bot memory file into the vault.
    const promote = await client.request("POST", `/api/knowledge-vaults/${vault.id}/promote`, { botId: bot.id, memoryPath: "MEMORY.md" });
    expect(promote.status).toBe(201);
    expect(promote.data.doc.relPath.startsWith("agents/")).toBe(true);

    // Vault watcher can be disposed and vault deleted without deleting files.
    expect((await client.request("DELETE", `/api/knowledge-vaults/${vault.id}`)).status).toBe(200);
    expect(existsSync(join(vaultDir, "company", "dup-a.md"))).toBe(true);
  });

  it("keeps artifact version history immutable, shows metadata and diffs, downloads and restores as a new version", async () => {
    const created = await client.request("POST", "/api/artifacts", { name: "report.md", content: "# V1\nalpha\nbeta\n" });
    expect(created.status).toBe(201);
    const art = created.data.artifact;
    const v1Detail = await client.request("GET", `/api/artifacts/${art.id}`);
    const v1 = v1Detail.data.versions[0];
    expect(v1).toBeTruthy();

    const added = await client.request("POST", `/api/artifacts/${art.id}/versions`, {
      content: "# V2\nalpha\nbeta\ngamma\n",
      note: "Added gamma",
      label: "Draft 2",
      sourceTool: "write_file",
      sourceTurnId: "turn-123",
      createdBy: "bot:scout",
      metadata: { ticket: "OC-1" },
    });
    expect(added.status).toBe(201);
    const versions = await client.request("GET", `/api/artifacts/${art.id}/versions`);
    expect(versions.data.versions.length).toBe(2);
    const v2 = versions.data.versions.find((v: any) => v.id !== v1.id);
    expect(v2.note).toBe("Added gamma");
    expect(v2.label).toBe("Draft 2");
    expect(v2.sourceTool).toBe("write_file");
    expect(v2.sourceTurnId).toBe("turn-123");
    expect(v2.createdBy).toBe("bot:scout");
    expect(v2.metadata.ticket).toBe("OC-1");

    const detail = await client.request("GET", `/api/artifacts/${art.id}/versions/${v2.id}?diff=1&against=${v1.id}`);
    expect(detail.status).toBe(200);
    expect(detail.data.version.id).toBe(v2.id);
    expect(detail.data.diff).toBeTruthy();
    expect(JSON.stringify(detail.data.diff)).toContain("gamma");
    const diff = await client.request("GET", `/api/artifacts/${art.id}/versions/${v2.id}/diff?against=${v1.id}`);
    expect(diff.status).toBe(200);
    expect(diff.data.diff.changes ?? diff.data.diff.lines).toBeTruthy();
    expect((await client.request("GET", `/api/artifacts/${art.id}/versions/missing`)).status).toBe(404);

    const dl = await fetch(`${ctx.url}/api/artifacts/${art.id}/versions/${v1.id}/download`, { headers: { Cookie: client.cookie! } });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toContain("# V1");
    expect(dl.headers.get("content-disposition")).toContain("attachment");

    const restored = await client.request("POST", `/api/artifacts/${art.id}/restore`, { versionId: v1.id });
    expect(restored.status).toBe(200);
    const after = await client.request("GET", `/api/artifacts/${art.id}/versions`);
    expect(after.data.versions.length).toBe(3);
    const current = await fetch(`${ctx.url}/api/artifacts/${art.id}/download`, { headers: { Cookie: client.cookie! } });
    expect(await current.text()).toBe("# V1\nalpha\nbeta\n");
    // Old versions remain intact after restore.
    const oldDl = await fetch(`${ctx.url}/api/artifacts/${art.id}/versions/${v2.id}/download`, { headers: { Cookie: client.cookie! } });
    expect(await oldDl.text()).toContain("gamma");
    // Binary-ish payloads are summarized instead of line-diffed.
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
    const binAdded = await client.request("POST", `/api/artifacts/${art.id}/versions`, { base64: png, mime: "image/png", note: "Binary" });
    expect(binAdded.status).toBe(201);
  });
});
