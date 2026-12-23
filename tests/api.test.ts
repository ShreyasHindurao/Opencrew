import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startMockProvider, startTestApp, TestClient, waitFor, type MockProvider } from "./helpers.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png-body")]);

describe("auth, sessions and CSRF", () => {
  let ctx: Awaited<ReturnType<typeof startTestApp>>;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.cleanup();
  });

  it("starts with setup open and no owner", async () => {
    const c = new TestClient(ctx.url);
    const me = await c.request("GET", "/api/me");
    expect(me.status).toBe(200);
    expect(me.data).toMatchObject({ authenticated: false, needsSetup: true });
    const bots = await c.request("GET", "/api/bots");
    expect(bots.status).toBe(401);
  });

  it("rejects a short password", async () => {
    const c = new TestClient(ctx.url);
    const res = await c.request("POST", "/api/auth/setup", { password: "short" }, { csrf: false });
    expect(res.status).toBe(400);
  });

  it("creates the owner and closes setup", async () => {
    const c = new TestClient(ctx.url);
    await c.setup();
    const me = await c.request("GET", "/api/me");
    expect(me.data.authenticated).toBe(true);
    expect(me.data.needsSetup).toBe(false);
    const again = await new TestClient(ctx.url).request("POST", "/api/auth/setup", { password: "another-password" }, { csrf: false });
    expect(again.status).toBe(409);
  });

  it("requires CSRF for mutations", async () => {
    const c = new TestClient(ctx.url);
    await c.login();
    const noCsrf = await c.request("POST", "/api/bots", { name: "No token" }, { csrf: false });
    expect(noCsrf.status).toBe(403);
    const ok = await c.request("POST", "/api/bots", { name: "With token" });
    expect(ok.status).toBe(201);
  });

  it("rejects wrong password and accepts the right one", async () => {
    const c = new TestClient(ctx.url);
    const bad = await c.request("POST", "/api/auth/login", { password: "wrong-password" }, { csrf: false });
    expect(bad.status).toBe(401);
    const good = await c.request("POST", "/api/auth/login", { password: "correct-horse-battery" }, { csrf: false });
    expect(good.status).toBe(200);
    expect(good.data.csrfToken).toBeTruthy();
  });

  it("logs out and clears the session", async () => {
    const c = new TestClient(ctx.url);
    await c.login();
    const out = await c.request("POST", "/api/auth/logout", {});
    expect(out.status).toBe(200);
    const me = await c.request("GET", "/api/me");
    expect(me.data.authenticated).toBe(false);
  });

  it("reports health", async () => {
    const res = await fetch(`${ctx.url}/api/health`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({ ok: true, app: "opencrew" });
  });
});

describe("bots, threads, chat, message tree, search, share and restart", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let bot: any;
  let thread: any;
  let userMsg: any;
  let assistantMsg: any;

  beforeAll(async () => {
    provider = await startMockProvider();
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("creates a bot with identity and soul and keeps soul history", async () => {
    bot = await c.createBot("Ada", {
      role: "Researcher",
      description: "Finds sources.",
      personality: "Calm.",
      soul: "Version one soul.",
      avatarColor: "purple",
    });
    expect(bot.name).toBe("Ada");
    expect(bot.role).toBe("Researcher");
    expect(bot.avatarColor).toBe("purple");
    expect(bot.soul).toBe("Version one soul.");
    const patched = await c.request("PATCH", `/api/bots/${bot.id}`, { soul: "Version two soul." });
    expect(patched.status).toBe(200);
    expect(patched.data.bot.soul).toBe("Version two soul.");
    const versions = await c.request("GET", `/api/bots/${bot.id}/versions`);
    expect(versions.data.versions.length).toBe(2);
    expect(versions.data.versions.map((v: any) => v.soul)).toContain("Version one soul.");
    expect(versions.data.versions.map((v: any) => v.soul)).toContain("Version two soul.");
    bot = patched.data.bot;
  });

  it("supports all bot actions", async () => {
    const pin = await c.request("POST", `/api/bots/${bot.id}/actions`, { action: "pin" });
    expect(pin.data.bot.pinned).toBe(true);
    const unread = await c.request("POST", `/api/bots/${bot.id}/actions`, { action: "unread" });
    expect(unread.data.bot.unread).toBe(true);
    const dup = await c.request("POST", `/api/bots/${bot.id}/actions`, { action: "duplicate" });
    expect(dup.status).toBe(200);
    expect(dup.data.bot.name).toBe("Ada copy");
    const copyId = dup.data.bot.id;
    const hide = await c.request("POST", `/api/bots/${copyId}/actions`, { action: "hide" });
    expect(hide.data.bot.hidden).toBe(true);
    const archive = await c.request("POST", `/api/bots/${copyId}/actions`, { action: "archive" });
    expect(archive.data.bot.archived).toBe(true);
    const del = await c.request("POST", `/api/bots/${copyId}/actions`, { action: "delete" });
    expect(del.data.bot.deletedAt).toBeTruthy();
    const restore = await c.request("POST", `/api/bots/${copyId}/actions`, { action: "restore" });
    expect(restore.data.bot.deletedAt).toBeNull();
    await c.request("POST", `/api/bots/${copyId}/actions`, { action: "delete" });
    const perm = await c.request("POST", `/api/bots/${copyId}/actions`, { action: "delete_permanent" });
    expect(perm.status).toBe(200);
    const gone = await c.request("GET", `/api/bots/${copyId}`);
    expect(gone.status).toBe(404);
  });

  it("creates threads per bot and streams a real reply through the model gateway", async () => {
    thread = await c.createThread(bot.id, "First chat");
    const extra = await c.createThread(bot.id, "Second chat");
    expect(extra.id).not.toBe(thread.id);
    const sent = await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "Say hello" });
    expect(sent.status).toBe(201);
    userMsg = sent.data.message;
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      const a = messages.find((m: any) => m.role === "assistant");
      return Boolean(a && a.status === "complete" && a.content === "Hello world");
    }, 8000, "assistant reply");
    const { messages } = await c.messages(thread.id);
    expect(messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    assistantMsg = messages[1];
    expect(assistantMsg.content).toBe("Hello world");
    expect(assistantMsg.tokenUsage).toMatchObject({ prompt: 12, completion: 3 });
    // The provider got a system prompt with the bot soul and the user message.
    const req = provider.requests[0];
    expect(req.model).toBe("mock-model");
    expect(req.messages[0].role).toBe("system");
    expect(req.messages[0].content).toContain("Version two soul.");
    expect(req.messages[req.messages.length - 1]).toMatchObject({ role: "user", content: "Say hello" });
    expect(req.tools.some((t: any) => t.function.name === "workspace_read")).toBe(true);
  });

  it("pins and reacts to messages", async () => {
    const pinned = await c.request("POST", `/api/messages/${assistantMsg.id}/pin`, {});
    expect(pinned.data.message.pinned).toBe(true);
    const reacted = await c.request("POST", `/api/messages/${assistantMsg.id}/reactions`, { emoji: "👍" });
    expect(reacted.data.message.reactions).toEqual([{ emoji: "👍", count: 1, mine: true }]);
    const unreacted = await c.request("POST", `/api/messages/${assistantMsg.id}/reactions`, { emoji: "👍" });
    expect(unreacted.data.message.reactions).toEqual([]);
    await c.request("POST", `/api/messages/${assistantMsg.id}/reactions`, { emoji: "❤️" });
  });

  it("edits create a branch and rewind changes the active leaf without deleting branches", async () => {
    const edited = await c.request("PATCH", `/api/messages/${userMsg.id}`, { content: "Say hello again" });
    expect(edited.status).toBe(200);
    const newUser = edited.data.message;
    expect(newUser.id).not.toBe(userMsg.id);
    expect(newUser.content).toBe("Say hello again");
    expect(newUser.editedAt).toBeTruthy();
    let { messages } = await c.messages(thread.id);
    expect(messages.map((m: any) => m.id)).toEqual([newUser.id]);
    expect(newUser.siblingIds.sort()).toEqual([userMsg.id, newUser.id].sort());

    // Rewind to the original assistant reply restores that path.
    const rewound = await c.request("POST", `/api/messages/${assistantMsg.id}/rewind`, {});
    expect(rewound.data.thread.activeLeafId).toBe(assistantMsg.id);
    ({ messages } = await c.messages(thread.id));
    expect(messages.map((m: any) => m.id)).toEqual([userMsg.id, assistantMsg.id]);
    expect(messages[0].siblingIds.length).toBe(2);

    // Branch on the assistant message makes a sibling and makes it active.
    const branched = await c.request("POST", `/api/messages/${assistantMsg.id}/branch`, { content: "A copy branch" });
    expect(branched.status).toBe(201);
    ({ messages } = await c.messages(thread.id));
    expect(messages.length).toBe(2);
    expect(messages[1].content).toBe("A copy branch");
    expect(messages[1].id).not.toBe(assistantMsg.id);

    // Rewind back to the original reply.
    await c.request("POST", `/api/messages/${assistantMsg.id}/rewind`, {});
    ({ messages } = await c.messages(thread.id));
    expect(messages[1].id).toBe(assistantMsg.id);
  });

  it("searches transcripts with filters and highlighted snippets", async () => {
    provider.setScript(() => ({ deltas: ["About pineapple."] }));
    const other = await c.createThread(bot.id, "Fruit chat");
    await c.request("POST", `/api/threads/${other.id}/messages`, { content: "Tell me about pineapple" });
    await waitFor(async () => {
      const { messages } = await c.messages(other.id);
      return messages.length === 2 && messages[1].status === "complete";
    }, 8000, "fruit reply");

    const res = await c.request("GET", `/api/search/messages?q=pineapple`);
    expect(res.status).toBe(200);
    expect(res.data.hits.length).toBeGreaterThan(0);
    const hit = res.data.hits[0];
    expect(hit.threadId).toBe(other.id);
    expect(hit.botName).toBe("Ada");
    expect(hit.snippet).toContain("<mark>");

    const filtered = await c.request("GET", `/api/search/messages?q=pineapple&threadId=${thread.id}`);
    expect(filtered.data.hits.every((h: any) => h.threadId === thread.id)).toBe(true);
    expect(filtered.data.hits.length).toBe(0);
  });

  it("exports and shares with secrets redacted", async () => {
    provider.setScript(() => ({ deltas: ["Noted."] }));
    const secretThread = await c.createThread(bot.id, "Secrets chat");
    await c.request("POST", `/api/threads/${secretThread.id}/messages`, { content: "My key is sk-abcdefghijklmnopqrstuvwxyz" });
    await waitFor(async () => {
      const { messages } = await c.messages(secretThread.id);
      return messages.length === 2 && messages[1].status === "complete";
    }, 8000, "secret reply");

    const exp = await c.request("POST", `/api/threads/${secretThread.id}/export`, {});
    expect(exp.status).toBe(200);
    expect(exp.data.markdown).toContain("Secrets chat");
    expect(exp.data.markdown).toContain("[redacted]");
    expect(exp.data.markdown).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");

    const created = await c.request("POST", "/api/shares", { threadId: secretThread.id, expiresInHours: 1 });
    expect(created.status).toBe(201);
    const token = created.data.share.token;
    expect(token).toBeTruthy();
    const pub = new TestClient(ctx.url);
    const fetched = await pub.request("GET", `/api/shares/${token}`);
    expect(fetched.status).toBe(200);
    expect(fetched.data.share.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(fetched.data.share)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(JSON.stringify(fetched.data.share)).toContain("[redacted]");

    const revoked = await c.request("DELETE", `/api/shares/${created.data.share.id}`);
    expect(revoked.status).toBe(200);
    const after = await pub.request("GET", `/api/shares/${token}`);
    expect(after.status).toBe(404);
  });

  it("persists across a server restart", async () => {
    const dataDir = ctx.dataDir;
    await ctx.app.close();
    const restarted = await startTestApp({ dataDir, modelProvider: provider });
    ctx = restarted;
    const c2 = new TestClient(restarted.url);
    await c2.login();
    const bots = await c2.request("GET", "/api/bots");
    expect(bots.data.bots.some((b: any) => b.id === bot.id && b.soul === "Version two soul.")).toBe(true);
    const threads = await c2.request("GET", `/api/bots/${bot.id}/threads`);
    expect(threads.data.threads.some((t: any) => t.id === thread.id)).toBe(true);
    const { thread: t, messages } = await c2.messages(thread.id);
    expect(t.activeLeafId).toBe(assistantMsg.id);
    expect(messages.map((m: any) => m.content)).toEqual(["Say hello", "Hello world"]);
    expect(messages[1].pinned).toBe(true);
    expect(messages[1].reactions[0].emoji).toBe("❤️");
    const search = await c2.request("GET", `/api/search/messages?q=pineapple`);
    expect(search.data.hits.length).toBeGreaterThan(0);
    c = c2;
  });
});

describe("real tool events and workspace safety", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let bot: any;

  beforeAll(async () => {
    provider = await startMockProvider();
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    bot = await c.createBot("Reader");
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("runs workspace_read and streams the tool chip events", async () => {
    provider.setScript((body) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["The file mentions Reader."] };
      return { toolCalls: [{ id: "call_1", name: "workspace_read", arguments: JSON.stringify({ path: "notes.md" }) }] };
    });
    const thread = await c.createThread(bot.id, "Tool chat");
    const res = await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "Read your notes" });
    expect(res.status).toBe(201);
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      const last = messages[messages.length - 1];
      return Boolean(last && last.role === "assistant" && last.status === "complete" && last.content === "The file mentions Reader.");
    }, 8000, "final tool reply");

    const { messages } = await c.messages(thread.id);
    const tool = messages.find((m: any) => m.kind === "tool");
    expect(tool).toBeTruthy();
    expect(tool.toolName).toBe("workspace_read");
    expect(tool.toolState).toBe("done");
    expect(tool.toolSummary).toContain("notes.md");
    expect(tool.toolOutput).toContain("Reader workspace");
    expect(typeof tool.toolDurationMs).toBe("number");
    // The second model request carried the tool result.
    const second = provider.requests[provider.requests.length - 1];
    const toolMsg = second.messages.find((m: any) => m.role === "tool");
    expect(toolMsg.content).toContain("Reader workspace");
  });

  it("blocks path traversal in tool calls and returns the error to the model", async () => {
    provider.setScript((body) => {
      const last = body.messages[body.messages.length - 1];
      if (last.role === "tool") return { deltas: ["Traversal was blocked."] };
      return { toolCalls: [{ id: "call_2", name: "workspace_read", arguments: JSON.stringify({ path: "../outside.txt" }) }] };
    });
    const thread = await c.createThread(bot.id, "Guard chat");
    await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "Try to escape" });
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      const last = messages[messages.length - 1];
      return Boolean(last && last.role === "assistant" && last.content === "Traversal was blocked." && last.status === "complete");
    }, 8000, "blocked traversal reply");
    const { messages } = await c.messages(thread.id);
    const tool = messages.find((m: any) => m.kind === "tool");
    expect(tool.toolState).toBe("error");
    expect(tool.toolOutput).toContain("outside");
    const second = provider.requests[provider.requests.length - 1];
    const toolMsg = second.messages.find((m: any) => m.role === "tool");
    expect(toolMsg.content.startsWith("Error:")).toBe(true);
  });

  it("reports a clear failed turn when no model is configured", async () => {
    const bare = await startTestApp();
    try {
      const bc = new TestClient(bare.url);
      await bc.setup();
      const b = await bc.createBot("No model");
      const t = await bc.createThread(b.id);
      const cfg = await bc.request("GET", "/api/model-config");
      expect(cfg.data.config.configured).toBe(false);
      await bc.request("POST", `/api/threads/${t.id}/messages`, { content: "Hello?" });
      await waitFor(async () => {
        const { messages } = await bc.messages(t.id);
        const a = messages.find((m: any) => m.role === "assistant");
        return Boolean(a && a.status === "failed");
      }, 5000, "failed turn");
      const { messages } = await bc.messages(t.id);
      const a = messages.find((m: any) => m.role === "assistant");
      expect(a.content).toContain("No model is configured");
    } finally {
      await bare.cleanup();
    }
  });
});

describe("queue, steer and stop", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let bot: any;

  beforeAll(async () => {
    provider = await startMockProvider();
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    bot = await c.createBot("Worker");
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("queues a follow-up and applies a steer instruction at the next boundary", async () => {
    provider.setScript((body) => {
      const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user");
      if (lastUser?.content === "slow turn") {
        return { deltas: ["A", "B", "C", "D", "E", "F", "G", "H"], delayMs: 45, usage: { prompt_tokens: 5, completion_tokens: 8 } };
      }
      return { deltas: ["Short answer"] };
    });
    const thread = await c.createThread(bot.id, "Queue chat");
    await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "slow turn" });
    // Wait until streaming has started.
    await waitFor(async () => (await c.messages(thread.id)).messages.some((m: any) => m.status === "streaming"), 4000, "streaming start");

    const steer = await c.request("POST", `/api/threads/${thread.id}/steer`, { text: "make it short" });
    expect(steer.status).toBe(200);
    const queued = await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "second question", mode: "queue" });
    expect(queued.status).toBe(201);
    expect(queued.data.queued).toBe(true);

    const during = await c.messages(thread.id);
    expect(during.messages.some((m: any) => m.status === "queued" && m.content === "second question")).toBe(true);

    // Wait until everything finishes: no streaming, no queued messages.
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      return messages.length >= 5 && messages.every((m: any) => m.status === "complete") && messages.filter((m: any) => m.role === "assistant").length >= 3;
    }, 12000, "steer and queue complete");

    const { messages } = await c.messages(thread.id);
    const assistants = messages.filter((m: any) => m.role === "assistant");
    expect(assistants[0].content).toBe("ABCDEFGH");
    expect(assistants.some((m: any) => m.content === "Short answer")).toBe(true);
    expect(messages.some((m: any) => m.role === "user" && m.content === "make it short")).toBe(true);
    expect(messages.some((m: any) => m.role === "user" && m.content === "second question")).toBe(true);
    // Some provider request contained the steer instruction.
    expect(provider.requests.some((r) => r.messages.some((m: any) => m.role === "user" && m.content === "make it short"))).toBe(true);
  });

  it("removes a queued message before it starts", async () => {
    provider.setScript((body) => {
      const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user");
      if (lastUser?.content === "slow again") return { deltas: ["1", "2", "3", "4", "5", "6"], delayMs: 50 };
      return { deltas: ["Reply"] };
    });
    const thread = await c.createThread(bot.id, "Remove queue chat");
    await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "slow again" });
    await waitFor(async () => (await c.messages(thread.id)).messages.some((m: any) => m.status === "streaming"), 4000, "streaming start");
    const queued = await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "never mind", mode: "queue" });
    const queuedId = queued.data.message.id;
    const removed = await c.request("DELETE", `/api/threads/${thread.id}/queue/${queuedId}`);
    expect(removed.status).toBe(200);
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      return messages.length === 2 && messages.every((m: any) => m.status === "complete");
    }, 8000, "first turn only");
    const { messages } = await c.messages(thread.id);
    expect(messages.some((m: any) => m.content === "never mind")).toBe(false);
  });

  it("stops a running turn and keeps the partial reply", async () => {
    provider.setScript(() => ({ deltas: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"], delayMs: 80 }));
    const thread = await c.createThread(bot.id, "Stop chat");
    await c.request("POST", `/api/threads/${thread.id}/messages`, { content: "go" });
    await waitFor(async () => (await c.messages(thread.id)).messages.some((m: any) => m.status === "streaming"), 4000, "streaming start");
    const stopped = await c.request("POST", `/api/threads/${thread.id}/stop`, {});
    expect(stopped.status).toBe(200);
    expect(stopped.data.stopped).toBe(true);
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      const a = messages.find((m: any) => m.role === "assistant");
      return Boolean(a && a.status === "cancelled");
    }, 5000, "cancelled message");
    const { messages } = await c.messages(thread.id);
    const a = messages.find((m: any) => m.role === "assistant");
    expect(a.status).toBe("cancelled");
    expect(a.content.length).toBeLessThan("abcdefghij".length);
    expect("abcdefghij".startsWith(a.content)).toBe(true);
  });
});

describe("attachments", () => {
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let provider: MockProvider;
  let c: TestClient;
  let bot: any;

  beforeAll(async () => {
    provider = await startMockProvider();
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    bot = await c.createBot("Uploader");
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("accepts safe files and stores them on disk", async () => {
    const thread = await c.createThread(bot.id);
    const png = await c.upload(bot.id, thread.id, "photo.png", PNG, "image/png");
    expect(png.status).toBe(201);
    expect(png.data.attachment.mime).toBe("image/png");
    const txt = await c.upload(bot.id, thread.id, "notes.txt", "hello notes", "text/plain");
    expect(txt.status).toBe(201);
    const filePath = join(ctx.dataDir, "uploads", bot.id, thread.id, png.data.attachment.storedName);
    expect(readFileSync(filePath).equals(PNG)).toBe(true);

    // Download with auth, inline for images, nosniff.
    const res = await fetch(`${ctx.url}/api/attachments/${png.data.attachment.id}`, { headers: { Cookie: c.cookie! } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toContain("inline");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // Unauthenticated download is refused.
    const anon = await fetch(`${ctx.url}/api/attachments/${png.data.attachment.id}`);
    expect(anon.status).toBe(401);
    const textRes = await fetch(`${ctx.url}/api/attachments/${txt.data.attachment.id}`, { headers: { Cookie: c.cookie! } });
    expect(textRes.headers.get("content-disposition")).toContain("attachment");
  });

  it("rejects unsafe or mismatched files", async () => {
    const html = await c.upload(bot.id, null, "x.html", "<script>alert(1)</script>", "text/html");
    expect(html.status).toBe(400);
    const mismatch = await c.upload(bot.id, null, "fake.png", "just text", "image/png");
    expect(mismatch.status).toBe(400);
    const exe = await c.upload(bot.id, null, "tool.exe", "MZ", "application/octet-stream");
    expect(exe.status).toBe(400);
  });

  it("attaches uploads to a message and sends them with the turn", async () => {
    provider.setScript(() => ({ deltas: ["I see the image."] }));
    const thread = await c.createThread(bot.id, "Attach chat");
    const png = await c.upload(bot.id, thread.id, "photo.png", PNG, "image/png");
    const res = await c.request("POST", `/api/threads/${thread.id}/messages`, {
      content: "What is this?",
      attachmentIds: [png.data.attachment.id],
    });
    expect(res.status).toBe(201);
    await waitFor(async () => {
      const { messages } = await c.messages(thread.id);
      return messages.length === 2 && messages[1].status === "complete";
    }, 8000, "attachment reply");
    const { messages } = await c.messages(thread.id);
    expect(messages[0].attachments.length).toBe(1);
    expect(messages[0].attachments[0].filename).toBe("photo.png");
    const req = provider.requests[provider.requests.length - 1];
    expect(req.messages[req.messages.length - 1].content).toContain("[Attached: photo.png]");
  });
});

describe("event stream replay", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;

  beforeAll(async () => {
    provider = await startMockProvider();
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("replays missed events from Last-Event-ID and requires auth", async () => {
    const anon = await fetch(`${ctx.url}/api/events`);
    expect(anon.status).toBe(401);

    const bot = await c.createBot("Events bot");
    const ac = new AbortController();
    const res = await fetch(`${ctx.url}/api/events`, {
      headers: { Cookie: c.cookie!, "Last-Event-ID": "0" },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.includes("bot.created") && text.includes(bot.id)) break;
    }
    ac.abort();
    expect(text).toContain("event: bot.created");
    expect(text).toContain(bot.id);
  });
});
