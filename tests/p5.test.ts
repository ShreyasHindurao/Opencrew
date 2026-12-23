import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patternMatches, ruleMatchText } from "../server/policy.ts";
import { redactAll } from "../server/logger.ts";
import { createZipFiles, readZipFiles } from "../server/zip.ts";
import { startTestApp, TestClient, waitFor } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface P5Reply {
  deltas?: string[];
  toolCalls?: { id: string; name: string; arguments: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  delayMs?: number;
  errorStatus?: number;
}

interface P5Mock {
  url: string;
  requests: any[];
  setScript(fn: (body: any) => P5Reply): void;
  close(): Promise<void>;
}

async function startP5Mock(): Promise<P5Mock> {
  let script: (body: any) => P5Reply = () => ({ deltas: ["Hello", " there."], usage: { prompt_tokens: 100, completion_tokens: 50 } });
  const requests: any[] = [];
  const server: Server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      const auth = String(req.headers.authorization ?? "");
      if (auth.includes("bad")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model", context_window: 32000 }, { id: "mock-alt", context_window: 32000 }] }));
      return;
    }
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
      body = {};
    }
    requests.push(body);
    const reply = script(body);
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

function readDb(dataDir: string, sql: string, ...params: any[]): any[] {
  const db = new DatabaseSync(join(dataDir, "opencrew.db"));
  try {
    return db.prepare(sql).all(...params) as any[];
  } finally {
    db.close();
  }
}

async function waitForTurnDone(client: TestClient, threadId: string, label = "turn done") {
  await waitFor(async () => {
    const res = await client.messages(threadId);
    const last = [...res.messages].reverse().find((m: any) => m.role === "assistant");
    return Boolean(last && last.status !== "streaming" && last.status !== "queued");
  }, 12000, label);
}

function lastUserText(body: any): string {
  const users = (body.messages ?? []).filter((m: any) => m.role === "user");
  return String(users[users.length - 1]?.content ?? "");
}

describe("part 5 unit helpers", () => {
  it("matches always-allow patterns exactly and rejects wildcards for command tools in policy rules", () => {
    expect(ruleMatchText("shell_exec", { command: "echo hi" })).toBe("echo hi");
    expect(ruleMatchText("file_write", { path: "notes/a.md", content: "x" })).toBe("notes/a.md");
    expect(patternMatches("echo hi", "echo hi", false)).toBe(true);
    expect(patternMatches("echo *", "echo hi", false)).toBe(false);
    expect(patternMatches("echo *", "echo hi", true)).toBe(true);
    expect(patternMatches("", "anything", false)).toBe(true);
  });

  it("redacts secrets, headers, cookies and query parameters in log text", () => {
    const secret = "plain-secret-value-123456";
    const raw = `Authorization: Bearer abcdefghijklmnop Cookie: opencrew_session=abc123 key sk-abcdefghijklmnop1234 ?api_key=zzz ${secret}`;
    const out = redactAll(raw, [secret]);
    expect(out).not.toContain(secret);
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).not.toContain("opencrew_session=abc123");
    expect(out).not.toContain("api_key=zzz");
    expect(out).toMatch(/redacted/);
  });
});

describe("part 5 settings, security, usage and backups", () => {
  let mock: P5Mock;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let providerId = "";
  let providerSecret = "sk-live-provider-secret-123456789";
  let modelRef = "";
  let altRef = "";
  let fileBot: any;
  let fileThread: any;

  beforeAll(async () => {
    mock = await startP5Mock();
    ctx = await startTestApp();
    client = new TestClient(ctx.url);
    await client.setup();
    const provider = await client.request("POST", "/api/providers", {
      presetId: "custom-openai",
      name: "P5 Mock",
      baseUrl: mock.url,
      apiKey: providerSecret,
    });
    expect(provider.status).toBe(201);
    providerId = provider.data.provider.id;
    const refreshed = await client.request("POST", `/api/providers/${providerId}/models`);
    expect(refreshed.status).toBe(200);
    modelRef = `${providerId}|mock-model`;
    altRef = `${providerId}|mock-alt`;
    const setDefault = await client.request("POST", "/api/models/default", { model: modelRef });
    expect(setDefault.status).toBe(200);
  });

  afterAll(async () => {
    await mock.close();
    await ctx.cleanup();
  });

  it("switches the next-turn model mid-chat without changing the running turn", async () => {
    const bot = await client.createBot("Switcher", { model: modelRef });
    const thread = await client.createThread(bot.id, "Switch thread");
    mock.setScript(() => ({ deltas: ["Model ", "answer"], delayMs: 180, usage: { prompt_tokens: 40, completion_tokens: 10 } }));
    const startIndex = mock.requests.length;
    const sent = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "First question" });
    expect(sent.status).toBe(201);
    await waitFor(async () => {
      const active = await client.request("GET", `/api/threads/${thread.id}/active-model`);
      return active.data?.active?.busy === true;
    }, 8000, "busy turn");
    const switched = await client.request("PATCH", `/api/threads/${thread.id}/model-settings`, { model: altRef });
    expect(switched.status).toBe(200);
    expect(switched.data.appliesToNextTurn).toBe(true);
    const during = await client.request("GET", `/api/threads/${thread.id}/active-model`);
    expect(during.data.active.busy).toBe(true);
    expect(during.data.active.activeModel).toBe(modelRef);
    expect(during.data.active.nextModel).toBe(altRef);
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.status === "complete" && m.content.includes("Model answer"));
    }, 10000, "first answer");
    const firstRequests = mock.requests.slice(startIndex);
    expect(firstRequests.length).toBeGreaterThan(0);
    expect(firstRequests[0].model).toBe("mock-model");
    mock.setScript(() => ({ deltas: ["Second answer"], usage: { prompt_tokens: 30, completion_tokens: 5 } }));
    const secondIndex = mock.requests.length;
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Second question" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.status === "complete" && m.content.includes("Second answer"));
    }, 10000, "second answer");
    expect(mock.requests[secondIndex].model).toBe("mock-alt");
    const done = await client.request("GET", `/api/threads/${thread.id}/active-model`);
    expect(done.data.active.busy).toBe(false);
    expect(done.data.active.nextModel).toBe(altRef);
    // Bot default model change is audited too.
    const patched = await client.request("PATCH", `/api/bots/${bot.id}/model`, { model: modelRef });
    expect(patched.status).toBe(200);
    expect(patched.data.bot.model).toBe(modelRef);
    expect(patched.data.appliesToNextTurn).toBe(true);
    expect(readDb(ctx.dataDir, `SELECT * FROM audit_events WHERE type = 'model.bot_changed'`).length).toBeGreaterThan(0);
    expect((await client.request("PATCH", `/api/bots/${bot.id}/model`, { model: "not-a-model" })).status).toBe(400);
  });

  it("generates wizard choices with a real model, keeps the form on errors and creates only on confirm", async () => {
    const before = (await client.request("GET", "/api/bots")).data.bots.length;
    mock.setScript((body) => {
      const sys = String(body.messages?.[0]?.content ?? "");
      if (sys.includes("setup choices")) {
        return {
          deltas: [
            JSON.stringify({
              name: "Juno",
              role: "Release Planner",
              title: "Plan releases",
              personality: "Calm and brief.",
              soul: "You plan releases in small clear steps.",
              starterInstructions: "Ask for the release date first.",
              model: modelRef,
              tools: ["workspace_read", "file_list", "not_a_real_tool"],
              toolGroups: ["files", "memory", "unknown_group"],
              avatarColor: "purple",
            }),
          ],
          usage: { prompt_tokens: 120, completion_tokens: 80 },
        };
      }
      return { deltas: ["ok"] };
    });
    const res = await client.request("POST", "/api/bots/setup-options", { role: "release planner", description: "Plans software releases" });
    expect(res.status).toBe(200);
    const opts = res.data.result.options;
    expect(opts.name).toBe("Juno");
    expect(opts.role).toBe("Release Planner");
    expect(opts.model).toBe(modelRef);
    expect(opts.tools).toEqual(["workspace_read", "file_list"]);
    expect(opts.toolGroups).toEqual(["files", "memory"]);
    expect(opts.avatarColor).toBe("purple");
    const after = (await client.request("GET", "/api/bots")).data.bots.length;
    expect(after).toBe(before);
    // Invalid model output keeps the form and creates nothing.
    mock.setScript(() => ({ deltas: ["not json at all"] }));
    const bad = await client.request("POST", "/api/bots/setup-options", { role: "x", description: "y" });
    expect(bad.status).toBe(502);
    expect((await client.request("GET", "/api/bots")).data.bots.length).toBe(before);
    // Confirm creates the bot with the edited choices.
    const created = await client.request("POST", "/api/bots", {
      name: opts.name,
      role: opts.role,
      description: opts.title,
      personality: opts.personality,
      soul: `${opts.soul}\n${opts.starterInstructions}`,
      avatarColor: opts.avatarColor,
      model: opts.model,
    });
    expect(created.status).toBe(201);
    const perm = await client.request("PUT", `/api/bots/${created.data.bot.id}/permissions`, { toolGroups: opts.toolGroups });
    expect(perm.status).toBe(200);
    expect((await client.request("GET", "/api/bots")).data.bots.length).toBe(before + 1);
  });

  it("installs presets as editable copies, seeds them on first start and exports a pack", async () => {
    const list = await client.request("GET", "/api/presets");
    expect(list.status).toBe(200);
    expect(list.data.presets.map((p: any) => p.id)).toEqual(expect.arrayContaining(["research-analyst", "content-editor", "support-lead"]));
    expect(list.text).not.toMatch(/MausBot/i);
    expect(list.data.categories.length).toBeGreaterThan(1);
    const installed = await client.request("POST", "/api/presets/research-analyst/install", { name: "Mira Copy" });
    expect(installed.status).toBe(201);
    const bot = installed.data.bot;
    expect(bot.name).toBe("Mira Copy");
    expect(bot.role).toBe("Research Analyst");
    const perms = await client.request("GET", `/api/bots/${bot.id}/permissions`);
    expect(perms.data.permissions.toolGroups).toContain("files");
    const policy = await client.request("GET", `/api/bots/${bot.id}/approval-policy`);
    expect(policy.data.policy.level).toBe("ask");
    // The copy is editable.
    const edited = await client.request("PATCH", `/api/bots/${bot.id}`, { name: "Mira Edited" });
    expect(edited.status).toBe(200);
    expect(edited.data.bot.name).toBe("Mira Edited");
    const pack = await client.request("GET", "/api/presets/export");
    expect(pack.status).toBe(200);
    expect(pack.data.app).toBe("opencrew");
    expect(pack.data.presets.length).toBeGreaterThanOrEqual(3);
  });

  it("enforces approval levels, scoped always-allow rules and immediate revocation", async () => {
    fileBot = await client.createBot("File Worker", { model: modelRef });
    fileThread = await client.createThread(fileBot.id, "Files");
    expect((await client.request("PUT", `/api/bots/${fileBot.id}/tools`, { toolName: "file_write", allowed: true })).status).toBe(200);
    expect((await client.request("PUT", `/api/bots/${fileBot.id}/tools`, { toolName: "file_patch", allowed: true })).status).toBe(200);
    // Execute rules need an exact pattern and no wildcards.
    const noPattern = await client.request("POST", "/api/always-allow", { botId: fileBot.id, toolName: "shell_exec" });
    expect(noPattern.status).toBe(400);
    const wildcard = await client.request("POST", "/api/always-allow", { botId: fileBot.id, toolName: "shell_exec", pattern: "echo *" });
    expect(wildcard.status).toBe(400);
    const exact = await client.request("POST", "/api/always-allow", { botId: fileBot.id, toolName: "shell_exec", pattern: "echo hi" });
    expect(exact.status).toBe(201);
    // Default policy asks first.
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Done."], usage: { prompt_tokens: 10, completion_tokens: 2 } };
      return { toolCalls: [{ id: "c1", name: "file_write", arguments: JSON.stringify({ path: "ask.txt", content: "asked" }) }] };
    });
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Write ask.txt" });
    let approval: any = null;
    await waitFor(async () => {
      const res = await client.request("GET", `/api/approvals?status=pending&threadId=${fileThread.id}`);
      approval = res.data.approvals[0] ?? null;
      return Boolean(approval);
    }, 8000, "pending approval");
    expect((await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "deny" })).status).toBe(200);
    await waitForTurnDone(client, fileThread.id, "denied turn done");
    // Always-allow for file_write skips approval.
    const rule = await client.request("POST", "/api/always-allow", { botId: fileBot.id, toolName: "file_write", pattern: "auto.txt", pathPrefix: "" });
    expect(rule.status).toBe(201);
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Done."] };
      return { toolCalls: [{ id: "c1b", name: "file_write", arguments: JSON.stringify({ path: "auto.txt", content: "allowed by rule" }) }] };
    });
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Write auto.txt" });
    await waitFor(async () => {
      const res = await client.messages(fileThread.id);
      return res.messages.some((m: any) => m.kind === "tool" && m.toolName === "file_write" && m.toolState === "done");
    }, 10000, "auto write done");
    expect((await client.request("GET", `/api/approvals?status=pending&threadId=${fileThread.id}`)).data.approvals.length).toBe(0);
    // Revoking the rule applies immediately to the next call.
    const revoke = await client.request("DELETE", `/api/always-allow/${rule.data.rule.id}`);
    expect(revoke.status).toBe(200);
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Done."] };
      return { toolCalls: [{ id: "c1c", name: "file_write", arguments: JSON.stringify({ path: "auto.txt", content: "needs approval again" }) }] };
    });
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Write auto.txt again" });
    await waitFor(async () => {
      const res = await client.request("GET", `/api/approvals?status=pending&threadId=${fileThread.id}`);
      return (res.data.approvals ?? []).length > 0;
    }, 8000, "approval needed after revoke");
    const pending = (await client.request("GET", `/api/approvals?status=pending&threadId=${fileThread.id}`)).data.approvals[0];
    await client.request("POST", `/api/approvals/${pending.id}/decide`, { decision: "allow" });
    await waitForTurnDone(client, fileThread.id, "allowed turn done");
    // auto_edits runs writes without asking; custom deny blocks them.
    const autoEdits = await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, { level: "auto_edits" });
    expect(autoEdits.status).toBe(200);
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Done."] };
      return { toolCalls: [{ id: "c2", name: "file_write", arguments: JSON.stringify({ path: "auto2.txt", content: "auto edits" }) }] };
    });
    const beforeAuto = (await client.messages(fileThread.id)).messages.length;
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Write auto2.txt" });
    await waitFor(async () => {
      const res = await client.messages(fileThread.id);
      return res.messages.slice(beforeAuto).some((m: any) => m.kind === "tool" && m.toolName === "file_write" && m.toolState === "done");
    }, 10000, "auto_edits write");
    expect((await client.request("GET", `/api/approvals?status=pending&threadId=${fileThread.id}`)).data.approvals.length).toBe(0);
    // Full needs explicit confirmation.
    expect((await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, { level: "full" })).status).toBe(400);
    expect((await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, { level: "full", confirmFull: true })).status).toBe(200);
    const custom = await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, {
      level: "custom",
      custom: { read: "auto", write: "deny", execute: "ask", network: "ask", destructive: "deny" },
    });
    expect(custom.status).toBe(200);
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Denied handled."] };
      return { toolCalls: [{ id: "c3", name: "file_write", arguments: JSON.stringify({ path: "denied.txt", content: "no" }) }] };
    });
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Write denied.txt" });
    await waitFor(async () => {
      const res = await client.messages(fileThread.id);
      const tool = [...res.messages].reverse().find((m: any) => m.kind === "tool" && m.toolName === "file_write");
      return Boolean(tool && String(tool.toolOutput ?? "").includes("approval policy"));
    }, 10000, "policy denial");
    const rules = await client.request("GET", `/api/always-allow?botId=${fileBot.id}`);
    expect(rules.data.rules.every((r: any) => r.toolName !== "file_write" || r.status !== "active")).toBe(true);
    // Restore ask level for later tests.
    await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, { level: "ask" });
  });

  it("shows real inspector data: tool calls, approvals, file diffs, artifacts and redacted output", async () => {
    // Use the auto_edits write from the previous test plus a patch with a before/after diff.
    await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, { level: "auto_edits" });
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Patched."], usage: { prompt_tokens: 20, completion_tokens: 4 } };
      return { toolCalls: [{ id: "p1", name: "file_patch", arguments: JSON.stringify({ path: "auto2.txt", find: "auto edits", replace: "patched content" }) }] };
    });
    const beforeLen = (await client.messages(fileThread.id)).messages.length;
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Patch auto2.txt" });
    await waitFor(async () => {
      const res = await client.messages(fileThread.id);
      return res.messages.slice(beforeLen).some((m: any) => m.kind === "tool" && m.toolName === "file_patch" && m.toolState === "done");
    }, 10000, "patch done");
    await waitForTurnDone(client, fileThread.id, "patch turn done");
    const view = await client.request("GET", `/api/threads/${fileThread.id}/inspector?limit=5`);
    expect(view.status).toBe(200);
    expect(view.data.inspector.turns.length).toBeGreaterThan(0);
    expect(view.data.inspector.context).toBeTruthy();
    const turnSummary = view.data.inspector.turns[0];
    const detail = await client.request("GET", `/api/turns/${turnSummary.messageId}/inspector`);
    expect(detail.status).toBe(200);
    const d = detail.data.inspector;
    expect(d.tools.some((t: any) => t.toolName === "file_patch" && t.input?.path === "auto2.txt" && t.state === "done")).toBe(true);
    expect(d.fileChanges.some((c: any) => c.path === "auto2.txt" && c.action === "update" && c.beforeContent === "auto edits" && c.afterContent === "patched content")).toBe(true);
    expect(d.fileChanges[0].beforeHash).not.toBe(d.fileChanges[0].afterHash);
    expect(d.artifacts.length).toBeGreaterThan(0);
    expect(d.usage.length).toBeGreaterThan(0);
    expect(d.approvals).toBeDefined();
    // Inspector redacts secrets in tool output.
    const { resolveEffectiveRoot } = await import("../server/files.ts");
    const root = resolveEffectiveRoot(ctx.app.store.db, ctx.dataDir, fileBot.id, fileThread.id).root;
    writeFileSync(join(root, "leak.txt"), "key is sk-abcdefghijklmnop1234\n", "utf8");
    const secretRule = await client.request("POST", "/api/always-allow", { botId: fileBot.id, toolName: "workspace_read", pattern: "leak.txt" });
    expect(secretRule.status).toBe(201);
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Read it."] };
      return { toolCalls: [{ id: "r1", name: "workspace_read", arguments: JSON.stringify({ path: "leak.txt" }) }] };
    });
    const beforeRead = (await client.messages(fileThread.id)).messages.length;
    await client.request("POST", `/api/threads/${fileThread.id}/messages`, { content: "Read leak.txt" });
    await waitFor(async () => {
      const res = await client.messages(fileThread.id);
      return res.messages.slice(beforeRead).some((m: any) => m.kind === "tool" && m.toolName === "workspace_read" && m.toolState === "done");
    }, 10000, "read leak done");
    await waitForTurnDone(client, fileThread.id, "leak turn done");
    const view2 = await client.request("GET", `/api/threads/${fileThread.id}/inspector?limit=1`);
    const detail2 = await client.request("GET", `/api/turns/${view2.data.inspector.turns[0].messageId}/inspector`);
    expect(detail2.text).not.toContain("sk-abcdefghijklmnop1234");
    expect(detail2.data.inspector.tools.some((t: any) => String(t.output ?? "").includes("[redacted]"))).toBe(true);
    expect(detail2.data.inspector.redacted).toBe(true);
    await client.request("PUT", `/api/bots/${fileBot.id}/approval-policy`, { level: "ask" });
  });

  it("manages write-only credentials, rotation, revocation, master key status and rotation without leaks", async () => {
    const list = await client.request("GET", "/api/credentials");
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(providerSecret);
    const cred = list.data.credentials.find((c: any) => c.providerId === providerId);
    expect(cred.configured).toBe(true);
    expect(cred.hint).toBe("••••6789");
    expect(cred.id).toBe(`provider:${providerId}`);
    expect(list.data.masterKey.available).toBe(true);
    const secondSecret = "sk-live-second-secret-555555";
    const added = await client.request("POST", "/api/credentials", { providerId, value: secondSecret });
    expect(added.status).toBe(201);
    expect(added.text).not.toContain(secondSecret);
    expect(added.data.credential.hint).toBe("••••5555");
    const rotated = await client.request("POST", `/api/credentials/${encodeURIComponent(cred.id)}/rotate`, { value: "sk-live-rotated-secret-777777" });
    expect(rotated.status).toBe(200);
    expect(rotated.text).not.toContain("sk-live-rotated-secret-777777");
    expect(rotated.data.credential.hint).toBe("••••7777");
    const tested = await client.request("POST", `/api/credentials/${encodeURIComponent(cred.id)}/test`);
    expect(tested.status).toBe(200);
    expect(tested.data.health.status).toBe("healthy");
    const history = await client.request("GET", `/api/credentials/history?credentialId=${encodeURIComponent(cred.id)}`);
    expect(history.data.history.map((h: any) => h.action)).toEqual(expect.arrayContaining(["updated", "rotated", "tested"]));
    // Plaintext never appears in the database file.
    const rawDb = readFileSync(join(ctx.dataDir, "opencrew.db"));
    expect(rawDb.includes(Buffer.from("sk-live-rotated-secret-777777"))).toBe(false);
    expect(rawDb.includes(Buffer.from(providerSecret))).toBe(false);
    // Revoke removes the key.
    const revoked = await client.request("POST", `/api/credentials/${encodeURIComponent(cred.id)}/revoke`);
    expect(revoked.status).toBe(200);
    const afterRevoke = await client.request("GET", "/api/credentials");
    expect(afterRevoke.data.credentials.find((c: any) => c.providerId === providerId).configured).toBe(false);
    await client.request("PATCH", `/api/providers/${providerId}`, { keyRequired: true });
    const noKeyTest = await client.request("POST", `/api/credentials/${encodeURIComponent(cred.id)}/test`);
    expect(noKeyTest.data.health.status).toBe("error");
    // Put a key back, then rotate the master key.
    const restored = await client.request("POST", "/api/credentials", { providerId, value: providerSecret });
    expect(restored.status).toBe(201);
    const historyAfterAdd = await client.request("GET", `/api/credentials/history?credentialId=${encodeURIComponent(cred.id)}`);
    expect(historyAfterAdd.data.history.map((h: any) => h.action)).toEqual(expect.arrayContaining(["created", "revoked"]));
    const mkBefore = await client.request("GET", "/api/settings/master-key");
    const rotate = await client.request("POST", "/api/settings/master-key/rotate", {});
    expect(rotate.status).toBe(200);
    expect(rotate.data.status.keyVersion).toBe(mkBefore.data.status.keyVersion + 1);
    expect(rotate.data.records).toBeGreaterThan(0);
    expect(rotate.data.status.filePresent).toBe(true);
    const rows = readDb(ctx.dataDir, `SELECT key_version FROM provider_credentials`);
    expect(rows.every((r: any) => r.key_version === rotate.data.status.keyVersion)).toBe(true);
    expect(ctx.app.vault.getSecret(`provider:${providerId}`)).toBe(providerSecret);
    const postHistory = await client.request("GET", "/api/credentials/history?credentialId=master_key");
    expect(postHistory.data.history.some((h: any) => h.action === "master_key_rotated")).toBe(true);
    expect(postHistory.text).not.toContain(providerSecret);
    // Validation errors.
    expect((await client.request("POST", "/api/credentials", { providerId, value: "" })).status).toBe(400);
    expect((await client.request("POST", "/api/credentials", { providerId: "missing", value: "abcd1234" })).status).toBe(404);
  });

  it("enforces per-bot tool groups, model allowlists and turn limits through the central policy", async () => {
    const bot = await client.createBot("Restricted", { model: altRef });
    const thread = await client.createThread(bot.id, "Restricted thread");
    // Give the bot shell_exec permission, then gate its group.
    expect((await client.request("PUT", `/api/bots/${bot.id}/tools`, { toolName: "shell_exec", allowed: true })).status).toBe(200);
    const perms = await client.request("PUT", `/api/bots/${bot.id}/permissions`, {
      toolGroups: ["files"],
      modelAllowlist: [altRef],
      maxToolCalls: 1,
      maxTurns: 2,
    });
    expect(perms.status).toBe(200);
    expect(perms.data.permissions.modelAllowlist).toEqual([altRef]);
    // Shell group is not allowed even though the tool flag is on.
    const toolTest = await client.request("POST", "/api/diagnostics/test-tool", {
      botId: bot.id,
      toolName: "shell_exec",
      args: { command: "echo hi" },
    });
    expect(toolTest.status).toBe(200);
    expect(toolTest.data.result.allowed).toBe(false);
    expect(toolTest.data.result.risk).toBe("execute");
    // Model allowlist filters the candidates used by the turn.
    mock.setScript(() => ({ deltas: ["Allowed model answer"], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    const idx = mock.requests.length;
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Hello" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.content.includes("Allowed model answer"));
    }, 10000, "allowlisted model answer");
    expect(mock.requests[idx].model).toBe("mock-alt");
    // Unknown models are rejected at save time.
    expect((await client.request("PUT", `/api/bots/${bot.id}/permissions`, { modelAllowlist: ["nope|missing"] })).status).toBe(400);
    expect((await client.request("PUT", `/api/bots/${bot.id}/permissions`, { toolGroups: ["not-a-group"] })).status).toBe(400);
    // Tool-call limit stops the turn with a clear reason.
    await client.request("PUT", `/api/bots/${bot.id}/permissions`, { maxToolCalls: 1, maxTurns: 3, modelAllowlist: [altRef] });
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["After tools"] };
      return {
        toolCalls: [
          { id: "t1", name: "workspace_read", arguments: JSON.stringify({ path: "notes.md" }) },
          { id: "t2", name: "workspace_read", arguments: JSON.stringify({ path: "notes.md" }) },
        ],
      };
    });
    const before = (await client.messages(thread.id)).messages.length;
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Read twice" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.slice(before).some((m: any) => m.role === "assistant" && m.status === "failed" && String(m.content).includes("tool-call limit"));
    }, 10000, "tool limit stop");
    // Turn limit stops after the allowed number of model rounds.
    await client.request("PUT", `/api/bots/${bot.id}/permissions`, { maxToolCalls: 5, maxTurns: 1, modelAllowlist: [altRef] });
    mock.setScript((body) => {
      if ((body.messages ?? []).some((m: any) => m.role === "tool")) return { deltas: ["Too late"] };
      return { toolCalls: [{ id: "t3", name: "workspace_read", arguments: JSON.stringify({ path: "notes.md" }) }] };
    });
    const before2 = (await client.messages(thread.id)).messages.length;
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Read once" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.slice(before2).some((m: any) => m.role === "assistant" && m.status === "failed" && String(m.content).includes("turn limit"));
    }, 10000, "turn limit stop");
  });

  it("records a usage ledger with price overrides and stops work at a token cap", async () => {
    const bot = await client.createBot("Budget Bot", { model: modelRef });
    const thread = await client.createThread(bot.id, "Budget thread");
    const prices = await client.request("PUT", "/api/usage/prices", { prices: [{ modelRef, inputPrice: 1, outputPrice: 2 }] });
    expect(prices.status).toBe(200);
    const priceRow = prices.data.prices.find((p: any) => p.modelRef === modelRef);
    expect(priceRow.source).toBe("override");
    expect(priceRow.inputPrice).toBe(1);
    const cap = await client.request("PUT", "/api/usage/caps", { scope: "bot", scopeId: bot.id, period: "daily", tokenLimit: 100, usdLimit: 10, warnPercent: 50, hardStop: true });
    expect(cap.status).toBe(200);
    expect(cap.data.caps.some((c: any) => c.scopeId === bot.id)).toBe(true);
    // Before the cap, one call runs and records 150 tokens (100 + 50).
    mock.setScript(() => ({ deltas: ["Budget answer"], usage: { prompt_tokens: 100, completion_tokens: 50 } }));
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "First" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.content.includes("Budget answer"));
    }, 10000, "budget answer");
    const rows = readDb(ctx.dataDir, `SELECT * FROM usage_events WHERE bot_id = ? AND kind = 'model'`, bot.id);
    expect(rows.length).toBe(1);
    expect(rows[0].prompt_tokens).toBe(100);
    expect(rows[0].completion_tokens).toBe(50);
    expect(rows[0].cost_known).toBe(1);
    expect(Number(rows[0].cost_usd)).toBeCloseTo((100 * 1 + 50 * 2) / 1_000_000, 10);
    expect(rows[0].thread_id).toBe(thread.id);
    // The second message is stopped before any provider call.
    const callsBefore = mock.requests.length;
    await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Second" });
    await waitFor(async () => {
      const res = await client.messages(thread.id);
      const last = [...res.messages].reverse().find((m: any) => m.role === "assistant");
      return Boolean(last && last.status === "failed" && String(last.content).includes("Limit reached"));
    }, 10000, "cap stop");
    expect(mock.requests.length).toBe(callsBefore);
    const summary = await client.request("GET", "/api/usage/summary?period=daily");
    expect(summary.status).toBe(200);
    expect(summary.data.summary.caps.find((c: any) => c.cap.scopeId === bot.id).state).toBe("blocked");
    expect(summary.data.summary.byBot.some((b: any) => b.botId === bot.id && b.tokens >= 150)).toBe(true);
    expect(summary.data.summary.recent.some((r: any) => r.kind === "tool")).toBe(true);
    // Tool call ledger rows exist from earlier tests.
    const toolRows = readDb(ctx.dataDir, `SELECT * FROM usage_events WHERE kind = 'tool'`);
    expect(toolRows.length).toBeGreaterThan(0);
    // Validation and deletion.
    expect((await client.request("PUT", "/api/usage/caps", { scope: "bot", scopeId: bot.id, period: "daily" })).status).toBe(400);
    expect((await client.request("PUT", "/api/usage/caps", { scope: "workspace", period: "weekly", tokenLimit: 10 })).status).toBe(400);
    const capId = cap.data.caps.find((c: any) => c.scopeId === bot.id).id;
    expect((await client.request("DELETE", `/api/usage/caps/${capId}`)).status).toBe(200);
    // Unknown pricing is marked unknown.
    const unknownBot = await client.createBot("Unknown Price", { model: altRef });
    const unknownThread = await client.createThread(unknownBot.id, "Unknown");
    mock.setScript(() => ({ deltas: ["Unknown price"], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
    await client.request("POST", `/api/threads/${unknownThread.id}/messages`, { content: "Hi" });
    await waitFor(async () => {
      const res = await client.messages(unknownThread.id);
      return res.messages.some((m: any) => m.role === "assistant" && m.content.includes("Unknown price"));
    }, 10000, "unknown price answer");
    const unknownRows = readDb(ctx.dataDir, `SELECT * FROM usage_events WHERE bot_id = ? AND kind = 'model'`, unknownBot.id);
    expect(unknownRows.length).toBe(1);
    expect(unknownRows[0].cost_known).toBe(0);
  });

  it("backups exclude secrets by default, restore a round trip and refuse tampered or newer archives", async () => {
    // Destination safety checks.
    expect((await client.request("PUT", "/api/storage", { destination: "relative/path" })).status).toBe(400);
    expect((await client.request("PUT", "/api/storage", { destination: join(ctx.dataDir, "secrets") })).status).toBe(400);
    expect((await client.request("PUT", "/api/storage", { destination: join(ctx.dataDir, "workspaces") })).status).toBe(400);
    const created = await client.request("POST", "/api/backups", { name: "Before temp bot" });
    expect(created.status).toBe(201);
    const backup = created.data.backup;
    expect(backup.includesCredentials).toBe(false);
    expect(backup.schemaVersion).toBeGreaterThanOrEqual(5);
    expect(existsSync(backup.filePath)).toBe(true);
    // Archive content has no secret values and no master key.
    const archiveText = readFileSync(backup.filePath).toString("latin1");
    expect(archiveText).not.toContain(providerSecret);
    const keyFile = join(ctx.dataDir, "secrets", "master.key");
    if (existsSync(keyFile)) {
      const keyMaterial = readFileSync(keyFile, "utf8").trim();
      expect(archiveText).not.toContain(keyMaterial);
    }
    const preview = await client.request("GET", `/api/backups/${backup.id}/preview`);
    expect(preview.status).toBe(200);
    expect(preview.data.preview.valid).toBe(true);
    expect(preview.data.preview.compatible).toBe(true);
    expect(preview.data.preview.manifest.includesCredentials).toBe(false);
    expect(preview.data.preview.willReplace.database).toBe(true);
    expect(preview.data.preview.excluded.length).toBeGreaterThan(0);
    // Download works.
    const dl = await fetch(`${ctx.url}/api/backups/${backup.id}/download`, { headers: { Cookie: client.cookie! } });
    expect(dl.status).toBe(200);
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    expect(dlBuf.length).toBe(backup.size);
    // Restore needs confirmation.
    const tempBot = await client.createBot("Temp After Backup");
    expect((await client.request("POST", `/api/backups/${backup.id}/restore`, { confirm: false })).status).toBe(400);
    expect((await client.request("GET", "/api/bots")).data.bots.some((b: any) => b.id === tempBot.id)).toBe(true);
    const restored = await client.request("POST", `/api/backups/${backup.id}/restore`, { confirm: true });
    expect(restored.status).toBe(200);
    expect(restored.data.ok).toBe(true);
    expect((await client.request("GET", "/api/bots")).data.bots.some((b: any) => b.id === tempBot.id)).toBe(false);
    // Credentials opt-in needs a passphrase and encrypts the key file.
    expect((await client.request("POST", "/api/backups", { includeCredentials: true })).status).toBe(400);
    const withCreds = await client.request("POST", "/api/backups", { includeCredentials: true, passphrase: "backup-passphrase-1", name: "With creds" });
    expect(withCreds.status).toBe(201);
    expect(withCreds.data.backup.includesCredentials).toBe(true);
    expect(withCreds.data.backup.encryptedSecrets).toBe(true);
    const credsText = readFileSync(withCreds.data.backup.filePath).toString("latin1");
    expect(credsText).not.toContain(providerSecret);
    if (existsSync(keyFile)) expect(credsText).not.toContain(readFileSync(keyFile, "utf8").trim());
    expect((await client.request("POST", `/api/backups/${withCreds.data.backup.id}/restore`, { confirm: true, restoreCredentials: true, passphrase: "wrong-passphrase-xx" })).status).toBe(400);
    // Tampered archive is detected and refused.
    const tamperTarget = (await client.request("POST", "/api/backups", { name: "Tamper target" })).data.backup;
    const tamperedPath = tamperTarget.filePath;
    const buf = readFileSync(tamperedPath);
    buf[200] = buf[200] ^ 0xff;
    writeFileSync(tamperedPath, buf);
    const badPreview = await client.request("GET", `/api/backups/${tamperTarget.id}/preview`);
    expect(badPreview.status).toBe(200);
    expect(badPreview.data.preview.valid).toBe(false);
    expect(String(badPreview.data.preview.error)).toMatch(/checksum|damaged|zip/i);
    expect((await client.request("POST", `/api/backups/${tamperTarget.id}/restore`, { confirm: true })).status).toBe(400);
    // Import refuses a backup from a newer schema version.
    const newerZip = createZipFiles([
      { path: "manifest.json", data: Buffer.from(JSON.stringify({ app: "opencrew", format: 1, schemaVersion: 999, createdAt: Date.now(), includesCredentials: false, encryptedSecrets: false, files: [] }), "utf8") },
    ]);
    const importedNewer = await client.request("POST", "/api/backups/import", { base64: newerZip.toString("base64"), filename: "future.zip" });
    expect(importedNewer.status).toBe(400);
  });

  it("reports storage usage, schedules backups, runs cleanup and shows diagnostics with redacted logs and export", async () => {
    const storage = await client.request("GET", "/api/storage");
    expect(storage.status).toBe(200);
    const keys = storage.data.storage.breakdown.map((b: any) => b.key);
    expect(keys).toEqual(expect.arrayContaining(["db", "blobs", "uploads", "workspaces", "logs", "backups", "secrets"]));
    expect(storage.data.storage.masterKey.available).toBe(true);
    // Schedule daily backup and check the scheduler holds the job.
    const sched = await client.request("PUT", "/api/storage", { schedule: "daily", retention: 2 });
    expect(sched.status).toBe(200);
    expect(sched.data.backupSettings.schedule).toBe("daily");
    expect(sched.data.backupSettings.nextRunAt).toBeGreaterThan(Date.now());
    expect(ctx.app.scheduler.findPending("backup", "scheduled")).toBeTruthy();
    const off = await client.request("PUT", "/api/storage", { schedule: "off", retention: 2 });
    expect(off.data.backupSettings.schedule).toBe("off");
    expect(ctx.app.scheduler.findPending("backup", "scheduled")).toBeNull();
    // Cleanup needs confirmation.
    expect((await client.request("POST", "/api/storage/cleanup", {})).status).toBe(400);
    const cleaned = await client.request("POST", "/api/storage/cleanup", { confirm: true, logsDays: 30, deletedArtifactsDays: 30, eventsDays: 3650 });
    expect(cleaned.status).toBe(200);
    expect(typeof cleaned.data.cleanup.events).toBe("number");
    // Logs redact secrets even when they are logged directly.
    ctx.app.logger.info(`token check ${providerSecret} Bearer abcdefghijklmnop`);
    ctx.app.logger.warn(`authorization header sk-abcdefghijklmnop1234`);
    const logs = await client.request("GET", "/api/logs?limit=100");
    expect(logs.status).toBe(200);
    expect(logs.text).not.toContain(providerSecret);
    expect(logs.text).not.toContain("sk-abcdefghijklmnop1234");
    expect(logs.text).toContain("[redacted]");
    expect(logs.data.entries.some((e: any) => e.msg.includes("token check"))).toBe(true);
    const filtered = await client.request("GET", "/api/logs?level=warn&q=authorization");
    expect(filtered.data.entries.every((e: any) => e.level === "warn" || e.level === "error")).toBe(true);
    // Diagnostics report.
    const diag = await client.request("GET", "/api/diagnostics");
    expect(diag.status).toBe(200);
    expect(diag.data.report.ok).toBe(true);
    expect(diag.data.report.schemaVersion).toBeGreaterThanOrEqual(5);
    const ids = diag.data.report.checks.map((c: any) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["database", "dataDir", "masterKey", "providers", "mcp", "scheduler", "disk", "logs"]));
    expect(diag.text).not.toContain(providerSecret);
    // Export zip with redacted logs and audits; transcript is excluded by default.
    const exp = await fetch(`${ctx.url}/api/diagnostics/export`, { headers: { Cookie: client.cookie! } });
    expect(exp.status).toBe(200);
    const zipBuf = Buffer.from(await exp.arrayBuffer());
    const entries = readZipFiles(zipBuf, { maxEntries: 100, maxEntryBytes: 8 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024, maxArchiveBytes: 16 * 1024 * 1024 });
    const names = entries.map((e) => e.path);
    expect(names).toEqual(expect.arrayContaining(["diagnostics.json", "logs/recent.jsonl", "audit/events.json", "manifest.json"]));
    expect(names).not.toContain("transcripts/threads.json");
    for (const e of entries) {
      expect(e.data.toString("utf8")).not.toContain(providerSecret);
      expect(e.data.toString("utf8")).not.toContain("sk-abcdefghijklmnop1234");
    }
    const exp2 = await fetch(`${ctx.url}/api/diagnostics/export?transcripts=1`, { headers: { Cookie: client.cookie! } });
    const entries2 = readZipFiles(Buffer.from(await exp2.arrayBuffer()), { maxEntries: 100, maxEntryBytes: 16 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024, maxArchiveBytes: 32 * 1024 * 1024 });
    expect(entries2.some((e) => e.path === "transcripts/threads.json")).toBe(true);
  });

  it("requires auth and CSRF on the new routes", async () => {
    const anon = new TestClient(ctx.url);
    for (const path of ["/api/credentials", "/api/backups", "/api/usage/summary", "/api/usage/caps", "/api/diagnostics", "/api/logs", "/api/presets"]) {
      expect((await anon.request("GET", path)).status).toBe(401);
    }
    expect((await anon.request("POST", "/api/always-allow", { toolName: "workspace_read" })).status).toBe(401);
    const noCsrf = await client.request("POST", "/api/always-allow", { toolName: "workspace_read" }, { csrf: false });
    expect(noCsrf.status).toBe(403);
    const noCsrfBackup = await client.request("POST", "/api/credentials", { providerId, value: "abcd1234" }, { csrf: false });
    expect(noCsrfBackup.status).toBe(403);
    const noCsrfRestore = await client.request("POST", "/api/backups/whatever/restore", { confirm: true }, { csrf: false });
    expect(noCsrfRestore.status).toBe(403);
    // Login events are recorded in the audit log.
    const loginEvents = readDb(ctx.dataDir, `SELECT * FROM audit_events WHERE type IN ('auth.login','auth.login_failed','auth.setup')`);
    expect(loginEvents.length).toBeGreaterThan(0);
    // Failed login does not log the password.
    const failed = await anon.request("POST", "/api/auth/login", { password: "wrong-password-xyz" }, { csrf: false });
    expect(failed.status).toBe(401);
    const logs = await client.request("GET", "/api/logs?limit=200");
    expect(logs.text).not.toContain("wrong-password-xyz");
  });
});
