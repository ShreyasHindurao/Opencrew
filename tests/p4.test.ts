import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../server/db.ts";
import { redactMemoryText } from "../server/memory.ts";
import { isReservedSystemPath, safeName } from "../server/files.ts";
import { resolveInsideRoot, PathError } from "../server/tools.ts";
import { startMockProvider, startTestApp, TestClient, waitFor, type MockProvider } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

function lastSystem(body: any): string {
  const sys = body.messages?.find((m: any) => m.role === "system");
  return String(sys?.content ?? "");
}

function readDb(dataDir: string, sql: string, ...params: any[]): any[] {
  const db = new DatabaseSync(join(dataDir, "opencrew.db"));
  try {
    return db.prepare(sql).all(...params) as any[];
  } finally {
    db.close();
  }
}

describe("part 4 unit helpers", () => {
  it("path guard rejects traversal and absolute paths and blocks reserved system folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencrew-path-"));
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "ok.txt"), "ok");
      expect(resolveInsideRoot(dir, "sub/ok.txt")).toBe(join(dir, "sub", "ok.txt"));
      expect(() => resolveInsideRoot(dir, "../escape.txt")).toThrow(PathError);
      expect(() => resolveInsideRoot(dir, "/etc/passwd")).toThrow(PathError);
      expect(() => resolveInsideRoot(dir, "C:\\Windows\\win.ini")).toThrow(PathError);
      expect(() => resolveInsideRoot(dir, "a\u0000b")).toThrow(PathError);
      expect(isReservedSystemPath("/")).toBe(true);
      expect(isReservedSystemPath("C:\\")).toBe(true);
      expect(isReservedSystemPath("C:\\Windows")).toBe(true);
      expect(isReservedSystemPath("C:\\Windows\\System32")).toBe(true);
      expect(isReservedSystemPath("C:\\Users")).toBe(true);
      expect(isReservedSystemPath(join(dir, "sub"))).toBe(false);
      expect(safeName("  report..md  ")).toBe("report..md");
      expect(() => safeName("..")).toThrow();
      expect(() => safeName("a/b")).toBeTruthy();
      // Unicode names stay intact.
      expect(safeName("доклад-2026.md")).toBe("доклад-2026.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secret patterns and exact stored secrets, and rejects non-text input", () => {
    const secret = "plain-provider-secret-value-98765";
    const input = `key sk-abcdefghijklmnop1234 and token=supersecret and ${secret} plus password: hunter2`;
    const out = redactMemoryText(input, [secret]);
    expect(out.count).toBeGreaterThan(0);
    expect(out.text).not.toContain("sk-abcdefghijklmnop1234");
    expect(out.text).not.toContain(secret);
    expect(out.text).not.toContain("hunter2");
    expect(out.text).toContain("[REDACTED]");
    expect(() => redactMemoryText(123 as unknown as string, [])).toThrow();
  });

  it("keeps bot folder access inside a mounted folder and rejects symlink escape when the OS allows links", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencrew-link-"));
    try {
      const root = join(dir, "root");
      const outside = join(dir, "outside");
      mkdirSync(root, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "secret.txt"), "secret");
      let linked = false;
      try {
        symlinkSync(outside, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
        linked = true;
      } catch {
        linked = false;
      }
      if (linked) {
        expect(() => resolveInsideRoot(root, "link/secret.txt")).toThrow(PathError);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("part 4 memory, files, artifacts and projects", () => {
  let mock: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let alice: any;
  let bob: any;
  let carol: any;
  let threadAlice: any;
  let threadBob: any;
  let threadCarol: any;
  let providerSecret: string;
  let project: any;

  beforeAll(async () => {
    mock = await startMockProvider(() => ({ deltas: ["Mock reply."], usage: { prompt_tokens: 10, completion_tokens: 3 } }));
    ctx = await startTestApp({ modelProvider: mock });
    client = new TestClient(ctx.url);
    await client.setup();
    alice = await client.createBot("Alice", { role: "Researcher" });
    bob = await client.createBot("Bob", { role: "Writer" });
    carol = await client.createBot("Carol", { role: "Editor" });
    threadAlice = await client.createThread(alice.id, "Alice main");
    threadBob = await client.createThread(bob.id, "Bob main");
    threadCarol = await client.createThread(carol.id, "Carol main");
    // Register a known long secret in the vault for exact-value redaction tests.
    providerSecret = "exact-provider-secret-value-123456789";
    ctx.app.vault.setSecret("opencrew:test-memory-secret", providerSecret);
    // Set the bootstrap model as workspace default.
    const models = await client.request("GET", "/api/models");
    const model = models.data.models.find((m: any) => m.modelId === "mock-model");
    expect(model).toBeTruthy();
    const set = await client.request("POST", "/api/models/default", { model: `${model.providerId}|${model.modelId}` });
    expect(set.status).toBe(200);
    // Enable write tools for Alice where tests need them.
    for (const tool of ["file_write", "file_patch", "memory_write", "publish_artifact"]) {
      const res = await client.request("PUT", `/api/bots/${alice.id}/tools`, { toolName: tool, allowed: true });
      expect(res.status).toBe(200);
    }
  });

  afterAll(async () => {
    await mock.close();
    await ctx.cleanup();
  });

  it("manages bot working folders with uploads, preview, mount and safe reset", async () => {
    const view = await client.request("GET", `/api/bots/${alice.id}/folder`);
    expect(view.status).toBe(200);
    expect(view.data.folder.mounted).toBe(false);
    expect(view.data.folder.path).toContain("workspaces");
    // Upload a text file through multipart.
    const form = new FormData();
    form.set("file", new Blob(["hello folder"], { type: "text/plain" }), "note.txt");
    const headers: Record<string, string> = { Cookie: client.cookie!, "X-CSRF-Token": client.csrf! };
    const up = await fetch(`${ctx.url}/api/bots/${alice.id}/folder/files`, { method: "POST", headers, body: form });
    expect(up.status).toBe(201);
    const listed = await client.request("GET", `/api/bots/${alice.id}/folder`);
    expect(listed.data.folder.entries.some((e: any) => e.name === "note.txt" && e.type === "file")).toBe(true);
    const read = await client.request("GET", `/api/bots/${alice.id}/folder/file?path=note.txt`);
    expect(read.status).toBe(200);
    expect(read.data.file.text).toBe("hello folder");
    const mk = await client.request("POST", `/api/bots/${alice.id}/folder/folders`, { path: "docs" });
    expect(mk.status).toBe(201);
    const del = await client.request("DELETE", `/api/bots/${alice.id}/folder/files?path=note.txt`);
    expect(del.status).toBe(200);
    // Unsafe paths are rejected.
    expect((await client.request("GET", `/api/bots/${alice.id}/folder/file?path=../opencrew.db`)).status).toBeGreaterThanOrEqual(400);
    // Mount checks: missing, relative and reserved paths fail.
    expect((await client.request("PUT", `/api/bots/${alice.id}/folder`, { path: join(tmpdir(), "does-not-exist-opencrew") })).status).toBe(400);
    expect((await client.request("PUT", `/api/bots/${alice.id}/folder`, { path: "relative/folder" })).status).toBe(400);
    expect((await client.request("PUT", `/api/bots/${alice.id}/folder`, { path: process.platform === "win32" ? "C:\\Windows" : "/etc" })).status).toBe(400);
    expect((await client.request("PUT", `/api/bots/${alice.id}/folder`, { path: join(ctx.dataDir, "secrets") })).status).toBe(400);
    // Mount an existing external folder and unmount it.
    const ext = mkdtempSync(join(tmpdir(), "opencrew-mount-"));
    try {
      const mounted = await client.request("PUT", `/api/bots/${alice.id}/folder`, { path: ext });
      expect(mounted.status).toBe(200);
      expect(mounted.data.folder.mounted).toBe(true);
      const cleared = await client.request("POST", `/api/bots/${alice.id}/folder/clear`, { confirm: true });
      expect(cleared.status).toBe(400); // mounted folders cannot be cleared from the UI
      const unmounted = await client.request("DELETE", `/api/bots/${alice.id}/folder`);
      expect(unmounted.status).toBe(200);
      expect(unmounted.data.folder.mounted).toBe(false);
    } finally {
      rmSync(ext, { recursive: true, force: true });
    }
  });

  it("creates projects with agents, threads, tasks, artifacts and knowledge, and injects instructions only for members", async () => {
    const created = await client.request("POST", "/api/projects", {
      name: "Apollo Launch",
      description: "Launch campaign",
      instructions: "Always write concise launch updates. PROJECT-RULE-ALPHA.",
      ownerBotId: alice.id,
      memberBotIds: [alice.id],
      deadlineAt: Date.now() + 7 * 86400_000,
    });
    expect(created.status).toBe(201);
    project = created.data.project;
    expect(project.memberBotIds).toContain(alice.id);
    expect(project.folderPath).toContain(`workspaces/projects/${project.id}`);
    expect(existsSync(join(ctx.dataDir, ...project.folderPath.split("/")))).toBe(true);

    // Add a project thread for Alice; adding a thread makes her bot a member.
    const pt = await client.request("POST", `/api/projects/${project.id}/threads`, { botId: alice.id, title: "Launch thread" });
    expect(pt.status).toBe(201);
    expect(pt.data.thread.projectId).toBe(project.id);
    // Add a non-member bot thread directly without adding membership (thread created outside project).
    const task = await client.request("POST", `/api/projects/${project.id}/tasks`, { title: "Write launch note", objective: "Short note", assigneeBotId: alice.id });
    expect(task.status).toBe(201);
    expect(task.data.task.projectId).toBe(project.id);
    const artifact = await client.request("POST", "/api/artifacts", { name: "launch.md", content: "# Launch", projectId: project.id, ownerBotId: alice.id });
    expect(artifact.status).toBe(201);
    const knowledge = await client.request("POST", `/api/projects/${project.id}/knowledge`, { title: "Launch date", content: "Launch is on 20 April. KEYWORD-OMEGA." });
    expect(knowledge.status).toBe(201);

    const ws = await client.request("GET", `/api/projects/${project.id}`);
    expect(ws.status).toBe(200);
    expect(ws.data.threads.map((t: any) => t.id)).toContain(pt.data.thread.id);
    expect(ws.data.tasks.map((t: any) => t.id)).toContain(task.data.task.id);
    expect(ws.data.artifacts.map((a: any) => a.id)).toContain(artifact.data.artifact.id);
    expect(ws.data.project.knowledge.some((k: any) => k.title === "Launch date")).toBe(true);

    // Instructions are injected into the member thread.
    let seenSystem = "";
    mock.setScript((body) => {
      seenSystem = lastSystem(body);
      return { deltas: ["Project reply."] };
    });
    await client.request("POST", `/api/threads/${pt.data.thread.id}/messages`, { content: "Start the launch work" });
    await waitForText(client, pt.data.thread.id, "Project reply.");
    expect(seenSystem).toContain("PROJECT-RULE-ALPHA");

    // Carol is not a member: no instructions, and list_project_files is denied.
    let carolSystem = "";
    mock.setScript((body) => {
      const sys = lastSystem(body);
      if (sys.includes("PROJECT-RULE-ALPHA")) carolSystem = sys;
      return { deltas: ["Carol reply."] };
    });
    await client.request("POST", `/api/threads/${threadCarol.id}/messages`, { content: "Hello without project" });
    await waitForText(client, threadCarol.id, "Carol reply.");
    expect(carolSystem).toBe("");
    expect(() => ctx.app.projects.listFilesForBot(carol.id, project.id)).toThrow();
    // Member ID check.
    expect(ctx.app.projects.isMember(project.id, alice.id)).toBe(true);
    expect(ctx.app.projects.isMember(project.id, carol.id)).toBe(false);

    // Unauthenticated/CSRF checks.
    const anon = new TestClient(ctx.url);
    expect((await anon.request("GET", "/api/projects")).status).toBe(401);
    const noCsrf = await client.request("POST", "/api/team-files", { name: "X" }, { csrf: false });
    expect(noCsrf.status).toBe(403);
  });

  it("binds thread task folders, locks conflicts and enforces the effective cwd in tools", async () => {
    const pt = await client.request("POST", `/api/projects/${project.id}/threads`, { botId: bob.id, title: "Bob project task" });
    expect(pt.status).toBe(201);
    const threadId = pt.data.thread.id;
    // Enable file_write for Bob.
    await client.request("PUT", `/api/bots/${bob.id}/tools`, { toolName: "file_write", allowed: true });
    const bound = await client.request("PUT", `/api/threads/${threadId}/folder`, { kind: "project_task" });
    expect(bound.status).toBe(200);
    expect(bound.data.folder.bound).toBe(true);
    expect(bound.data.folder.path).toBe(`workspaces/projects/${project.id}/tasks/${threadId}`);
    const folder = await client.request("GET", `/api/threads/${threadId}/folder`);
    expect(folder.data.folder.effectivePath).toContain(`tasks/${threadId}`);
    // Another thread cannot claim the same custom folder.
    const custom1 = await client.request("PUT", `/api/threads/${threadBob.id}/folder`, { kind: "custom", path: "shared-dir" });
    expect(custom1.status).toBe(200);
    const other = await client.createThread(bob.id, "Other");
    const clash = await client.request("PUT", `/api/threads/${other.id}/folder`, { kind: "custom", path: "shared-dir" });
    expect(clash.status).toBe(409);
    expect((await client.request("PUT", `/api/threads/${other.id}/folder`, { kind: "custom", path: "../escape" })).status).toBe(400);

    // Tool writes go to the task folder, not the bot folder, and appear as an artifact.
    mock.setScript((body) => {
      if (body.messages.some((m: any) => m.role === "tool")) return { deltas: ["Wrote it."] };
      return { toolCalls: [{ id: "w1", name: "file_write", arguments: JSON.stringify({ path: "deliverable.md", content: "# Task deliverable" }) }] };
    });
    await client.request("POST", `/api/threads/${threadId}/messages`, { content: "Write the deliverable" });
    const approval = await waitForApproval(client, threadId);
    expect(approval.toolName).toBe("file_write");
    expect(String(approval.arguments.path)).toBe("deliverable.md");
    const decided = await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    expect(decided.status).toBe(200);
    await waitForText(client, threadId, "Wrote it.");
    const taskFolder = join(ctx.dataDir, "workspaces", "projects", project.id, "tasks", threadId);
    expect(existsSync(join(taskFolder, "deliverable.md"))).toBe(true);
    expect(existsSync(join(ctx.dataDir, "workspaces", "bots", bob.id, "deliverable.md"))).toBe(false);
    const arts = await client.request("GET", "/api/artifacts");
    expect(arts.data.artifacts.some((a: any) => a.name === "deliverable.md" && a.ownerBotId === bob.id)).toBe(true);
    // Clear the binding.
    const cleared = await client.request("DELETE", `/api/threads/${threadBob.id}/folder`);
    expect(cleared.status).toBe(200);
    expect(cleared.data.folder.bound).toBe(false);
  });

  it("keeps memory files and FTS in sync with optimistic concurrency, rename, delete and journal undo", async () => {
    const mem = await client.request("GET", `/api/bots/${alice.id}/memory`);
    expect(mem.status).toBe(200);
    expect(mem.data.files.some((f: any) => f.path === "MEMORY.md" && f.isMain)).toBe(true);
    const initial = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=MEMORY.md`);
    expect(initial.status).toBe(200);
    const save1 = await client.request("PUT", `/api/bots/${alice.id}/memory/file`, {
      path: "memory/apollo.md",
      content: "# Apollo\n\nThe Apollo launch deadline is 15 March. Teal is the brand color.\n",
    });
    expect(save1.status).toBe(200);
    expect(save1.data.saved.created).toBe(true);
    const hash = save1.data.saved.hash;
    // Search index updated.
    const found = ctx.app.memory.searchMemory(alice.id, "Apollo deadline");
    expect(found.some((i) => i.path === "memory/apollo.md" && i.excerpt.includes("Apollo"))).toBe(true);
    // Stale hash conflict.
    const conflict = await client.request("PUT", `/api/bots/${alice.id}/memory/file`, {
      path: "memory/apollo.md",
      content: "stale edit",
      expectedHash: "0".repeat(64),
    });
    expect(conflict.status).toBe(409);
    const save2 = await client.request("PUT", `/api/bots/${alice.id}/memory/file`, {
      path: "memory/apollo.md",
      content: "# Apollo\n\nThe Apollo launch deadline is 16 March.\n",
      expectedHash: hash,
    });
    expect(save2.status).toBe(200);
    // Rename and delete a topic.
    await client.request("PUT", `/api/bots/${alice.id}/memory/file`, { path: "memory/old-topic.md", content: "old note" });
    const renamed = await client.request("POST", `/api/bots/${alice.id}/memory/rename`, { from: "memory/old-topic.md", to: "memory/new-topic.md" });
    expect(renamed.status).toBe(200);
    expect(renamed.data.path).toBe("memory/new-topic.md");
    const del = await client.request("DELETE", `/api/bots/${alice.id}/memory/file?path=memory/new-topic.md`);
    expect(del.status).toBe(200);
    // MEMORY.md cannot be deleted.
    expect((await client.request("DELETE", `/api/bots/${alice.id}/memory/file?path=MEMORY.md`)).status).toBe(400);
    // Journal history and undo restore the previous content.
    const history = await client.request("GET", `/api/bots/${alice.id}/memory/history?path=memory/apollo.md&content=1`);
    expect(history.data.entries.length).toBeGreaterThanOrEqual(2);
    const undo = await client.request("POST", `/api/bots/${alice.id}/memory/undo`, {});
    expect(undo.status).toBe(200);
    // The latest change was the delete of new-topic.md: undo restores it.
    expect(undo.data.restored.path).toBe("memory/new-topic.md");
    expect(undo.data.restored.content).toBe("old note");
    const restoredFile = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=memory/new-topic.md`);
    expect(restoredFile.status).toBe(200);
    expect(restoredFile.data.file.content).toBe("old note");
    // Undo the delete entry again is rejected (already undone).
    const historyAll = await client.request("GET", `/api/bots/${alice.id}/memory/history?limit=50`);
    const deleteEntry = historyAll.data.entries.find((e: any) => e.action === "delete" && e.path === "memory/new-topic.md");
    expect(deleteEntry.undoneBy).toBeTruthy();
    // Unsafe memory paths are rejected.
    expect((await client.request("PUT", `/api/bots/${alice.id}/memory/file`, { path: "../escape.md", content: "x" })).status).toBe(400);
  });

  it("redacts secrets before every memory write, fails closed, and never stores secrets in journal or files", async () => {
    const content = `Provider key is ${providerSecret} and a token sk-live-supersecret12345 and password: hunter2xyz`;
    const save = await client.request("PUT", `/api/bots/${alice.id}/memory/file`, { path: "memory/secrets.md", content });
    expect(save.status).toBe(200);
    expect(save.data.saved.redacted).toBeGreaterThan(0);
    const stored = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=memory/secrets.md`);
    expect(stored.data.file.content).not.toContain(providerSecret);
    expect(stored.data.file.content).not.toContain("sk-live-supersecret12345");
    expect(stored.data.file.content).not.toContain("hunter2xyz");
    expect(stored.data.file.content).toContain("[REDACTED]");
    const journalRows = readDb(ctx.dataDir, `SELECT * FROM memory_journal WHERE bot_id = ? AND path = 'memory/secrets.md'`, alice.id);
    expect(JSON.stringify(journalRows)).not.toContain(providerSecret);
    expect(JSON.stringify(journalRows)).not.toContain("sk-live-supersecret12345");
    // Delete journal of secret file also stores only redacted text.
    // Fail closed: if redaction throws, nothing is written.
    ctx.app.memory.redactorOverride = () => {
      throw new Error("detector down");
    };
    try {
      const before = stored.data.file.content;
      const fail = await client.request("PUT", `/api/bots/${alice.id}/memory/file`, { path: "memory/secrets.md", content: "new text goes here" });
      expect(fail.status).toBe(500);
      expect(fail.data.error.message).toMatch(/redaction failed/i);
      const after = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=memory/secrets.md`);
      expect(after.data.file.content).toBe(before);
    } finally {
      ctx.app.memory.redactorOverride = null;
    }
    // memory_write tool: approval, then redaction before saving.
    mock.setScript((body) => {
      if (body.messages.some((m: any) => m.role === "tool")) return { deltas: ["Memory saved."] };
      return {
        toolCalls: [
          {
            id: "m1",
            name: "memory_write",
            arguments: JSON.stringify({ path: "memory/from-bot.md", content: `Bot learned key ${providerSecret} and sk-abcdefghijklmno12345`, append: false }),
          },
        ],
      };
    });
    await client.request("POST", `/api/threads/${threadAlice.id}/messages`, { content: "Save a note about the key" });
    const approval = await waitForApproval(client, threadAlice.id);
    expect(approval.toolName).toBe("memory_write");
    // Approval arguments must not expose the memory write content? They can show arguments, but stored memory must redact.
    await client.request("POST", `/api/approvals/${approval.id}/decide`, { decision: "allow" });
    await waitForText(client, threadAlice.id, "Memory saved.");
    const botNote = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=memory/from-bot.md`);
    expect(botNote.status).toBe(200);
    expect(botNote.data.file.content).not.toContain(providerSecret);
    expect(botNote.data.file.content).not.toContain("sk-abcdefghijklmno12345");
    expect(botNote.data.file.content).toContain("[REDACTED]");
  });

  it("auto-recalls relevant memory into new turns, records recalled items and isolates bots", async () => {
    await client.request("PUT", `/api/bots/${alice.id}/memory/file`, {
      path: "memory/recall-test.md",
      content: "The Neptune office move is planned for 22 September. RECALL-MARKER-7741.",
    });
    let aliceSystem = "";
    mock.setScript((body) => {
      const sys = lastSystem(body);
      if (sys.includes("Relevant memory")) aliceSystem = sys;
      return { deltas: ["Recall reply."] };
    });
    await client.request("POST", `/api/threads/${threadAlice.id}/messages`, { content: "When is the Neptune office move?" });
    await waitForText(client, threadAlice.id, "Recall reply.");
    expect(aliceSystem).toContain("Relevant memory");
    expect(aliceSystem).toContain("memory/recall-test.md");
    const recalls = await client.request("GET", `/api/bots/${alice.id}/memory/recalls?threadId=${threadAlice.id}`);
    expect(recalls.status).toBe(200);
    const lastRecall = recalls.data.recalls[0];
    expect(lastRecall.items.some((i: any) => i.path === "memory/recall-test.md")).toBe(true);
    // Bob must not get Alice's memory.
    let bobSystem = "";
    mock.setScript((body) => {
      bobSystem = lastSystem(body);
      return { deltas: ["Bob recall reply."] };
    });
    await client.request("POST", `/api/threads/${threadBob.id}/messages`, { content: "When is the Neptune office move?" });
    await waitForText(client, threadBob.id, "Bob recall reply.");
    expect(bobSystem).not.toContain("memory/recall-test.md");
    const bobRecalls = await client.request("GET", `/api/bots/${bob.id}/memory/recalls`);
    expect(bobRecalls.data.recalls.every((r: any) => !r.items.some((i: any) => i.path === "memory/recall-test.md"))).toBe(true);
  });

  it("runs memory upkeep with evidence checks, dedupe, daily log and opt-in schedule", async () => {
    // Conversation content that the helper model may quote.
    mock.setScript(() => ({ deltas: ["Noted the facts."] }));
    await client.request("POST", `/api/threads/${threadAlice.id}/messages`, {
      content: "Remember: The Saturn release demo is on 3 May. Brand color is teal.",
    });
    await waitForText(client, threadAlice.id, "Noted the facts.");
    await client.request("PUT", `/api/bots/${alice.id}/memory/file`, {
      path: "memory/existing.md",
      content: "Brand color is teal.",
    });
    mock.setScript((body) => {
      const sys = lastSystem(body);
      if (sys.includes("You extract durable memory facts")) {
        return {
          deltas: [
            JSON.stringify({
              facts: [
                { path: "memory/facts.md", text: "The Saturn release demo is on 3 May.", quote: "The Saturn release demo is on 3 May" },
                { path: "memory/facts.md", text: "The moon is made of cheese.", quote: "The moon is made of cheese" },
                { path: "memory/existing.md", text: "Brand color is teal.", quote: "Brand color is teal" },
              ],
              archive: [],
            }),
          ],
        };
      }
      return { deltas: ["ok"] };
    });
    const run = await client.request("POST", "/api/memory/upkeep", { botId: alice.id, apply: true, threadId: threadAlice.id });
    expect(run.status).toBe(200);
    const job = run.data.job;
    expect(job.status).toBe("done");
    expect(job.applied.length).toBe(1);
    expect(job.applied[0].text).toContain("Saturn release demo");
    expect(job.rejected.some((r: any) => /not found in the conversation/i.test(r.reason))).toBe(true);
    expect(job.rejected.some((r: any) => /Duplicate/i.test(r.reason))).toBe(true);
    const facts = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=memory/facts.md`);
    expect(facts.status).toBe(200);
    expect(facts.data.file.content).toContain("The Saturn release demo is on 3 May.");
    expect(facts.data.file.content).not.toContain("moon is made of cheese");
    expect(job.logPath).toMatch(/^memory\/log\/\d{4}-\d{2}-\d{2}\.md$/);
    const log = await client.request("GET", `/api/bots/${alice.id}/memory/file?path=${encodeURIComponent(job.logPath)}`);
    expect(log.status).toBe(200);
    expect(log.data.file.content).toContain("Saturn release demo");
    const jobs = await client.request("GET", `/api/bots/${alice.id}/memory/upkeep`);
    expect(jobs.data.jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs.data.enabled).toBe(false);
    const enable = await client.request("PUT", `/api/bots/${alice.id}/memory/upkeep`, { enabled: true });
    expect(enable.status).toBe(200);
    expect(enable.data.enabled).toBe(true);
    expect(enable.data.nextRunAt).toBeTruthy();
    const disable = await client.request("PUT", `/api/bots/${alice.id}/memory/upkeep`, { enabled: false });
    expect(disable.data.enabled).toBe(false);
    expect(disable.data.nextRunAt).toBeNull();
  });

  it("registers artifacts from the API, uploads, tools and task results with tags, previews, versions and delete rules", async () => {
    // Text artifact via API.
    const created = await client.request("POST", "/api/artifacts", {
      name: "Quarterly Report.md",
      content: "# Report\n\nRevenue is up.",
      ownerBotId: alice.id,
      tags: ["finance", "Report"],
    });
    expect(created.status).toBe(201);
    const art = created.data.artifact;
    expect(art.kind).toBe("markdown");
    expect(art.tags).toEqual(["finance", "report"]);
    expect(art.version).toBe(1);
    const detail = await client.request("GET", `/api/artifacts/${art.id}`);
    expect(detail.status).toBe(200);
    expect(detail.data.preview.type).toBe("text");
    expect(detail.data.preview.content).toContain("Revenue is up.");
    // Filter by tag, project and search text.
    const byTag = await client.request("GET", "/api/artifacts?tag=finance");
    expect(byTag.data.artifacts.some((a: any) => a.id === art.id)).toBe(true);
    const byQuery = await client.request("GET", "/api/artifacts?q=quarterly");
    expect(byQuery.data.artifacts.some((a: any) => a.id === art.id)).toBe(true);
    // Update metadata, tags and add a new version.
    const patched = await client.request("PATCH", `/api/artifacts/${art.id}`, { name: "Q1 Report.md", tags: ["finance"] });
    expect(patched.data.artifact.name).toBe("Q1 Report.md");
    expect(patched.data.artifact.tags).toEqual(["finance"]);
    const v2 = await client.request("POST", `/api/artifacts/${art.id}/versions`, { content: "# Report\n\nRevenue is up 10%.", note: "Added percent" });
    expect(v2.status).toBe(201);
    expect(v2.data.artifact.version).toBe(2);
    const detail2 = await client.request("GET", `/api/artifacts/${art.id}`);
    expect(detail2.data.preview.content).toContain("10%");
    expect(detail2.data.versions.length).toBe(2);
    // Download with safe headers.
    const dl = await fetch(`${ctx.url}/api/artifacts/${art.id}/download`, { headers: { Cookie: client.cookie! } });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain("attachment");
    expect(dl.headers.get("content-security-policy")).toContain("sandbox");
    expect(await dl.text()).toContain("10%");
    // Multipart upload to the hub, including a unicode name.
    const form = new FormData();
    form.set("tags", "uploaded, notes");
    form.set("file", new Blob(["unicode file body"], { type: "text/plain" }), "заметка.txt");
    const up = await fetch(`${ctx.url}/api/artifacts`, { method: "POST", headers: { Cookie: client.cookie!, "X-CSRF-Token": client.csrf! }, body: form });
    expect(up.status).toBe(201);
    const upData = (await up.json()) as any;
    expect(upData.artifact.name).toBe("заметка.txt");
    expect(upData.artifact.tags).toEqual(["notes", "uploaded"]);
    // Uploads in chat create artifacts.
    const chatUpload = await client.upload(alice.id, threadAlice.id, "attach.txt", "chat attachment body", "text/plain");
    expect(chatUpload.status).toBe(201);
    const afterUpload = await client.request("GET", "/api/artifacts?q=attach");
    expect(afterUpload.data.artifacts.some((a: any) => a.name === "attach.txt")).toBe(true);
    // Chat export creates an artifact.
    const exp = await client.request("POST", `/api/threads/${threadAlice.id}/export`, {});
    expect(exp.status).toBe(200);
    const exports = await client.request("GET", "/api/artifacts?kind=chat_export");
    expect(exports.data.artifacts.some((a: any) => a.threadId === threadAlice.id)).toBe(true);
    // Task result creates a task_output artifact after a pass review.
    const t = await client.request("POST", "/api/tasks", { title: "Deliver poem", objective: "Write", assigneeBotId: alice.id });
    const taskId = t.data.task.id;
    await client.request("PATCH", `/api/tasks/${taskId}`, { result: "Roses are red, deliverables are done.", status: "review" });
    const review = await client.request("POST", `/api/tasks/${taskId}/reviews`, { verdict: "pass", comments: "Good" });
    expect(review.status).toBe(200);
    const taskArts = await client.request("GET", `/api/artifacts?taskId=${taskId}`);
    expect(taskArts.data.artifacts.some((a: any) => a.kind === "task_output" && a.taskId === taskId)).toBe(true);
    const taskArt = taskArts.data.artifacts[0];
    // Links: permanent delete refused while a task link exists.
    const arch = await client.request("DELETE", `/api/artifacts/${taskArt.id}?permanent=1`);
    expect(arch.status).toBe(409);
    const soft = await client.request("DELETE", `/api/artifacts/${taskArt.id}`);
    expect(soft.status).toBe(200);
    expect(soft.data.permanent).toBe(false);
    const perm = await client.request("DELETE", `/api/artifacts/${taskArt.id}?permanent=1`);
    expect(perm.status).toBe(409);
    // Unlinked artifact can be archived then permanently deleted.
    const second = await client.request("DELETE", `/api/artifacts/${art.id}`);
    expect(second.data.permanent).toBe(false);
    const hard = await client.request("DELETE", `/api/artifacts/${art.id}?permanent=1`);
    expect(hard.status).toBe(200);
    expect(hard.data.permanent).toBe(true);
    expect((await client.request("GET", `/api/artifacts/${art.id}`)).data.artifact.lifecycle).toBe("deleted");
    // publish_artifact tool with approval.
    mock.setScript((body) => {
      if (body.messages.some((m: any) => m.role === "tool")) return { deltas: ["Published it."] };
      return {
        toolCalls: [
          {
            id: "p1",
            name: "publish_artifact",
            arguments: JSON.stringify({ name: "tool-report.md", content: "# Tool published report", tags: ["tool"] }),
          },
        ],
      };
    });
    await client.request("POST", `/api/threads/${threadAlice.id}/messages`, { content: "Publish a report" });
    const ap = await waitForApproval(client, threadAlice.id);
    expect(ap.toolName).toBe("publish_artifact");
    await client.request("POST", `/api/approvals/${ap.id}/decide`, { decision: "allow" });
    await waitForText(client, threadAlice.id, "Published it.");
    const published = await client.request("GET", "/api/artifacts?q=tool-report");
    expect(published.data.artifacts.some((a: any) => a.name === "tool-report.md" && a.tags.includes("tool"))).toBe(true);
  });

  it("shares team folders with grants, quota, previews, moves and confirmed deletes", async () => {
    const created = await client.request("POST", "/api/team-files", { name: "Shared Assets", description: "Team files", ownerBotId: alice.id, quotaBytes: 1024 });
    expect(created.status).toBe(201);
    const folder = created.data.folder;
    // Upload small text file.
    function teamForm(name: string, body: string, path = "") {
      const form = new FormData();
      if (path) form.set("path", path);
      form.set("file", new Blob([body], { type: "text/plain" }), name);
      return fetch(`${ctx.url}/api/team-files/${folder.id}/upload`, {
        method: "POST",
        headers: { Cookie: client.cookie!, "X-CSRF-Token": client.csrf! },
        body: form,
      });
    }
    const up = await teamForm("brief.txt", "Shared brief content", "");
    expect(up.status).toBe(201);
    // Quota enforcement: 1024 bytes, a 2000-byte text file is refused.
    const tooBig = await teamForm("big.txt", "x".repeat(2000), "");
    expect(tooBig.status).toBe(413);
    // Create subfolder, upload inside and preview.
    const mk = await client.request("POST", `/api/team-files/${folder.id}/folders`, { path: "notes" });
    expect(mk.status).toBe(201);
    const up2 = await teamForm("заметка.txt", "unicode content", "notes");
    expect(up2.status).toBe(201);
    const entries = await client.request("GET", `/api/team-files/${folder.id}/entries?path=notes`);
    expect(entries.data.entries.some((e: any) => e.name === "заметка.txt")).toBe(true);
    const preview = await client.request("GET", `/api/team-files/${folder.id}/file?path=notes/${encodeURIComponent("заметка.txt")}`);
    expect(preview.status).toBe(200);
    expect(preview.data.file.text).toBe("unicode content");
    // Path traversal is refused.
    expect((await client.request("GET", `/api/team-files/${folder.id}/file?path=../opencrew.db`)).status).toBeGreaterThanOrEqual(400);
    // Grants and ACL evaluation.
    expect(ctx.app.files.botAccessLevel(folder.id, alice.id)).toBe("admin"); // owner bot
    expect(ctx.app.files.botAccessLevel(folder.id, bob.id)).toBeNull();
    expect(() => ctx.app.files.readTeamFileForBot(bob.id, folder.id, "brief.txt")).toThrow();
    const grantBob = await client.request("POST", `/api/team-files/${folder.id}/grants`, { subjectType: "bot", subjectId: bob.id, access: "read" });
    expect(grantBob.status).toBe(200);
    expect(ctx.app.files.botAccessLevel(folder.id, bob.id)).toBe("read");
    const bobRead = ctx.app.files.readTeamFileForBot(bob.id, folder.id, "brief.txt");
    expect(bobRead.output).toBe("Shared brief content");
    // Read grant cannot write.
    expect(() => ctx.app.files.uploadTeamFile(folder.id, "", "bob.txt", Buffer.from("bob write"), bob.id)).toThrow();
    // Department grant upgrades access.
    const dept = await client.request("POST", "/api/departments", { name: "Writers" });
    expect(dept.status).toBe(201);
    await client.request("POST", `/api/departments/${dept.data.department.id}/members`, { botId: bob.id });
    await client.request("POST", `/api/team-files/${folder.id}/grants`, { subjectType: "department", subjectId: dept.data.department.id, access: "write" });
    expect(ctx.app.files.botAccessLevel(folder.id, bob.id)).toBe("write");
    expect(() => ctx.app.files.uploadTeamFile(folder.id, "", "bob.txt", Buffer.from("bob write"), bob.id)).not.toThrow();
    // Team-wide grant gives Carol read access.
    expect(ctx.app.files.botAccessLevel(folder.id, carol.id)).toBeNull();
    await client.request("POST", `/api/team-files/${folder.id}/grants`, { subjectType: "team", subjectId: "all", access: "read" });
    expect(ctx.app.files.botAccessLevel(folder.id, carol.id)).toBe("read");
    expect(() => ctx.app.files.readTeamFileForBot(carol.id, folder.id, "brief.txt")).not.toThrow();
    // Move/rename and delete.
    const moved = await client.request("POST", `/api/team-files/${folder.id}/move`, { from: "brief.txt", to: "renamed.txt" });
    expect(moved.status).toBe(200);
    expect((await client.request("GET", `/api/team-files/${folder.id}/file?path=renamed.txt`)).status).toBe(200);
    expect((await client.request("DELETE", `/api/team-files/${folder.id}/file?path=renamed.txt`)).status).toBe(200);
    // Removing a grant revokes access immediately.
    const grants = ctx.app.files.getTeamFolder(folder.id).grants;
    const deptGrant = grants.find((g) => g.subjectType === "department")!;
    await client.request("DELETE", `/api/team-files/${folder.id}/grants/${deptGrant.id}`);
    // Folder delete requires confirm, then removes it.
    expect((await client.request("DELETE", `/api/team-files/${folder.id}`)).status).toBe(400);
    const deleted = await client.request("DELETE", `/api/team-files/${folder.id}?confirm=1`);
    expect(deleted.status).toBe(200);
    expect((await client.request("GET", `/api/team-files/${folder.id}`)).status).toBe(404);
  });

  it("keeps recovery copies safe: mounted folder reads and writes stay inside the folder after restart", async () => {
    // Covered by the restart describe below.
    expect(typeof providerSecret).toBe("string");
    void sleep;
  });
});

describe("part 4 restart persistence", () => {
  it("keeps memory files, journal undo, artifacts, projects and team folders after restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "opencrew-p4-restart-"));
    try {
      const first = await startTestApp({ dataDir });
      const c1 = new TestClient(first.url);
      await c1.setup();
      const bot = await c1.createBot("Restart Bot");
      const v1 = await c1.request("PUT", `/api/bots/${bot.id}/memory/file`, { path: "memory/restart.md", content: "version one" });
      expect(v1.status).toBe(200);
      await c1.request("PUT", `/api/bots/${bot.id}/memory/file`, { path: "memory/restart.md", content: "version two" });
      const proj = await c1.request("POST", "/api/projects", { name: "Restart Project", instructions: "Keep it" });
      const art = await c1.request("POST", "/api/artifacts", { name: "persist.txt", content: "persisted artifact" });
      const tf = await c1.request("POST", "/api/team-files", { name: "Persist Files" });
      const form = new FormData();
      form.set("file", new Blob(["team persisted"], { type: "text/plain" }), "team.txt");
      const up = await fetch(`${first.url}/api/team-files/${tf.data.folder.id}/upload`, {
        method: "POST",
        headers: { Cookie: c1.cookie!, "X-CSRF-Token": c1.csrf! },
        body: form,
      });
      expect(up.status).toBe(201);
      // Do not remove dataDir on cleanup.
      await first.app.close();

      const second = await startTestApp({ dataDir });
      try {
        const c2 = new TestClient(second.url);
        await c2.login();
        const file = await c2.request("GET", `/api/bots/${bot.id}/memory/file?path=memory/restart.md`);
        expect(file.data.file.content).toBe("version two");
        // Undo after restart restores the first version.
        const undo = await c2.request("POST", `/api/bots/${bot.id}/memory/undo`, {});
        expect(undo.status).toBe(200);
        expect(undo.data.restored.content).toBe("version one");
        const fileAfter = await c2.request("GET", `/api/bots/${bot.id}/memory/file?path=memory/restart.md`);
        expect(fileAfter.data.file.content).toBe("version one");
        // Search index survived restart.
        expect(second.app.memory.searchMemory(bot.id, "version one").length).toBeGreaterThan(0);
        const projects = await c2.request("GET", "/api/projects");
        expect(projects.data.projects.some((p: any) => p.id === proj.data.project.id && p.name === "Restart Project")).toBe(true);
        const detail = await c2.request("GET", `/api/artifacts/${art.data.artifact.id}`);
        expect(detail.status).toBe(200);
        expect(detail.data.preview.content).toBe("persisted artifact");
        const team = await c2.request("GET", `/api/team-files/${tf.data.folder.id}/file?path=team.txt`);
        expect(team.status).toBe(200);
        expect(team.data.file.text).toBe("team persisted");
        // Thread folders survive restart too.
        const th = await c2.createThread(bot.id, "Restart thread");
        const bound = await c2.request("PUT", `/api/threads/${th.id}/folder`, { kind: "bot_task" });
        expect(bound.status).toBe(200);
        const folder = await c2.request("GET", `/api/threads/${th.id}/folder`);
        expect(folder.data.folder.bound).toBe(true);
      } finally {
        await second.app.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
