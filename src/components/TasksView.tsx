import { useEffect, useState } from "react";
import { AlertTriangle, Check, Crown, ListChecks, MessageSquare, Play, Plus, RotateCcw, Square, X } from "lucide-react";
import type { Bot, Handoff, Task, TaskAssignment, TaskCandidate, TaskCheckpoint, TaskReview } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Avatar, ConfirmDialog, Field, Modal } from "./base";

interface Detail {
  task: Task;
  children: Task[];
  reviews: TaskReview[];
  checkpoints: TaskCheckpoint[];
  assignments: TaskAssignment[];
  handoffs: Handoff[];
  blockedBy: { id: string; title: string; status: string }[];
  candidates: TaskCandidate[];
}

const STATUS_STYLE: Record<string, string> = {
  pending: "bg-ink/[0.06] text-ink-secondary",
  ready: "bg-accent/10 text-ink",
  running: "bg-accent/15 text-accent",
  review: "bg-warning/15 text-warning",
  done: "bg-success/15 text-success",
  failed: "bg-danger/10 text-danger",
  cancelled: "bg-ink/[0.06] text-ink-tertiary",
  recovering: "bg-warning/15 text-warning",
};

function StatusChip({ status }: { status: string }) {
  return (
    <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium capitalize", STATUS_STYLE[status] ?? "bg-ink/[0.06] text-ink-secondary")}>
      {status}
    </span>
  );
}

function GoalDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (task: Task) => void }) {
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [criteria, setCriteria] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function create() {
    setError(null);
    if (!title.trim()) {
      setError("Give the goal a title.");
      return;
    }
    setBusy(true);
    try {
      const res = await api.createTask({
        title: title.trim(),
        objective: objective.trim() || title.trim(),
        acceptanceCriteria: criteria.trim(),
        status: "pending",
      });
      onCreated(res.task);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the goal.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="New goal"
      subtitle="Create the goal, then use Plan with Chief to build a task graph."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ui-button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={() => void create()} disabled={busy}>
            {busy ? "Creating…" : "Create goal"}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {error ? (
          <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <Field label="Goal title">
          <input className="ui-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Launch the spring campaign" maxLength={160} dir="auto" />
        </Field>
        <Field label="Details" hint="What should the team achieve?">
          <textarea className="ui-input min-h-[90px] resize-y" value={objective} onChange={(e) => setObjective(e.target.value)} dir="auto" />
        </Field>
        <Field label="Acceptance criteria (optional)">
          <textarea className="ui-input min-h-[60px] resize-y" value={criteria} onChange={(e) => setCriteria(e.target.value)} dir="auto" />
        </Field>
      </div>
    </Modal>
  );
}

export function TasksView({
  bots,
  refreshKey,
  notify,
  focusTaskId,
  onFocusHandled,
  onOpenThread,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
  focusTaskId: string | null;
  onFocusHandled: () => void;
  onOpenThread: (botId: string, threadId: string) => void;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [goalOpen, setGoalOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [formTaskId, setFormTaskId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [criteria, setCriteria] = useState("");
  const [priority, setPriority] = useState(2);
  const [reviewComments, setReviewComments] = useState("");
  const [confirm, setConfirm] = useState<{ title: string; message: string; label: string; danger?: boolean; action: () => Promise<void> } | null>(null);

  const activeBots = bots.filter((b) => !b.deletedAt && !b.archived);

  async function loadTasks() {
    try {
      const res = await api.listTasks();
      setTasks(res.tasks);
      setSelectedId((cur) => cur ?? res.tasks[0]?.id ?? null);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load tasks.");
    }
  }

  async function loadDetail(id: string | null) {
    if (!id) {
      setDetail(null);
      return;
    }
    try {
      const res = await api.getTask(id);
      setDetail(res);
    } catch {
      setDetail(null);
    }
  }

  useEffect(() => {
    void loadTasks();
  }, [refreshKey, notify]);

  useEffect(() => {
    void loadDetail(selectedId);
  }, [selectedId, refreshKey]);

  useEffect(() => {
    if (focusTaskId) {
      setSelectedId(focusTaskId);
      onFocusHandled();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTaskId]);

  useEffect(() => {
    if (!detail) {
      setFormTaskId(null);
      return;
    }
    if (detail.task.id !== formTaskId) {
      setFormTaskId(detail.task.id);
      setTitle(detail.task.title);
      setObjective(detail.task.objective);
      setCriteria(detail.task.acceptanceCriteria);
      setPriority(detail.task.priority);
      setReviewComments("");
    }
  }, [detail, formTaskId]);

  async function act(label: string, fn: () => Promise<void>) {
    setBusy(label);
    try {
      await fn();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "That action failed.");
    } finally {
      setBusy(null);
      await loadTasks();
      await loadDetail(selectedId);
    }
  }

  const statuses = ["pending", "ready", "running", "review", "recovering", "done", "failed", "cancelled"];
  const shown = tasks.filter((t) => !statusFilter || t.status === statusFilter);
  const botName = (id: string | null) => (id ? bots.find((b) => b.id === id)?.name ?? "Removed bot" : "Unassigned");
  const task = detail?.task;

  return (
    <section className="flex min-w-0 flex-1 bg-app max-md:flex-col" aria-label="Tasks">
      <div className="flex w-[320px] shrink-0 flex-col border-e border-hairline bg-panel max-md:w-full max-md:border-b max-md:border-e-0">
        <div className="flex items-center gap-2 px-3 py-3">
          <ListChecks size={16} className="text-ink-tertiary" />
          <span className="me-auto text-[13px] font-medium text-ink-secondary">Tasks</span>
          <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => setGoalOpen(true)}>
            <Plus size={14} /> New goal
          </button>
        </div>
        <div className="flex items-center gap-2 px-3 pb-2">
          <select className="ui-input h-8 flex-1 py-1 text-[12px]" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter tasks by status">
            <option value="">All statuses</option>
            {statuses.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="ui-button ui-button-sm"
            title="Start all ready tasks within the concurrency limits"
            onClick={() =>
              void act("ready", async () => {
                await api.runReadyTasks();
                notify("Ready tasks scheduled");
              })
            }
          >
            Run ready
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {shown.length === 0 ? (
            <p className="px-2 py-3 text-[12px] text-ink-tertiary">No tasks yet. Create a goal to start.</p>
          ) : null}
          {shown.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSelectedId(t.id)}
              className={cn(
                "mb-1 flex w-full flex-col gap-1 rounded-xl px-2.5 py-2 text-start",
                t.id === selectedId ? "bg-ink/[0.08]" : "hover:bg-ink/[0.06]",
              )}
            >
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{t.title}</span>
                <StatusChip status={t.status} />
              </span>
              <span className="truncate text-[11px] text-ink-tertiary">
                {botName(t.assigneeBotId)}
                {t.parentTaskId ? " · subtask" : " · goal"}
                {t.reworkCount > 0 ? ` · rework ${t.reworkCount}/${t.reworkLimit}` : ""}
                {t.dependsOn.length > 0 ? ` · ${t.dependsOn.length} dep${t.dependsOn.length === 1 ? "" : "s"}` : ""}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        {!detail || !task ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <ListChecks size={24} className="text-ink-tertiary" />
            <p className="text-[14px] font-medium text-ink">No task selected</p>
            <p className="max-w-[320px] text-[13px] text-ink-secondary">Create a goal and let the Chief split it into a task graph.</p>
          </div>
        ) : (
          <div className="mx-auto flex max-w-[760px] flex-col gap-4">
            {task.status === "recovering" ? (
              <div className="rounded-2xl border border-warning/40 bg-warning/10 p-4" role="alert">
                <h2 className="flex items-center gap-2 text-[13px] font-semibold text-ink">
                  <AlertTriangle size={15} className="text-warning" /> This task was interrupted by a restart
                </h2>
                <p className="mt-1 text-[12px] leading-[18px] text-ink-secondary">
                  Resume runs the task from its last safe boundary. Completed read-only tool calls can repeat safely. Tools with
                  possible side effects are listed before resume and need your confirmation.
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="ui-button ui-button-primary ui-button-sm"
                    disabled={busy !== null}
                    onClick={async () => {
                      setBusy("resume");
                      try {
                        await api.resumeTask(task.id);
                        notify("Task resumed");
                      } catch (err) {
                        if (err instanceof ApiError && /confirm/i.test(err.message)) {
                          setConfirm({
                            title: "Resume this task?",
                            message: err.message,
                            label: "Resume anyway",
                            action: async () => {
                              await api.resumeTask(task.id, true);
                              notify("Task resumed");
                            },
                          });
                        } else {
                          notify(err instanceof ApiError ? err.message : "Could not resume the task.");
                        }
                      } finally {
                        setBusy(null);
                        await loadTasks();
                        await loadDetail(task.id);
                      }
                    }}
                  >
                    <Play size={14} /> Resume
                  </button>
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      setConfirm({
                        title: "Abandon this task?",
                        message: "The task is marked cancelled. Completed work stays in its thread.",
                        label: "Abandon task",
                        danger: true,
                        action: async () => {
                          await api.abandonTask(task.id);
                          notify("Task abandoned");
                        },
                      })
                    }
                  >
                    Abandon
                  </button>
                </div>
              </div>
            ) : null}

            <header className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-[19px] font-semibold tracking-[-0.01em] text-ink">{task.title}</h1>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-ink-tertiary">
                  <StatusChip status={task.status} />
                  <span>Assigned to {botName(task.assigneeBotId)}</span>
                  {task.reviewerBotId ? <span>· Reviewer {botName(task.reviewerBotId)}</span> : null}
                  {task.waiveReview ? <span>· Review waived</span> : null}
                  {task.reworkCount > 0 ? <span>· Rework {task.reworkCount}/{task.reworkLimit}</span> : null}
                  {task.dueAt ? <span>· Due {new Date(task.dueAt).toLocaleDateString()}</span> : null}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {!detail.children.length && ["pending", "ready", "failed", "cancelled"].includes(task.status) ? (
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      void act("plan", async () => {
                        const res = await api.planTask(task.id);
                        notify(`${res.chief.name} created a plan with ${res.tasks.length - 1} tasks`);
                      })
                    }
                  >
                    <Crown size={14} /> {busy === "plan" ? "Planning…" : "Plan with Chief"}
                  </button>
                ) : null}
                {["ready", "pending", "failed", "cancelled"].includes(task.status) ? (
                  <button
                    type="button"
                    className="ui-button ui-button-sm ui-button-primary"
                    disabled={busy !== null}
                    onClick={() =>
                      void act("run", async () => {
                        const res = await api.runTask(task.id);
                        notify(res.scheduled > 0 ? `Started ${res.scheduled} task${res.scheduled === 1 ? "" : "s"}` : "No ready task could start");
                      })
                    }
                  >
                    <Play size={14} /> {task.status === "failed" || task.status === "cancelled" ? "Retry" : "Run"}
                  </button>
                ) : null}
                {["running", "review", "ready", "pending", "recovering"].includes(task.status) ? (
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      void act("stop", async () => {
                        await api.stopTask(task.id);
                        notify("Task stopped");
                      })
                    }
                  >
                    <Square size={13} /> Stop
                  </button>
                ) : null}
                {task.status === "done" || task.status === "failed" ? (
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      void act("run", async () => {
                        const res = await api.runTask(task.id);
                        notify(res.scheduled > 0 ? "Task started again" : "No ready task could start");
                      })
                    }
                  >
                    <RotateCcw size={13} /> Run again
                  </button>
                ) : null}
                {task.threadId && task.assigneeBotId ? (
                  <button type="button" className="ui-button ui-button-sm" onClick={() => onOpenThread(task.assigneeBotId!, task.threadId!)}>
                    <MessageSquare size={13} /> Open thread
                  </button>
                ) : null}
              </div>
            </header>

            {detail.blockedBy.length > 0 ? (
              <div className="rounded-xl border border-hairline bg-card px-3 py-2 text-[12px]">
                <span className="font-medium text-ink">Blocked by: </span>
                {detail.blockedBy.map((b, i) => (
                  <span key={b.id}>
                    {i > 0 ? ", " : ""}
                    <button type="button" className="underline decoration-dotted hover:text-ink" onClick={() => setSelectedId(b.id)}>
                      {b.title}
                    </button>{" "}
                    <span className="text-ink-tertiary">({b.status})</span>
                  </span>
                ))}
              </div>
            ) : null}

            {task.error ? (
              <p className="rounded-xl border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger" role="alert">
                {task.error}
              </p>
            ) : null}

            <section className="rounded-2xl border border-hairline bg-card p-4">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-ink">Task details</h2>
                <button
                  type="button"
                  className="ui-button ui-button-sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void act("save", async () => {
                      await api.updateTask(task.id, {
                        title: title.trim() || task.title,
                        objective,
                        acceptanceCriteria: criteria,
                        priority,
                      });
                      notify("Task saved");
                    })
                  }
                >
                  {busy === "save" ? "Saving…" : "Save"}
                </button>
              </div>
              <div className="flex flex-col gap-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="Title">
                    <input className="ui-input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} dir="auto" />
                  </Field>
                  <Field label="Priority">
                    <select className="ui-input" value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
                      <option value={1}>High</option>
                      <option value={2}>Normal</option>
                      <option value={3}>Low</option>
                    </select>
                  </Field>
                </div>
                <Field label="Objective">
                  <textarea className="ui-input min-h-[70px] resize-y" value={objective} onChange={(e) => setObjective(e.target.value)} dir="auto" />
                </Field>
                <Field label="Acceptance criteria">
                  <textarea className="ui-input min-h-[60px] resize-y" value={criteria} onChange={(e) => setCriteria(e.target.value)} dir="auto" />
                </Field>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="Assignee" hint="Changing this is a manual override and is recorded in the timeline.">
                    <select
                      className="ui-input"
                      value={task.assigneeBotId ?? ""}
                      disabled={busy !== null}
                      onChange={(e) =>
                        void act("assign", async () => {
                          if (!e.target.value) return;
                          await api.assignTask(task.id, e.target.value);
                          notify("Assignee changed");
                        })
                      }
                    >
                      <option value="">Unassigned</option>
                      {activeBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Reviewer" hint="Must differ from the assignee unless review is waived.">
                    <select
                      className="ui-input"
                      value={task.reviewerBotId ?? ""}
                      disabled={busy !== null}
                      onChange={(e) =>
                        void act("reviewer", async () => {
                          try {
                            await api.updateTask(task.id, { reviewerBotId: e.target.value || null });
                            notify("Reviewer updated");
                          } catch (err) {
                            notify(err instanceof ApiError ? err.message : "Could not set the reviewer.");
                            throw err;
                          }
                        })
                      }
                    >
                      <option value="">Auto-select reviewer</option>
                      {activeBots
                        .filter((b) => b.id !== task.assigneeBotId)
                        .map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                    </select>
                  </Field>
                </div>
                <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={task.waiveReview}
                    disabled={busy !== null}
                    onChange={(e) =>
                      void act("waive", async () => {
                        await api.updateTask(task.id, { waiveReview: e.target.checked });
                      })
                    }
                  />
                  Waive peer review for this task
                </label>
              </div>
            </section>

            {detail.children.length > 0 ? (
              <section className="rounded-2xl border border-hairline bg-card p-4">
                <h2 className="mb-2 text-[13px] font-semibold text-ink">Subtasks ({detail.children.length})</h2>
                <div className="flex flex-col gap-1.5">
                  {detail.children.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedId(c.id)}
                      className="flex items-center gap-2 rounded-xl border border-hairline bg-app px-3 py-2 text-start hover:bg-ink/[0.04]"
                    >
                      <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{c.title}</span>
                      <span className="truncate text-[11px] text-ink-tertiary">{botName(c.assigneeBotId)}</span>
                      <StatusChip status={c.status} />
                    </button>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="rounded-2xl border border-hairline bg-card p-4">
              <h2 className="mb-2 text-[13px] font-semibold text-ink">Agent selection</h2>
              {detail.assignments.length > 0 ? (
                <div className="mb-2 flex flex-col gap-1 text-[12px]">
                  {detail.assignments
                    .filter((a) => a.chosen)
                    .slice(0, 3)
                    .map((a) => (
                      <div key={a.id} className="rounded-lg bg-app px-2.5 py-1.5">
                        <span className="font-medium text-ink">{botName(a.botId)}</span>
                        <span className="text-ink-tertiary"> was chosen: {a.reasons.join("; ") || "best score"}</span>
                      </div>
                    ))}
                </div>
              ) : (
                <p className="mb-2 text-[12px] text-ink-tertiary">No recorded selection yet. Plan the goal or pick an assignee manually.</p>
              )}
              {detail.candidates.length > 0 && !["running", "review"].includes(task.status) ? (
                <div className="flex flex-col gap-1.5">
                  {detail.candidates.slice(0, 5).map((cand) => (
                    <div key={cand.botId} className="flex items-start gap-2 rounded-xl border border-hairline bg-app px-2.5 py-2">
                      <Avatar name={cand.name} color={bots.find((b) => b.id === cand.botId)?.avatarColor ?? "blue"} size={24} />
                      <div className="min-w-0 flex-1 text-[12px]">
                        <div className="text-ink">
                          {cand.name} <span className="text-ink-tertiary">· score {cand.score}</span>
                        </div>
                        <div className="text-[11px] leading-[16px] text-ink-tertiary">{cand.reasons.join("; ") || "No matching signals"}</div>
                      </div>
                      {task.assigneeBotId !== cand.botId ? (
                        <button
                          type="button"
                          className="ui-button ui-button-sm"
                          disabled={busy !== null}
                          onClick={() =>
                            void act("assign", async () => {
                              await api.assignTask(task.id, cand.botId);
                              notify(`Assigned to ${cand.name}`);
                            })
                          }
                        >
                          Assign
                        </button>
                      ) : (
                        <span className="text-[11px] text-success">Current</span>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}
            </section>

            <section className="rounded-2xl border border-hairline bg-card p-4">
              <h2 className="mb-2 text-[13px] font-semibold text-ink">Peer review</h2>
              {detail.reviews.length === 0 ? <p className="text-[12px] text-ink-tertiary">No reviews yet.</p> : null}
              <div className="flex flex-col gap-2">
                {detail.reviews.map((r) => (
                  <div key={r.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[11px] font-medium",
                          r.verdict === "pass" ? "bg-success/15 text-success" : r.verdict === "rework" ? "bg-warning/15 text-warning" : "bg-danger/10 text-danger",
                        )}
                      >
                        {r.verdict}
                      </span>
                      <span className="text-ink-tertiary">{r.reviewerBotId ? botName(r.reviewerBotId) : "You"} · {new Date(r.createdAt).toLocaleString()}</span>
                    </div>
                    {r.comments ? <p className="mt-1 whitespace-pre-wrap text-ink-secondary">{r.comments}</p> : null}
                    {r.rubric && Object.keys(r.rubric).length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {Object.entries(r.rubric).map(([k, v]) => (
                          <span key={k} className="ui-chip h-6 px-2 text-[11px]">
                            {k}: {v}/5
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
              {["review", "done"].includes(task.status) ? (
                <div className="mt-3 border-t border-hairline pt-3">
                  <Field label="Owner review note" hint="Record your own verdict. Rework sends the task back with these comments.">
                    <textarea
                      className="ui-input min-h-[60px] resize-y"
                      value={reviewComments}
                      onChange={(e) => setReviewComments(e.target.value)}
                      placeholder="What should change, or why is this good?"
                      dir="auto"
                    />
                  </Field>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="ui-button ui-button-sm ui-button-primary"
                      disabled={busy !== null}
                      onClick={() =>
                        void act("approve", async () => {
                          await api.addTaskReview(task.id, { verdict: "pass", comments: reviewComments });
                          setReviewComments("");
                          notify("Task approved");
                        })
                      }
                    >
                      <Check size={14} /> Approve
                    </button>
                    <button
                      type="button"
                      className="ui-button ui-button-sm"
                      disabled={busy !== null || !reviewComments.trim()}
                      onClick={() =>
                        void act("rework", async () => {
                          await api.addTaskReview(task.id, { verdict: "rework", comments: reviewComments });
                          setReviewComments("");
                          notify("Rework requested");
                        })
                      }
                    >
                      <RotateCcw size={14} /> Request rework
                    </button>
                    <button
                      type="button"
                      className="ui-button ui-button-sm text-danger"
                      disabled={busy !== null}
                      onClick={() =>
                        void act("fail", async () => {
                          await api.addTaskReview(task.id, { verdict: "fail", comments: reviewComments });
                          setReviewComments("");
                          notify("Task marked failed");
                        })
                      }
                    >
                      <X size={14} /> Fail
                    </button>
                  </div>
                </div>
              ) : null}
            </section>

            {detail.handoffs.length > 0 ? (
              <section className="rounded-2xl border border-hairline bg-card p-4">
                <h2 className="mb-2 text-[13px] font-semibold text-ink">Handoffs</h2>
                <div className="flex flex-col gap-1.5 text-[12px]">
                  {detail.handoffs.map((h) => (
                    <div key={h.id} className="rounded-xl border border-hairline bg-app px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">{h.mode === "delegate" ? "Delegation" : "Handoff"}</span>
                        <span className="text-ink-secondary">
                          {botName(h.fromBotId)} → {botName(h.toBotId)}
                        </span>
                        <span className="ms-auto text-[11px] text-ink-tertiary">{h.status}</span>
                        {h.status === "offered" ? (
                          <span className="flex gap-1">
                            <button
                              type="button"
                              className="ui-button ui-button-sm"
                              onClick={() =>
                                void act("accept", async () => {
                                  await api.acceptHandoff(h.id);
                                  notify("Handoff accepted");
                                })
                              }
                            >
                              Accept
                            </button>
                            <button
                              type="button"
                              className="ui-button ui-button-sm"
                              onClick={() =>
                                void act("decline", async () => {
                                  await api.declineHandoff(h.id);
                                  notify("Handoff declined");
                                })
                              }
                            >
                              Decline
                            </button>
                          </span>
                        ) : null}
                      </div>
                      {h.result ? <p className="mt-1 whitespace-pre-wrap text-ink-secondary">{h.result.slice(0, 400)}</p> : null}
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="rounded-2xl border border-hairline bg-card p-4">
              <h2 className="mb-2 text-[13px] font-semibold text-ink">Checkpoints ({detail.checkpoints.length})</h2>
              {detail.checkpoints.length === 0 ? (
                <p className="text-[12px] text-ink-tertiary">Checkpoints are saved at each step once the task runs.</p>
              ) : (
                <div className="flex flex-col gap-1 text-[12px]">
                  {detail.checkpoints.slice(0, 12).map((cp) => (
                    <div key={cp.id} className="flex items-center gap-2 rounded-lg bg-app px-2.5 py-1.5">
                      <span className="font-mono text-[11px] text-ink-secondary">{cp.step}</span>
                      <span className="ms-auto text-[11px] text-ink-tertiary">{new Date(cp.createdAt).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {goalOpen ? (
        <GoalDialog
          onClose={() => setGoalOpen(false)}
          onCreated={(created) => {
            setGoalOpen(false);
            setSelectedId(created.id);
            setStatusFilter("");
            void loadTasks();
            notify("Goal created. Use Plan with Chief to split it.");
          }}
        />
      ) : null}

      {confirm ? (
        <ConfirmDialog
          title={confirm.title}
          message={confirm.message}
          confirmLabel={confirm.label}
          danger={confirm.danger}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const action = confirm.action;
            setConfirm(null);
            void action()
              .catch((err) => notify(err instanceof ApiError ? err.message : "That action failed."))
              .finally(() => {
                void loadTasks();
                void loadDetail(selectedId);
              });
          }}
        />
      ) : null}
    </section>
  );
}
