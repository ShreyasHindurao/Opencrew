import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenCrewServer, type OpenCrewServer } from "../server/index.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MockReply {
  deltas?: string[];
  toolCalls?: { id: string; name: string; arguments: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  delayMs?: number;
  errorStatus?: number;
}

export type MockScript = (body: any, index: number) => MockReply;

export interface MockProvider {
  url: string;
  requests: any[];
  setScript(script: MockScript): void;
  close(): Promise<void>;
}

export async function startMockProvider(initial?: MockScript): Promise<MockProvider> {
  let script: MockScript = initial ?? (() => ({ deltas: ["Hello", " world"], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  const requests: any[] = [];
  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: any = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // ignore
    }
    requests.push(body);
    const reply = script(body, requests.length - 1);
    if (reply.errorStatus) {
      res.writeHead(reply.errorStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock provider error sk-secretkey1234567890" } }));
      return;
    }
    let closed = false;
    req.on("close", () => {
      closed = true;
    });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const send = (obj: unknown) => {
      if (!closed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
    try {
      if (reply.toolCalls?.length) {
        if (reply.delayMs) await sleep(reply.delayMs);
        for (let i = 0; i < reply.toolCalls.length; i++) {
          const tc = reply.toolCalls[i];
          send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] } }] });
          send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: tc.arguments } }] } }] });
        }
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        for (const d of reply.deltas ?? []) {
          if (reply.delayMs) await sleep(reply.delayMs);
          if (closed) return;
          send({ choices: [{ index: 0, delta: { content: d }, finish_reason: null }] });
        }
        if (reply.delayMs) await sleep(reply.delayMs);
        if (closed) return;
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        if (reply.usage) send({ choices: [], usage: reply.usage });
      }
      if (!closed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } catch {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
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
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

export class TestClient {
  cookie: string | null = null;
  csrf: string | null = null;
  baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  async request(method: string, path: string, body?: unknown, opts: { csrf?: boolean; raw?: boolean } = {}): Promise<{ status: number; data: any; text: string; headers: Headers }> {
    const headers: Record<string, string> = {};
    if (this.cookie) headers["Cookie"] = this.cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && this.csrf && opts.csrf !== false) headers["X-CSRF-Token"] = this.csrf;
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      const pair = setCookie.split(";")[0];
      this.cookie = pair.endsWith("=") ? null : pair;
    }
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data, text, headers: res.headers };
  }

  async setup(password = "correct-horse-battery"): Promise<void> {
    const res = await this.request("POST", "/api/auth/setup", { password }, { csrf: false });
    if (res.status !== 201) throw new Error(`setup failed: ${res.status} ${res.text}`);
    this.csrf = res.data.csrfToken;
  }

  async login(password = "correct-horse-battery"): Promise<void> {
    const res = await this.request("POST", "/api/auth/login", { password }, { csrf: false });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.text}`);
    this.csrf = res.data.csrfToken;
  }

  async createBot(name: string, extra: Record<string, unknown> = {}) {
    const res = await this.request("POST", "/api/bots", { name, ...extra });
    if (res.status !== 201) throw new Error(`createBot failed: ${res.status} ${res.text}`);
    return res.data.bot;
  }

  async createThread(botId: string, title = "Test thread") {
    const res = await this.request("POST", `/api/bots/${botId}/threads`, { title });
    if (res.status !== 201) throw new Error(`createThread failed: ${res.status} ${res.text}`);
    return res.data.thread;
  }

  async messages(threadId: string) {
    const res = await this.request("GET", `/api/threads/${threadId}/messages`);
    if (res.status !== 200) throw new Error(`messages failed: ${res.status} ${res.text}`);
    return res.data as { thread: any; messages: any[] };
  }

  async upload(botId: string, threadId: string | null, filename: string, content: Buffer | string, type: string) {
    const form = new FormData();
    form.set("botId", botId);
    if (threadId) form.set("threadId", threadId);
    const blob = new Blob([content], { type });
    form.set("file", blob, filename);
    const headers: Record<string, string> = {};
    if (this.cookie) headers["Cookie"] = this.cookie;
    if (this.csrf) headers["X-CSRF-Token"] = this.csrf;
    const res = await fetch(`${this.baseUrl}/api/uploads`, { method: "POST", headers, body: form });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, data, text };
  }
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function startTestApp(opts: { dataDir?: string; modelProvider?: MockProvider } = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "opencrew-test-"));
  const provider = opts.modelProvider;
  const app: OpenCrewServer = createOpenCrewServer({
    dataDir,
    port: 0,
    modelEnv: provider
      ? { baseUrl: provider.url, apiKey: "test-key", model: "mock-model" }
      : { baseUrl: undefined, apiKey: undefined, model: undefined },
  });
  const { url } = await app.listen(0, "127.0.0.1");
  return {
    app,
    url,
    dataDir,
    async cleanup(removeData = true) {
      await app.close();
      if (removeData) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
