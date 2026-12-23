import { useEffect, useState } from "react";
import { Activity, X } from "lucide-react";
import type { ActivityEvent, Bot } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";

const EVENT_TYPES = [
  "task.created",
  "task.planned",
  "task.assigned",
  "task.delegated",
  "task.handoff",
  "task.started",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "task.recovering",
  "task.resumed",
  "review.started",
  "review.completed",
  "review.rework",
  "handoff.accepted",
  "handoff.declined",
  "tool.completed",
  "room.created",
  "department.created",
  "brief.created",
  "question.asked",
  "error",
];

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function TimelineView({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [items, setItems] = useState<ActivityEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [actorBotId, setActorBotId] = useState("");
  const [type, setType] = useState("");
  const [taskId, setTaskId] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [limit, setLimit] = useState(60);
  const [selected, setSelected] = useState<ActivityEvent | null>(null);

  useEffect(() => {
    const from = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : undefined;
    const to = toDate ? new Date(`${toDate}T23:59:59`).getTime() : undefined;
    api
      .listActivity({ actorBotId: actorBotId || undefined, type: type || undefined, taskId: taskId.trim() || undefined, from, to, limit })
      .then((res) => {
        setItems(res.items);
        setTotal(res.total);
      })
      .catch((err) => notify(err instanceof ApiError ? err.message : "Could not load activity."));
  }, [refreshKey, actorBotId, type, taskId, fromDate, toDate, limit, notify]);

  return (
    <section className="flex min-w-0 flex-1 bg-app" aria-label="Activity timeline">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-3">
          <Activity size={16} className="text-ink-tertiary" />
          <h1 className="text-[14px] font-semibold text-ink">Activity timeline</h1>
          <span className="text-[12px] text-ink-tertiary">{total} events</span>
        </header>
        <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">
          <select className="ui-input h-8 w-[150px] py-1 text-[12px]" value={actorBotId} onChange={(e) => setActorBotId(e.target.value)} aria-label="Filter by bot">
            <option value="">All bots</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <select className="ui-input h-8 w-[170px] py-1 text-[12px]" value={type} onChange={(e) => setType(e.target.value)} aria-label="Filter by event type">
            <option value="">All event types</option>
            {EVENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <input
            className="ui-input h-8 w-[150px] py-1 text-[12px]"
            placeholder="Task id"
            value={taskId}
            onChange={(e) => setTaskId(e.target.value)}
            aria-label="Filter by task id"
          />
          <label className="flex items-center gap-1 text-[12px] text-ink-secondary">
            From
            <input className="ui-input h-8 py-1 text-[12px]" type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
          </label>
          <label className="flex items-center gap-1 text-[12px] text-ink-secondary">
            To
            <input className="ui-input h-8 py-1 text-[12px]" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
          </label>
          {(actorBotId || type || taskId || fromDate || toDate) && (
            <button
              type="button"
              className="ui-button ui-button-sm"
              onClick={() => {
                setActorBotId("");
                setType("");
                setTaskId("");
                setFromDate("");
                setToDate("");
              }}
            >
              Clear
            </button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {items.length === 0 ? (
            <p className="py-8 text-center text-[13px] text-ink-tertiary">No activity matches these filters.</p>
          ) : (
            <div className="mx-auto flex max-w-[820px] flex-col gap-1.5">
              {items.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => setSelected(a)}
                  className={cn(
                    "flex items-start gap-3 rounded-xl border border-hairline bg-card px-3 py-2 text-start hover:bg-ink/[0.04]",
                    selected?.id === a.id ? "border-accent-border" : "",
                  )}
                >
                  <span className="mt-0.5 shrink-0 rounded-full bg-ink/[0.06] px-2 py-0.5 font-mono text-[10.5px] text-ink-secondary">{a.type}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] text-ink">{a.summary}</span>
                    <span className="mt-0.5 block text-[11px] text-ink-tertiary">
                      {formatWhen(a.createdAt)}
                      {a.actorName ? ` · ${a.actorName}` : ""}
                      {a.taskId ? ` · task ${a.taskId.slice(0, 8)}` : ""}
                    </span>
                  </span>
                </button>
              ))}
              {items.length < total ? (
                <button type="button" className="ui-button mx-auto mt-2" onClick={() => setLimit((v) => v + 60)}>
                  Load more
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {selected ? (
        <aside className="flex w-[320px] shrink-0 flex-col border-s border-hairline bg-panel max-lg:fixed max-lg:inset-y-0 max-lg:end-0 max-lg:z-40 max-lg:w-[min(340px,92vw)] max-lg:shadow-2xl" aria-label="Event detail">
          <div className="flex items-center gap-2 border-b border-hairline px-4 py-3">
            <span className="me-auto text-[13px] font-medium text-ink-secondary">Event detail</span>
            <button type="button" className="ui-icon-button" onClick={() => setSelected(null)} aria-label="Close detail" title="Close">
              <X size={16} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4 text-[12px]">
            <div className="mb-3 font-mono text-[11px] text-ink-secondary">{selected.type}</div>
            <p className="text-[13px] leading-[19px] text-ink">{selected.summary}</p>
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
              <dt className="text-ink-tertiary">Time</dt>
              <dd className="text-ink-secondary">{formatWhen(selected.createdAt)}</dd>
              <dt className="text-ink-tertiary">Actor</dt>
              <dd className="break-all text-ink-secondary">{selected.actorName || "—"}</dd>
              <dt className="text-ink-tertiary">Task</dt>
              <dd className="break-all font-mono text-[11px] text-ink-secondary">{selected.taskId || "—"}</dd>
              <dt className="text-ink-tertiary">Thread</dt>
              <dd className="break-all font-mono text-[11px] text-ink-secondary">{selected.threadId || "—"}</dd>
              <dt className="text-ink-tertiary">Room</dt>
              <dd className="break-all font-mono text-[11px] text-ink-secondary">{selected.roomId || "—"}</dd>
            </dl>
            <h3 className="mb-1 mt-4 text-[12px] font-medium text-ink-secondary">Data</h3>
            <pre className="overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-card p-2.5 font-mono text-[11px] leading-[17px] text-ink-secondary">
              {JSON.stringify(selected.data, null, 2)}
            </pre>
          </div>
        </aside>
      ) : null}
    </section>
  );
}
