import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../server/db.ts";
import { Scheduler } from "../server/scheduler.ts";
import { parsePlanJson, validatePlan } from "../server/tasks.ts";
import { nextDailyRun } from "../server/orchestrator.ts";
import { startMockProvider, startTestApp, TestClient, waitFor, type MockProvider } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function info(body: any) {
  const msgs = body.messages as any[];
  const system = msgs.find((m: any) => m.role === "system")?.content ?? "";
  const last = msgs[msgs.length - 1] ?? {};
  const lastUser = [...msgs].reverse().find((m: any) => m.role === "user")?.content ?? "";
  return { system, last, lastUser };
}

describe("part 2 unit helpers", () => {
  it("validates plans and rejects cycles, self-dependencies and bad indexes", () => {
    const ok = validatePlan({
      tasks: [
        { title: "A", objective: "Do A" },
        { title: "B", objective: "Do B", dependsOn: [0], acceptanceCriteria: "B done", priority: 1 },
      ],
    });
    expect(ok.tasks).toHaveLength(2);
    expect(ok.tasks[1].dependsOn).toEqual([0]);
    expect(ok.tasks[1].priority).toBe(1);
    expect(() => validatePlan({ tasks: [] })).toThrow(/at least one task/i);
    expect(() => validatePlan({ tasks: [{ title: "", objective: "x" }] })).toThrow(/title/i);
    expect(() => validatePlan({ tasks: [{ title: "A", objective: "x", dependsOn: [0] }] })).toThrow(/itself/i);
    expect(() => validatePlan({ tasks: [{ title: "A", objective: "x", dependsOn: [5] }] })).toThrow(/not in the plan/i);
    expect(() =>
      validatePlan({
        tasks: [
          { title: "A", objective: "x", dependsOn: [1] },
          { title: "B", objective: "y", dependsOn: [0] },
        ],
      }),
    ).toThrow(/cycle/i);
    const tooMany = Array.from({ length: 26 }, (_, i) => ({ title: `T${i}`, objective: "work" }));
    expect(() => validatePlan({ tasks: tooMany })).toThrow(/too many tasks/i);
  });

  it("parses fenced JSON plans and rejects garbage", () => {
    const plan = parsePlanJson('```json\n{"tasks":[{"title":"A","objective":"B"}]}\n```');
    expect(plan.tasks[0].title).toBe("A");
    expect(() => parsePlanJson("no json here")).toThrow(/valid JSON/i);
  });

  it("computes the next daily run in the configured timezone", () => {
    const before = Date.UTC(2026, 0, 10, 6, 0, 0);
    expect(nextDailyRun("08:00", "UTC", before)).toBe(Date.UTC(2026, 0, 10, 8, 0, 0));
    expect(nextDailyRun("08:00", "UTC", Date.UTC(2026, 0, 10, 9, 0, 0))).toBe(Date.UTC(2026, 0, 11, 8, 0, 0));
    // Paris is UTC+1 in January.
    expect(nextDailyRun("08:00", "Europe/Paris", before)).toBe(Date.UTC(2026, 0, 10, 7, 0, 0));
    // Paris is UTC+2 in July.
    expect(nextDailyRun("08:00", "Europe/Paris", Date.UTC(2026, 6, 10, 5, 0, 0))).toBe(Date.UTC(2026, 6, 10, 6, 0, 0));
  });

  it("claims due jobs once with a lease and retries failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencrew-sched-"));
    const db = openDb(dir);
    try {
      const scheduler = new Scheduler(db, { leaseMs: 1000, maxAttempts: 2, retryMs: 1 });
      let calls = 0;
      scheduler.register("test", () => {
        calls += 1;
      });
      scheduler.register("boom", () => {
        throw new Error("nope");
      });
      scheduler.enqueue("test", "one", Date.now() - 10);
      const first = scheduler.claimDue();
      expect(first?.refId).toBe("one");
      expect(first?.attempts).toBe(1);
      // A leased job is not offered to a second worker.
      expect(scheduler.claimDue()).toBeNull();
      // Leases recover after a restart, then the job runs once.
      scheduler.recoverLeases();
      expect(scheduler.findPending("test", "one")).toBeTruthy();
      const done = await scheduler.runDue();
      expect(done).toBe(1);
      expect(calls).toBe(1);
      expect(scheduler.findPending("test", "one")).toBeNull();
      // Failures become pending again, then fail after max attempts.
      scheduler.enqueue("boom", "bad", Date.now() - 10);
      await scheduler.runDue();
      const afterFirst = db.prepare(`SELECT status, attempts FROM job_schedule WHERE ref_id = 'bad'`).get() as any;
      expect(afterFirst.status).toBe("pending");
      await sleep(5);
      await scheduler.runDue(Date.now() + 100);
      const afterSecond = db.prepare(`SELECT status, attempts FROM job_schedule WHERE ref_id = 'bad'`).get() as any;
      expect(afterSecond.status).toBe("failed");
      expect(afterSecond.attempts).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("departments, reporting lines and rooms", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let chief: any;
  let researcher: any;
  let writer: any;
  let dept: any;
  let room: any;

  beforeAll(async () => {
    provider = await startMockProvider((body) => {
      const { lastUser } = info(body);
      if (lastUser.includes("draft")) return { deltas: ["Draft ready."] };
      return { deltas: ["Routed reply."] };
    });
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("manages departments without cycles and keeps membership", async () => {
    chief = await c.createBot("Chief", { role: "Chief of Staff" });
    researcher = await c.createBot("Researcher", { role: "Researcher", description: "Finds sources." });
    writer = await c.createBot("Writer", { role: "Writer", description: "Writes drafts." });
    const patched = await c.request("PATCH", `/api/bots/${chief.id}`, { isChief: true });
    expect(patched.data.bot.isChief).toBe(true);
    const created = await c.request("POST", "/api/departments", {
      name: "Research",
      description: "Finds facts",
      leadBotId: chief.id,
      instructions: "Always cite sources.",
    });
    expect(created.status).toBe(201);
    dept = created.data.department;
    expect(dept.memberIds).toContain(chief.id);
    const added = await c.request("POST", `/api/departments/${dept.id}/members`, { botId: researcher.id });
    expect(added.data.department.memberIds).toContain(researcher.id);
    const child = await c.request("POST", "/api/departments", { name: "Sub team", parentId: dept.id });
    expect(child.status).toBe(201);
    const cycle = await c.request("PATCH", `/api/departments/${dept.id}`, { parentId: child.data.department.id });
    expect(cycle.status).toBe(400);
    expect(cycle.data.error.message).toContain("cycle");
    const list = await c.request("GET", "/api/departments");
    expect(list.data.departments.some((d: any) => d.id === dept.id && d.leadBotId === chief.id)).toBe(true);
  });

  it("prevents reporting-line cycles", async () => {
    const ok = await c.request("PATCH", `/api/bots/${researcher.id}`, { managerBotId: chief.id });
    expect(ok.status).toBe(200);
    expect(ok.data.bot.managerBotId).toBe(chief.id);
    const bad = await c.request("PATCH", `/api/bots/${chief.id}`, { managerBotId: researcher.id });
    expect(bad.status).toBe(400);
    expect(bad.data.error.message).toContain("cycle");
    const self = await c.request("PATCH", `/api/bots/${chief.id}`, { managerBotId: chief.id });
    expect(self.status).toBe(400);
  });

  it("creates rooms, stores the shared transcript and routes mentions", async () => {
    const created = await c.request("POST", "/api/rooms", {
      name: "Launch room",
      topic: "Plan the launch",
      instructions: "Keep replies short.",
      leadBotId: researcher.id,
      departmentId: dept.id,
      memberIds: [researcher.id, writer.id],
      autoRoute: false,
    });
    expect(created.status).toBe(201);
    room = created.data.room;
    expect(room.memberIds).toEqual(expect.arrayContaining([researcher.id, writer.id]));
    expect(room.autoRoute).toBe(false);

    const plain = await c.request("POST", `/api/rooms/${room.id}/messages`, { content: "Hello room" });
    expect(plain.status).toBe(201);
    expect(plain.data.targets).toEqual([]);

    const mention = await c.request("POST", `/api/rooms/${room.id}/messages`, { content: "@Writer please draft the note" });
    expect(mention.status).toBe(201);
    expect(mention.data.targets).toEqual([writer.id]);
    await waitFor(async () => {
      const detail = await c.request("GET", `/api/rooms/${room.id}`);
      return detail.data.messages.some((m: any) => m.role === "assistant" && m.content === "Draft ready.");
    }, 8000, "room mention reply");
    const detail = await c.request("GET", `/api/rooms/${room.id}`);
    const assistant = detail.data.messages.find((m: any) => m.role === "assistant");
    expect(assistant.senderBotId).toBe(writer.id);
    expect(assistant.senderName).toBe("Writer");
    const req = provider.requests.find((r) => (r.messages[0]?.content ?? "").includes("Launch room"));
    expect(req).toBeTruthy();
    expect(req.messages[0].content).toContain("Keep replies short.");
    expect(req.messages[req.messages.length - 1].content).toContain("@Writer please draft the note");
  });

  it("auto-routes to the lead when enabled", async () => {
    const patched = await c.request("PATCH", `/api/rooms/${room.id}`, { autoRoute: true });
    expect(patched.data.room.autoRoute).toBe(true);
    const sent = await c.request("POST", `/api/rooms/${room.id}/messages`, { content: "Who takes this?" });
    expect(sent.data.targets).toEqual([researcher.id]);
    await waitFor(async () => {
      const detail = await c.request("GET", `/api/rooms/${room.id}`);
      return detail.data.messages.some((m: any) => m.role === "assistant" && m.senderBotId === researcher.id);
    }, 8000, "auto-routed reply");
  });
});

describe("goal planning, parallel execution, selection and activity timeline", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let chief: any;
  let researcher: any;
  let writer: any;
  let reviewer: any;
  let root: any;
  let tasks: any[];
  const taskStarts: { text: string; at: number }[] = [];

  beforeAll(async () => {
    const plan = {
      goal: "Plan the launch",
      tasks: [
        { title: "Research facts", objective: "Gather facts for the launch", acceptanceCriteria: "3 facts with sources", assigneeBotId: "", dependsOn: [], priority: 1 },
        { title: "Draft outline", objective: "Draft an outline for the launch post", acceptanceCriteria: "Outline with headings", assigneeBotId: "", dependsOn: [], priority: 2 },
        { title: "Combine findings", objective: "Combine the research and outline", acceptanceCriteria: "Final text", dependsOn: [0, 1], priority: 1 },
      ],
    };
    provider = await startMockProvider((body) => {
      const { system, last, lastUser } = info(body);
      if (system.includes("strict peer reviewer")) {
        return { deltas: [JSON.stringify({ verdict: "pass", rubric: { correctness: 5, completeness: 5, acceptanceCriteria: 5, safety: 5, citations: 4 }, comments: "Good." })] };
      }
      if (system.includes("Decompose the user's goal")) {
        return { deltas: [JSON.stringify(plan)] };
      }
      if (lastUser.includes("You are working on a task")) {
        taskStarts.push({ text: lastUser, at: Date.now() });
        if (lastUser.includes("Delegated work results")) return { deltas: ["Final summary with all results"] };
        if (lastUser.includes("Research facts")) return { deltas: ["Facts result"], delayMs: 140 };
        if (lastUser.includes("Draft outline")) return { deltas: ["Outline result"], delayMs: 140 };
        if (lastUser.includes("Combine findings")) return { deltas: ["Combined result"] };
        if (lastUser.includes("Delegated work results")) return { deltas: ["Final summary"] };
        return { deltas: ["Generic result"] };
      }
      void last;
      return { deltas: ["Chat reply"] };
    });
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    chief = await c.createBot("Chief", { role: "Chief of Staff", soul: "Chief soul." });
    researcher = await c.createBot("Researcher", { role: "Researcher", description: "Finds sources and facts." });
    writer = await c.createBot("Writer", { role: "Writer", description: "Writes posts." });
    reviewer = await c.createBot("Reviewer", { role: "Reviewer", description: "Reviews work." });
    await c.request("PATCH", `/api/bots/${chief.id}`, { isChief: true });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("creates a validated task graph from a goal", async () => {
    // Fill assignee IDs after bots exist.
    const create = await c.request("POST", "/api/tasks", { title: "Launch plan", objective: "Plan the launch", status: "pending" });
    expect(create.status).toBe(201);
    root = create.data.task;
    expect(root.status).toBe("pending");
    const planned = await c.request("POST", `/api/tasks/${root.id}/plan`, {});
    expect(planned.status).toBe(200);
    expect(planned.data.chief.id).toBe(chief.id);
    tasks = planned.data.tasks;
    expect(tasks).toHaveLength(4);
    const updatedRoot = tasks.find((t: any) => t.id === root.id);
    expect(updatedRoot.assigneeBotId).toBe(chief.id);
    expect(updatedRoot.status).toBe("pending");
    expect(updatedRoot.dependsOn).toHaveLength(3);
    const research = tasks.find((t: any) => t.title === "Research facts");
    const outline = tasks.find((t: any) => t.title === "Draft outline");
    const combine = tasks.find((t: any) => t.title === "Combine findings");
    expect(research.status).toBe("ready");
    expect(outline.status).toBe("ready");
    expect(combine.status).toBe("pending");
    expect(combine.dependsOn.sort()).toEqual([research.id, outline.id].sort());
    const again = await c.request("POST", `/api/tasks/${root.id}/plan`, {});
    expect(again.status).toBe(409);
  });

  it("assigns plan tasks to suitable bots with recorded reasons", async () => {
    const combine = tasks.find((t: any) => t.title === "Combine findings");
    expect(combine.assigneeBotId).toBeTruthy();
    expect(combine.assigneeBotId).not.toBe(chief.id);
    const detail = await c.request("GET", `/api/tasks/${combine.id}`);
    const chosen = detail.data.assignments.find((a: any) => a.chosen);
    expect(chosen).toBeTruthy();
    expect(chosen.botId).toBe(combine.assigneeBotId);
    expect(chosen.reasons.length).toBeGreaterThan(0);
    expect(detail.data.candidates[0].reasons.length).toBeGreaterThan(0);
  });

  it("runs ready tasks in parallel and respects dependencies", async () => {
    const run = await c.request("POST", `/api/tasks/${root.id}/run`, {});
    expect(run.status).toBe(200);
    const combine = tasks.find((t: any) => t.title === "Combine findings");
    await waitFor(() => ctx.app.tasks.getTask(combine.id).status === "done", 15000, "combine done");
    await waitFor(() => ctx.app.tasks.getTask(root.id).status === "done", 15000, "root summary done");
    const researchStart = taskStarts.find((t) => t.text.includes("Research facts"));
    const outlineStart = taskStarts.find((t) => t.text.includes("Draft outline"));
    const combineStart = taskStarts.find((t) => t.text.includes("Combine findings") && !t.text.includes("Delegated work results"));
    expect(researchStart && outlineStart && combineStart).toBeTruthy();
    expect(Math.abs(researchStart!.at - outlineStart!.at)).toBeLessThan(100);
    expect(combineStart!.at - researchStart!.at).toBeGreaterThanOrEqual(180);
    expect(combineStart!.at - outlineStart!.at).toBeGreaterThanOrEqual(180);
    const rootTask = ctx.app.tasks.getTask(root.id);
    expect(rootTask.result).toContain("Final summary");
    expect(rootTask.completedAt).toBeTruthy();
    const all = ctx.app.tasks.listTasks({ rootId: root.id });
    expect(all.every((t) => t.status === "done")).toBe(true);
    const rootPrompt = provider.requests.find(
      (r) => (r.messages[r.messages.length - 1]?.content ?? "").includes("Delegated work results"),
    );
    expect(rootPrompt).toBeTruthy();
    expect(rootPrompt.messages[rootPrompt.messages.length - 1].content).toContain("Facts result");
  });

  it("supports manual override and records selection reasons", async () => {
    const manual = await c.request("POST", "/api/tasks", { title: "Manual task", objective: "Small job", status: "pending" });
    const assigned = await c.request("POST", `/api/tasks/${manual.data.task.id}/assign`, { botId: reviewer.id });
    expect(assigned.status).toBe(200);
    expect(assigned.data.task.assigneeBotId).toBe(reviewer.id);
    const detail = await c.request("GET", `/api/tasks/${manual.data.task.id}`);
    expect(detail.data.assignments[0].reasons).toContain("Manual override");
    const activity = await c.request("GET", `/api/activity?taskId=${manual.data.task.id}&type=task.assigned`);
    expect(activity.data.items.some((a: any) => a.summary.includes("Manual override"))).toBe(true);
  });

  it("returns a filterable, paginated activity timeline", async () => {
    const research = tasks.find((t: any) => t.title === "Research facts");
    const all = await c.request("GET", "/api/activity?limit=200");
    expect(all.status).toBe(200);
    expect(all.data.total).toBeGreaterThan(5);
    const types = new Set(all.data.items.map((a: any) => a.type));
    for (const type of ["task.created", "task.assigned", "task.planned", "task.started", "task.completed", "review.completed"]) {
      expect(types.has(type)).toBe(true);
    }
    const forTask = await c.request("GET", `/api/activity?taskId=${research.id}`);
    expect(forTask.data.items.every((a: any) => a.taskId === research.id)).toBe(true);
    expect(forTask.data.items.some((a: any) => a.type === "task.completed")).toBe(true);
    const filtered = await c.request("GET", "/api/activity?type=task.completed");
    expect(filtered.data.items.every((a: any) => a.type === "task.completed")).toBe(true);
    const byActor = await c.request("GET", `/api/activity?actorBotId=${researcher.id}`);
    expect(byActor.data.items.every((a: any) => a.actorBotId === researcher.id)).toBe(true);
    const page = await c.request("GET", "/api/activity?limit=2");
    expect(page.data.items).toHaveLength(2);
    expect(page.data.total).toBeGreaterThan(2);
  });
});

describe("review, rework limits and invalid reviewer output", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let author: any;
  let reviewer: any;
  let reviewQueue: string[] = [];
  let reviewRequests: { system: string; user: string }[] = [];
  let taskRuns: string[] = [];

  const pass = () => JSON.stringify({ verdict: "pass", rubric: { correctness: 5, completeness: 5, acceptanceCriteria: 5, safety: 5, citations: 4 }, comments: "Looks good." });
  const rework = (comments: string) => JSON.stringify({ verdict: "rework", rubric: { correctness: 3, completeness: 3, acceptanceCriteria: 3, safety: 5, citations: 2 }, comments });

  beforeAll(async () => {
    provider = await startMockProvider((body) => {
      const { system, lastUser, last } = info(body);
      if (system.includes("strict peer reviewer")) {
        reviewRequests.push({ system, user: lastUser });
        const next = reviewQueue.length ? reviewQueue.shift()! : pass();
        return { deltas: [next] };
      }
      if (lastUser.includes("You are working on a task")) {
        taskRuns.push(lastUser);
        return { deltas: ["Draft result."] };
      }
      void last;
      return { deltas: ["Okay."] };
    });
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    author = await c.createBot("Author", { role: "Writer", soul: "Author hidden soul marker." });
    reviewer = await c.createBot("Reviewer", { role: "Reviewer", soul: "Reviewer soul." });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("requests rework with feedback, reruns, then passes with reviewer separation", async () => {
    reviewQueue = [rework("Add citations and fix the intro."), pass()];
    taskRuns = [];
    reviewRequests = [];
    const created = await c.request("POST", "/api/tasks", {
      title: "Write post",
      objective: "Write the post",
      acceptanceCriteria: "Clear post",
      assigneeBotId: author.id,
      reviewerBotId: reviewer.id,
      status: "ready",
    });
    expect(created.status).toBe(201);
    const id = created.data.task.id;
    const run = await c.request("POST", `/api/tasks/${id}/run`, {});
    expect(run.status).toBe(200);
    await waitFor(() => ["done", "failed"].includes(ctx.app.tasks.getTask(id).status), 12000, "task reviewed");
    const task = ctx.app.tasks.getTask(id);
    expect(task.status).toBe("done");
    expect(task.reworkCount).toBe(1);
    expect(task.result).toContain("Draft result.");
    expect(taskRuns).toHaveLength(2);
    expect(taskRuns[1]).toContain("Reviewer feedback from the last attempt");
    expect(taskRuns[1]).toContain("Add citations and fix the intro.");
    const reviews = ctx.app.tasks.listReviews(id);
    expect(reviews).toHaveLength(2);
    expect(reviews[0].verdict).toBe("pass");
    expect(reviews[1].verdict).toBe("rework");
    expect(reviews[1].comments).toContain("Add citations");
    expect(reviewRequests).toHaveLength(2);
    expect(reviewRequests[0].system).toContain("strict peer reviewer");
    expect(reviewRequests[0].system).not.toContain("Author hidden soul marker");
    expect(reviewRequests[0].user).toContain("Write post");
    expect(reviewRequests[0].user).toContain("Clear post");
    const detail = await c.request("GET", `/api/tasks/${id}`);
    const steps = detail.data.checkpoints.map((p: any) => p.step);
    expect(steps).toEqual(expect.arrayContaining(["run.started", "run.completed", "review.started", "review.rework", "task.completed"]));
    // Owner rework keeps the same review rules and limit.
    const manual = await c.request("POST", `/api/tasks/${id}/reviews`, { verdict: "rework", comments: "Owner wants a shorter version." });
    expect(manual.status).toBe(200);
    reviewQueue = [pass()];
    await waitFor(() => ctx.app.tasks.getTask(id).status === "done" && ctx.app.tasks.getTask(id).reworkCount === 2, 12000, "manual rework done");
    expect(taskRuns[2]).toContain("Owner wants a shorter version.");
  });

  it("enforces the rework limit", async () => {
    reviewQueue = [rework("Still wrong."), rework("Still wrong again."), rework("Never enough.")];
    taskRuns = [];
    const created = await c.request("POST", "/api/tasks", {
      title: "Rework loop",
      objective: "Try hard",
      assigneeBotId: author.id,
      reviewerBotId: reviewer.id,
      reworkLimit: 1,
      status: "ready",
    });
    const id = created.data.task.id;
    await c.request("POST", `/api/tasks/${id}/run`, {});
    await waitFor(() => ["done", "failed"].includes(ctx.app.tasks.getTask(id).status), 12000, "limit failed");
    const task = ctx.app.tasks.getTask(id);
    expect(task.status).toBe("failed");
    expect(task.error).toContain("Rework limit reached");
    expect(task.reworkCount).toBe(1);
    expect(taskRuns).toHaveLength(2);
    expect(ctx.app.tasks.listReviews(id)).toHaveLength(2);
    reviewQueue = [];
  });

  it("repairs invalid review JSON once and fails clearly when it stays invalid", async () => {
    reviewQueue = ["not json at all", pass()];
    reviewRequests = [];
    const okTask = await c.request("POST", "/api/tasks", {
      title: "Repair review",
      objective: "Work",
      assigneeBotId: author.id,
      reviewerBotId: reviewer.id,
      status: "ready",
    });
    const okId = okTask.data.task.id;
    await c.request("POST", `/api/tasks/${okId}/run`, {});
    await waitFor(() => ["done", "failed"].includes(ctx.app.tasks.getTask(okId).status), 12000, "repaired review");
    expect(ctx.app.tasks.getTask(okId).status).toBe("done");
    expect(reviewRequests).toHaveLength(2);
    expect(reviewRequests[1].user).toContain("not valid");

    reviewQueue = ["nope one", "nope two"];
    reviewRequests = [];
    const badTask = await c.request("POST", "/api/tasks", {
      title: "Bad review",
      objective: "Work",
      assigneeBotId: author.id,
      reviewerBotId: reviewer.id,
      status: "ready",
    });
    const badId = badTask.data.task.id;
    await c.request("POST", `/api/tasks/${badId}/run`, {});
    await waitFor(() => ["done", "failed"].includes(ctx.app.tasks.getTask(badId).status), 12000, "bad review");
    const bad = ctx.app.tasks.getTask(badId);
    expect(bad.status).toBe("failed");
    expect(bad.error).toContain("did not return valid JSON");
    expect(reviewRequests).toHaveLength(2);
    reviewQueue = [];
  });

  it("rejects self-review", async () => {
    const created = await c.request("POST", "/api/tasks", {
      title: "Self review check",
      objective: "Work",
      assigneeBotId: author.id,
      status: "pending",
    });
    const id = created.data.task.id;
    const thread = await c.request("POST", `/api/bots/${author.id}/threads`, { title: "ctx" });
    expect(() =>
      ctx.app.orchestrator.runTool({ botId: author.id, threadId: thread.data.thread.id }, "request_review", { taskId: id, reviewerBotId: author.id }),
    ).toThrow(/different bot/i);
  });
});

describe("delegation, handoffs and permissions", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let delegator: any;
  let helper: any;
  let receiver: any;
  let chatThread: any;

  beforeAll(async () => {
    provider = await startMockProvider((body) => {
      const { system, last, lastUser } = info(body);
      if (system.includes("strict peer reviewer")) {
        return { deltas: [JSON.stringify({ verdict: "pass", rubric: { correctness: 5, completeness: 5, acceptanceCriteria: 5, safety: 5, citations: 4 }, comments: "Fine." })] };
      }
      if (last.role === "tool") {
        return { deltas: ["I delegated the work."] };
      }
      if (lastUser.includes("You are working on a task")) {
        if (lastUser.includes("Research topic")) return { deltas: ["Helper findings"] };
        return { deltas: ["Task result."] };
      }
      if (lastUser.includes("Please delegate")) {
        return {
          toolCalls: [
            {
              id: "call_delegate",
              name: "delegate_task",
              arguments: JSON.stringify({ title: "Research topic", objective: "Find facts about the topic", assigneeBotId: helper.id }),
            },
          ],
        };
      }
      return { deltas: ["Okay."] };
    });
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    delegator = await c.createBot("Delegator", { role: "Coordinator" });
    helper = await c.createBot("Helper", { role: "Researcher" });
    receiver = await c.createBot("Receiver", { role: "Editor" });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("delegates through a tool call, runs the child thread and returns the result", async () => {
    chatThread = await c.createThread(delegator.id, "Delegation chat");
    const sent = await c.request("POST", `/api/threads/${chatThread.id}/messages`, { content: "Please delegate the research" });
    expect(sent.status).toBe(201);
    await waitFor(async () => {
      const list = await c.request("GET", `/api/handoffs?threadId=${chatThread.id}`);
      return list.data.handoffs.length === 1 && list.data.handoffs[0].status === "returned";
    }, 12000, "handoff returned");
    const list = await c.request("GET", `/api/handoffs?threadId=${chatThread.id}`);
    const handoff = list.data.handoffs[0];
    expect(handoff.mode).toBe("delegate");
    expect(handoff.fromBotId).toBe(delegator.id);
    expect(handoff.toBotId).toBe(helper.id);
    expect(handoff.result).toContain("Helper findings");
    const task = ctx.app.tasks.getTask(handoff.taskId);
    expect(task.status).toBe("done");
    expect(task.result).toContain("Helper findings");
    expect(task.threadId).toBeTruthy();
    expect(task.threadId).not.toBe(chatThread.id);
    expect(ctx.app.store.getThread(task.threadId!).botId).toBe(helper.id);
    const parent = await c.messages(chatThread.id);
    expect(parent.messages.some((m: any) => m.kind === "tool" && m.toolName === "delegate_task" && m.toolState === "done")).toBe(true);
    expect(parent.messages.some((m: any) => m.role === "assistant" && m.content.includes("I delegated"))).toBe(true);
    const activity = await c.request("GET", `/api/activity?taskId=${task.id}&limit=100`);
    const types = new Set(activity.data.items.map((a: any) => a.type));
    for (const type of ["task.created", "task.delegated", "task.started", "review.completed", "task.completed"]) {
      expect(types.has(type)).toBe(true);
    }
    const allActivity = await c.request("GET", "/api/activity?type=tool.completed&limit=100");
    expect(allActivity.data.items.some((a: any) => a.data?.name === "delegate_task" && a.threadId === chatThread.id)).toBe(true);
  });

  it("offers handoffs that can be declined or accepted with reassignment", async () => {
    const createdTask = ctx.app.tasks.createTask({
      title: "Data cleanup",
      objective: "Clean the data",
      assigneeBotId: helper.id,
      authorBotId: delegator.id,
      status: "pending",
    });
    const taskId = createdTask.id;
    const offered = ctx.app.orchestrator.runTool({ botId: delegator.id, threadId: chatThread.id }, "handoff_task", {
      taskId,
      toBotName: "Receiver",
      note: "Please take this.",
    });
    const offeredData = JSON.parse(offered.output);
    expect(offeredData.status).toBe("offered");
    const declined = await c.request("POST", `/api/handoffs/${offeredData.handoffId}/decline`, {});
    expect(declined.status).toBe(200);
    expect(declined.data.handoff.status).toBe("declined");
    expect(ctx.app.tasks.getTask(taskId).assigneeBotId).toBe(helper.id);

    const offered2 = ctx.app.orchestrator.runTool({ botId: delegator.id, threadId: chatThread.id }, "handoff_task", {
      taskId,
      toBotName: "Receiver",
    });
    const offered2Data = JSON.parse(offered2.output);
    const accepted = await c.request("POST", `/api/handoffs/${offered2Data.handoffId}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(accepted.data.handoff.status).toBe("accepted");
    expect(accepted.data.task.assigneeBotId).toBe(receiver.id);
    await waitFor(async () => {
      const t = ctx.app.tasks.getTask(taskId);
      return t.status === "done" || t.status === "failed";
    }, 12000, "handoff task finished");
    const again = await c.request("POST", `/api/handoffs/${offered2Data.handoffId}/accept`, {});
    expect(again.status).toBe(409);
  });

  it("stops agents from completing or reviewing work they do not own", async () => {
    const other = ctx.app.tasks.createTask({
      title: "Not yours",
      objective: "Owned by Helper",
      assigneeBotId: helper.id,
      authorBotId: helper.id,
      status: "running",
    });
    expect(() =>
      ctx.app.orchestrator.runTool({ botId: delegator.id, threadId: chatThread.id }, "complete_task", { taskId: other.id, result: "hijack" }),
    ).toThrow(/assignee/i);
    expect(() =>
      ctx.app.orchestrator.runTool({ botId: delegator.id, threadId: chatThread.id }, "request_review", {
        taskId: other.id,
        reviewerBotId: helper.id,
      }),
    ).toThrow(/cannot/i);
  });
});

describe("stop during a run cancels dependents", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let slowBot: any;
  let fastBot: any;

  beforeAll(async () => {
    provider = await startMockProvider((body) => {
      const { system, lastUser } = info(body);
      if (system.includes("strict peer reviewer")) {
        return { deltas: [JSON.stringify({ verdict: "pass", comments: "ok" })] };
      }
      if (lastUser.includes("You are working on a task")) {
        if (lastUser.includes("Slow task")) {
          return { deltas: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o"], delayMs: 80 };
        }
        return { deltas: ["Fast result."] };
      }
      return { deltas: ["Fine."] };
    });
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    slowBot = await c.createBot("Slow", { role: "Worker" });
    fastBot = await c.createBot("Fast", { role: "Writer" });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("stops the turn, marks the task cancelled and cancels blocked dependents", async () => {
    const first = await c.request("POST", "/api/tasks", {
      title: "Slow task",
      objective: "Take a long time",
      assigneeBotId: slowBot.id,
      reviewerBotId: fastBot.id,
      status: "ready",
    });
    const firstId = first.data.task.id;
    const second = await c.request("POST", "/api/tasks", {
      title: "Dependent task",
      objective: "Wait for slow",
      assigneeBotId: fastBot.id,
      reviewerBotId: slowBot.id,
      dependsOn: [firstId],
    });
    expect(second.data.task.status).toBe("pending");
    const secondId = second.data.task.id;
    await c.request("POST", `/api/tasks/${firstId}/run`, {});
    await waitFor(() => ctx.app.tasks.getTask(firstId).status === "running", 5000, "task running");
    await sleep(120);
    const stopped = await c.request("POST", `/api/tasks/${firstId}/stop`, {});
    expect(stopped.status).toBe(200);
    expect(stopped.data.task.status).toBe("cancelled");
    expect(stopped.data.task.error).toContain("Stopped by user");
    const dep = ctx.app.tasks.getTask(secondId);
    expect(dep.status).toBe("cancelled");
    expect(dep.error).toContain("earlier task stopped");
    const requestsAfterStop = provider.requests.length;
    await sleep(250);
    expect(ctx.app.tasks.getTask(firstId).status).toBe("cancelled");
    expect(provider.requests.length).toBe(requestsAfterStop);
    expect(ctx.app.tasks.listReviews(firstId)).toHaveLength(0);
    const blockedRun = await c.request("POST", `/api/tasks/${secondId}/run`, {});
    expect(blockedRun.status).toBe(409);
    expect(blockedRun.data.error.message).toContain("blocked");
  });
});

describe("recovery after restart", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let chief: any;
  let worker: any;
  let reviewer: any;
  let t1: any;
  let t2: any;
  let t3: any;
  let room: any;

  beforeAll(async () => {
    provider = await startMockProvider((body) => {
      const { system, lastUser } = info(body);
      if (system.includes("strict peer reviewer")) {
        return { deltas: [JSON.stringify({ verdict: "pass", comments: "ok" })] };
      }
      if (lastUser.includes("You are working on a task")) {
        return { deltas: ["Recovered result."] };
      }
      return { deltas: ["Room reply."] };
    });
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    chief = await c.createBot("Chief", { role: "Chief of Staff" });
    worker = await c.createBot("Worker", { role: "Worker" });
    reviewer = await c.createBot("Reviewer", { role: "Reviewer" });
    await c.request("PATCH", `/api/bots/${chief.id}`, { isChief: true });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("marks interrupted runs recovering, resumes safely and abandons on request", async () => {
    // Simulate the database state left behind by a crash.
    t1 = ctx.app.tasks.createTask({ title: "Interrupted run", objective: "Do work", assigneeBotId: worker.id, waiveReview: true, status: "ready" });
    ctx.app.tasks.updateTask(t1.id, { status: "running" });
    ctx.app.tasks.saveCheckpoint(t1.id, "run-before-crash", "run.started", { objective: "Do work", apiKey: "sk-should-not-be-saved" });
    t2 = ctx.app.tasks.createTask({ title: "Abandon me", objective: "Old work", assigneeBotId: worker.id, status: "ready" });
    ctx.app.tasks.updateTask(t2.id, { status: "running" });
    room = ctx.app.crew.createRoom({ name: "Persistent room", memberIds: [worker.id] });
    ctx.app.crew.addRoomMessage({ roomId: room.id, role: "user", senderName: "You", content: "Remember this." });
    ctx.app.orchestrator.updateBriefSettings({ enabled: true, time: "08:00", timezone: "UTC", chiefBotId: chief.id });
    ctx.app.scheduler.enqueue("morning_brief", "crash-test", Date.now() - 1000);
    const leased = ctx.app.scheduler.claimDue();
    expect(leased?.status).toBe("leased");
    expect(leased?.refId).toBe("crash-test");
    const dataDir = ctx.dataDir;
    await ctx.app.close();

    ctx = await startTestApp({ dataDir, modelProvider: provider });
    const c2 = new TestClient(ctx.url);
    await c2.login();
    c = c2;
    const recovered = await c.request("GET", `/api/tasks/${t1.id}`);
    expect(recovered.data.task.status).toBe("recovering");
    expect((await c.request("GET", `/api/tasks/${t2.id}`)).data.task.status).toBe("recovering");
    // The leased job became pending again.
    expect(ctx.app.scheduler.findPending("morning_brief", "crash-test")).toBeTruthy();
    // Checkpoints never store credentials.
    const cps = ctx.app.tasks.listCheckpoints(t1.id);
    expect(JSON.stringify(cps)).not.toContain("sk-should-not-be-saved");
    expect(cps[0].state).not.toHaveProperty("apiKey");
    // Room data survived the restart.
    const roomDetail = await c.request("GET", `/api/rooms/${room.id}`);
    expect(roomDetail.data.messages.some((m: any) => m.content === "Remember this.")).toBe(true);

    const resumed = await c.request("POST", `/api/tasks/${t1.id}/resume`, {});
    expect(resumed.status).toBe(200);
    expect(resumed.data).toMatchObject({ resumed: true, phase: "run" });
    await waitFor(() => ctx.app.tasks.getTask(t1.id).status === "done", 12000, "resumed task done");
    expect(ctx.app.tasks.getTask(t1.id).result).toContain("Recovered result.");
    expect(ctx.app.tasks.listCheckpoints(t1.id).some((cp: any) => cp.step === "task.resumed")).toBe(true);
    const duplicate = await c.request("POST", `/api/tasks/${t1.id}/resume`, {});
    expect(duplicate.status).toBe(409);

    const abandoned = await c.request("POST", `/api/tasks/${t2.id}/abandon`, {});
    expect(abandoned.status).toBe(200);
    expect(abandoned.data.task.status).toBe("cancelled");
    expect(abandoned.data.task.error).toContain("Abandoned");

    // A task with a non-read-only tool needs explicit confirmation to resume.
    const unsafeThread = ctx.app.store.createThread(worker.id, "Unsafe task thread");
    ctx.app.store.insertMessage({
      threadId: unsafeThread.id,
      parentId: null,
      role: "tool",
      kind: "tool",
      content: "",
      status: "complete",
      toolName: "shell_exec",
      toolState: "done",
    });
    t3 = ctx.app.tasks.createTask({ title: "Unsafe task", objective: "Run something", assigneeBotId: worker.id, waiveReview: true, status: "ready" });
    ctx.app.tasks.updateTask(t3.id, { status: "recovering", threadId: unsafeThread.id });
    const blocked = await c.request("POST", `/api/tasks/${t3.id}/resume`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.data.error.message).toContain("shell_exec");
    const confirmed = await c.request("POST", `/api/tasks/${t3.id}/resume`, { confirmUnsafe: true });
    expect(confirmed.status).toBe(200);
    await waitFor(() => ctx.app.tasks.getTask(t3.id).status === "done", 12000, "unsafe task resumed");
  });
});

describe("morning brief and durable schedule", () => {
  let provider: MockProvider;
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let c: TestClient;
  let chief: any;
  let worker: any;

  beforeAll(async () => {
    provider = await startMockProvider(() => ({ deltas: ["Reply."] }));
    ctx = await startTestApp({ modelProvider: provider });
    c = new TestClient(ctx.url);
    await c.setup();
    chief = await c.createBot("Chief", { role: "Chief of Staff" });
    worker = await c.createBot("Worker", { role: "Worker" });
    await c.request("PATCH", `/api/bots/${chief.id}`, { isChief: true });
  });
  afterAll(async () => {
    await ctx.cleanup();
    await provider.close();
  });

  it("rejects unauthenticated crew APIs", async () => {
    const anon = new TestClient(ctx.url);
    expect((await anon.request("GET", "/api/tasks")).status).toBe(401);
    expect((await anon.request("GET", "/api/activity")).status).toBe(401);
    expect((await anon.request("GET", "/api/briefs")).status).toBe(401);
  });

  it("configures the Chief brief, previews it and persists a run", async () => {
    const open = await c.request("POST", "/api/tasks", {
      title: "Open item",
      objective: "Still open",
      assigneeBotId: worker.id,
      status: "pending",
    });
    expect(open.status).toBe(201);
    const failed = await c.request("POST", "/api/tasks", { title: "Failed item", objective: "Broke", assigneeBotId: worker.id });
    ctx.app.tasks.updateTask(failed.data.task.id, { status: "failed", error: "The model provider timed out." });

    const before = Date.now();
    const saved = await c.request("PUT", "/api/briefs/settings", {
      enabled: true,
      time: "08:00",
      timezone: "UTC",
      chiefBotId: chief.id,
    });
    expect(saved.status).toBe(200);
    expect(saved.data.settings).toMatchObject({ enabled: true, time: "08:00", timezone: "UTC", chiefBotId: chief.id });
    expect(saved.data.nextRunAt).toBeGreaterThan(before - 1000);
    const settings = await c.request("GET", "/api/briefs/settings");
    expect(settings.data.nextRunAt).toBe(saved.data.nextRunAt);
    const invalidTime = await c.request("PUT", "/api/briefs/settings", { time: "25:99" });
    expect(invalidTime.status).toBe(400);
    const invalidTz = await c.request("PUT", "/api/briefs/settings", { timezone: "Mars/Olympus" });
    expect(invalidTz.status).toBe(400);

    const preview = await c.request("POST", "/api/briefs/preview", {});
    expect(preview.status).toBe(200);
    expect(preview.data.markdown).toContain("# Morning brief");
    expect(preview.data.markdown).toContain("Open item");
    expect(preview.data.markdown).toContain("Failed item");
    expect(preview.data.markdown).toContain("Prepared by Chief");
    expect(preview.data.markdown).toContain("Approvals waiting: 0");
    expect((await c.request("GET", "/api/briefs")).data.briefs).toHaveLength(0);

    const run = await c.request("POST", "/api/briefs/run", {});
    expect(run.status).toBe(201);
    expect(run.data.brief.content).toContain("Open item");
    expect(run.data.brief.threadId).toBeTruthy();
    const list = await c.request("GET", "/api/briefs");
    expect(list.data.briefs).toHaveLength(1);
    expect(list.data.briefs[0].chiefName).toBe("Chief");
    const threadMessages = await c.messages(run.data.brief.threadId);
    expect(threadMessages.messages[0].role).toBe("assistant");
    expect(threadMessages.messages[0].content).toContain("# Morning brief");
    const briefsActivity = await c.request("GET", "/api/activity?type=brief.created");
    expect(briefsActivity.data.items.length).toBeGreaterThan(0);
  });

  it("runs a due brief job through the scheduler and keeps the next run queued", async () => {
    const before = (await c.request("GET", "/api/briefs")).data.briefs.length;
    ctx.app.scheduler.enqueue("morning_brief", "test-due", Date.now() - 5);
    const ran = await ctx.app.scheduler.runDue();
    expect(ran).toBeGreaterThanOrEqual(1);
    const after = (await c.request("GET", "/api/briefs")).data.briefs;
    expect(after.length).toBe(before + 1);
    expect(ctx.app.scheduler.findPending("morning_brief", "daily")).toBeTruthy();
  });
});
