import type { DatabaseSync } from "node:sqlite";
import type { ServerResponse } from "node:http";
import type { EventEnvelope } from "../shared/types.ts";

type Listener = (event: EventEnvelope) => void;

export class EventHub {
  private db: DatabaseSync;
  private listeners = new Set<Listener>();
  private internal = new Set<Listener>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Persist the event before any live listener sees it. */
  publish(type: string, data: unknown): EventEnvelope {
    const createdAt = Date.now();
    const res = this.db
      .prepare(`INSERT INTO events (type, data, created_at) VALUES (?, ?, ?)`)
      .run(type, JSON.stringify(data), createdAt);
    const event: EventEnvelope = { id: Number(res.lastInsertRowid), type, data, createdAt };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must not break the publisher.
      }
    }
    for (const listener of this.internal) {
      try {
        listener(event);
      } catch {
        // Internal subscribers must not break the publisher either.
      }
    }
    return event;
  }

  /** Subscribe an in-process service to every new event. */
  onAny(listener: Listener): () => void {
    this.internal.add(listener);
    return () => this.internal.delete(listener);
  }

  since(lastId: number, limit = 5000): EventEnvelope[] {
    const rows = this.db
      .prepare(`SELECT id, type, data, created_at FROM events WHERE id > ? ORDER BY id ASC LIMIT ?`)
      .all(lastId, limit) as { id: number; type: string; data: string; created_at: number }[];
    return rows.map((r) => ({ id: r.id, type: r.type, data: JSON.parse(r.data), createdAt: r.created_at }));
  }

  subscribe(res: ServerResponse, lastEventId: number): () => void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (e: EventEnvelope) => {
      res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
    };
    res.write(`retry: 2000\n\n`);
    for (const e of this.since(lastEventId)) send(e);
    const listener: Listener = (e) => send(e);
    this.listeners.add(listener);
    const heartbeat = setInterval(() => {
      try {
        res.write(`: ping\n\n`);
      } catch {
        // ignore
      }
    }, 15_000);
    return () => {
      clearInterval(heartbeat);
      this.listeners.delete(listener);
    };
  }

  prune(keep = 20_000): void {
    const max = (this.db.prepare(`SELECT MAX(id) AS m FROM events`).get() as { m: number | null }).m;
    if (max && max > keep) {
      this.db.prepare(`DELETE FROM events WHERE id <= ?`).run(max - keep);
    }
  }
}
