import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../server/db.ts";
import { Vault, VaultError } from "../server/vault.ts";
import { validateBaseUrl } from "../server/providers.ts";
import { sanitizeMcpName } from "../server/broker.ts";
import { estimateTokens, selectHistory } from "../server/context.ts";
import { tokenizeCommand } from "../server/toolRuntime.ts";
import { createZip, isSafeZipPath, readZip } from "../server/zip.ts";
import { startTestApp, TestClient, waitFor, type MockProvider } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Universal mock provider (OpenAI, Anthropic, Gemini + model lists) ──

interface UReply {
  deltas?: string[];
  toolCalls?: { id: string; name: string; arguments: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  errorStatus?: number;
  delayMs?: number;
}
type UScript = (req: { kind: string; path: string; body: any; headers: Record<string, any> }) => UReply;

interface UMock {
  url: string;
  requests: { kind: string; path: string; body: any; headers: Record<string, any> }[];
  setScript(s: UScript): void;
  close(): Promise<void>;
}

async function startUniversalMock(initial?: UScript): Promise<UMock> {
  let script: UScript =
    initial ??
    (({ body }) => {
      const sys = String(body.messages?.[0]?.content ?? body.system ?? "");
      if (sys.includes("You compress older conversation history")) return { deltas: ["SUMMARY: earlier chat compressed."] };
      return { deltas: ["Hello ", "from mock."], usage: { prompt_tokens: 20, completion_tokens: 5 } };
    });
  const requests: { kind: string; path: string; body: any; headers: Record<string, any> }[] = [];
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: any = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = {};
    }
    const headers = req.headers as Record<string, any>;
    if (req.method === "GET" && path.endsWith("/models")) {
      if (path === "/v1/models") {
        if (String(headers.authorization ?? "").includes("bad-key")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "invalid api key sk-bad-1234567890abcdef" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "mock-model", context_length: 128000, supported_parameters: ["tools"], pricing: { prompt: "0.000001", completion: "0.000002" } },
              { id: "mock-a", context_length: 64000, supported_parameters: ["tools"] },
              { id: "mock-b", context_length: 64000, supported_parameters: ["tools"] },
              { id: "mock-small", context_length: 4000, supported_parameters: ["tools"] },
              { id: "mock-no-tools", context_length: 128000, supported_parameters: [] },
            ],
          }),
        );
        return;
      }
      if (path === "/anthropic/models") {
        if (String(headers["x-api-key"] ?? "").includes("bad-key")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "bad anthropic key" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "claude-mock", display_name: "Claude Mock" }] }));
        return;
      }
      if (path === "/gemini/models") {
        // Google-style list; gateway appends ?pageSize=200.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              { name: "models/gemini-mock", displayName: "Gemini Mock", inputTokenLimit: 100000, outputTokenLimit: 2048, supportedGenerationMethods: ["generateContent"] },
            ],
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    if (req.method === "POST" && path === "/v1/chat/completions") {
      const rec = { kind: "openai", path, body, headers };
      requests.push(rec);
      const reply = script(rec);
      if (reply.errorStatus) {
        res.writeHead(reply.errorStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `mock error sk-secretkey1234567890` } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (reply.delayMs) await sleep(reply.delayMs);
      if (reply.toolCalls?.length) {
        for (let i = 0; i < reply.toolCalls.length; i++) {
          const tc = reply.toolCalls[i];
          send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] } }] });
          send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: tc.arguments } }] } }] });
        }
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        for (const d of reply.deltas ?? []) send({ choices: [{ index: 0, delta: { content: d }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        if (reply.usage) send({ choices: [], usage: reply.usage });
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.method === "POST" && path === "/anthropic/messages") {
      const rec = { kind: "anthropic", path, body, headers };
      requests.push(rec);
      const reply = script(rec);
      if (reply.errorStatus) {
        res.writeHead(reply.errorStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "anthropic mock error" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const send = (event: string, obj: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
      send("message_start", { type: "message_start", message: { usage: { input_tokens: 15 } } });
      if (reply.toolCalls?.length) {
        reply.toolCalls.forEach((tc, index) => {
          send("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: tc.id, name: tc.name } });
          send("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: tc.arguments } });
          send("content_block_stop", { type: "content_block_stop", index });
        });
        send("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } });
      } else {
        let index = 0;
        for (const d of reply.deltas ?? []) {
          send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: d } });
        }
        index++;
        send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } });
      }
      send("message_stop", { type: "message_stop" });
      res.end();
      return;
    }
    if (req.method === "POST" && /^\/gemini\/models\/[^/]+:streamGenerateContent$/.test(path)) {
      const rec = { kind: "gemini", path, body, headers };
      requests.push(rec);
      const reply = script(rec);
      if (reply.errorStatus) {
        res.writeHead(reply.errorStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "gemini mock error" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (reply.toolCalls?.length) {
        const parts = reply.toolCalls.map((tc) => ({ functionCall: { name: tc.name, args: JSON.parse(tc.arguments || "{}") } }));
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 } })}\n\n`);
      } else {
        for (const d of reply.deltas ?? []) {
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: d }] } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 } })}\n\n`);
      }
      res.end();
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    setScript(next) {
      script = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function waitForApproval(client: TestClient, threadId: string) {
  let approval: any = null;
  await waitFor(async () => {
    const res = await client.request("GET", `/api/approvals?status=pending&threadId=${threadId}`);
    approval = res.data?.approvals?.[0] ?? null;
    return Boolean(approval);
  }, 10000, "pending approval");
  return approval;
}

async function waitForText(client: TestClient, threadId: string, text: string) {
  await waitFor(async () => {
    const res = await client.messages(threadId);
    return res.messages.some((m: any) => m.role === "assistant" && m.status === "complete" && String(m.content).includes(text));
  }, 10000, `assistant text ${text}`);
}

async function readDb(dataDir: string, sql: string, ...params: any[]): Promise<any[]> {
  const db = new DatabaseSync(join(dataDir, "opencrew.db"));
  try {
    return db.prepare(sql).all(...params) as any[];
  } finally {
    db.close();
  }
}

describe("part 3 unit helpers", () => {
  it("encrypts secrets with AES-256-GCM, binds AAD and detects tampering", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencrew-vault-"));
    try {
      const db = openDb(dir);
      const vault = new Vault(db, dir);
      const secret = "sk-vault-supersecret-1234567890";
      vault.setSecret("provider:a", secret);
      expect(vault.getSecret("provider:a")).toBe(secret);
      expect(vault.hasSecret("provider:a")).toBe(true);
      expect(vault.secretMeta("provider:a").last4).toBe("7890");
      // No plaintext in the database row.
      const row = db.prepare(`SELECT * FROM provider_credentials WHERE id = 'provider:a'`).get() as Record<string, any>;
      expect(JSON.stringify(row)).not.toContain(secret);
      // AAD mismatch: move ciphertext to another record id.
      db.prepare(`UPDATE provider_credentials SET id = 'provider:b' WHERE id = 'provider:a'`).run();
      expect(() => vault.getSecret("provider:b")).toThrow(VaultError);
      db.prepare(`UPDATE provider_credentials SET id = 'provider:a' WHERE id = 'provider:b'`).run();
      // Tamper detection.
      const nonce = row.nonce as string;
      const tampered = Buffer.from(row.ciphertext, "base64");
      tampered[0] = tampered[0] ^ 0xff;
      db.prepare(`UPDATE provider_credentials SET ciphertext = ? WHERE id = 'provider:a'`).run(tampered.toString("base64"));
      expect(() => vault.getSecret("provider:a")).toThrow(/Could not decrypt/);
      // Re-encrypt restores clean ciphertext.
      vault.setSecret("provider:a", secret);
      expect(vault.reencryptAll()).toBe(1);
      expect(vault.getSecret("provider:a")).toBe(secret);
      expect(vault.allSecretValues()).toContain(secret);
      expect(nonce.length).toBeGreaterThan(10);
      // Env key overrides file key.
      const envVault = new Vault(db, dir, "a".repeat(64));
      envVault.setSecret("provider:env", "env-secret-value-123456");
      expect(envVault.getSecret("provider:env")).toBe("env-secret-value-123456");
      const otherKeyVault = new Vault(db, dir, "b".repeat(64));
      expect(() => otherKeyVault.getSecret("provider:env")).toThrow(VaultError);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates base URLs and blocks metadata and link-local hosts", () => {
    expect(validateBaseUrl("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434/v1");
    expect(validateBaseUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1");
    expect(validateBaseUrl("")).toBe("");
    expect(() => validateBaseUrl("ftp://example.com")).toThrow(/http/);
    expect(() => validateBaseUrl("http://169.254.169.254/latest/meta-data")).toThrow(/not allowed/);
    expect(() => validateBaseUrl("http://metadata.google.internal")).toThrow(/not allowed/);
    expect(() => validateBaseUrl("https://user:pass@example.com/v1")).toThrow(/password/);
  });

  it("estimates tokens, protects pinned and recent items, and rejects unsafe zip paths", () => {
    expect(estimateTokens("12345678")).toBe(2);
    const items = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      role: "user" as const,
      content: "x".repeat(400),
      pinned: i === 0,
    }));
    const selection = selectHistory(items, 300, 2);
    expect(selection.protectedIds).toContain("m0");
    expect(selection.protectedIds).toContain("m8");
    expect(selection.protectedIds).toContain("m9");
    expect(selection.toSummarize.length).toBeGreaterThan(0);
    expect(selection.toSummarize.map((x) => x.id)).not.toContain("m0");
    expect(isSafeZipPath("skill/SKILL.md")).toBe(true);
    expect(isSafeZipPath("../evil.md")).toBe(false);
    expect(isSafeZipPath("/abs/path.md")).toBe(false);
    expect(isSafeZipPath("a\\b.md")).toBe(false);
    expect(isSafeZipPath("C:/win.md")).toBe(false);
    expect(sanitizeMcpName("My Server!", "do-thing")).toBe("mcp_My_Server__do-thing");
  });

  it("tokenizes shell commands and rejects shell operators", () => {
    expect(tokenizeCommand('echo "hello world"')).toEqual(["echo", "hello world"]);
    expect(() => tokenizeCommand("echo a; rm -rf /")).toThrow(/not allowed/);
    expect(() => tokenizeCommand("cat a | grep b")).toThrow(/not allowed/);
    expect(() => tokenizeCommand("echo hi > out.txt")).toThrow(/not allowed/);
    expect(() => tokenizeCommand('echo "unclosed')).toThrow(/Unclosed quote/);
  });

  it("creates zip archives and rejects traversal, symlinks and bad checksums", () => {
    const zip = createZip([{ path: "SKILL.md", content: "hello" }]);
    const back = readZip(zip);
    expect(back).toEqual([{ path: "SKILL.md", content: "hello" }]);
    // A zip entry with a traversal path is rejected by the reader.
    const evil = createZip([{ path: "../evil.md", content: "bad" }]);
    expect(() => readZip(evil)).toThrow(/Unsafe path/);
    // Corrupt checksums are rejected.
    const corrupt = Buffer.from(zip);
    corrupt[30 + "SKILL.md".length] ^= 0xff;
    expect(() => readZip(corrupt)).toThrow(/checksum/);
  });
});

describe("part 3 providers, models and routing", () => {
  let mock: UMock;
  let appCtx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let providerId = "";
  let anthropicId = "";
  let geminiId = "";

  beforeAll(async () => {
    mock = await startUniversalMock();
    appCtx = await startTestApp({ modelProvider: mock as unknown as MockProvider });
    client = new TestClient(appCtx.url);
    await client.setup();
  });
  afterAll(async () => {
    await mock.close();
    await appCtx.cleanup();
  });

  it("creates providers with encrypted keys and never returns the key", async () => {
    const presets = await client.request("GET", "/api/provider-presets");
    expect(presets.status).toBe(200);
    expect(presets.data.presets.map((p: any) => p.id)).toEqual(
      expect.arrayContaining(["openai", "anthropic", "gemini", "openrouter", "omniroute", "ollama", "lmstudio", "custom-openai", "custom-anthropic"]),
    );
    const secret = "sk-live-supersecretvalue-987654321";
    const created = await client.request("POST", "/api/providers", {
      presetId: "custom-openai",
      name: "Mock OpenAI",
      baseUrl: mock.url,
      apiKey: secret,
    });
    expect(created.status).toBe(201);
    providerId = created.data.provider.id;
    expect(created.data.provider.hasKey).toBe(true);
    expect(created.data.provider.keyHint).toBe("••••4321");
    expect(created.text).not.toContain(secret);
    // Refresh models discovers the remote list.
    const refreshed = await client.request("POST", `/api/providers/${providerId}/models`);
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.models.map((m: any) => m.modelId)).toEqual(
      expect.arrayContaining(["mock-model", "mock-a", "mock-b", "mock-small", "mock-no-tools"]),
    );
    expect(refreshed.text).not.toContain(secret);
    const view = await client.request("GET", "/api/providers");
    expect(view.text).not.toContain(secret);
    // Key at rest is encrypted: plaintext absent from the credentials table and DB file.
    const credRows = await readDb(appCtx.dataDir, `SELECT * FROM provider_credentials`);
    expect(JSON.stringify(credRows)).not.toContain(secret);
    const rawDb = readFileSync(join(appCtx.dataDir, "opencrew.db"));
    expect(rawDb.includes(Buffer.from(secret))).toBe(false);
    // Metadata goes to the audit table without the secret.
    const audits = await readDb(appCtx.dataDir, `SELECT * FROM audit_events WHERE type LIKE 'provider.%'`);
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain(secret);
  });

  it("validates provider health and explains availability reasons", async () => {
    // Bad key first.
    const bad = await client.request("POST", "/api/providers", {
      presetId: "custom-openai",
      name: "Bad Key Provider",
      baseUrl: mock.url,
      apiKey: "bad-key-123456789",
    });
    expect(bad.status).toBe(201);
    const badId = bad.data.provider.id;
    const healthBad = await client.request("POST", `/api/providers/${badId}/validate`);
    expect(healthBad.status).toBe(200);
    expect(healthBad.data.health.status).toBe("auth_failed");
    // Update key (write-only) and validate again.
    const fixed = await client.request("PATCH", `/api/providers/${badId}`, { apiKey: "good-key-value-123" });
    expect(fixed.status).toBe(200);
    expect(fixed.text).not.toContain("good-key-value-123");
    const healthOk = await client.request("POST", `/api/providers/${badId}/validate`);
    expect(healthOk.data.health.status).toBe("healthy");
    const badModelsRefresh = await client.request("POST", `/api/providers/${badId}/models`);
    expect(badModelsRefresh.data.models.length).toBeGreaterThan(0);
    // Disabled provider -> disabled reason.
    const disabled = await client.request("PATCH", `/api/providers/${badId}`, { enabled: false });
    expect(disabled.data.provider.enabled).toBe(false);
    // Missing base URL: OmniRoute preset with empty URL.
    const omni = await client.request("POST", "/api/providers", { presetId: "omniroute", apiKey: "some-key-123456" });
    expect(omni.status).toBe(201);
    const disableBody = await client.request("PATCH", `/api/providers/${providerId}`, { enabled: false });
    expect(disableBody.status).toBe(200);
    const models = await client.request("GET", "/api/models");
    const list = models.data.models as any[];
    const badModels = list.filter((m) => m.providerId === badId);
    expect(badModels.length).toBeGreaterThan(0);
    expect(badModels.every((m) => !m.available && /disabled/i.test(m.unavailableReason ?? ""))).toBe(true);
    const omniModels = list.filter((m) => m.providerId === omni.data.provider.id);
    // OmniRoute has no curated list and no discovery yet; add models via refresh failure is not possible without URL,
    // so check the missing-URL cause through the providers list instead.
    expect(omniModels.length).toBe(0);
    const providers = await client.request("GET", "/api/providers");
    const omniView = providers.data.providers.find((p: any) => p.id === omni.data.provider.id);
    expect(omniView.baseUrl).toBe("");
    const validateMissing = await client.request("POST", `/api/providers/${omni.data.provider.id}/validate`);
    expect(validateMissing.data.health.status).toBe("error");
    expect(validateMissing.data.health.message).toMatch(/Missing base URL/);
    // Re-enable main provider and check tool-support gating.
    await client.request("PATCH", `/api/providers/${providerId}`, { enabled: true });
    const withTools = await client.request("GET", "/api/models");
    const noToolsModel = withTools.data.models.find((m: any) => m.providerId === providerId && m.modelId === "mock-no-tools");
    expect(noToolsModel.available).toBe(false);
    expect(noToolsModel.unavailableReason).toMatch(/No tool support/);
    const withoutTools = await client.request("GET", "/api/models?tools=0");
    const noToolsModel2 = withoutTools.data.models.find((m: any) => m.providerId === providerId && m.modelId === "mock-no-tools");
    expect(noToolsModel2.available).toBe(true);
    // No API key reason for a key-required provider.
    const noKey = await client.request("POST", "/api/providers", { presetId: "openai" });
    expect(noKey.status).toBe(201);
    expect(noKey.data.provider.keyRequired).toBe(true);
    expect(noKey.data.provider.hasKey).toBe(false);
    const noKeyModels = await client.request("GET", `/api/providers/${noKey.data.provider.id}/models`);
    expect(noKeyModels.data.models.length).toBeGreaterThan(0);
    expect(noKeyModels.data.models.every((m: any) => !m.available && /No API key/.test(m.unavailableReason ?? ""))).toBe(true);
    // Invalid base URLs are rejected.
    const metadata = await client.request("POST", "/api/providers", { presetId: "custom-openai", baseUrl: "http://169.254.169.254/v1" });
    expect(metadata.status).toBe(400);
  });

  it("streams chat and tool calls through OpenAI-compatible, Anthropic and Gemini adapters", async () => {
    const bot = await client.createBot("Adapter Bot");
    const thread = await client.createThread(bot.id);
    const openaiRef = `${providerId}|mock-model`;
    const put1 = await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: openaiRef });
    expect(put1.status).toBe(200);
    expect(put1.data.settings.model).toBe(openaiRef);
    mock.setScript(() => ({ deltas: ["OpenAI says hi."], usage: { prompt_tokens: 10, completion_tokens: 4 } }));
    const send1 = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Hello adapter" });
    expect(send1.status).toBe(201);
    await waitForText(client, thread.id, "OpenAI says hi.");

    // Anthropic provider with tool call then final text.
    const createdA = await client.request("POST", "/api/providers", {
      presetId: "custom-anthropic",
      name: "Mock Anthropic",
      baseUrl: `${mock.url.replace(/\/v1$/, "")}/anthropic`,
      apiKey: "anthropic-key-123456",
    });
    anthropicId = createdA.data.provider.id;
    const refreshedA = await client.request("POST", `/api/providers/${anthropicId}/models`);
    expect(refreshedA.data.models.map((m: any) => m.modelId)).toContain("claude-mock");
    const aRef = `${anthropicId}|claude-mock`;
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: aRef });
    let aCalls = 0;
    mock.setScript(({ kind }) => {
      if (kind !== "anthropic") return { deltas: ["unexpected"] };
      aCalls++;
      if (aCalls === 1) return { toolCalls: [{ id: "toolu_1", name: "list_team", arguments: "{}" }] };
      return { deltas: ["Anthropic done with tool."] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Use a tool" });
    await waitForText(client, thread.id, "Anthropic done with tool.");
    const aReqs = mock.requests.filter((r) => r.kind === "anthropic");
    expect(aReqs.length).toBeGreaterThanOrEqual(2);
    expect(aReqs[aReqs.length - 2].body.tools.some((t: any) => t.name === "list_team")).toBe(true);
    const secondBody = JSON.stringify(aReqs[aReqs.length - 1].body.messages);
    expect(secondBody).toContain("tool_result");
    expect(secondBody).toContain("toolu_1");

    // Gemini provider with tool call then final text.
    const createdG = await client.request("POST", "/api/providers", {
      presetId: "gemini",
      name: "Mock Gemini",
      baseUrl: `${mock.url.replace(/\/v1$/, "")}/gemini`,
      apiKey: "gemini-key-123456",
    });
    geminiId = createdG.data.provider.id;
    const refreshedG = await client.request("POST", `/api/providers/${geminiId}/models`);
    expect(refreshedG.data.models.map((m: any) => m.modelId)).toContain("gemini-mock");
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${geminiId}|gemini-mock` });
    let gCalls = 0;
    mock.setScript(({ kind }) => {
      if (kind !== "gemini") return { deltas: ["unexpected"] };
      gCalls++;
      if (gCalls === 1) return { toolCalls: [{ id: "g1", name: "list_team", arguments: "{}" }] };
      return { deltas: ["Gemini done with tool."] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Use a tool gemini" });
    await waitForText(client, thread.id, "Gemini done with tool.");
    const gReqs = mock.requests.filter((r) => r.kind === "gemini");
    expect(gReqs.length).toBeGreaterThanOrEqual(2);
    expect(gReqs[gReqs.length - 1].path).toContain("gemini-mock:streamGenerateContent");
    expect(JSON.stringify(gReqs[gReqs.length - 1].body.contents)).toContain("functionResponse");
    void appCtx;
  });

  it("switches models mid-turn for the next turn and falls back before tool side effects", async () => {
    const bot = await client.createBot("Switch Bot");
    const thread = await client.createThread(bot.id);
    const refA = `${providerId}|mock-a`;
    const refB = `${providerId}|mock-b`;
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: refA });
    mock.setScript(() => ({ deltas: ["Slow answer from A."], delayMs: 350 }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "first message" });
    // Switch while the first turn is still running.
    await sleep(80);
    const switched = await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: refB });
    expect(switched.data.settings.model).toBe(refB);
    await waitForText(client, thread.id, "Slow answer from A.");
    const aRequests = mock.requests.filter((r) => r.body.model === "mock-a");
    expect(aRequests.length).toBeGreaterThanOrEqual(1);
    mock.setScript(() => ({ deltas: ["Quick answer from B."] }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "second message" });
    await waitForText(client, thread.id, "Quick answer from B.");
    expect(mock.requests.some((r) => r.body.model === "mock-b")).toBe(true);

    // Fallback: primary mock-a returns 500, backup mock-b answers.
    const before = mock.requests.length;
    const beforeEvents = await readDb(appCtx.dataDir, `SELECT COUNT(*) AS c FROM events WHERE type = 'model.fallback'`);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: refA, fallbackModels: [refB] });
    mock.setScript(({ body }) => {
      if (body.model === "mock-a") return { errorStatus: 500 };
      return { deltas: ["Answer from fallback B."] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "fallback test" });
    await waitForText(client, thread.id, "Answer from fallback B.");
    const afterEvents = await readDb(appCtx.dataDir, `SELECT COUNT(*) AS c FROM events WHERE type = 'model.fallback'`);
    expect(afterEvents[0].c).toBeGreaterThan(beforeEvents[0].c);
    expect(mock.requests.length).toBeGreaterThan(before);
    // Fallback does not duplicate a tool: once a tool ran, a later provider error fails the turn.
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: refA, fallbackModels: [refB] });
    let calls = 0;
    mock.setScript(({ body }) => {
      if (body.model === "mock-b") return { deltas: ["should not be used after tool"] };
      calls++;
      if (calls === 1) return { toolCalls: [{ id: "t1", name: "list_team", arguments: "{}" }] };
      return { errorStatus: 500 };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "after tool fail" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.status === "failed");
    }, 8000, "failed turn after tool");
    const msgs = await client.messages(thread.id);
    expect(msgs.messages.some((m: any) => String(m.content).includes("should not be used after tool"))).toBe(false);
    // Settings validation.
    const badModel = await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: "nope|missing" });
    expect(badModel.status).toBe(400);
    const settings = await client.request("GET", `/api/threads/${thread.id}/model-settings`);
    expect(settings.data.settings.fallbackModels).toContain(refB);
  });

  it("routes auto-route room messages with the decision model and logs rule fallbacks", async () => {
    const room = await client.request("POST", "/api/rooms", { name: "Routing Room", autoRoute: false, departmentId: null });
    expect(room.status).toBe(201);
    const roomId = room.data.room.id;
    const writer = await client.createBot("Writer", { role: "Copywriter", description: "Writes articles and blog posts." });
    const coder = await client.createBot("Coder", { role: "Engineer", description: "Writes code and fixes bugs." });
    await client.request("POST", `/api/rooms/${roomId}/members`, { botId: writer.id });
    await client.request("POST", `/api/rooms/${roomId}/members`, { botId: coder.id });
    await client.request("PATCH", `/api/rooms/${roomId}`, { autoRoute: true });
    const decisionRef = `${providerId}|mock-a`;
    const savedRouting = await client.request("PUT", "/api/routing-settings", { decisionModel: decisionRef });
    expect(savedRouting.status).toBe(200);
    expect(savedRouting.data.settings.decisionModel).toBe(decisionRef);
    // Decision model picks one bot.
    mock.setScript(({ body }) => {
      const sys = String(body.messages?.[0]?.content ?? "");
      if (sys.includes("You route a user message")) {
        return { deltas: [JSON.stringify({ botId: coder.id, confidence: 0.92, reason: "Code question" })] };
      }
      return { deltas: ["Room reply from bot."] };
    });
    const sent = await client.request("POST", `/api/rooms/${roomId}/messages`, { content: "Please fix the bug in my script" });
    expect(sent.status).toBe(201);
    expect(sent.data.targets).toEqual([coder.id]);
    const decisions = await client.request("GET", "/api/decisions");
    const last = decisions.data.decisions[0];
    expect(last.source).toBe("decision_model");
    expect(last.chosenBotId).toBe(coder.id);
    expect(last.reason).toBe("Code question");
    expect(last.confidence).toBeCloseTo(0.92, 2);
    expect(last.model).toBe(decisionRef);
    await waitFor(async () => {
      const detail = await client.request("GET", `/api/rooms/${roomId}`);
      return detail.data.messages.some((m: any) => m.role === "assistant" && String(m.content).includes("Room reply from bot."));
    }, 8000, "room reply");
    // Failure falls back to rules (lead is set as the safe rule target).
    await client.request("PATCH", `/api/rooms/${roomId}`, { leadBotId: writer.id });
    mock.setScript(({ body }) => {
      const sys = String(body.messages?.[0]?.content ?? "");
      if (sys.includes("You route a user message")) return { errorStatus: 500 };
      return { deltas: ["Fallback reply."] };
    });
    const sent2 = await client.request("POST", `/api/rooms/${roomId}/messages`, { content: "Could you write a headline?" });
    expect(sent2.status).toBe(201);
    expect(sent2.data.targets).toEqual([writer.id]);
    const decisions2 = await client.request("GET", "/api/decisions");
    expect(decisions2.data.decisions[0].source).toBe("rules");
    expect(decisions2.data.decisions[0].reason).toMatch(/Rule fallback/);
    // Without a decision model, rules are used and logged without any model call.
    await client.request("PUT", "/api/routing-settings", { decisionModel: null });
    const beforeCalls = mock.requests.length;
    const sent3 = await client.request("POST", `/api/rooms/${roomId}/messages`, { content: "Another message" });
    expect(sent3.status).toBe(201);
    const decisions3 = await client.request("GET", "/api/decisions");
    expect(decisions3.data.decisions[0].source).toBe("rules");
    expect(decisions3.data.decisions[0].reason).toMatch(/no decision model/i);
    expect(mock.requests.some((r) => String(r.body.messages?.[0]?.content ?? "").includes("You route a user message") && mock.requests.indexOf(r) >= beforeCalls)).toBe(false);
    // Invalid decision model rejected.
    const badRoute = await client.request("PUT", "/api/routing-settings", { decisionModel: "nope|nope" });
    expect(badRoute.status).toBe(400);
  });
});

describe("part 3 tools, approvals and workspace safety", () => {
  let mock: UMock;
  let appCtx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let providerId = "";
  let botId = "";

  beforeAll(async () => {
    mock = await startUniversalMock();
    appCtx = await startTestApp({ modelProvider: mock as unknown as MockProvider });
    client = new TestClient(appCtx.url);
    await client.setup();
    const prov = await client.request("POST", "/api/providers", { presetId: "custom-openai", name: "Mock", baseUrl: mock.url, apiKey: "good-key-123456" });
    providerId = prov.data.provider.id;
    await client.request("POST", `/api/providers/${providerId}/models`);
    const bot = await client.createBot("Tool Bot");
    botId = bot.id;
  });
  afterAll(async () => {
    await mock.close();
    await appCtx.cleanup();
  });

  it("lists the tool catalog with defaults and limits what the model can call", async () => {
    const catalog = await client.request("GET", "/api/tools");
    expect(catalog.status).toBe(200);
    const names = catalog.data.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["workspace_read", "file_write", "file_patch", "file_delete", "shell_exec", "code_run", "skill_list", "skill_read", "search_tools", "execute_tool"]));
    const shellMeta = catalog.data.tools.find((t: any) => t.name === "shell_exec");
    expect(shellMeta.risk).toBe("execute");
    const tools = await client.request("GET", `/api/bots/${botId}/tools`);
    expect(tools.status).toBe(200);
    const writeMeta = tools.data.tools.find((t: any) => t.name === "file_write");
    expect(writeMeta.allowed).toBe(false);
    expect(writeMeta.risk).toBe("write");
    expect(tools.data.bridgeEnabled).toBe(false);
    // Chat only sends allowed tools.
    const thread = await client.createThread(botId);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Handled denial."] };
      // The model tries a tool that is not enabled.
      return { toolCalls: [{ id: "c1", name: "shell_exec", arguments: JSON.stringify({ command: "echo nope" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Try shell" });
    await waitForText(client, thread.id, "Handled denial.");
    const firstReq = mock.requests[mock.requests.length - 2];
    expect(firstReq.body.tools.map((t: any) => t.function.name)).not.toContain("shell_exec");
    const msgs = await client.messages(thread.id);
    const toolMsg = msgs.messages.find((m: any) => m.kind === "tool" && m.toolName === "shell_exec");
    expect(toolMsg.toolState).toBe("error");
    expect(toolMsg.toolOutput).toMatch(/not enabled/i);
    const lastReq = mock.requests[mock.requests.length - 1];
    const toolResult = lastReq.body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "c1");
    expect(toolResult.content).toMatch(/not enabled/i);
    // Enabling the tool adds it to the schema.
    const enabled = await client.request("PUT", `/api/bots/${botId}/tools`, { toolName: "shell_exec", allowed: true });
    expect(enabled.data.tools.find((t: any) => t.name === "shell_exec").allowed).toBe(true);
    mock.setScript(() => ({ deltas: ["Plain reply."] }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "List tools now" });
    await waitForText(client, thread.id, "Plain reply.");
    const newest = mock.requests[mock.requests.length - 1];
    expect(newest.body.tools.map((t: any) => t.function.name)).toContain("shell_exec");
    // Unknown tool permission is rejected.
    const bad = await client.request("PUT", `/api/bots/${botId}/tools`, { toolName: "not_a_tool", allowed: true });
    expect(bad.status).toBe(400);
  });

  it("pauses on write/execute tools, resumes on allow and records the real output", async () => {
    const thread = await client.createThread(botId);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Shell finished."] };
      return { toolCalls: [{ id: "shell1", name: "shell_exec", arguments: JSON.stringify({ command: "echo hello-p3" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Run echo" });
    const approval = await waitForApproval(client, thread.id);
    expect(approval.toolName).toBe("shell_exec");
    expect(approval.risk).toBe("execute");
    expect(approval.arguments.command).toBe("echo hello-p3");
    // Card persisted in thread messages with toolState waiting.
    let msgs = await client.messages(thread.id);
    const card = msgs.messages.find((m: any) => m.kind === "approval" && m.toolState === "waiting");
    expect(card).toBeTruthy();
    const cardData = JSON.parse(card.content);
    expect(cardData.approvalId).toBe(approval.id);
    expect(cardData.preview).toContain("echo hello-p3");
    // No final answer while waiting.
    expect(mock.requests.filter((r) => r.kind === "openai").length).toBeGreaterThanOrEqual(1);
    const beforeDecide = mock.requests.length;
    const decided = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    expect(decided.status).toBe(200);
    expect(decided.data.resumed).toBe(true);
    await waitForText(client, thread.id, "Shell finished.");
    msgs = await client.messages(thread.id);
    const cardAfter = msgs.messages.find((m: any) => m.kind === "approval");
    expect(cardAfter.toolState).toBe("done");
    expect(cardAfter.toolOutput).toContain("hello-p3");
    expect(mock.requests.length).toBeGreaterThan(beforeDecide);
    const toolResult = mock.requests[mock.requests.length - 1].body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "shell1");
    expect(toolResult.content).toContain("hello-p3");
    // Usage ledger recorded provider/model/cost columns and tool usage.
    const usage = await readDb(appCtx.dataDir, `SELECT * FROM usage_events ORDER BY created_at DESC LIMIT 5`);
    expect(usage.some((u) => u.provider_name === "Mock")).toBe(true);
    const toolUsage = await readDb(appCtx.dataDir, `SELECT * FROM tool_usage WHERE tool_name = 'shell_exec'`);
    expect(toolUsage.length).toBeGreaterThan(0);
    // Duplicate decision is rejected and cannot approve a different action.
    const again = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    expect(again.status).toBe(409);
    // CSRF is required on decisions.
    const noCsrf = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "deny" }, { csrf: false });
    expect(noCsrf.status).toBe(403);
    // Missing approval returns 404.
    const missing = await client.request("POST", `/api/approvals/nope/decide`, { decision: "allow" });
    expect(missing.status).toBe(404);
  }, 20000);

  it("returns denial to the model when the owner denies, and writes nothing", async () => {
    await client.request("PUT", `/api/bots/${botId}/tools`, { toolName: "file_write", allowed: true });
    const thread = await client.createThread(botId);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Understood, not written."] };
      return { toolCalls: [{ id: "w1", name: "file_write", arguments: JSON.stringify({ path: "denied.txt", content: "should not exist" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Write a file" });
    const approval = await waitForApproval(client, thread.id);
    expect(approval.toolName).toBe("file_write");
    expect(approval.risk).toBe("write");
    const denied = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "deny", note: "Not now" });
    expect(denied.status).toBe(200);
    await waitForText(client, thread.id, "Understood, not written.");
    const msgs = await client.messages(thread.id);
    const card = msgs.messages.find((m: any) => m.kind === "approval");
    expect(card.toolState).toBe("error");
    expect(card.toolOutput).toMatch(/Denied by user/);
    expect(card.toolOutput).toMatch(/Not now/);
    const ws = join(appCtx.dataDir, "workspaces", "bots", botId);
    expect(existsSync(join(ws, "denied.txt"))).toBe(false);
    const lastReq = mock.requests[mock.requests.length - 1];
    const toolResult = lastReq.body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "w1");
    expect(toolResult.content).toMatch(/Denied by user/);
    // An expired or already-decided card cannot be reused.
    const denied2 = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    expect(denied2.status).toBe(409);
  }, 20000);

  it("runs file_write, file_patch and file_delete after approval and blocks unsafe paths", async () => {
    await client.request("PUT", `/api/bots/${botId}/tools`, { toolName: "file_patch", allowed: true });
    await client.request("PUT", `/api/bots/${botId}/tools`, { toolName: "file_delete", allowed: true });
    const thread = await client.createThread(botId);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    let step = 0;
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["File step done."] };
      step++;
      if (step === 1) return { toolCalls: [{ id: "f1", name: "file_write", arguments: JSON.stringify({ path: "docs/p3.txt", content: "hello world" }) }] };
      if (step === 2) return { toolCalls: [{ id: "f2", name: "file_patch", arguments: JSON.stringify({ path: "docs/p3.txt", find: "world", replace: "crew" }) }] };
      return { toolCalls: [{ id: "f3", name: "file_delete", arguments: JSON.stringify({ path: "docs/p3.txt" }) }] };
    });
    const ws = join(appCtx.dataDir, "workspaces", "bots", botId);
    // 1. write
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "write" });
    let approval = await waitForApproval(client, thread.id);
    expect(approval.risk).toBe("write");
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    await waitForText(client, thread.id, "File step done.");
    expect(readFileSync(join(ws, "docs", "p3.txt"), "utf8")).toBe("hello world");
    // 2. patch
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "patch" });
    approval = await waitForApproval(client, thread.id);
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.filter((m: any) => m.kind === "approval" && m.toolState === "done").length >= 2;
    }, 8000, "second approval done");
    expect(readFileSync(join(ws, "docs", "p3.txt"), "utf8")).toBe("hello crew");
    // 3. delete (destructive risk)
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "delete" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.filter((m: any) => m.kind === "approval" && m.toolState === "waiting").length >= 1;
    }, 8000, "third approval waiting");
    const pending = await client.request("GET", `/api/approvals?status=pending&threadId=${thread.id}`);
    approval = pending.data.approvals[0];
    expect(approval.risk).toBe("destructive");
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return !res.messages.some((m: any) => m.kind === "approval" && m.toolState === "waiting");
    }, 8000, "delete finished");
    expect(existsSync(join(ws, "docs", "p3.txt"))).toBe(false);

    // Unsafe path traversal is denied as a tool result (no approval is needed because path check fails inside the tool).
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Path denied."] };
      return { toolCalls: [{ id: "p1", name: "workspace_read", arguments: JSON.stringify({ path: "../../opencrew.db" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "read outside" });
    await waitForText(client, thread.id, "Path denied.");
    const msgs = await client.messages(thread.id);
    const readMsg = msgs.messages.filter((m: any) => m.kind === "tool" && m.toolName === "workspace_read").pop();
    expect(readMsg.toolState).toBe("error");
    expect(readMsg.toolOutput).toMatch(/outside the bot folder|leaves the bot folder/);

    // Shell allowlist denial becomes a tool result after approval.
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Shell denied."] };
      return { toolCalls: [{ id: "s1", name: "shell_exec", arguments: JSON.stringify({ command: "rm -rf ." }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "try rm" });
    approval = await waitForApproval(client, thread.id);
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    await waitForText(client, thread.id, "Shell denied.");
    const msgs2 = await client.messages(thread.id);
    const shellMsg = msgs2.messages.filter((m: any) => m.kind === "approval" && m.toolName === "shell_exec").pop();
    expect(shellMsg.toolState).toBe("error");
    expect(shellMsg.toolOutput).toMatch(/not on the allowlist/);
  }, 30000);

  it("supports the tool catalog bridge with scoped authorization", async () => {
    const bridgeBot = await client.createBot("Bridge Bot");
    const thread = await client.createThread(bridgeBot.id);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    const bridge = await client.request("PUT", `/api/bots/${bridgeBot.id}/tools`, { bridgeEnabled: true, toolName: "file_write", allowed: true });
    expect(bridge.data.bridgeEnabled).toBe(true);
    mock.setScript(({ body }) => {
      const msgs = body.messages;
      const last = msgs[msgs.length - 1];
      if (last.role === "user") {
        return { toolCalls: [{ id: "b1", name: "search_tools", arguments: JSON.stringify({ query: "write file" }) }] };
      }
      const lastTool = msgs.filter((m: any) => m.role === "tool").pop();
      if (lastTool?.tool_call_id === "b1") {
        return { toolCalls: [{ id: "b2", name: "execute_tool", arguments: JSON.stringify({ name: "file_write", arguments: { path: "bridge.txt", content: "via bridge" } }) }] };
      }
      if (lastTool?.tool_call_id === "b2") {
        return { toolCalls: [{ id: "b3", name: "execute_tool", arguments: JSON.stringify({ name: "shell_exec", arguments: { command: "echo no" } }) }] };
      }
      return { deltas: ["Bridge done."] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "use bridge" });
    // First: search_tools result, then execute_tool needs approval for the inner file_write.
    const approval = await waitForApproval(client, thread.id);
    expect(approval.toolName).toBe("file_write");
    expect(approval.risk).toBe("write");
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    // After allow, the model tries execute_tool with a disabled tool; that is denied without an approval.
    await waitForText(client, thread.id, "Bridge done.");
    const ws = join(appCtx.dataDir, "workspaces", "bots", bridgeBot.id);
    expect(readFileSync(join(ws, "bridge.txt"), "utf8")).toBe("via bridge");
    const reqs = mock.requests.filter((r) => r.body.messages?.some?.((m: any) => m.role === "user" && String(m.content).includes("use bridge")));
    const firstReq = reqs[0];
    expect(firstReq.body.tools.map((t: any) => t.function.name)).toEqual(["search_tools", "execute_tool"]);
    const msgs = await client.messages(thread.id);
    const toolMsgs = msgs.messages.filter((m: any) => m.kind === "tool");
    const searchMsg = toolMsgs.find((m: any) => m.toolName === "search_tools");
    expect(searchMsg.toolOutput).toContain("file_write");
    expect(searchMsg.toolOutput).not.toContain("\"parameters\"");
    const deniedMsg = toolMsgs.filter((m: any) => m.toolName === "execute_tool" && m.toolState === "error").pop();
    expect(deniedMsg.toolOutput).toMatch(/not enabled/i);
    // Bridge off restores the normal tool list.
    await client.request("PUT", `/api/bots/${bridgeBot.id}/tools`, { bridgeEnabled: false });
    mock.setScript(() => ({ deltas: ["Normal tools."] }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "normal again" });
    await waitForText(client, thread.id, "Normal tools.");
    const lastReq = mock.requests[mock.requests.length - 1];
    expect(lastReq.body.tools.map((t: any) => t.function.name)).toContain("workspace_read");
    expect(lastReq.body.tools.map((t: any) => t.function.name)).not.toContain("search_tools");
  }, 20000);

  it("enforces shell/output limits and saves overflow to the workspace", async () => {
    const ws = join(appCtx.dataDir, "workspaces", "bots", botId);
    // Write a big text file directly for the overflow test.
    writeFileSync(join(ws, "big.txt"), "A".repeat(40_000), "utf8");
    const { executeToolCall } = await import("../server/toolRuntime.ts");
    const signal = new AbortController().signal;
    const ctx = { db: appCtx.app.store.db, dataDir: appCtx.dataDir, botId, threadId: "t", signal };
    const big = await executeToolCall(ctx as any, "shell_exec", { command: process.platform === "win32" ? "type big.txt" : "cat big.txt" });
    expect(big.output.length).toBeLessThanOrEqual(12_000);
    expect(big.output).toMatch(/truncated/i);
    expect(big.output).toMatch(/tool-output\//);
    const overflowDir = join(ws, "tool-output");
    expect(existsSync(overflowDir)).toBe(true);
    // Timeout stops the process and reports it.
    writeFileSync(join(ws, "loop.js"), "setInterval(() => {}, 1000);\n", "utf8");
    const timed = await executeToolCall(ctx as any, "shell_exec", { command: "node loop.js", timeoutMs: 1200 });
    expect(timed.output).toMatch(/timed out/);
    // code_run runs a script inside the workspace and reports exit failures.
    writeFileSync(join(ws, "hello.js"), "console.log('script arg: ' + (process.argv[2] || 'none'));\n", "utf8");
    const code = await executeToolCall(ctx as any, "code_run", { file: "hello.js", args: ["p3"] });
    expect(code.output).toContain("script arg: p3");
    // Disallowed commands and paths fail as tool errors.
    await expect(executeToolCall(ctx as any, "shell_exec", { command: "cat /etc/passwd" })).rejects.toThrow(/Absolute paths/);
    await expect(executeToolCall(ctx as any, "shell_exec", { command: "node -e 1" })).rejects.toThrow(/allowlist|script file/i);
    await expect(executeToolCall(ctx as any, "file_write", { path: "../escape.txt", content: "x" })).rejects.toThrow(/outside|leaves/i);
    // Child env does not leak server secrets.
    process.env.OPENCREW_TEST_LEAK = "leaked-env-value";
    writeFileSync(join(ws, "env.js"), "console.log('leak=' + String(process.env.OPENCREW_TEST_LEAK));\n", "utf8");
    const envRes = await executeToolCall(ctx as any, "code_run", { file: "env.js" });
    expect(envRes.output).toContain("leak=undefined");
    delete process.env.OPENCREW_TEST_LEAK;
    void providerId;
  }, 20000);

  it("cancels pending approvals when the turn is stopped", async () => {
    await client.request("PUT", `/api/bots/${botId}/tools`, { toolName: "file_write", allowed: true });
    const thread = await client.createThread(botId);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(() => ({ toolCalls: [{ id: "stop1", name: "file_write", arguments: JSON.stringify({ path: "stop.txt", content: "x" }) }] }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "wait for approval" });
    const approval = await waitForApproval(client, thread.id);
    expect(appCtx.app.runtime.isBusy(thread.id)).toBe(true);
    const stopped = await client.request("POST", `/api/threads/${thread.id}/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.data.stopped).toBe(true);
    await waitFor(() => !appCtx.app.runtime.isBusy(thread.id), 8000, "turn stop");
    const list = await client.request("GET", `/api/approvals?threadId=${thread.id}`);
    const row = list.data.approvals.find((a: any) => a.id === approval.id);
    expect(row.status).toBe("cancelled");
    const msgs = await client.messages(thread.id);
    const card = msgs.messages.find((m: any) => m.kind === "approval");
    expect(card.toolState).toBe("error");
    expect(JSON.parse(card.content).status).toBe("cancelled");
    // The cancelled card can no longer be approved.
    const late = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    expect(late.status).toBe(409);
    // A later message still works.
    mock.setScript(() => ({ deltas: ["Works after stop."] }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "next" });
    await waitForText(client, thread.id, "Works after stop.");
  }, 20000);
});

describe("part 3 approvals survive restart and context compaction", () => {
  let mock: UMock;
  let dir: string;
  let appCtx: Awaited<ReturnType<typeof startTestApp>> | null = null;
  let providerId = "";
  let botId = "";
  let cookie = "";
  let csrf = "";
  let password = "correct-horse-battery";

  beforeAll(async () => {
    mock = await startUniversalMock();
    dir = mkdtempSync(join(tmpdir(), "opencrew-p3-restart-"));
    appCtx = await startTestApp({ dataDir: dir, modelProvider: mock as unknown as MockProvider });
    const c = new TestClient(appCtx.url);
    await c.setup(password);
    cookie = c.cookie!;
    csrf = c.csrf!;
    const prov = await c.request("POST", "/api/providers", { presetId: "custom-openai", name: "Mock", baseUrl: mock.url, apiKey: "good-key-123456" });
    providerId = prov.data.provider.id;
    await c.request("POST", `/api/providers/${providerId}/models`);
    const bot = await c.createBot("Restart Bot");
    botId = bot.id;
    await c.request("PUT", `/api/bots/${botId}/tools`, { toolName: "file_write", allowed: true });
  });
  afterAll(async () => {
    if (appCtx) await appCtx.cleanup(false);
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a pending approval across a restart and resumes the turn on allow", async () => {
    const c1 = new TestClient(appCtx!.url);
    c1.cookie = cookie;
    c1.csrf = csrf;
    const thread = await c1.createThread(botId);
    await c1.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Resumed after restart."] };
      return { toolCalls: [{ id: "r1", name: "file_write", arguments: JSON.stringify({ path: "restart.txt", content: "survived" }) }] };
    });
    await c1.request("POST", `/api/threads/${thread.id}/messages`, { content: "write before restart" });
    const approval = await waitForApproval(c1, thread.id);
    // Restart the server on the same data folder.
    await appCtx!.app.close();
    appCtx = await startTestApp({ dataDir: dir, modelProvider: mock as unknown as MockProvider });
    const c2 = new TestClient(appCtx.url);
    await c2.login(password);
    expect(c2.csrf).toBeTruthy();
    // Pending approval and card are still present after reload/restart.
    const pending = await c2.request("GET", `/api/approvals?status=pending&threadId=${thread.id}`);
    expect(pending.data.approvals.map((a: any) => a.id)).toContain(approval.id);
    let msgs = await c2.messages(thread.id);
    expect(msgs.messages.some((m: any) => m.kind === "approval" && m.toolState === "waiting")).toBe(true);
    // Old card cannot approve a different action: decision is bound to the stored approval and its arguments.
    const decided = await c2.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    expect(decided.status).toBe(200);
    expect(decided.data.resumed).toBe(true);
    await waitForText(c2, thread.id, "Resumed after restart.");
    msgs = await c2.messages(thread.id);
    const card = msgs.messages.find((m: any) => m.kind === "approval");
    expect(card.toolState).toBe("done");
    expect(card.toolOutput).toMatch(/Wrote restart\.txt/);
    const ws = join(dir, "workspaces", "bots", botId);
    expect(readFileSync(join(ws, "restart.txt"), "utf8")).toBe("survived");
    const toolResult = mock.requests[mock.requests.length - 1].body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "r1");
    expect(toolResult.content).toMatch(/Wrote restart\.txt/);
  }, 30000);

  it("trims old history into a stored summary and keeps pinned and current messages", async () => {
    const c = new TestClient(appCtx!.url);
    c.cookie = cookie;
    await c.login(password);
    const thread = await c.createThread(botId);
    const smallRef = `${providerId}|mock-small`;
    await c.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: smallRef });
    mock.setScript(({ body }) => {
      const sys = String(body.messages?.[0]?.content ?? "");
      if (sys.includes("You compress older conversation history")) return { deltas: ["SUMMARY: alpha topic discussed and decided."] };
      return { deltas: ["Noted: " + "b".repeat(50)] };
    });
    // Message 1 (pinned, old) and several long turns to exceed the 4000-token budget.
    await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "PINNED-ALPHA-QUESTION " + "a".repeat(300) });
    await waitForText(c, thread.id, "Noted:");
    const msgs1 = await c.messages(thread.id);
    const firstUser = msgs1.messages.find((m: any) => m.role === "user");
    const pin = await c.request("POST", `/api/messages/${firstUser.id}/pin`);
    expect(pin.status).toBe(200);
    for (let i = 0; i < 4; i++) {
      await c.request("POST", `/api/threads/${thread.id}/messages`, { content: `LONG-${i} ` + "z".repeat(5000) });
      await waitFor(async () => {
        const res = await c.messages(thread.id);
        return res.messages.filter((m: any) => m.role === "assistant" && m.status === "complete").length >= i + 2;
      }, 10000, `reply ${i}`);
    }
    // Wait for a compaction summary to exist.
    await waitFor(async () => {
      const ctx = await c.request("GET", `/api/threads/${thread.id}/context`);
      return Boolean(ctx.data?.context?.summary);
    }, 10000, "compaction summary");
    const ctxRes = await c.request("GET", `/api/threads/${thread.id}/context`);
    const summary = ctxRes.data.context.summary;
    expect(summary.id).toMatch(/^sum_/);
    expect(summary.summary).toContain("alpha topic");
    expect(summary.messageCount).toBeGreaterThan(0);
    expect(summary.sourceStartMessageId).toBeTruthy();
    expect(summary.sourceEndMessageId).toBeTruthy();
    expect(summary.messageCount).toBeLessThan(100);
    // The next model request includes the labelled summary message and keeps the pinned + recent messages.
    const latestReq = mock.requests[mock.requests.length - 1];
    const sysMessages = latestReq.body.messages.filter((m: any) => m.role === "system").map((m: any) => String(m.content));
    const summaryMsg = sysMessages.find((s: string) => s.includes("Earlier conversation summary"));
    expect(summaryMsg).toContain(summary.id);
    expect(summaryMsg).toMatch(/not raw user facts/);
    const allText = JSON.stringify(latestReq.body.messages);
    expect(allText).toContain("PINNED-ALPHA-QUESTION");
    expect(allText).toContain("LONG-3");
    // Older unsummarized long content is not in the prompt anymore.
    expect(allText).not.toContain("LONG-0 zzzzz");
    // Pinned and recent messages are protected from manual compaction; manual compact returns a new summary ID.
    mock.setScript(({ body }) => {
      const sys = String(body.messages?.[0]?.content ?? "");
      if (sys.includes("You compress older conversation history")) return { deltas: ["MANUAL-SUMMARY: compressed." + "y".repeat(500)] };
      return { deltas: ["ok"] };
    });
    // Add two more short turns so unprotected messages exist beyond the protected recent window.
    await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "recent one" });
    await waitFor(async () => {
      const res = await c.messages(thread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.status === "complete" && m.content === "ok");
    }, 8000, "recent reply");
    const compact = await c.request("POST", `/api/threads/${thread.id}/compact`);
    expect(compact.status).toBe(200);
    expect(compact.data.context.summary.id).not.toBe(summary.id);
    expect(compact.data.context.summary.summary).toContain("MANUAL-SUMMARY");
    const afterMsgs = await c.messages(thread.id);
    const pinned = afterMsgs.messages.find((m: any) => m.id === firstUser.id);
    expect(pinned.pinned).toBe(true);
    // Compacting again immediately (nothing older) gives a clear error.
    const again = await c.request("POST", `/api/threads/${thread.id}/compact`);
    expect(again.status).toBe(400);
    // Context estimator stays bounded.
    const info = await c.request("GET", `/api/threads/${thread.id}/context`);
    expect(info.data.context.budgetTokens).toBe(4000);
    expect(info.data.context.summary).toBeTruthy();
  }, 40000);
});

// ── MCP fixtures ───────────────────────────────────────────────

function startHttpMcp(): Promise<{ url: string; close(): Promise<void>; calls: any[] }> {
  const calls: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.headers["x-api-key"] !== "mcp-header-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    let msg: any = {};
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      msg = {};
    }
    if (!msg.id) {
      res.writeHead(202);
      res.end();
      return;
    }
    calls.push(msg);
    let result: any = {};
    if (msg.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-http-mcp", version: "1.0.0" } };
    else if (msg.method === "tools/list") {
      result = { tools: [{ name: "http_ping", description: "Ping over HTTP", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] };
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: `pong:${String(msg.params?.arguments?.msg ?? "")}` }] };
    } else result = {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        calls,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

describe("part 3 MCP and skills", () => {
  let mock: UMock;
  let appCtx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let providerId = "";
  let mcpDir = "";

  beforeAll(async () => {
    mock = await startUniversalMock();
    appCtx = await startTestApp({ modelProvider: mock as unknown as MockProvider });
    client = new TestClient(appCtx.url);
    await client.setup();
    const prov = await client.request("POST", "/api/providers", { presetId: "custom-openai", name: "Mock", baseUrl: mock.url, apiKey: "good-key-123456" });
    providerId = prov.data.provider.id;
    await client.request("POST", `/api/providers/${providerId}/models`);
  });
  afterAll(async () => {
    await mock.close();
    await appCtx.cleanup();
    if (mcpDir) rmSync(mcpDir, { recursive: true, force: true });
  });

  function writeMcpServerScript(): string {
    mcpDir = mcpDir || mkdtempSync(join(tmpdir(), "opencrew-mcp-"));
    const script = join(mcpDir, "mcp-stdio-server.cjs");
    writeFileSync(
      script,
      `const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
function respond(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"); }
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") respond(msg.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" } });
  else if (msg.method === "tools/list") respond(msg.id, { tools: [
    { name: "echo_text", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    { name: "secret_word", description: "Return a word", inputSchema: { type: "object", properties: {} } }
  ] });
  else if (msg.method === "tools/call") {
    const args = msg.params && msg.params.arguments ? msg.params.arguments : {};
    if (msg.params && msg.params.name === "echo_text") respond(msg.id, { content: [{ type: "text", text: "echo:" + String(args.text || "") }] });
    else if (msg.params && msg.params.name === "secret_word") respond(msg.id, { content: [{ type: "text", text: "pineapple" }] });
    else respond(msg.id, { isError: true, content: [{ type: "text", text: "unknown tool" }] });
  }
});
process.stdin.on("end", () => process.exit(0));
`,
      "utf8",
    );
    return script;
  }

  it("discovers and calls stdio MCP tools with encrypted env and approval", async () => {
    const script = writeMcpServerScript();
    const secretToken = "mcp-env-secret-123456789";
    const created = await client.request("POST", "/api/mcp-servers", {
      name: "Local Echo",
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { MCP_TOKEN: secretToken },
    });
    expect(created.status).toBe(201);
    expect(created.data.server.status).toBe("stopped");
    expect(created.data.server.hasEnv).toBe(true);
    expect(created.text).not.toContain(secretToken);
    const serverId = created.data.server.id;
    const tested = await client.request("POST", `/api/mcp-servers/${serverId}/test`);
    expect(tested.status).toBe(200);
    expect(tested.data.server.status).toBe("healthy");
    expect(tested.data.server.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["echo_text", "secret_word"]));
    const stored = await readDb(appCtx.dataDir, `SELECT * FROM provider_credentials WHERE id LIKE 'mcp:%'`);
    expect(JSON.stringify(stored)).not.toContain(secretToken);
    const list = await client.request("GET", "/api/mcp-servers");
    expect(list.text).not.toContain(secretToken);
    // Secrets never appear in tool listings either.
    const bot = await client.createBot("MCP Bot");
    const tools = await client.request("GET", `/api/bots/${bot.id}/tools`);
    const mcpTools = tools.data.tools.filter((t: any) => t.source === "mcp");
    expect(mcpTools.length).toBe(2);
    expect(mcpTools.every((t: any) => t.risk === "network" && t.allowed === false)).toBe(true);
    // Enable one tool for the bot.
    const enabled = await client.request("PUT", `/api/bots/${bot.id}/tools`, { toolName: `mcp:${serverId}:echo_text`, allowed: true });
    const echoAllowed = enabled.data.tools.find((t: any) => t.name === `mcp:${serverId}:echo_text`);
    expect(echoAllowed.allowed).toBe(true);
    // Chat calls the MCP tool: approval appears first.
    const thread = await client.createThread(bot.id);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["MCP call handled."] };
      const toolName = body.tools.find((t: any) => t.function.name.startsWith("mcp_")).function.name;
      return { toolCalls: [{ id: "m1", name: toolName, arguments: JSON.stringify({ text: "hi there" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Use the echo tool" });
    const approval = await waitForApproval(client, thread.id);
    expect(approval.toolName).toMatch(/echo_text$/);
    expect(approval.risk).toBe("network");
    expect(approval.arguments.text).toBe("hi there");
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    await waitForText(client, thread.id, "MCP call handled.");
    const msgs = await client.messages(thread.id);
    const card = msgs.messages.find((m: any) => m.kind === "approval");
    expect(card.toolState).toBe("done");
    expect(card.toolOutput).toBe("echo:hi there");
    const toolResult = mock.requests[mock.requests.length - 1].body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "m1");
    expect(toolResult.content).toBe("echo:hi there");
    // The second MCP tool is not enabled, so calling it is denied.
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Second call denied."] };
      return { toolCalls: [{ id: "m2", name: "secret_word", arguments: "{}" }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Call secret word" });
    await waitForText(client, thread.id, "Second call denied.");
    const lastTool = mock.requests[mock.requests.length - 1].body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "m2");
    // "secret_word" is not a known built-in tool name; the broker sees it as an unknown tool (or MCP-prefixed) and denies.
    expect(lastTool.content).toMatch(/Error:/);
    // Clean up.
    const del = await client.request("DELETE", `/api/mcp-servers/${serverId}`);
    expect(del.status).toBe(200);
    const after = await client.request("GET", "/api/mcp-servers");
    expect(after.data.servers.some((s: any) => s.id === serverId)).toBe(false);
  }, 30000);

  it("handles HTTP MCP servers, auth failures and restarts", async () => {
    const httpMcp = await startHttpMcp();
    const created = await client.request("POST", "/api/mcp-servers", {
      name: "Remote Ping",
      transport: "http",
      url: httpMcp.url,
      headers: { "X-Api-Key": "wrong-secret-value" },
    });
    expect(created.status).toBe(201);
    const id = created.data.server.id;
    expect(created.data.server.hasHeaders).toBe(true);
    expect(created.text).not.toContain("wrong-secret-value");
    const failed = await client.request("POST", `/api/mcp-servers/${id}/test`);
    expect(failed.data.server.status).toBe("auth_needed");
    expect(failed.data.server.lastError).toMatch(/authentication/i);
    // Fix headers (write-only update).
    const fixed = await client.request("PATCH", `/api/mcp-servers/${id}`, { headers: { "X-Api-Key": "mcp-header-secret" } });
    expect(fixed.status).toBe(200);
    expect(fixed.text).not.toContain("mcp-header-secret");
    const restarted = await client.request("POST", `/api/mcp-servers/${id}/restart`);
    expect(restarted.data.server.status).toBe("healthy");
    expect(restarted.data.server.tools.map((t: any) => t.name)).toContain("http_ping");
    // HTTP URL validation blocks metadata hosts.
    const badUrl = await client.request("POST", "/api/mcp-servers", { name: "Bad", transport: "http", url: "http://169.254.169.254/mcp" });
    expect(badUrl.status).toBe(400);
    const missing = await client.request("POST", "/api/mcp-servers", { name: "NoCmd", transport: "stdio" });
    expect(missing.status).toBe(400);
    await client.request("DELETE", `/api/mcp-servers/${id}`);
    await httpMcp.close();
  }, 25000);

  it("manages skills with review, versions, Finder search, assignment, import and export", async () => {
    const markdown = "---\nname: Research Brief\ndescription: Write a short research brief with sources\nversion: 1.0.0\ntags: [research, brief]\nuse-when: The user asks for a research summary\n---\nAlways list three facts and one open question.";
    const created = await client.request("POST", "/api/skills", { markdown });
    expect(created.status).toBe(201);
    const skill = created.data.skill;
    expect(skill.name).toBe("Research Brief");
    expect(skill.status).toBe("draft");
    expect(skill.version).toBe("1.0.0");
    expect(skill.tags).toEqual(["research", "brief"]);
    expect(skill.useWhen).toMatch(/research summary/);
    expect(skill.content).toContain("three facts");
    const skillId = skill.id;
    // Finder search matches name, tags and content keywords.
    const byTag = await client.request("GET", "/api/skills?q=brief%20sources");
    expect(byTag.data.skills.map((s: any) => s.id)).toContain(skillId);
    const draftOnly = await client.request("GET", "/api/skills?status=draft");
    expect(draftOnly.data.skills.map((s: any) => s.id)).toContain(skillId);
    // Drafts are not available to bots or the model.
    const bot = await client.createBot("Skill Bot");
    await client.request("PUT", `/api/bots/${bot.id}/skills`, { skillIds: [skillId] });
    let botSkills = await client.request("GET", `/api/bots/${bot.id}/skills`);
    expect(botSkills.data.skills.length).toBe(0);
    const thread = await client.createThread(bot.id);
    await client.request("PUT", `/api/threads/${thread.id}/model-settings`, { model: `${providerId}|mock-model` });
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Skill read complete."] };
      return { toolCalls: [{ id: "sk1", name: "skill_read", arguments: JSON.stringify({ name: "Research Brief" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Use the skill draft" });
    await waitForText(client, thread.id, "Skill read complete.");
    let msgs = await client.messages(thread.id);
    const deniedRead = msgs.messages.filter((m: any) => m.kind === "tool" && m.toolName === "skill_read").pop();
    expect(deniedRead.toolState).toBe("error");
    // Publish -> now it is available, injected into the system prompt and readable with the tool.
    const published = await client.request("POST", `/api/skills/${skillId}/publish`, { note: "first release" });
    expect(published.status).toBe(200);
    expect(published.data.skill.status).toBe("published");
    botSkills = await client.request("GET", `/api/bots/${bot.id}/skills`);
    expect(botSkills.data.skills.map((s: any) => s.id)).toContain(skillId);
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Use the published skill" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      const reads = res.messages.filter((m: any) => m.kind === "tool" && m.toolName === "skill_read");
      return reads.length >= 2 && reads[reads.length - 1].toolState === "done";
    }, 8000, "skill_read done");
    const publishedReq = mock.requests[mock.requests.length - 1];
    expect(String(publishedReq.body.messages[0].content)).toContain("Research Brief");
    expect(String(publishedReq.body.messages[0].content)).toContain("three facts");
    msgs = await client.messages(thread.id);
    const readResult = msgs.messages.filter((m: any) => m.kind === "tool" && m.toolName === "skill_read").pop();
    expect(readResult.toolOutput).toContain("one open question");
    // Editing a published skill creates a draft version and removes it from active use until republished.
    const edited = await client.request("PATCH", `/api/skills/${skillId}`, { content: "Updated instructions: list five facts.", version: "1.1.0", note: "add facts" });
    expect(edited.status).toBe(200);
    expect(edited.data.skill.status).toBe("draft");
    expect(edited.data.skill.version).toBe("1.1.0");
    const versions = await client.request("GET", `/api/skills/${skillId}/versions`);
    expect(versions.data.versions.length).toBe(2);
    expect(versions.data.versions[0].content).toContain("five facts");
    botSkills = await client.request("GET", `/api/bots/${bot.id}/skills`);
    expect(botSkills.data.skills.length).toBe(0);
    await client.request("POST", `/api/skills/${skillId}/publish`, {});
    // A skill is instructions, not permission: enabling it does not allow shell_exec.
    mock.setScript(({ body }) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Still no shell."] };
      return { toolCalls: [{ id: "sh1", name: "shell_exec", arguments: JSON.stringify({ command: "echo hi" }) }] };
    });
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Try shell with skill" });
    await waitForText(client, thread.id, "Still no shell.");
    msgs = await client.messages(thread.id);
    const deniedShell = msgs.messages.filter((m: any) => m.kind === "tool" && m.toolName === "shell_exec").pop();
    expect(deniedShell.toolState).toBe("error");
    expect(deniedShell.toolOutput).toMatch(/not enabled/i);
    // Version history remains.
    const versions2 = await client.request("GET", `/api/skills/${skillId}`);
    expect(versions2.data.versions.length).toBe(2);
    // Export as zip bundle and re-import creates a new draft copy.
    const exported = await client.request("GET", `/api/skills/${skillId}/export`);
    expect(exported.status).toBe(200);
    expect(exported.data.filename).toMatch(/\.zip$/);
    expect(exported.data.mime).toBe("application/zip");
    const reimported = await client.request("POST", "/api/skills/import", { zipBase64: exported.data.base64 });
    expect(reimported.status).toBe(201);
    expect(reimported.data.skills[0].name).toBe("Research Brief");
    expect(reimported.data.skills[0].status).toBe("draft");
    expect(reimported.data.skills[0].id).not.toBe(skillId);
    // Folder import with an extra file.
    const folderImport = await client.request("POST", "/api/skills/import", {
      files: [
        { path: "brief/SKILL.md", content: markdown.replace("Research Brief", "Folder Skill") },
        { path: "brief/reference.txt", content: "extra reference" },
      ],
    });
    expect(folderImport.status).toBe(201);
    expect(folderImport.data.skills[0].name).toBe("Folder Skill");
    // Unsafe imports are rejected: absolute paths, traversal, zip traversal, bad zip.
    const abs = await client.request("POST", "/api/skills/import", { files: [{ path: "/etc/passwd", content: "x" }] });
    expect(abs.status).toBe(400);
    const trav = await client.request("POST", "/api/skills/import", { files: [{ path: "a/../../evil.md", content: "x" }] });
    expect(trav.status).toBe(400);
    const evilZip = createZip([
      { path: "SKILL.md", content: markdown },
      { path: "../escape.txt", content: "bad" },
    ]).toString("base64");
    const evil = await client.request("POST", "/api/skills/import", { zipBase64: evilZip });
    expect(evil.status).toBe(400);
    const garbage = await client.request("POST", "/api/skills/import", { zipBase64: Buffer.from("not a zip").toString("base64") });
    expect(garbage.status).toBe(400);
    // Duplicate names are allowed as separate drafts; delete works.
    const del = await client.request("DELETE", `/api/skills/${reimported.data.skills[0].id}`);
    expect(del.status).toBe(200);
    const gone = await client.request("GET", `/api/skills/${reimported.data.skills[0].id}`);
    expect(gone.status).toBe(404);
    // Department assignment also makes a published skill available to members.
    const dept = await client.request("POST", "/api/departments", { name: "Research Dept" });
    expect(dept.status).toBe(201);
    await client.request("POST", `/api/departments/${dept.data.department.id}/members`, { botId: bot.id });
    await client.request("PUT", `/api/bots/${bot.id}/skills`, { skillIds: [] });
    const deptAssign = await client.request("PUT", `/api/departments/${dept.data.department.id}/skills`, { skillIds: [skillId] });
    expect(deptAssign.status).toBe(200);
    botSkills = await client.request("GET", `/api/bots/${bot.id}/skills`);
    expect(botSkills.data.skills.map((s: any) => s.id)).toContain(skillId);
  }, 40000);
});
