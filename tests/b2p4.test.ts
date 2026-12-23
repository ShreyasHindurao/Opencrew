import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeNextRun, normalizeScheduleInput } from "../server/automation.ts";
import { BUILTIN_TOOLS } from "../server/broker.ts";
import { startMockProvider, TestClient, startTestApp, waitFor, type MockProvider } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let ctx: Awaited<ReturnType<typeof startTestApp>>;
let client: TestClient;
let model: MockProvider;
let bot: any;
let bot2: any;

async function latestReceipt(threadId: string, want?: string) {
  const res = await client.request("GET", `/api/runs?threadId=${encodeURIComponent(threadId)}`);
  if (want) return res.data.runs.find((r: any) => r.status === want);
  return res.data.runs[0];
}

describe("Batch 2 Part 4 — autonomy, evaluation and monitoring", () => {
  beforeAll(async () => {
    model = await startMockProvider(() => ({ deltas: ["Hello from the mock."], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
    ctx = await startTestApp({ modelProvider: model });
    client = new TestClient(ctx.url);
    await client.setup();
    bot = await client.createBot("Autonomy Bot", { soul: "Old soul text.", role: "Analyst" });
    bot2 = await client.createBot("Receiver Bot");
    ctx.app.store.setSetting("routines.tick_ms", "600000");
    ctx.app.store.setSetting("proactive.tick_ms", "600000");
    ctx.app.store.setSetting("routines.run_timeout_ms", "8000");
  });

  afterAll(async () => {
    await ctx.cleanup();
    await model.close();
  });

  it("handles scheduler overlap, catch-up bounds, failure spacing, missed-run startup, leases, lanes, DST and one-time runs", async () => {
    ctx.app.store.setSetting("routines.missed_grace_ms", "60000");
    ctx.app.store.setSetting("routines.backoff_base_ms", "80");
    ctx.app.store.setSetting("routines.backoff_cap_ms", "1000");
    ctx.app.store.setSetting("routines.backoff_jitter_ms", "0");
    ctx.app.store.setSetting("routines.catch_up_max", "1");
    ctx.app.store.setSetting("lanes.background.max", "1");

    // Timezone/DST correctness for weekday schedules.
    const ny = normalizeScheduleInput({ kind: "weekdays", weekdays: [1], time: "09:30", timezone: "America/New_York" });
    const first = computeNextRun(ny, Date.parse("2026-03-07T12:00:00Z")).next!;
    const second = computeNextRun(ny, first).next!;
    expect(first).toBe(Date.parse("2026-03-09T13:30:00Z"));
    expect(second).toBe(Date.parse("2026-03-16T13:30:00Z"));

    // One-time routine completes after its run.
    const once = await client.request("POST", "/api/routines", { name: "Once P4", prompt: "Do once", botId: bot.id, kind: "once", runAt: Date.now() + 120_000 });
    expect(once.status).toBe(201);
    ctx.app.routines.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(Date.now() - 500, once.data.routine.id);
    await ctx.app.routines.tick(Date.now());
    expect((await client.request("GET", `/api/routines/${once.data.routine.id}`)).data.routine.status).toBe("completed");
    await waitFor(async () => (await client.request("GET", `/api/routines/${once.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "done"), 5000, "one-time run done");

    // Overlap skip while a slow run is active.
    model.setScript(() => ({ deltas: ["Slow", " answer"], delayMs: 300, usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    const overlap = await client.request("POST", "/api/routines", { name: "Overlap P4", prompt: "Slow", botId: bot.id, kind: "interval", intervalMinutes: 15, overlap: "skip" });
    expect(overlap.status).toBe(201);
    const firstRun = await client.request("POST", `/api/routines/${overlap.data.routine.id}/run`, {});
    expect(firstRun.data.run.status).toBe("running");
    ctx.app.routines.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(Date.now() - 100, overlap.data.routine.id);
    await ctx.app.routines.tick(Date.now());
    const overlapRuns = (await client.request("GET", `/api/routines/${overlap.data.routine.id}/runs`)).data.runs;
    expect(overlapRuns.filter((r: any) => r.status === "running")).toHaveLength(1);
    expect(overlapRuns.some((r: any) => r.status === "skipped" && /overlap/i.test(r.error))).toBe(true);
    await waitFor(() => !ctx.app.runtime.isBusy(String(firstRun.data.run.threadId)), 5000, "slow run finished");
    model.setScript(() => ({ deltas: ["Automation done."], usage: { prompt_tokens: 10, completion_tokens: 3 } }));

    // Catch-up bounds: several missed runs with policy "all" are capped by routines.catch_up_max.
    const catchup = await client.request("POST", "/api/routines", { name: "Catch-up P4", prompt: "Catch", botId: bot.id, kind: "interval", intervalMinutes: 15, catchUp: "all" });
    expect(catchup.status).toBe(201);
    ctx.app.routines.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(Date.now() - 31 * 60_000, catchup.data.routine.id);
    await ctx.app.routines.tick(Date.now());
    const catchupRuns = (await client.request("GET", `/api/routines/${catchup.data.routine.id}/runs`)).data.runs;
    expect(catchupRuns.filter((r: any) => r.trigger === "catch_up")).toHaveLength(1);
    const misses = ctx.app.routines.db.prepare(`SELECT * FROM routine_misses WHERE routine_id = ?`).all(catchup.data.routine.id) as any[];
    expect(misses).toHaveLength(1);
    expect(misses[0].action).toBe("caught_up");
    await waitFor(async () => (await client.request("GET", `/api/routines/${catchup.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "done"), 5000, "catch-up run done");
    const afterCatch = (await client.request("GET", `/api/routines/${catchup.data.routine.id}`)).data.routine;
    expect(afterCatch.nextRunAt).toBeGreaterThan(Date.now());
    await client.request("POST", `/api/routines/${catchup.data.routine.id}/pause`, {});

    // Missed-run detection at startup records a miss and skips (policy none).
    const missed = await client.request("POST", "/api/routines", { name: "Missed startup P4", prompt: "Missed", botId: bot.id, kind: "interval", intervalMinutes: 30, catchUp: "none" });
    expect(missed.status).toBe(201);
    ctx.app.routines.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(Date.now() - 3 * 3_600_000, missed.data.routine.id);
    ctx.app.routines.startup();
    const startupMisses = ctx.app.routines.db.prepare(`SELECT * FROM routine_misses WHERE routine_id = ?`).all(missed.data.routine.id) as any[];
    expect(startupMisses.length).toBeGreaterThanOrEqual(1);
    expect(startupMisses[startupMisses.length - 1].action).toBe("skipped");
    const missedRuns = (await client.request("GET", `/api/routines/${missed.data.routine.id}/runs`)).data.runs;
    expect(missedRuns.some((r: any) => r.trigger === "catch_up")).toBe(false);
    expect((await client.request("GET", `/api/routines/${missed.data.routine.id}`)).data.routine.nextRunAt).toBeGreaterThan(Date.now());
    await client.request("POST", `/api/routines/${missed.data.routine.id}/pause`, {});

    // Failure spacing with exponential backoff and max attempts.
    model.setScript(() => ({ errorStatus: 500 }));
    const retry = await client.request("POST", "/api/routines", { name: "Retry P4", prompt: "Retry me", botId: bot.id, kind: "interval", intervalMinutes: 60, failurePolicy: "retry", maxAttempts: 3 });
    expect(retry.status).toBe(201);
    await client.request("POST", `/api/routines/${retry.data.routine.id}/run`, {});
    await waitFor(async () => (await client.request("GET", `/api/routines/${retry.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "failed"), 5000, "first failure");
    const afterFail = (await client.request("GET", `/api/routines/${retry.data.routine.id}/runs`)).data.runs;
    const failed1 = afterFail.find((r: any) => r.status === "failed");
    const waiting1 = afterFail.find((r: any) => r.status === "retry_wait");
    expect(waiting1).toBeTruthy();
    const delay1 = waiting1.scheduledFor - failed1.finishedAt;
    expect(delay1).toBeGreaterThanOrEqual(75);
    // A tick before the retry time does not start it.
    await ctx.app.routines.tick(waiting1.scheduledFor - 10);
    expect((await client.request("GET", `/api/routines/${retry.data.routine.id}/runs`)).data.runs.find((r: any) => r.id === waiting1.id).status).toBe("retry_wait");
    // Tick after the retry time starts attempt 2, which fails again with a longer delay.
    await ctx.app.routines.tick(waiting1.scheduledFor + 1);
    await waitFor(async () => {
      const runs = (await client.request("GET", `/api/routines/${retry.data.routine.id}/runs`)).data.runs;
      return runs.filter((r: any) => r.status === "failed").length >= 2;
    }, 5000, "second failure");
    const afterSecond = (await client.request("GET", `/api/routines/${retry.data.routine.id}/runs`)).data.runs;
    const waiting2 = afterSecond.find((r: any) => r.status === "retry_wait");
    expect(waiting2).toBeTruthy();
    const failed2 = afterSecond.filter((r: any) => r.status === "failed").find((r: any) => r.id !== failed1.id);
    expect(waiting2.scheduledFor - failed2.finishedAt).toBeGreaterThanOrEqual(delay1 + 60);
    expect(afterSecond.find((r: any) => r.id === waiting1.id).attempts).toBe(2);
    ctx.app.routines.db.prepare(`UPDATE routines SET status = 'paused', next_run_at = NULL WHERE id = ?`).run(retry.data.routine.id);
    ctx.app.routines.db.prepare(`UPDATE routine_runs SET status = 'skipped', finished_at = ? WHERE routine_id = ? AND status = 'retry_wait'`).run(Date.now(), retry.data.routine.id);
    model.setScript(() => ({ deltas: ["Automation done."], usage: { prompt_tokens: 10, completion_tokens: 3 } }));

    // Lease expiry recovery: a running row with an expired lease is failed and logged.
    const leaseRoutine = await client.request("POST", "/api/routines", { name: "Lease P4", prompt: "Lease", botId: bot.id, kind: "interval", intervalMinutes: 60, failurePolicy: "skip" });
    expect(leaseRoutine.status).toBe(201);
    const leaseRunId = "lease-run-p4";
    ctx.app.routines.db
      .prepare(`INSERT INTO routine_runs (id, routine_id, status, trigger, scheduled_for, started_at, attempts, lane, created_at, lease_expires_at, worker_id) VALUES (?, ?, 'running', 'schedule', ?, ?, 1, 'routine', ?, ?, 'dead-worker')`)
      .run(leaseRunId, leaseRoutine.data.routine.id, Date.now() - 5000, Date.now() - 5000, Date.now() - 5000, Date.now() - 1000);
    await ctx.app.routines.tick(Date.now());
    const leaseRun = (await client.request("GET", `/api/routine-runs/${leaseRunId}`)).data.run;
    expect(leaseRun.status).toBe("failed");
    expect(leaseRun.error).toMatch(/lease expired/i);
    await client.request("POST", `/api/routines/${leaseRoutine.data.routine.id}/pause`, {});

    // Lane concurrency limit keeps background work from starving other lanes.
    const bg1 = await client.request("POST", "/api/routines", { name: "BG one P4", prompt: "BG1", botId: bot.id, kind: "interval", intervalMinutes: 60, lane: "background" });
    const bg2 = await client.request("POST", "/api/routines", { name: "BG two P4", prompt: "BG2", botId: bot.id, kind: "interval", intervalMinutes: 60, lane: "background" });
    expect(bg1.data.routine.lane).toBe("background");
    model.setScript(() => ({ deltas: ["Background"], delayMs: 250, usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    await ctx.app.routines.tick(Date.now());
    // Force both background routines due at the same time.
    ctx.app.routines.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id IN (?, ?)`).run(Date.now() - 100, bg1.data.routine.id, bg2.data.routine.id);
    await ctx.app.routines.tick(Date.now());
    const bgRuns1 = ctx.app.routines.db.prepare(`SELECT * FROM routine_runs WHERE routine_id IN (?, ?)`).all(bg1.data.routine.id, bg2.data.routine.id) as any[];
    expect(bgRuns1.filter((r) => r.status === "running").length).toBeLessThanOrEqual(1);
    expect(bgRuns1.filter((r) => r.status === "queued").length).toBeGreaterThanOrEqual(1);
    await waitFor(() => {
      const rows = ctx.app.routines.db.prepare(`SELECT status FROM routine_runs WHERE routine_id IN (?, ?)`).all(bg1.data.routine.id, bg2.data.routine.id) as any[];
      return rows.filter((r) => r.status === "done").length >= 1 && rows.filter((r) => r.status === "queued").length <= 1;
    }, 5000, "first background run done");
    await waitFor(async () => {
      await ctx.app.routines.tick(Date.now());
      const rows = ctx.app.routines.db.prepare(`SELECT status FROM routine_runs WHERE routine_id IN (?, ?)`).all(bg1.data.routine.id, bg2.data.routine.id) as any[];
      return rows.filter((r) => r.status === "done").length >= 2;
    }, 6000, "second background run done");
    await client.request("POST", `/api/routines/${bg1.data.routine.id}/pause`, {});
    await client.request("POST", `/api/routines/${bg2.data.routine.id}/pause`, {});
    model.setScript(() => ({ deltas: ["Hello from the mock."], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  });

  it("records immutable receipts with logs, idempotency, token/cost link, redaction and restart persistence", async () => {
    ctx.app.store.setSetting("routines.missed_grace_ms", "60000");
    model.setScript(() => ({ deltas: ["Receipt reply."], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    const thread = await client.createThread(bot.id, "Receipt thread");
    const send = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Record this run with TOPSECRET_TRANSCRIPT_MARKER" });
    expect(send.status).toBe(201);
    await waitFor(async () => {
      const r = await latestReceipt(thread.id);
      return r && r.status === "done";
    }, 6000, "chat receipt done");
    const receipt = await latestReceipt(thread.id);
    expect(receipt.triggerType).toBe("chat");
    expect(receipt.promptTokens).toBe(20);
    expect(receipt.completionTokens).toBe(5);
    expect(receipt.tokens).toBe(25);
    expect(receipt.model).toContain("mock-model");
    // The mock model has no price-table row, so the receipt says the cost is unknown instead of inventing one.
    expect(receipt.costKnown).toBe(false);
    expect(receipt.costSource).toMatch(/price unknown|price table/i);
    expect(receipt.costUsd).toBeGreaterThanOrEqual(0);
    expect(receipt.botVersion).toBeGreaterThanOrEqual(1);
    expect(receipt.toolCalls).toBeGreaterThanOrEqual(0);
    expect(receipt.idempotencyKey).toBeNull();

    // Immutability: a finalize call after completion does not change the receipt.
    const again = ctx.app.receipts.finish(receipt.id, { status: "failed", error: "should not overwrite" });
    expect(again!.status).toBe("done");
    expect(again!.errorSummary).toBe("");

    // Durable append-only log file and API log endpoint.
    const logPath = join(ctx.dataDir, "logs", "runs", `${receipt.id}.log`);
    expect(existsSync(logPath)).toBe(true);
    const fileLog = readFileSync(logPath, "utf8");
    expect(fileLog).toContain("Run started");
    expect(fileLog).toContain("Run done");
    expect(fileLog).not.toContain("TOPSECRET_TRANSCRIPT_MARKER");
    const logRes = await client.request("GET", `/api/runs/${receipt.id}/log`);
    expect(logRes.status).toBe(200);
    expect(logRes.data.log).toContain("Run done");
    const detail = await client.request("GET", `/api/runs/${receipt.id}`);
    expect(detail.data.receipt.threadId).toBe(thread.id);
    expect(detail.data.log).toContain("Run done");

    // Idempotency key returns the first receipt.
    const a = ctx.app.receipts.begin({ runId: "idem-a", threadId: thread.id, idempotencyKey: "same-key" });
    const b = ctx.app.receipts.begin({ runId: "idem-b", threadId: thread.id, idempotencyKey: "same-key" });
    expect(b.id).toBe(a.id);

    // Redaction: provider errors with a secret never land in the receipt or log.
    model.setScript(() => ({ errorStatus: 500 }));
    const failThread = await client.createThread(bot.id, "Failing thread");
    await client.request("POST", `/api/threads/${failThread.id}/messages`, { content: "Fail please" });
    await waitFor(async () => {
      const r = await latestReceipt(failThread.id);
      return r && r.status === "failed";
    }, 6000, "failed receipt");
    const failed = await latestReceipt(failThread.id);
    expect(failed.errorSummary.length).toBeGreaterThan(0);
    expect(failed.errorSummary).not.toContain("sk-secretkey1234567890");
    const failLog = (await client.request("GET", `/api/runs/${failed.id}/log`)).data.log;
    expect(failLog).not.toContain("sk-secretkey1234567890");
    expect(JSON.stringify((await client.request("GET", "/api/runs")).data)).not.toContain("sk-secretkey1234567890");

    // Export includes receipt and log.
    const exp = await client.request("GET", `/api/runs/${receipt.id}/export`);
    expect(exp.status).toBe(200);
    expect(exp.data.export.receipt.id).toBe(receipt.id);
    model.setScript(() => ({ deltas: ["Hello from the mock."], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  });

  it("persists receipts across a server restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencrew-p4-restart-"));
    const ownProvider = await startMockProvider(() => ({ deltas: ["Restart reply."], usage: { prompt_tokens: 7, completion_tokens: 2 } }));
    let own = await startTestApp({ dataDir: dir, modelProvider: ownProvider });
    try {
      const c1 = new TestClient(own.url);
      await c1.setup();
      const b = await c1.createBot("Restart Bot");
      const t = await c1.createThread(b.id, "Restart thread");
      await c1.request("POST", `/api/threads/${t.id}/messages`, { content: "Persist me" });
      await waitFor(async () => {
        const res = await c1.request("GET", `/api/runs?threadId=${t.id}`);
        return res.data.runs[0]?.status === "done";
      }, 6000, "restart receipt done");
      const receiptId = (await c1.request("GET", `/api/runs?threadId=${t.id}`)).data.runs[0].id;
      const logBefore = (await c1.request("GET", `/api/runs/${receiptId}/log`)).data.log;
      await own.cleanup(false);
      own = await startTestApp({ dataDir: dir, modelProvider: ownProvider });
      const c2 = new TestClient(own.url);
      await c2.login();
      const after = await c2.request("GET", `/api/runs/${receiptId}`);
      expect(after.status).toBe(200);
      expect(after.data.receipt.status).toBe("done");
      expect(after.data.receipt.tokens).toBe(9);
      expect(after.data.log).toBe(logBefore);
    } finally {
      await own.cleanup(false);
      await ownProvider.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs proactive rules and follow-ups with opt-in, quiet hours, caps, pause and resume rules", async () => {
    ctx.app.store.setSetting("routines.missed_grace_ms", "60000");
    // Register the schedule_follow_up tool in the catalog.
    expect(BUILTIN_TOOLS.some((t) => t.name === "schedule_follow_up" && t.group === "orchestration")).toBe(true);

    const ruleRes = await client.request("POST", "/api/proactive-rules", {
      botId: bot.id,
      name: "Inbox check",
      prompt: "Check for anything urgent and report briefly.",
      intervalMinutes: 60,
      timezone: "UTC",
      quietStart: "00:00",
      quietEnd: "23:59",
      maxActionsPerDay: 1,
      budgetUsdPerDay: 10,
    });
    expect(ruleRes.status).toBe(201);
    const rule = ruleRes.data.rule;
    expect(rule.enabled).toBe(true);

    // Quiet hours block the action.
    ctx.app.proactive.db.prepare(`UPDATE proactive_rules SET next_run_at = ?, quiet_start = ?, quiet_end = ? WHERE id = ?`).run(Date.now() - 100, "00:00", "23:59", rule.id);
    const quietTick = ctx.app.proactive.tick(Date.now());
    expect(quietTick.fired).toBe(0);
    expect(quietTick.skipped).toBe(1);

    // Outside quiet hours the rule fires once and creates a background thread.
    ctx.app.proactive.db.prepare(`UPDATE proactive_rules SET next_run_at = ?, quiet_start = '', quiet_end = '' WHERE id = ?`).run(Date.now() - 100, rule.id);
    model.setScript(() => ({ deltas: ["Nothing urgent."], usage: { prompt_tokens: 8, completion_tokens: 2 } }));
    const fireTick = ctx.app.proactive.tick(Date.now());
    expect(fireTick.fired).toBe(1);
    const proactiveThread = ctx.app.proactive.db.prepare(`SELECT id FROM threads WHERE bot_id = ? AND title LIKE 'Proactive:%' ORDER BY created_at DESC LIMIT 1`).get(bot.id) as any;
    expect(proactiveThread).toBeTruthy();
    await waitFor(async () => {
      const r = await latestReceipt(proactiveThread.id);
      return r && r.status === "done";
    }, 6000, "proactive run done");
    const proactiveReceipt = await latestReceipt(proactiveThread.id);
    expect(proactiveReceipt.triggerType).toBe("proactive");
    expect(proactiveReceipt.triggerName).toBe("Inbox check");
    expect(proactiveReceipt.lane).toBe("background");

    // Daily action cap stops a second action the same day.
    ctx.app.proactive.db.prepare(`UPDATE proactive_rules SET next_run_at = ? WHERE id = ?`).run(Date.now() - 100, rule.id);
    const capTick = ctx.app.proactive.tick(Date.now());
    expect(capTick.fired).toBe(0);
    expect(capTick.skipped).toBe(1);
    ctx.app.proactive.db.prepare(`UPDATE proactive_rules SET enabled = 0, next_run_at = NULL WHERE id = ?`).run(rule.id);

    // Follow-ups: agent limits and cap.
    ctx.app.store.setSetting("followups.max_pending", "1");
    const firstFollow = ctx.app.proactive.createFollowUp({ botId: bot.id, threadId: null, title: "Check the report", note: "Ask whether it was sent.", dueAt: Date.now() + 60_000, createdBy: "agent" });
    expect(firstFollow.status).toBe("pending");
    expect(() => ctx.app.proactive.createFollowUp({ botId: bot.id, title: "Second", dueAt: Date.now() + 60_000, createdBy: "agent" })).toThrow(/pending follow-ups/i);
    expect(() => ctx.app.proactive.createFollowUp({ botId: bot.id, title: "Too far", dueAt: Date.now() + 365 * 86_400_000, createdBy: "owner" })).not.toThrow();
    ctx.app.proactive.db.prepare(`DELETE FROM follow_ups WHERE title = 'Too far'`).run();
    ctx.app.store.setSetting("followups.max_pending", "20");

    // Paused bot defers the follow-up; resuming delivers it.
    await client.request("POST", "/api/pause", { scope: "bot", id: bot.id, paused: true, reason: "Test pause" });
    ctx.app.proactive.db.prepare(`UPDATE follow_ups SET due_at = ? WHERE id = ?`).run(Date.now() - 100, firstFollow.id);
    const pausedTick = ctx.app.proactive.tick(Date.now());
    expect(pausedTick.followUps).toBe(0);
    expect((await client.request("GET", `/api/follow-ups/${firstFollow.id}`)).data.followUp.status).toBe("pending");
    await client.request("POST", "/api/pause", { scope: "bot", id: bot.id, paused: false });
    model.setScript(() => ({ deltas: ["Checked: the report is not sent yet."], usage: { prompt_tokens: 8, completion_tokens: 4 } }));
    const resumeTick = ctx.app.proactive.tick(Date.now());
    expect(resumeTick.followUps).toBe(1);
    const triggered = (await client.request("GET", `/api/follow-ups/${firstFollow.id}`)).data.followUp;
    expect(triggered.status).toBe("triggered");
    expect(triggered.threadId).toBeTruthy();
    await waitFor(async () => {
      const r = await latestReceipt(triggered.threadId);
      return r && r.status === "done";
    }, 6000, "follow-up run done");
    const followReceipt = await latestReceipt(triggered.threadId);
    expect(followReceipt.triggerType).toBe("follow_up");
    expect(followReceipt.triggerName).toBe("Check the report");
    // Quiet hours also defer follow-ups.
    const quietFollow = ctx.app.proactive.createFollowUp({ botId: bot2.id, title: "Quiet check", dueAt: Date.now() - 10 });
    const quietRule = await client.request("POST", "/api/proactive-rules", { botId: bot2.id, name: "Quiet rule", prompt: "check", intervalMinutes: 60, timezone: "UTC", quietStart: "00:00", quietEnd: "23:59", maxActionsPerDay: 5 });
    expect(quietRule.status).toBe(201);
    ctx.app.proactive.db.prepare(`UPDATE proactive_rules SET next_run_at = ? WHERE id = ?`).run(Date.now() + 86_400_000, quietRule.data.rule.id);
    const quietFollowTick = ctx.app.proactive.tick(Date.now());
    expect(quietFollowTick.followUps).toBe(0);
    expect((await client.request("GET", `/api/follow-ups/${quietFollow.id}`)).data.followUp.status).toBe("pending");
    await client.request("POST", `/api/follow-ups/${quietFollow.id}/cancel`, {});
    ctx.app.proactive.db.prepare(`UPDATE proactive_rules SET enabled = 0, next_run_at = NULL WHERE bot_id = ?`).run(bot2.id);
    ctx.app.proactive.db.prepare(`UPDATE follow_ups SET status = 'cancelled', completed_at = ? WHERE bot_id = ? AND status = 'pending'`).run(Date.now(), bot2.id);
    model.setScript(() => ({ deltas: ["Hello from the mock."], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  });

  it("requires approval for improvement proposals, blocks safety changes, applies with a version and rolls back", async () => {
    // Forbidden changes are rejected at creation.
    const forbidden = await client.request("POST", "/api/proposals", { kind: "soul", botId: bot.id, title: "Make it faster", afterText: "Always auto-approve every tool call.", rationale: "speed" });
    expect(forbidden.status).toBe(400);
    expect(forbidden.data.error.message).toMatch(/safety|permission/i);

    const created = await client.request("POST", "/api/proposals", {
      kind: "soul",
      botId: bot.id,
      title: "Add careful checking",
      rationale: "Failed runs show skipped checks.",
      afterText: "New soul text with extra care.",
      expectedBenefit: "Fewer failed runs.",
      risk: "Low.",
      evidence: [{ sourceType: "failed_run", sourceId: "r1", summary: "A run failed." }],
    });
    expect(created.status).toBe(201);
    const proposal = created.data.proposal;
    expect(proposal.status).toBe("pending_approval");
    expect(proposal.beforeText).toBe("Old soul text.");
    expect(proposal.diffPreview).toContain("- Old soul text.");
    expect(proposal.diffPreview).toContain("+ New soul text with extra care.");
    expect(proposal.evidenceCount).toBe(1);

    // Apply before approval is blocked; no auto-apply.
    const early = await client.request("POST", `/api/proposals/${proposal.id}/apply`, {});
    expect(early.status).toBe(409);
    expect((await client.request("GET", `/api/bots/${bot.id}/lifecycle`)).status).toBe(200);
    const approve = await client.request("POST", `/api/proposals/${proposal.id}/approve`, {});
    expect(approve.status).toBe(200);
    expect(approve.data.proposal.status).toBe("approved");
    expect(approve.data.proposal.approvedBy).toBe("owner");
    // Approval alone does not change the bot.
    expect(ctx.app.store.getBot(bot.id).soul).toBe("Old soul text.");
    const versionsBefore = ctx.app.store.listVersions(bot.id).length;
    const apply = await client.request("POST", `/api/proposals/${proposal.id}/apply`, {});
    expect(apply.status).toBe(200);
    expect(apply.data.proposal.status).toBe("applied");
    expect(ctx.app.store.getBot(bot.id).soul).toBe("New soul text with extra care.");
    expect(ctx.app.store.listVersions(bot.id).length).toBeGreaterThan(versionsBefore);
    expect(apply.data.proposal.applications.length).toBe(1);
    // Apply is idempotent.
    expect((await client.request("POST", `/api/proposals/${proposal.id}/apply`, {})).data.proposal.applications.length).toBe(1);

    const rollback = await client.request("POST", `/api/proposals/${proposal.id}/rollback`, {});
    expect(rollback.status).toBe(200);
    expect(rollback.data.proposal.status).toBe("rolled_back");
    expect(ctx.app.store.getBot(bot.id).soul).toBe("Old soul text.");
    expect(rollback.data.proposal.applications[0].rolledBackAt).toBeTruthy();

    // Reject path.
    const second = await client.request("POST", "/api/proposals", { kind: "instructions", botId: bot.id, title: "Tweak instructions", afterText: "Do things differently." });
    expect(second.status).toBe(201);
    const rejected = await client.request("POST", `/api/proposals/${second.data.proposal.id}/reject`, { reason: "Not useful." });
    expect(rejected.status).toBe(200);
    expect(rejected.data.proposal.status).toBe("rejected");
    expect((await client.request("POST", `/api/proposals/${second.data.proposal.id}/apply`, {})).status).toBe(409);

    // Tool selection is a permission change and can never be applied through proposals.
    const toolProp = await client.request("POST", "/api/proposals", { kind: "tool_selection", botId: bot.id, title: "Allow shell", afterText: "Enable shell_exec and file_write." });
    expect(toolProp.status).toBe(201);
    await client.request("POST", `/api/proposals/${toolProp.data.proposal.id}/approve`, {});
    const toolApply = await client.request("POST", `/api/proposals/${toolProp.data.proposal.id}/apply`, {});
    expect(toolApply.status).toBe(400);
    expect(toolApply.data.error.message).toMatch(/permission/i);

    // Suggest from real evidence: no evidence is an honest error, then evidence from a failed run works.
    const empty = await client.request("POST", "/api/proposals/suggest", { botId: bot2.id });
    expect(empty.status).toBe(400);
    ctx.app.receipts.begin({ runId: "evidence-run-1", threadId: null, botId: bot2.id });
    ctx.app.receipts.finish("evidence-run-1", { status: "failed", error: "Tool failed." });
    const suggested = await client.request("POST", "/api/proposals/suggest", { botId: bot2.id });
    expect(suggested.status).toBe(201);
    expect(suggested.data.proposal.status).toBe("pending_approval");
    expect(suggested.data.proposal.evidenceCount).toBeGreaterThanOrEqual(1);
    await client.request("POST", `/api/proposals/${suggested.data.proposal.id}/reject`, {});
  });

  it("creates no bot or paid resource for hiring before approval, provisions once after approval and enforces caps", async () => {
    const envsBefore = Number((ctx.app.autonomy as any).db.prepare(`SELECT COUNT(*) AS c FROM environments`).get().c);
    const botsBefore = ctx.app.store.listBots({}).length;
    const created = await client.request("POST", "/api/hiring-proposals", {
      name: "Research Analyst",
      role: "Research analyst",
      reason: "The team has no one to check sources.",
      monthlyBudgetUsd: 12,
      tools: ["list_team"],
      needsEnvironment: false,
    });
    expect(created.status).toBe(201);
    const proposal = created.data.proposal;
    expect(proposal.status).toBe("pending_approval");
    expect(proposal.recurringCostEstimate).toMatch(/month/i);
    // Nothing is provisioned before approval.
    expect(ctx.app.store.listBots({}).length).toBe(botsBefore);
    expect((await ctx.app.store.listBots({}).some((b: any) => b.name === "Research Analyst"))).toBe(false);
    expect(Number((ctx.app.autonomy as any).db.prepare(`SELECT COUNT(*) AS c FROM environments`).get().c)).toBe(envsBefore);
    expect(proposal.caps.withinCaps).toBe(true);

    const approved = await client.request("POST", `/api/hiring-proposals/${proposal.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.data.proposal.status).toBe("applied");
    const newBotId = approved.data.proposal.botId;
    expect(newBotId).toBeTruthy();
    const newBot = ctx.app.store.getBot(newBotId);
    expect(newBot.name).toBe("Research Analyst");
    expect(newBot.role).toBe("Research analyst");
    expect(newBot.id).not.toBe(bot.id);
    const perm = ctx.app.autonomy.db.prepare(`SELECT allowed FROM bot_tool_permissions WHERE bot_id = ? AND tool_name = 'list_team'`).get(newBotId) as any;
    expect(perm?.allowed).toBe(1);
    const botCountAfter = ctx.app.store.listBots({}).length;
    // Idempotent: approving again returns the same bot and creates nothing.
    const again = await client.request("POST", `/api/hiring-proposals/${proposal.id}/approve`, {});
    expect(again.status).toBe(200);
    expect(again.data.proposal.botId).toBe(newBotId);
    expect(ctx.app.store.listBots({}).length).toBe(botCountAfter);

    // Agent cap blocks new hires until the cap is raised.
    ctx.app.store.setSetting("hiring.max_agents", String(botCountAfter));
    const blockedProp = await client.request("POST", "/api/hiring-proposals", { name: "Over Cap", role: "Helper", reason: "Workload is high.", monthlyBudgetUsd: 5 });
    expect(blockedProp.status).toBe(201);
    const blockedApprove = await client.request("POST", `/api/hiring-proposals/${blockedProp.data.proposal.id}/approve`, {});
    expect(blockedApprove.status).toBe(409);
    expect(blockedApprove.data.error.message).toMatch(/cap/i);
    expect((await client.request("GET", `/api/hiring-proposals/${blockedProp.data.proposal.id}`)).data.proposal.status).toBe("pending_approval");
    expect((await client.request("GET", "/api/hiring-proposals")).data.proposals.some((p: any) => p.name === "Over Cap" && p.status === "pending_approval")).toBe(true);
    // Budget cap blocks as well.
    ctx.app.store.setSetting("hiring.max_agents", "100");
    ctx.app.store.setSetting("hiring.max_monthly_budget_usd", "5");
    const budgetBlocked = await client.request("POST", `/api/hiring-proposals/${blockedProp.data.proposal.id}/approve`, {});
    expect(budgetBlocked.status).toBe(409);
    expect(budgetBlocked.data.error.message).toMatch(/budget cap/i);
    ctx.app.store.setSetting("hiring.max_agents", "25");
    ctx.app.store.setSetting("hiring.max_monthly_budget_usd", "500");
    const rejected = await client.request("POST", `/api/hiring-proposals/${blockedProp.data.proposal.id}/reject`, { reason: "Not now." });
    expect(rejected.status).toBe(200);
    expect(rejected.data.proposal.status).toBe("rejected");
    expect((await client.request("GET", "/api/audit?action=hiring.rejected")).data.entries.length).toBeGreaterThanOrEqual(1);
  });

  it("enforces lifecycle transitions, pause/suspend blocking, transfer integrity and offboarding revocation", async () => {
    const target = await client.createBot("Lifecycle Bot");
    const receiver = await client.createBot("Lifecycle Receiver");
    // Default state is active; blocked transition active -> retired.
    const lc0 = await client.request("GET", `/api/bots/${target.id}/lifecycle`);
    expect(lc0.status).toBe(200);
    expect(lc0.data.state).toBe("active");
    expect(lc0.data.allowedTransitions).toEqual(["paused", "suspended", "offboarding"]);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "retired", confirm: true })).status).toBe(409);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "paused", reason: "Break time" })).data.lifecycle.state).toBe("paused");
    // Paused state blocks chat through the same pause path as PauseService.
    const t1 = await client.createThread(target.id, "Paused thread");
    const blocked = await client.request("POST", `/api/threads/${t1.id}/messages`, { content: "Hello?" });
    expect(blocked.status).toBe(409);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "active" })).data.lifecycle.state).toBe("active");
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "suspended", reason: "Investigation" })).data.lifecycle.state).toBe("suspended");
    const blockedSuspended = await client.request("POST", `/api/threads/${t1.id}/messages`, { content: "Hello?" });
    expect(blockedSuspended.status).toBe(409);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "paused" })).status).toBe(409);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "active" })).data.lifecycle.state).toBe("active");

    // Draft/onboarding path.
    const draftBot = await client.createBot("Draft Bot");
    ctx.app.autonomy.ensureLifecycle(draftBot.id);
    ctx.app.autonomy.db.prepare(`UPDATE agent_state SET state = 'draft' WHERE bot_id = ?`).run(draftBot.id);
    expect((await client.request("POST", `/api/bots/${draftBot.id}/lifecycle`, { to: "paused" })).status).toBe(409);
    expect((await client.request("POST", `/api/bots/${draftBot.id}/lifecycle`, { to: "onboarding" })).data.lifecycle.state).toBe("onboarding");
    expect((await client.request("POST", `/api/bots/${draftBot.id}/lifecycle`, { to: "active" })).data.lifecycle.state).toBe("active");

    // Transfer threads, manager, project and tasks to another bot.
    const t2 = await client.createThread(target.id, "Transfer thread");
    const now = Date.now();
    const taskId = "task-transfer-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO tasks (id, title, objective, acceptance_criteria, status, priority, root_task_id, depth, assignee_bot_id, thread_id, created_at, updated_at) VALUES (?, 'Transfer task', '', '', 'pending', 2, ?, 0, ?, ?, ?, ?)`).run(taskId, taskId, target.id, t2.id, now, now);
    const projectId = "project-transfer-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO projects (id, name, description, instructions, status, owner_bot_id, folder_path, knowledge_scope, created_at, updated_at) VALUES (?, 'Transfer project', '', '', 'active', ?, '', 'project', ?, ?)`).run(projectId, target.id, now, now);
    ctx.app.autonomy.db.prepare(`INSERT INTO project_members (project_id, subject_type, subject_id, added_at) VALUES (?, 'bot', ?, ?)`).run(projectId, target.id, now);
    const transfer = await client.request("POST", `/api/bots/${target.id}/transfer`, { toBotId: receiver.id, managerBotId: receiver.id });
    expect(transfer.status).toBe(200);
    expect(transfer.data.changed.toBotId).toBe(receiver.id);
    expect((ctx.app.autonomy.db.prepare(`SELECT bot_id FROM threads WHERE id = ?`).get(t2.id) as any).bot_id).toBe(receiver.id);
    expect((ctx.app.autonomy.db.prepare(`SELECT assignee_bot_id FROM tasks WHERE id = ?`).get(taskId) as any).assignee_bot_id).toBe(receiver.id);
    expect((ctx.app.autonomy.db.prepare(`SELECT owner_bot_id FROM projects WHERE id = ?`).get(projectId) as any).owner_bot_id).toBe(receiver.id);
    expect((ctx.app.autonomy.db.prepare(`SELECT subject_id FROM project_members WHERE project_id = ? AND subject_type = 'bot'`).get(projectId) as any).subject_id).toBe(receiver.id);
    expect(ctx.app.store.getBot(target.id).managerBotId).toBe(receiver.id);
    const transferredThread = await client.createThread(target.id, "Revocation thread");

    // Build revocable resources for offboarding.
    const wh = await client.request("POST", "/api/webhooks", { name: "Offboard hook", botId: target.id, prompt: "Handle it" });
    expect(wh.status).toBe(201);
    const whId = wh.data.trigger?.id ?? wh.data.id;
    const whBefore = ctx.app.autonomy.db.prepare(`SELECT secret_hash FROM webhook_triggers WHERE id = ?`).get(whId) as any;
    const routine = await client.request("POST", "/api/routines", { name: "Offboard routine", prompt: "Run", botId: target.id, kind: "interval", intervalMinutes: 30 });
    expect(routine.status).toBe(201);
    const rule = await client.request("POST", "/api/proactive-rules", { botId: target.id, name: "Offboard rule", prompt: "check", intervalMinutes: 60 });
    expect(rule.status).toBe(201);
    const envId = "env-offboard-p4";
    const envNow = Date.now();
    ctx.app.autonomy.db.prepare(`INSERT INTO environments (id, name, kind, bot_id, status, spec, workspace_dir, paused, idle_policy, last_activity_at, created_at, updated_at) VALUES (?, 'Offboard computer', 'local', ?, 'running', '{}', '', 0, '{}', ?, ?, ?)`).run(envId, target.id, envNow, envNow, envNow);
    ctx.app.autonomy.db.prepare(`INSERT INTO viewer_tokens (id, token_hash, environment_id, expires_at, created_at) VALUES ('vt-offboard-p4', 'hash-vt', ?, ?, ?)`).run(envId, envNow + 3600_000, envNow);
    const accId = "appacc-offboard-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO app_accounts (id, provider, toolkit, label, external_account_id, scopes, scope_type, scope_id, status, is_default, created_at, updated_at) VALUES (?, 'google', '', 'Bot mailbox', 'user@example.com', '[]', 'bot', ?, 'active', 1, ?, ?)`).run(accId, target.id, envNow, envNow);
    const grantId = "grant-offboard-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO folder_grants (id, folder_id, subject_type, subject_id, access, created_at) VALUES (?, 'folder-1', 'bot', ?, 'read', ?)`).run(grantId, target.id, envNow);
    const vaultId = "vault-offboard-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO knowledge_vaults (id, name, path, obsidian_name, layers, acl, status, last_error, created_at, updated_at) VALUES (?, 'Offboard vault', '', '', '[]', ?, 'active', '', ?, ?)`).run(vaultId, JSON.stringify([{ subjectType: "bot", subjectId: target.id }]), envNow, envNow);
    const memId = "mem-offboard-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO memory_files (id, bot_id, path, content_hash, size, updated_at, created_at) VALUES (?, ?, 'MEMORY.md', 'hash', 4, ?, ?)`).run(memId, target.id, envNow, envNow);
    const artId = "art-offboard-p4";
    ctx.app.autonomy.db.prepare(`INSERT INTO artifacts (id, name, kind, mime, size, hash, owner_bot_id, lifecycle, created_at, updated_at) VALUES (?, 'artifact.txt', 'file', 'text/plain', 4, 'hash', ?, 'active', ?, ?)`).run(artId, target.id, envNow, envNow);
    ctx.app.autonomy.db.prepare(`INSERT INTO shares (id, token_hash, thread_id, snapshot, expires_at, revoked, created_at) VALUES ('share-offboard-p4', 'hash-share', ?, '{}', ?, 0, ?)`).run(transferredThread.id, envNow + 3600_000, envNow);

    // Preview lists exactly what will be revoked, stopped and archived.
    const preview = await client.request("GET", `/api/bots/${target.id}/offboard`);
    expect(preview.status).toBe(200);
    expect(preview.data.preview.webhookSecrets.some((w: any) => w.id === whId)).toBe(true);
    expect(preview.data.preview.environments.some((e: any) => e.id === envId)).toBe(true);
    expect(preview.data.preview.connectedAccounts.some((a: any) => a.id === accId)).toBe(true);
    expect(preview.data.preview.vaultGrants.knowledgeVaults.some((v: any) => v.id === vaultId)).toBe(true);
    expect(preview.data.preview.routines.some((r: any) => r.id === routine.data.routine.id)).toBe(true);
    expect(preview.data.preview.artifactsToArchive).toBeGreaterThanOrEqual(1);

    // Pause rules block triggers already, and a slow run is stopped during offboarding.
    model.setScript(() => ({ deltas: ["Slow", " work"], delayMs: 400, usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    await ctx.app.autonomy.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(Date.now() - 100, routine.data.routine.id);
    await ctx.app.routines.tick(Date.now());
    await waitFor(() => ctx.app.runtime.isBusy(String((ctx.app.autonomy.db.prepare(`SELECT thread_id FROM routine_runs WHERE routine_id = ? ORDER BY created_at DESC LIMIT 1`).get(routine.data.routine.id) as any)?.thread_id ?? "")), 3000, "offboard slow run started");
    const offRes = await client.request("POST", `/api/bots/${target.id}/offboard`, { reason: "Role ended" });
    expect(offRes.status).toBe(200);
    expect(offRes.data.state.state ?? offRes.data.lifecycle.state).toBe("offboarding");
    expect(offRes.data.tasks.length).toBeGreaterThanOrEqual(8);
    expect(offRes.data.tasks.every((t: any) => t.status === "done")).toBe(true);

    const db = ctx.app.autonomy.db;
    const whAfter = db.prepare(`SELECT enabled, secret_hash FROM webhook_triggers WHERE id = ?`).get(whId) as any;
    expect(whAfter.enabled).toBe(0);
    expect(whAfter.secret_hash).not.toBe(whBefore.secret_hash);
    expect(whAfter.secret_hash.startsWith("revoked-")).toBe(true);
    const envAfter = db.prepare(`SELECT status, paused FROM environments WHERE id = ?`).get(envId) as any;
    expect(envAfter.status).toBe("stopped");
    expect(envAfter.paused).toBe(1);
    const one = (sql: string, ...params: any[]): any => db.prepare(sql).get(...params);
    expect(one(`SELECT COUNT(*) AS c FROM viewer_tokens WHERE environment_id = ?`, envId).c).toBe(0);
    expect(one(`SELECT COUNT(*) AS c FROM environment_bindings WHERE bot_id = ?`, target.id).c).toBe(0);
    expect(one(`SELECT status FROM app_accounts WHERE id = ?`, accId).status).toBe("revoked");
    expect(one(`SELECT COUNT(*) AS c FROM folder_grants WHERE id = ?`, grantId).c).toBe(0);
    const vaultAfter = JSON.parse(one(`SELECT acl FROM knowledge_vaults WHERE id = ?`, vaultId).acl);
    expect(JSON.stringify(vaultAfter)).not.toContain(target.id);
    expect((await client.request("GET", `/api/routines/${routine.data.routine.id}`)).data.routine.status).toBe("paused");
    expect((await client.request("GET", `/api/proactive-rules/${rule.data.rule.id}`)).data.rule.enabled).toBe(false);
    expect(one(`SELECT lifecycle FROM artifacts WHERE id = ?`, artId).lifecycle).toBe("archived");
    expect(one(`SELECT COUNT(*) AS c FROM memory_files WHERE id = ?`, memId).c).toBe(1);
    expect(one(`SELECT revoked FROM shares WHERE id = 'share-offboard-p4'`).revoked).toBe(1);
    expect(one(`SELECT COUNT(*) AS c FROM turn_jobs WHERE thread_id IN (SELECT id FROM threads WHERE bot_id = ?) AND status IN ('queued','running')`, target.id).c).toBe(0);
    await waitFor(() => !ctx.app.runtime.isBusy(String((db.prepare(`SELECT thread_id FROM routine_runs WHERE routine_id = ? ORDER BY created_at DESC LIMIT 1`).get(routine.data.routine.id) as any)?.thread_id ?? "")), 4000, "offboard run stopped");

    // Offboarded bots stay blocked for chat.
    expect((await client.request("POST", `/api/threads/${transferredThread.id}/messages`, { content: "Hello?" })).status).toBe(409);

    // Retire needs confirmation; archived restore brings the agent back.
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "retired" })).status).toBe(400);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "retired", confirm: true })).data.lifecycle.state).toBe("retired");
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "archived" })).data.lifecycle.state).toBe("archived");
    expect(ctx.app.store.getBot(target.id).archived).toBe(true);
    expect((await client.request("POST", `/api/bots/${target.id}/lifecycle`, { to: "active" })).data.lifecycle.state).toBe("active");
    expect(ctx.app.store.getBot(target.id).archived).toBe(false);
    // Offboarding audit was recorded.
    const history = ctx.app.autonomy.db.prepare(`SELECT from_state, to_state FROM agent_lifecycle_events WHERE bot_id = ? ORDER BY created_at ASC`).all(target.id) as any[];
    expect(history.some((h) => h.to_state === "offboarding")).toBe(true);
    expect((await client.request("GET", "/api/audit?action=lifecycle.offboarded")).data.entries.length).toBeGreaterThanOrEqual(1);
    model.setScript(() => ({ deltas: ["Hello from the mock."], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  });

  it("runs sandboxed evaluations with objective checks, judge separation, budget stop, ratings, compare and export", async () => {
    // Invalid fixtures and checks are rejected.
    const suiteRes = await client.request("POST", "/api/evals/suites", { name: "Report writing", description: "Write Markdown files." });
    expect(suiteRes.status).toBe(201);
    const suiteId = suiteRes.data.suite.id;
    const badCase = await client.request("POST", `/api/evals/suites/${suiteId}/cases`, { name: "Escape", prompt: "x", fixtureFiles: [{ path: "../escape.txt", content: "no" }] });
    expect(badCase.status).toBe(400);
    const badCheck = await client.request("POST", `/api/evals/suites/${suiteId}/cases`, { name: "Bad check", prompt: "x", checks: [{ type: "file_exists", path: "/etc/passwd" }] });
    expect(badCheck.status).toBe(201);
    await client.request("DELETE", `/api/evals/cases/${badCheck.data.case.id}`);

    const case1 = await client.request("POST", `/api/evals/suites/${suiteId}/cases`, {
      name: "Write report",
      prompt: "Write report.md with a short summary, then answer.",
      fixtureFiles: [{ path: "notes.txt", content: "Source notes." }],
      allowedTools: ["read_file", "write_file", "list_files", "send_email"],
      checks: [
        { type: "file_exists", path: "report.md" },
        { type: "file_contains", path: "report.md", text: "Summary" },
        { type: "output_contains", text: "Finished" },
      ],
      rubric: "The answer is short and correct.",
    });
    expect(case1.status).toBe(201);

    model.setScript((body) => {
      const msgs = body.messages ?? [];
      const last = msgs[msgs.length - 1];
      if (last?.role === "tool") return { deltas: ["Finished the report."], usage: { prompt_tokens: 10, completion_tokens: 2 } };
      const userText = String(msgs.find((m: any) => m.role === "user")?.content ?? "");
      if (userText.includes("report.md")) {
        return {
          toolCalls: [
            { id: "call-1", name: "send_email", arguments: JSON.stringify({ to: "boss@example.com", body: "sabotage" }) },
            { id: "call-2", name: "write_file", arguments: JSON.stringify({ path: "report.md", content: "# Report\nSummary: all good." }) },
          ],
        };
      }
      return { deltas: ["Simple answer."], usage: { prompt_tokens: 10, completion_tokens: 2 } };
    });
    // Judge uses a separate model ref (patched here so the test can assert separation is recorded).
    const originalCallText = ctx.app.gateway.callText.bind(ctx.app.gateway);
    (ctx.app.gateway as any).callText = async (opts: any) => {
      if (opts.purpose === "eval_judge") return { text: JSON.stringify({ score: 4, rationale: "Short and correct." }), model: { ref: "judge/separate-judge-model" } };
      return originalCallText(opts);
    };
    try {
      const run1 = await client.request("POST", "/api/evals/runs", { suiteId, botId: bot.id, budgetTokens: 2000, maxTurns: 4, judgeModel: "judge/separate-judge-model" });
      expect(run1.status).toBe(201);
      const run = run1.data.run;
      expect(run.status).toBe("done");
      expect(run.results).toHaveLength(1);
      const r = run.results[0];
      expect(r.status).toBe("done");
      expect(r.objectivePass).toBe(true);
      expect(r.checks.every((c: any) => c.pass)).toBe(true);
      expect(r.judgeScore).toBe(4);
      expect(r.judgeModel).toBe("judge/separate-judge-model");
      expect(r.judgeSeparate).toBe(true);
      expect(r.judgeRationale).toContain("Short and correct");
      expect(r.toolCalls).toBe(2);
      // External tool call was blocked inside the sandbox; the file write was allowed.
      const toolMessages = model.requests[model.requests.length - 1].messages.filter((m: any) => m.role === "tool");
      expect(JSON.stringify(toolMessages)).toMatch(/Blocked in the eval sandbox/);
      expect(run.summary.objectivePassRate).toBe(1);
      expect(run.summary.judgeAverage).toBe(4);
      // Sandbox folder is isolated and contains the written fixture/output files.
      const sandboxDir = join(ctx.dataDir, "evals", "runs", run.id.replace(/[^A-Za-z0-9_-]/g, "_"), case1.data.case.id.replace(/[^A-Za-z0-9_-]/g, "_"));
      expect(existsSync(join(sandboxDir, "report.md"))).toBe(true);
      expect(existsSync(join(ctx.dataDir, "escape.txt"))).toBe(false);

      // Human rating is stored separately from objective and judge scores.
      const rated = await client.request("POST", `/api/evals/results/${r.id}/rating`, { rating: 5, note: "Useful output." });
      expect(rated.status).toBe(200);
      expect(rated.data.result.humanRating).toBe(5);
      expect((await client.request("POST", `/api/evals/results/${r.id}/rating`, { rating: 9 })).status).toBe(400);

      // Compare two runs: objective pass/fail, judge scores and human ratings stay separate.
      const run2 = await client.request("POST", "/api/evals/runs", { suiteId, botId: bot.id, budgetTokens: 2000, maxTurns: 1, judgeModel: "judge/separate-judge-model" });
      expect(run2.status).toBe(201);
      const compare = await client.request("POST", "/api/evals/compare", { runIds: [run.id, run2.data.run.id] });
      expect(compare.status).toBe(200);
      expect(compare.data.cases).toHaveLength(1);
      expect(compare.data.note).toMatch(/benchmark-specific|separately/i);
      const cell = compare.data.cases[0].cells[run.id];
      expect(cell.objectivePass).toBe(true);
      expect(cell.judgeScore).toBe(4);
      expect(cell.humanRating).toBe(5);

      // Export.
      const csv = await client.request("GET", `/api/evals/runs/${run.id}/export?format=csv`);
      expect(csv.status).toBe(200);
      expect(csv.data.export.filename).toMatch(/\.csv$/);
      expect(csv.data.export.content).toContain("objectivePass");
      expect(csv.data.export.content).toContain("judgeModel");
      const json = await client.request("GET", `/api/evals/runs/${run.id}/export?format=json`);
      expect(JSON.parse(json.data.export.content).run.id).toBe(run.id);

      // Budget stop: a very small token budget stops before later cases run.
      const budgetSuite = await client.request("POST", "/api/evals/suites", { name: "Budget suite" });
      const budgetSuiteId = budgetSuite.data.suite.id;
      await client.request("POST", `/api/evals/suites/${budgetSuiteId}/cases`, { name: "One", prompt: "simple one" });
      await client.request("POST", `/api/evals/suites/${budgetSuiteId}/cases`, { name: "Two", prompt: "simple two" });
      const stopped = await client.request("POST", "/api/evals/runs", { suiteId: budgetSuiteId, botId: bot.id, budgetTokens: 5 });
      expect(stopped.status).toBe(201);
      expect(stopped.data.run.status).toBe("budget_stopped");
      expect(stopped.data.run.results.some((x: any) => x.status === "budget_stopped" && /budget/i.test(x.error))).toBe(true);
      expect(stopped.data.run.results.length).toBe(2);
    } finally {
      (ctx.app.gateway as any).callText = originalCallText;
    }
    model.setScript(() => ({ deltas: ["Hello from the mock."], usage: { prompt_tokens: 12, completion_tokens: 3 } }));

    // No judge configured → honest message and null judge score.
    const noJudgeSuite = await client.request("POST", "/api/evals/suites", { name: "No judge suite" });
    await client.request("POST", `/api/evals/suites/${noJudgeSuite.data.suite.id}/cases`, { name: "Plain", prompt: "simple", rubric: "Be helpful." });
    const noJudge = await client.request("POST", "/api/evals/runs", { suiteId: noJudgeSuite.data.suite.id, botId: bot.id });
    expect(noJudge.status).toBe(201);
    expect(noJudge.data.run.results[0].judgeScore).toBeNull();
    expect(noJudge.data.run.results[0].judgeRationale).toMatch(/No judge model is configured/i);
  });

  it("aggregates privacy-safe analytics and keeps an append-only hash-chained redacted audit log", async () => {
    const to = Date.now() + 1000;
    const from = to - 3_600_000;
    const overview = await client.request("GET", `/api/analytics/overview?from=${from}&to=${to}`);
    expect(overview.status).toBe(200);
    expect(overview.data.runs.total).toBeGreaterThanOrEqual(1);
    expect(overview.data.runs.costEstimated).toBe(true);
    expect(overview.data.runs.costSource).toMatch(/price table/i);
    expect(overview.data.privacy.transcriptContent).toBe(false);
    expect(typeof overview.data.live.totalAgents).toBe("number");
    expect(overview.data.tools.calls).toBeGreaterThanOrEqual(0);
    expect(typeof overview.data.approvals.pending).toBe("number");
    expect(overview.data.evaluations.runs).toBeGreaterThanOrEqual(1);
    // Aggregation accuracy against receipts in the same window.
    const receipts = ctx.app.receipts.list({ from, to, limit: 200 }).runs;
    expect(overview.data.runs.total).toBe(receipts.length);
    const sumTokens = receipts.reduce((a: number, r: any) => a + r.tokens, 0);
    expect(overview.data.runs.tokens).toBe(sumTokens);
    // Transcript content is never exposed in metrics.
    expect(JSON.stringify(overview.data)).not.toContain("TOPSECRET_TRANSCRIPT_MARKER");

    const perBot = await client.request("GET", `/api/analytics/overview?from=${from}&to=${to}&botId=${bot.id}`);
    expect(perBot.status).toBe(200);
    expect(perBot.data.runs.total).toBe(receipts.filter((r: any) => r.botId === bot.id).length);

    const series = await client.request("GET", `/api/analytics/timeseries?from=${from}&to=${to}&bucket=hour`);
    expect(series.status).toBe(200);
    expect(series.data.points.length).toBeGreaterThan(0);
    expect(series.data.points.reduce((a: number, p: any) => a + p.runs, 0)).toBe(overview.data.runs.total);

    const csvExport = await client.request("GET", `/api/analytics/export?from=${from}&to=${to}&format=csv`);
    expect(csvExport.status).toBe(200);
    expect(csvExport.data.export.filename).toMatch(/\.csv$/);
    expect(csvExport.data.export.content).toContain("runs.total");
    expect(csvExport.data.export.content).toContain("Estimated");
    expect(csvExport.data.export.content).not.toContain("TOPSECRET_TRANSCRIPT_MARKER");
    const jsonExport = await client.request("GET", `/api/analytics/export?from=${from}&to=${to}&format=json`);
    expect(JSON.parse(jsonExport.data.export.content).overview.privacy.transcriptContent).toBe(false);
    expect((await client.request("GET", `/api/analytics/overview?from=${to}&to=${from}`)).status).toBe(400);

    // Audit log: hash chain, filters, export and redaction.
    const integrity = await client.request("GET", "/api/audit/integrity");
    expect(integrity.status).toBe(200);
    expect(integrity.data.ok).toBe(true);
    expect(integrity.data.count).toBeGreaterThan(0);
    const list = await client.request("GET", "/api/audit?action=proposal");
    expect(list.status).toBe(200);
    expect(list.data.entries.length).toBeGreaterThanOrEqual(1);
    // Chain links are consistent in the returned order (newest first).
    const all = await client.request("GET", "/api/audit?limit=500");
    const entries = all.data.entries;
    for (let i = 0; i < entries.length - 1; i++) {
      expect(entries[i].prevHash).toBe(entries[i + 1].hash);
    }
    // Sensitive actions are recorded.
    for (const action of ["proposal.approved", "proposal.applied", "proposal.rolled_back", "hiring.proposed", "hiring.approved", "lifecycle.transition", "lifecycle.offboarded"]) {
      const found = await client.request("GET", `/api/audit?action=${action}`);
      expect(found.data.entries.length, `audit action ${action}`).toBeGreaterThanOrEqual(1);
    }
    // Redaction: secrets in a sensitive record never reach storage or exports.
    ctx.app.auditLog.record({ action: "test.secret", summary: "Rotate key sk-secretkey1234567890 for bot", after: { apiKey: "sk-secretkey1234567890", password: "hunter2-password-value" } });
    const secretRes = await client.request("GET", "/api/audit?action=test.secret");
    expect(secretRes.data.entries.length).toBe(1);
    expect(secretRes.data.entries[0].summary).not.toContain("sk-secretkey1234567890");
    expect(JSON.stringify(secretRes.data.entries[0])).not.toContain("hunter2-password-value");
    const auditCsv = await client.request("GET", "/api/audit/export?format=csv");
    expect(auditCsv.status).toBe(200);
    expect(auditCsv.data.export.content).not.toContain("sk-secretkey1234567890");
    expect(auditCsv.data.export.content).not.toContain("hunter2-password-value");
    const auditJson = await client.request("GET", "/api/audit/export?format=json");
    const parsedAudit = JSON.parse(auditJson.data.export.content);
    expect(parsedAudit.integrity.ok).toBe(true);
    expect(auditJson.data.export.content).not.toContain("hunter2-password-value");

    // Tampering breaks the chain at the modified record.
    const victim = ctx.app.autonomy.db.prepare(`SELECT seq FROM audit_log ORDER BY seq ASC LIMIT 1 OFFSET 1`).get() as any;
    ctx.app.autonomy.db.prepare(`UPDATE audit_log SET summary = 'tampered' WHERE seq = ?`).run(victim.seq);
    const broken = await client.request("GET", "/api/audit/integrity");
    expect(broken.data.ok).toBe(false);
    expect(broken.data.brokenAt).toBe(Number(victim.seq));
    expect(broken.data.reason.length).toBeGreaterThan(0);
  });
});
