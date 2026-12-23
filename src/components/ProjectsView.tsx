import { useCallback, useEffect, useState } from "react";
import { CalendarDays, FileText, FolderKanban, MessageSquare, Plus, RefreshCw, Trash2, Users } from "lucide-react";
import type { ActivityEvent, Artifact, Bot, Project, ProjectSummary, Thread } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

const STATUSES: Project["status"][] = ["active", "paused", "completed", "archived"];

function dateInput(ms: number | null | undefined): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDate(value: string): number | null {
  if (!value) return null;
  const t = new Date(`${value}T12:00:00`).getTime();
  return Number.isFinite(t) ? t : null;
}

export function ProjectsView({
  bots,
  refreshKey,
  notify,
  onOpenThread,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (m: string) => void;
  onOpenThread: (botId: string, threadId: string) => void;
}) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ project: Project; threads: Thread[]; tasks: any[]; artifacts: Artifact[]; activity: { items: ActivityEvent[]; total: number } } | null>(null);
  const [tab, setTab] = useState<"overview" | "agents" | "threads" | "tasks" | "files" | "instructions" | "knowledge" | "deadlines">("overview");
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", instructions: "", ownerBotId: "", deadline: "" });
  const [newAgent, setNewAgent] = useState("");
  const [newThread, setNewThread] = useState({ botId: "", title: "" });
  const [newTask, setNewTask] = useState({ title: "", objective: "", assigneeBotId: "", due: "" });
  const [newKnowledge, setNewKnowledge] = useState({ title: "", content: "" });
  const [edit, setEdit] = useState({ name: "", description: "", instructions: "", status: "active", deadline: "", ownerBotId: "" });
  const [editDirty, setEditDirty] = useState(false);
  const [allArtifacts, setAllArtifacts] = useState<Artifact[]>([]);
  const [addArtifactId, setAddArtifactId] = useState("");

  const loadList = useCallback(async () => {
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
      setSelectedId((cur) => cur ?? res.projects[0]?.id ?? null);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load projects.");
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const loadDetail = useCallback(
    async (id: string) => {
      try {
        const res = await api.getProject(id);
        setDetail(res);
        if (!editDirty) {
          setEdit({
            name: res.project.name,
            description: res.project.description,
            instructions: res.project.instructions,
            status: res.project.status,
            deadline: dateInput(res.project.deadlineAt),
            ownerBotId: res.project.ownerBotId ?? "",
          });
        }
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not load the project.");
      }
    },
    [editDirty, notify],
  );

  useEffect(() => {
    void loadList();
  }, [loadList, refreshKey]);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail, refreshKey]);

  useEffect(() => {
    if (tab === "files") {
      api
        .listArtifacts({ limit: 200 })
        .then((res) => setAllArtifacts(res.artifacts))
        .catch(() => undefined);
    }
  }, [tab, refreshKey]);

  async function createProject() {
    if (!form.name.trim()) {
      notify("Enter a project name.");
      return;
    }
    try {
      const res = await api.createProject({
        name: form.name.trim(),
        description: form.description.trim(),
        instructions: form.instructions.trim(),
        ownerBotId: form.ownerBotId || null,
        deadlineAt: parseDate(form.deadline),
      });
      setShowCreate(false);
      setForm({ name: "", description: "", instructions: "", ownerBotId: "", deadline: "" });
      await loadList();
      setSelectedId(res.project.id);
      notify("Project created");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the project.");
    }
  }

  async function saveEdit() {
    if (!detail) return;
    try {
      await api.updateProject(detail.project.id, {
        name: edit.name.trim(),
        description: edit.description.trim(),
        instructions: edit.instructions,
        status: edit.status as Project["status"],
        deadlineAt: parseDate(edit.deadline),
        ownerBotId: edit.ownerBotId || null,
      });
      setEditDirty(false);
      notify("Project saved");
      await loadList();
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not save the project.");
    }
  }

  async function archiveProject() {
    if (!detail) return;
    try {
      await api.updateProject(detail.project.id, { status: "archived" });
      notify("Project archived");
      await loadList();
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not archive the project.");
    }
  }

  async function deleteProject() {
    if (!detail) return;
    try {
      await api.deleteProject(detail.project.id);
      setDetail(null);
      setSelectedId(null);
      await loadList();
      notify("Project record deleted. Its folder stays on disk.");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not delete the project.");
    }
  }

  async function addAgent() {
    if (!detail || !newAgent) return;
    try {
      await api.addProjectAgent(detail.project.id, newAgent);
      setNewAgent("");
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not add the agent.");
    }
  }

  async function removeAgent(botId: string) {
    if (!detail) return;
    try {
      await api.removeProjectAgent(detail.project.id, botId);
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not remove the agent.");
    }
  }

  async function createThread() {
    if (!detail || !newThread.botId) return;
    try {
      const res = await api.addProjectThread(detail.project.id, { botId: newThread.botId, title: newThread.title.trim() || undefined });
      setNewThread({ botId: "", title: "" });
      await loadDetail(detail.project.id);
      onOpenThread(newThread.botId, res.thread.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the thread.");
    }
  }

  async function removeThread(threadId: string) {
    if (!detail) return;
    try {
      await api.removeProjectThread(detail.project.id, threadId);
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not remove the thread.");
    }
  }

  async function createTask() {
    if (!detail || !newTask.title.trim()) return;
    try {
      await api.createProjectTask(detail.project.id, {
        title: newTask.title.trim(),
        objective: newTask.objective.trim(),
        assigneeBotId: newTask.assigneeBotId || null,
        dueAt: parseDate(newTask.due),
      });
      setNewTask({ title: "", objective: "", assigneeBotId: "", due: "" });
      await loadDetail(detail.project.id);
      notify("Task added to the project");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the task.");
    }
  }

  async function removeTask(taskId: string) {
    if (!detail) return;
    try {
      await api.removeProjectTask(detail.project.id, taskId);
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not remove the task from the project.");
    }
  }

  async function addArtifact() {
    if (!detail || !addArtifactId) return;
    try {
      await api.addProjectArtifact(detail.project.id, addArtifactId);
      setAddArtifactId("");
      await loadDetail(detail.project.id);
      notify("Artifact linked to the project");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not link the artifact.");
    }
  }

  async function removeArtifact(artifactId: string) {
    if (!detail) return;
    try {
      await api.removeProjectArtifact(detail.project.id, artifactId);
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not unlink the artifact.");
    }
  }

  async function addKnowledge() {
    if (!detail || (!newKnowledge.title.trim() && !newKnowledge.content.trim())) return;
    try {
      await api.addProjectKnowledge(detail.project.id, { title: newKnowledge.title.trim(), content: newKnowledge.content.trim() });
      setNewKnowledge({ title: "", content: "" });
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not add the knowledge note.");
    }
  }

  async function removeKnowledge(knowledgeId: string) {
    if (!detail) return;
    try {
      await api.removeProjectKnowledge(detail.project.id, knowledgeId);
      await loadDetail(detail.project.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not remove the note.");
    }
  }

  function botName(id: string | null): string {
    if (!id) return "Unassigned";
    return bots.find((b) => b.id === id)?.name ?? "Unknown bot";
  }

  const openTasks = detail ? detail.tasks.filter((t) => !["done", "failed", "cancelled"].includes(t.status)) : [];
  const nextDeadline = detail?.project.deadlineAt ?? null;
  const activeBots = bots.filter((b) => !b.deletedAt);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-app">
      <header className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 py-3">
        <FolderKanban size={17} className="text-ink-tertiary" />
        <h1 className="text-[15px] font-semibold text-ink">Projects</h1>
        <span className="text-[12px] text-ink-tertiary">One workspace for agents, threads, tasks, files and knowledge.</span>
        <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void loadList()} title="Refresh">
          <RefreshCw size={13} /> Refresh
        </button>
        <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => setShowCreate((v) => !v)}>
          <Plus size={13} /> New project
        </button>
      </header>

      {showCreate ? (
        <div className="shrink-0 border-b border-hairline bg-card px-4 py-3">
          <div className="grid gap-2 md:grid-cols-2">
            <input className="ui-input" placeholder="Project name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <select className="ui-input" value={form.ownerBotId} onChange={(e) => setForm({ ...form, ownerBotId: e.target.value })}>
              <option value="">Owner bot (optional)</option>
              {activeBots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            <input className="ui-input md:col-span-2" placeholder="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <textarea
              className="ui-input min-h-[70px] md:col-span-2"
              placeholder="Project instructions (sent to member bots in every project turn)"
              value={form.instructions}
              onChange={(e) => setForm({ ...form, instructions: e.target.value })}
            />
            <label className="text-[12px] text-ink-secondary">
              Deadline
              <input type="date" className="ui-input mt-1" value={form.deadline} onChange={(e) => setForm({ ...form, deadline: e.target.value })} />
            </label>
            <div className="flex items-end gap-2">
              <button type="button" className="ui-button ui-button-primary" onClick={() => void createProject()}>
                Create project
              </button>
              <button type="button" className="ui-button" onClick={() => setShowCreate(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <aside className="w-[230px] shrink-0 overflow-y-auto border-e border-hairline p-2 max-md:w-[180px]">
          {loading ? <p className="p-2 text-[12px] text-ink-tertiary">Loading…</p> : null}
          {!loading && projects.length === 0 ? (
            <p className="p-2 text-[12px] text-ink-tertiary">No projects yet. Create one to group work.</p>
          ) : null}
          <div className="flex flex-col gap-1">
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  setEditDirty(false);
                  setSelectedId(p.id);
                }}
                className={`rounded-lg px-2.5 py-2 text-start ${p.id === selectedId ? "bg-ink/[0.08]" : "hover:bg-ink/[0.05]"}`}
              >
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{p.name}</span>
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${p.status === "active" ? "bg-success/15 text-success" : "bg-ink/[0.08] text-ink-tertiary"}`}>
                    {p.status}
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] text-ink-tertiary">
                  {p.openTasks} open · {p.threadCount} threads · {p.artifactCount} files
                </div>
              </button>
            ))}
          </div>
        </aside>

        <section className="min-w-0 flex-1 overflow-y-auto p-4">
          {!detail ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <FolderKanban size={28} className="text-ink-tertiary" />
              <p className="mt-2 text-[13px] text-ink-secondary">Select a project or create a new one.</p>
            </div>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <h2 className="text-[18px] font-semibold tracking-[-0.01em] text-ink">{detail.project.name}</h2>
                <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink-secondary">{detail.project.status}</span>
                <div className="ms-auto flex flex-wrap gap-1.5">
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void archiveProject()}>
                    Archive
                  </button>
                  <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => void deleteProject()}>
                    <Trash2 size={12} /> Delete record
                  </button>
                </div>
              </div>
              <div className="mb-3 flex flex-wrap gap-1 border-b border-hairline pb-2">
                {(
                  [
                    ["overview", "Overview"],
                    ["agents", `Agents (${detail.project.memberBotIds.length})`],
                    ["threads", `Threads (${detail.threads.length})`],
                    ["tasks", `Tasks (${detail.tasks.length})`],
                    ["files", `Files (${detail.artifacts.length})`],
                    ["instructions", "Instructions"],
                    ["knowledge", `Knowledge (${detail.project.knowledge.length})`],
                    ["deadlines", "Deadlines"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`rounded-lg px-2.5 py-1 text-[12px] ${tab === id ? "bg-ink/[0.08] font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.05]"}`}
                    onClick={() => setTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {tab === "overview" ? (
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="rounded-xl border border-hairline bg-card p-3">
                    <h3 className="text-[12px] font-medium text-ink-secondary">Health</h3>
                    <ul className="mt-2 flex flex-col gap-1 text-[12px] text-ink">
                      <li>Status: {detail.project.status}</li>
                      <li>Open tasks: {openTasks.length} of {detail.tasks.length}</li>
                      <li>Threads: {detail.threads.length}</li>
                      <li>Files: {detail.artifacts.length}</li>
                      <li>Agents: {detail.project.memberBotIds.length}</li>
                    </ul>
                  </div>
                  <div className="rounded-xl border border-hairline bg-card p-3">
                    <h3 className="flex items-center gap-1 text-[12px] font-medium text-ink-secondary">
                      <CalendarDays size={12} /> Next deadline
                    </h3>
                    <p className="mt-2 text-[13px] text-ink">{nextDeadline ? new Date(nextDeadline).toLocaleString() : "No deadline set"}</p>
                    <p className="mt-1 text-[11px] text-ink-tertiary">Open the Deadlines tab to change it.</p>
                  </div>
                  <div className="rounded-xl border border-hairline bg-card p-3">
                    <h3 className="text-[12px] font-medium text-ink-secondary">Open tasks</h3>
                    {openTasks.length === 0 ? <p className="mt-1 text-[12px] text-ink-tertiary">No open tasks.</p> : null}
                    <ul className="mt-1 flex flex-col gap-1 text-[12px] text-ink">
                      {openTasks.slice(0, 6).map((t: any) => (
                        <li key={t.id} className="flex justify-between gap-2">
                          <span className="truncate">{t.title}</span>
                          <span className="shrink-0 text-ink-tertiary">{t.status}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="rounded-xl border border-hairline bg-card p-3">
                    <h3 className="text-[12px] font-medium text-ink-secondary">Recent files</h3>
                    {detail.artifacts.length === 0 ? <p className="mt-1 text-[12px] text-ink-tertiary">No project files yet.</p> : null}
                    <ul className="mt-1 flex flex-col gap-1 text-[12px] text-ink">
                      {detail.artifacts.slice(0, 6).map((a) => (
                        <li key={a.id} className="flex items-center gap-1.5">
                          <FileText size={12} className="text-ink-tertiary" />
                          <span className="truncate">{a.name}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="rounded-xl border border-hairline bg-card p-3 md:col-span-2">
                    <h3 className="text-[12px] font-medium text-ink-secondary">Project folder</h3>
                    <p className="mt-1 break-all font-mono text-[11.5px] text-ink-secondary">{detail.project.folderPath}</p>
                    <p className="mt-1 text-[11px] text-ink-tertiary">Agents in this project can list files in this folder with list_project_files. The path is relative to the OpenCrew data folder.</p>
                  </div>
                </div>
              ) : null}

              {tab === "agents" ? (
                <div>
                  <div className="mb-3 flex flex-wrap gap-2">
                    <select className="ui-input max-w-[220px]" value={newAgent} onChange={(e) => setNewAgent(e.target.value)}>
                      <option value="">Add a bot…</option>
                      {activeBots
                        .filter((b) => !detail.project.memberBotIds.includes(b.id))
                        .map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name} {b.role ? `— ${b.role}` : ""}
                          </option>
                        ))}
                    </select>
                    <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void addAgent()} disabled={!newAgent}>
                      <Users size={13} /> Add agent
                    </button>
                  </div>
                  {detail.project.memberBotIds.length === 0 ? <p className="text-[12px] text-ink-tertiary">No agents yet. Project instructions reach member bots only.</p> : null}
                  <ul className="flex flex-col gap-1.5">
                    {detail.project.memberBotIds.map((id) => (
                      <li key={id} className="flex items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                        <span className="font-medium text-ink">{botName(id)}</span>
                        {detail.project.ownerBotId === id ? <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] text-accent">owner</span> : null}
                        <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void removeAgent(id)}>
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {tab === "threads" ? (
                <div>
                  <div className="mb-3 flex flex-wrap gap-2">
                    <select className="ui-input max-w-[180px]" value={newThread.botId} onChange={(e) => setNewThread({ ...newThread, botId: e.target.value })}>
                      <option value="">Choose a bot…</option>
                      {activeBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                    <input className="ui-input max-w-[220px]" placeholder="Thread title" value={newThread.title} onChange={(e) => setNewThread({ ...newThread, title: e.target.value })} />
                    <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void createThread()} disabled={!newThread.botId}>
                      <MessageSquare size={13} /> New project thread
                    </button>
                  </div>
                  {detail.threads.length === 0 ? <p className="text-[12px] text-ink-tertiary">No threads in this project yet.</p> : null}
                  <ul className="flex flex-col gap-1.5">
                    {detail.threads.map((t) => (
                      <li key={t.id} className="flex items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                        <MessageSquare size={13} className="text-ink-tertiary" />
                        <span className="min-w-0 flex-1 truncate font-medium text-ink">{t.title}</span>
                        <span className="text-ink-tertiary">{botName(t.botId)}</span>
                        <button type="button" className="ui-button ui-button-sm" onClick={() => onOpenThread(t.botId, t.id)}>
                          Open
                        </button>
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void removeThread(t.id)}>
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {tab === "tasks" ? (
                <div>
                  <div className="mb-3 grid gap-2 md:grid-cols-2">
                    <input className="ui-input" placeholder="Task title" value={newTask.title} onChange={(e) => setNewTask({ ...newTask, title: e.target.value })} />
                    <select className="ui-input" value={newTask.assigneeBotId} onChange={(e) => setNewTask({ ...newTask, assigneeBotId: e.target.value })}>
                      <option value="">Unassigned</option>
                      {activeBots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                    <input className="ui-input" placeholder="Objective" value={newTask.objective} onChange={(e) => setNewTask({ ...newTask, objective: e.target.value })} />
                    <div className="flex gap-2">
                      <input type="date" className="ui-input" value={newTask.due} onChange={(e) => setNewTask({ ...newTask, due: e.target.value })} />
                      <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void createTask()} disabled={!newTask.title.trim()}>
                        <Plus size={13} /> Add task
                      </button>
                    </div>
                  </div>
                  {detail.tasks.length === 0 ? <p className="text-[12px] text-ink-tertiary">No tasks yet.</p> : null}
                  <ul className="flex flex-col gap-1.5">
                    {detail.tasks.map((t: any) => (
                      <li key={t.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                        <span className="min-w-0 flex-1 truncate font-medium text-ink">{t.title}</span>
                        <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink-secondary">{t.status}</span>
                        <span className="text-ink-tertiary">{botName(t.assigneeBotId)}</span>
                        {t.dueAt ? <span className="text-ink-tertiary">Due {new Date(t.dueAt).toLocaleDateString()}</span> : null}
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void removeTask(t.id)}>
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {tab === "files" ? (
                <div>
                  <div className="mb-3 flex flex-wrap gap-2">
                    <select className="ui-input max-w-[280px]" value={addArtifactId} onChange={(e) => setAddArtifactId(e.target.value)}>
                      <option value="">Link an existing artifact…</option>
                      {allArtifacts
                        .filter((a) => a.projectId !== detail.project.id)
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} ({a.kind})
                          </option>
                        ))}
                    </select>
                    <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void addArtifact()} disabled={!addArtifactId}>
                      Link file
                    </button>
                  </div>
                  {detail.artifacts.length === 0 ? <p className="text-[12px] text-ink-tertiary">No files linked. Upload files in the Artifacts hub or let agents publish them.</p> : null}
                  <ul className="flex flex-col gap-1.5">
                    {detail.artifacts.map((a) => (
                      <li key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                        <FileText size={13} className="text-ink-tertiary" />
                        <span className="min-w-0 flex-1 truncate font-medium text-ink">{a.name}</span>
                        <span className="text-ink-tertiary">{a.kind}</span>
                        <a className="ui-button ui-button-sm" href={api.artifactDownloadUrl(a.id)}>
                          Download
                        </a>
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void removeArtifact(a.id)}>
                          Unlink
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {tab === "instructions" ? (
                <div className="flex flex-col gap-3">
                  <label className="text-[12px] font-medium text-ink-secondary">
                    Name
                    <input
                      className="ui-input mt-1"
                      value={edit.name}
                      onChange={(e) => {
                        setEdit({ ...edit, name: e.target.value });
                        setEditDirty(true);
                      }}
                    />
                  </label>
                  <label className="text-[12px] font-medium text-ink-secondary">
                    Description
                    <input
                      className="ui-input mt-1"
                      value={edit.description}
                      onChange={(e) => {
                        setEdit({ ...edit, description: e.target.value });
                        setEditDirty(true);
                      }}
                    />
                  </label>
                  <label className="text-[12px] font-medium text-ink-secondary">
                    Project instructions
                    <span className="mt-0.5 block text-[11px] font-normal text-ink-tertiary">Sent to every member bot on turns in project threads.</span>
                    <textarea
                      className="ui-input mt-1 min-h-[180px] font-mono text-[12.5px]"
                      value={edit.instructions}
                      onChange={(e) => {
                        setEdit({ ...edit, instructions: e.target.value });
                        setEditDirty(true);
                      }}
                    />
                  </label>
                  <div className="flex items-center gap-2">
                    <button type="button" className="ui-button ui-button-primary" onClick={() => void saveEdit()} disabled={!editDirty}>
                      Save project
                    </button>
                    {!editDirty ? <span className="text-[12px] text-ink-tertiary">Saved</span> : <span className="text-[12px] text-warning">Unsaved changes</span>}
                  </div>
                </div>
              ) : null}

              {tab === "knowledge" ? (
                <div>
                  <div className="mb-3 rounded-xl border border-hairline bg-card p-3">
                    <input className="ui-input mb-2" placeholder="Knowledge title" value={newKnowledge.title} onChange={(e) => setNewKnowledge({ ...newKnowledge, title: e.target.value })} />
                    <textarea
                      className="ui-input mb-2 min-h-[80px]"
                      placeholder="Notes that member bots can recall in this project (no secrets)."
                      value={newKnowledge.content}
                      onChange={(e) => setNewKnowledge({ ...newKnowledge, content: e.target.value })}
                    />
                    <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void addKnowledge()}>
                      Add knowledge
                    </button>
                  </div>
                  {detail.project.knowledge.length === 0 ? <p className="text-[12px] text-ink-tertiary">No knowledge notes yet. Notes are recalled by member bots when a turn matches their words.</p> : null}
                  <ul className="flex flex-col gap-1.5">
                    {detail.project.knowledge.map((k) => (
                      <li key={k.id} className="rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-ink">{k.title}</span>
                          <span className="text-[11px] text-ink-tertiary">{k.refType}</span>
                          <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void removeKnowledge(k.id)}>
                            Remove
                          </button>
                        </div>
                        {k.content ? <p className="mt-1 whitespace-pre-wrap text-ink-secondary">{k.content.slice(0, 400)}</p> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {tab === "deadlines" ? (
                <div className="flex max-w-md flex-col gap-3">
                  <label className="text-[12px] font-medium text-ink-secondary">
                    Project deadline
                    <input
                      type="date"
                      className="ui-input mt-1"
                      value={edit.deadline}
                      onChange={(e) => {
                        setEdit({ ...edit, deadline: e.target.value });
                        setEditDirty(true);
                      }}
                    />
                  </label>
                  <label className="text-[12px] font-medium text-ink-secondary">
                    Status
                    <select
                      className="ui-input mt-1"
                      value={edit.status}
                      onChange={(e) => {
                        setEdit({ ...edit, status: e.target.value });
                        setEditDirty(true);
                      }}
                    >
                      {STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="flex items-center gap-2">
                    <button type="button" className="ui-button ui-button-primary" onClick={() => void saveEdit()} disabled={!editDirty}>
                      Save deadlines
                    </button>
                    {editDirty ? <span className="text-[12px] text-warning">Unsaved changes</span> : null}
                  </div>
                  <div>
                    <h3 className="mb-1 text-[12px] font-medium text-ink-secondary">Task due dates</h3>
                    {detail.tasks.filter((t: any) => t.dueAt).length === 0 ? <p className="text-[12px] text-ink-tertiary">No task due dates set.</p> : null}
                    <ul className="flex flex-col gap-1 text-[12px]">
                      {detail.tasks
                        .filter((t: any) => t.dueAt)
                        .map((t: any) => (
                          <li key={t.id} className="flex justify-between gap-2">
                            <span className="truncate">{t.title}</span>
                            <span className="shrink-0 text-ink-tertiary">{new Date(t.dueAt).toLocaleDateString()}</span>
                          </li>
                        ))}
                    </ul>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
