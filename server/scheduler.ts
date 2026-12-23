import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./db.ts";
import { redactSecrets } from "./redact.ts";

type Row = Record<string, any>;

export interface ScheduleJob {
  id: string;
  kind: string;
  refId: string;
  payload: Record<string, unknown>;
  runAt: number;
  status: string;
  attempts: number;
  leaseUntil: number | null;
  lastError: string | null;
}

export type JobHandler = (job: ScheduleJob) => Promise<void> | void;

export interface SchedulerOptions {
  leaseMs?: number;
  maxAttempts?: number;
  retryMs?: number;
  tickMs?: number;
}

function toJob(r: Row): ScheduleJob {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(r.payload ?? "{}");
  } catch {
    payload = {};
  }
  return {
    id: r.id,
    kind: r.kind,
    refId: r.ref_id,
    payload,
    runAt: r.run_at,
    status: r.status,
    attempts: r.attempts,
    leaseUntil: r.lease_until ?? null,
    lastError: r.last_error ?? null,
  };
}

/**
 * Durable due-job scheduler. One worker polls the job_schedule table and claims
 * due jobs with BEGIN IMMEDIATE, so a job is never handled twice at the same time.
 * Batch 2 routines extend this same scheduler.
 */
export class Scheduler {
  private db: DatabaseSync;
  private handlers = new Map<string, JobHandler>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private working = false;
  leaseMs: number;
  maxAttempts: number;
  retryMs: number;
  tickMs: number;

  constructor(db: DatabaseSync, opts: SchedulerOptions = {}) {
    this.db = db;
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.retryMs = opts.retryMs ?? 5_000;
    this.tickMs = opts.tickMs ?? 5_000;
  }

  register(kind: string, handler: JobHandler): void {
    this.handlers.set(kind, handler);
  }

  enqueue(kind: string, refId: string, runAt: number, payload: Record<string, unknown> = {}): string {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO job_schedule (id, kind, ref_id, payload, run_at, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(id, kind, refId, JSON.stringify(payload), runAt, now, now);
    return id;
  }

  /** Find the next pending job for a kind/ref pair. */
  findPending(kind: string, refId: string): ScheduleJob | null {
    const row = this.db
      .prepare(`SELECT * FROM job_schedule WHERE kind = ? AND ref_id = ? AND status = 'pending' ORDER BY run_at ASC LIMIT 1`)
      .get(kind, refId) as Row | undefined;
    return row ? toJob(row) : null;
  }

  cancelPending(kind: string, refId?: string): void {
    const now = Date.now();
    if (refId) {
      this.db
        .prepare(`UPDATE job_schedule SET status = 'cancelled', updated_at = ? WHERE kind = ? AND ref_id = ? AND status IN ('pending', 'leased')`)
        .run(now, kind, refId);
    } else {
      this.db
        .prepare(`UPDATE job_schedule SET status = 'cancelled', updated_at = ? WHERE kind = ? AND status IN ('pending', 'leased')`)
        .run(now, kind);
    }
  }

  /** Reset leases left behind by a previous process. */
  recoverLeases(): void {
    const now = Date.now();
    this.db
      .prepare(`UPDATE job_schedule SET status = 'pending', lease_until = NULL, updated_at = ? WHERE status = 'leased'`)
      .run(now);
  }

  claimDue(now = Date.now()): ScheduleJob | null {
    return transaction(this.db, () => {
      const row = this.db
        .prepare(`SELECT * FROM job_schedule WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC, created_at ASC LIMIT 1`)
        .get(now) as Row | undefined;
      if (!row) return null;
      const leaseUntil = now + this.leaseMs;
      this.db
        .prepare(`UPDATE job_schedule SET status = 'leased', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`)
        .run(leaseUntil, now, row.id);
      return toJob({ ...row, status: "leased", attempts: Number(row.attempts) + 1, lease_until: leaseUntil });
    });
  }

  async runDue(now = Date.now()): Promise<number> {
    let count = 0;
    while (count < 50) {
      const job = this.claimDue(now);
      if (!job) break;
      count += 1;
      await this.execute(job);
    }
    return count;
  }

  private async execute(job: ScheduleJob): Promise<void> {
    const handler = this.handlers.get(job.kind);
    const now = Date.now();
    if (!handler) {
      this.db
        .prepare(`UPDATE job_schedule SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`)
        .run(`No handler for job kind ${job.kind}.`, now, job.id);
      return;
    }
    try {
      await handler(job);
      this.db
        .prepare(`UPDATE job_schedule SET status = 'done', lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?`)
        .run(Date.now(), job.id);
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      if (job.attempts >= this.maxAttempts) {
        this.db
          .prepare(`UPDATE job_schedule SET status = 'failed', lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?`)
          .run(message, Date.now(), job.id);
      } else {
        const retryAt = Date.now() + this.retryMs * job.attempts;
        this.db
          .prepare(`UPDATE job_schedule SET status = 'pending', lease_until = NULL, run_at = ?, last_error = ?, updated_at = ? WHERE id = ?`)
          .run(retryAt, message, Date.now(), job.id);
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.working) return;
      this.working = true;
      void this.runDue()
        .catch((err) => console.error("[opencrew] scheduler tick failed:", err))
        .finally(() => {
          this.working = false;
        });
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
