import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot as BotIcon,
  CheckCircle2,
  Columns3,
  Copy,
  Download,
  KeyRound,
  Map as MapIcon,
  Network,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Volume2,
  Workflow,
  X,
} from "lucide-react";
import type { Bot, SpeechPreview } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { playPreview, stopSpeech } from "@/lib/speech";

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function fmtTime(ts: number | null | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "—";
}

function fmtUsd(n: number): string {
  const v = Number(n) || 0;
  if (v === 0) return "$0.0000";
  if (v < 0.01) return `$${v.toFixed(6)}`;
  return `$${v.toFixed(4)}`;
}

function copyText(text: string, notify: (m: string) => void, label = "Copied") {
  navigator.clipboard
    .writeText(text)
    .then(() => notify(label))
    .catch(() => notify("Could not copy. Select the text and copy it."));
}

const WORKSPACE_TABS = [
  { id: "channels", label: "Channels", icon: <Workflow size={14} /> },
  { id: "board", label: "Team Board", icon: <Columns3 size={14} /> },
  { id: "map", label: "Team Map", icon: <MapIcon size={14} /> },
  { id: "graph", label: "Bot Graph", icon: <Network size={14} /> },
  { id: "costs", label: "Costs", icon: <Download size={14} /> },
  { id: "botapi", label: "Bot API", icon: <KeyRound size={14} /> },
  { id: "voice", label: "Voice & Dictation", icon: <Volume2 size={14} /> },
];

export function WorkspaceView({
  bots,
  refreshKey,
  notify,
  initialTab,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
  initialTab?: string;
}) {
  const [tab, setTab] = useState(() => (WORKSPACE_TABS.some((t) => t.id === initialTab) ? String(initialTab) : "channels"));
  return (
    <section className="flex min-h-0 flex-1 flex-col bg-app" aria-label="Workspace">
      <header className="shrink-0 border-b border-hairline px-4 py-3 md:px-6">
        <h1 className="text-[19px] font-semibold tracking-[-0.01em] text-ink">Workspace</h1>
        <p className="mt-0.5 text-[12px] text-ink-tertiary">
          Channels and context, the shared Team Board, the live Team Map, cost visibility, scoped Bot API keys, and speech settings. All views read and change real data.
        </p>
        <div className="mt-3 flex flex-wrap gap-1" role="tablist" aria-label="Workspace sections">
          {WORKSPACE_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors",
                tab === t.id ? "bg-ink text-app" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
              )}
              onClick={() => setTab(t.id)}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6">
        {tab === "channels" ? <ChannelsTab bots={bots} refreshKey={refreshKey} notify={notify} /> : null}
        {tab === "board" ? <BoardTab bots={bots} refreshKey={refreshKey} notify={notify} /> : null}
        {tab === "map" ? <MapTab bots={bots} refreshKey={refreshKey} notify={notify} /> : null}
        {tab === "graph" ? <GraphTab refreshKey={refreshKey} notify={notify} /> : null}
        {tab === "costs" ? <CostsTab bots={bots} refreshKey={refreshKey} notify={notify} /> : null}
        {tab === "botapi" ? <BotApiTab bots={bots} refreshKey={refreshKey} notify={notify} /> : null}
        {tab === "voice" ? <VoiceTab bots={bots} refreshKey={refreshKey} notify={notify} /> : null}
      </div>
    </section>
  );
}

// ── Channels ─────────────────────────────────────────────────

const EMPTY_CHANNEL_FORM = {
  name: "",
  description: "",
  instructions: "",
  workingFolder: "",
  knowledgeScope: "none",
  knowledgeRef: "",
};

function ChannelsTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [channels, setChannels] = useState<any[]>([]);
  const [rooms, setRooms] = useState<any[]>([]);
  const [includeArchived, setIncludeArchived] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY_CHANNEL_FORM);
  const [edit, setEdit] = useState({ name: "", description: "", instructions: "", workingFolder: "", knowledgeScope: "none", knowledgeRef: "" });
  const [newRoomId, setNewRoomId] = useState("");
  const [kn, setKn] = useState({ kind: "memory", refId: "", label: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    try {
      const [ch, rm] = await Promise.all([api.listChannels(includeArchived), api.listRooms()]);
      setChannels(ch.channels);
      setRooms(rm.rooms);
      setError(null);
      setSelectedId((cur) => (cur && ch.channels.some((c: any) => c.id === cur) ? cur : (ch.channels[0]?.id ?? null)));
    } catch (err) {
      setError(errMsg(err, "Could not load channels."));
    }
  }, [includeArchived]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const selected = channels.find((c) => c.id === selectedId) ?? null;
  useEffect(() => {
    if (!selected) return;
    setEdit({
      name: selected.name ?? "",
      description: selected.description ?? "",
      instructions: selected.instructions ?? "",
      workingFolder: selected.workingFolder ?? "",
      knowledgeScope: selected.knowledgeScope ?? "none",
      knowledgeRef: selected.knowledgeRef ?? "",
    });
    setConfirmDelete(false);
  }, [selectedId, selected?.updatedAt]);

  async function run(fn: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errMsg(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  async function createChannel() {
    if (!form.name.trim()) {
      setError("A channel needs a name.");
      return;
    }
    await run(async () => {
      const res = await api.createChannel({
        name: form.name.trim(),
        description: form.description.trim(),
        instructions: form.instructions.trim(),
        workingFolder: form.workingFolder.trim(),
        knowledgeScope: form.knowledgeScope,
        knowledgeRef: form.knowledgeRef.trim(),
      });
      setForm(EMPTY_CHANNEL_FORM);
      await load();
      setSelectedId(res.channel.id);
      notify("Channel created");
    }, "Could not create the channel.");
  }

  async function saveChannel() {
    if (!selected) return;
    await run(async () => {
      const res = await api.updateChannel(selected.id, {
        name: edit.name.trim(),
        description: edit.description.trim(),
        instructions: edit.instructions.trim(),
        workingFolder: edit.workingFolder.trim(),
        knowledgeScope: edit.knowledgeScope,
        knowledgeRef: edit.knowledgeRef.trim(),
      });
      setChannels((prev) => prev.map((c) => (c.id === res.channel.id ? res.channel : c)));
      notify("Channel saved");
    }, "Could not save the channel.");
  }

  async function removeRoom(roomId: string) {
    if (!selected) return;
    await run(async () => {
      await api.removeChannelRoom(selected.id, roomId);
      await load();
    }, "Could not remove the room.");
  }

  async function addRoom() {
    if (!selected || !newRoomId) return;
    await run(async () => {
      await api.addChannelRoom(selected.id, newRoomId);
      setNewRoomId("");
      await load();
    }, "Could not add the room. A room can belong to one channel only.");
  }

  async function toggleMember(botId: string) {
    if (!selected) return;
    const cur: string[] = selected.memberIds ?? [];
    const next = cur.includes(botId) ? cur.filter((id) => id !== botId) : [...cur, botId];
    await run(async () => {
      const res = await api.setChannelMembers(selected.id, next);
      setChannels((prev) => prev.map((c) => (c.id === res.channel.id ? res.channel : c)));
    }, "Could not change channel members.");
  }

  async function addKnowledge() {
    if (!selected || !kn.refId.trim()) {
      setError("Add a reference id for the knowledge source.");
      return;
    }
    await run(async () => {
      await api.addChannelKnowledge(selected.id, { kind: kn.kind, refId: kn.refId.trim(), label: kn.label.trim() || kn.refId.trim() });
      setKn({ kind: kn.kind, refId: "", label: "" });
      await load();
    }, "Could not add the knowledge source.");
  }

  async function removeKnowledge(kind: string, refId: string) {
    if (!selected) return;
    await run(async () => {
      await api.removeChannelKnowledge(selected.id, kind, refId);
      await load();
    }, "Could not remove the knowledge source.");
  }

  async function archive(archived: boolean) {
    if (!selected) return;
    await run(async () => {
      await api.updateChannel(selected.id, { archived });
      await load();
      notify(archived ? "Channel archived" : "Channel restored");
    }, "Could not update the channel.");
  }

  async function deleteChannel() {
    if (!selected) return;
    await run(async () => {
      const res = await api.deleteChannel(selected.id);
      setSelectedId(null);
      await load();
      notify(`Channel deleted. Its rooms moved to ${res.movedRoomsTo ? "the default channel" : "General"}.`);
    }, "Could not delete the channel.");
  }

  const roomIds = new Set((selected?.rooms ?? []).map((r: any) => r.id));
  const availableRooms = rooms.filter((r) => !roomIds.has(r.id));

  return (
    <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
      <div className="flex flex-col gap-3">
        <div className="rounded-xl border border-hairline bg-card p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-[13px] font-medium text-ink">Channels</h2>
            <button type="button" className="ui-button ui-button-sm" onClick={() => void load()} title="Refresh">
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
          <label className="mb-2 flex items-center gap-2 text-[12px] text-ink-secondary">
            <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} /> Show archived
          </label>
          <div className="flex flex-col gap-1">
            {channels.length === 0 ? <p className="text-[12px] text-ink-tertiary">No channels yet.</p> : null}
            {channels.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setSelectedId(c.id)}
                className={cn(
                  "flex flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-start transition-colors",
                  selectedId === c.id ? "border-ink/30 bg-ink/[0.06]" : "border-transparent hover:bg-ink/[0.04]",
                  c.archived ? "opacity-60" : "",
                )}
              >
                <span className="flex w-full items-center gap-1.5">
                  <span className="truncate text-[13px] font-medium text-ink">{c.name}</span>
                  {c.isDefault ? <span className="rounded-full bg-ink/[0.08] px-1.5 py-0.5 text-[10px] text-ink-secondary">Default</span> : null}
                  {c.archived ? <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">Archived</span> : null}
                </span>
                <span className="text-[11px] text-ink-tertiary">
                  {c.rooms?.length ?? 0} room(s) · {c.memberIds?.length ?? 0} bot(s) · {c.workingFolder || "no folder"}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-hairline bg-card p-3">
          <h2 className="mb-2 text-[13px] font-medium text-ink">New channel</h2>
          <div className="flex flex-col gap-2">
            <input className="ui-input" placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Channel name" />
            <input className="ui-input" placeholder="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} aria-label="Channel description" />
            <textarea className="ui-input min-h-[64px]" placeholder="Channel instructions (added before room and bot instructions)" value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} aria-label="Channel instructions" />
            <input className="ui-input font-mono text-[12px]" placeholder="Working folder (e.g. workspace/ops)" value={form.workingFolder} onChange={(e) => setForm({ ...form, workingFolder: e.target.value })} aria-label="Working folder" />
            <div className="flex gap-2">
              <select className="ui-input" value={form.knowledgeScope} onChange={(e) => setForm({ ...form, knowledgeScope: e.target.value })} aria-label="Knowledge scope">
                <option value="none">No knowledge scope</option>
                <option value="memory">Memory</option>
                <option value="project">Project</option>
                <option value="vault">Vault</option>
              </select>
              <input className="ui-input" placeholder="Knowledge reference id" value={form.knowledgeRef} onChange={(e) => setForm({ ...form, knowledgeRef: e.target.value })} aria-label="Knowledge reference" disabled={form.knowledgeScope === "none"} />
            </div>
            <button type="button" className="ui-button ui-button-primary" onClick={() => void createChannel()} disabled={busy}>
              <Plus size={14} /> Create channel
            </button>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        {error ? (
          <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
            <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
          </div>
        ) : null}

        {!selected ? (
          <p className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">Select a channel to edit it.</p>
        ) : (
          <>
            <div className="rounded-xl border border-hairline bg-card p-4">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-medium text-ink">{selected.name}</h2>
                {selected.isDefault ? <span className="ui-chip h-6 px-2 text-[11px]">Default channel</span> : null}
                {selected.archived ? <span className="ui-chip h-6 px-2 text-[11px] text-warning">Archived</span> : null}
                <span className="me-auto" />
                <button type="button" className="ui-button ui-button-sm" onClick={() => void archive(!selected.archived)} disabled={busy}>
                  {selected.archived ? "Restore" : "Archive"}
                </button>
                {selected.isDefault ? null : confirmDelete ? (
                  <span className="flex items-center gap-1">
                    <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => void deleteChannel()} disabled={busy}>
                      <ShieldAlert size={13} /> Confirm delete
                    </button>
                    <button type="button" className="ui-button ui-button-sm" onClick={() => setConfirmDelete(false)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button type="button" className="ui-button ui-button-sm" onClick={() => setConfirmDelete(true)}>
                    <X size={13} /> Delete
                  </button>
                )}
              </div>
              <p className="mb-3 text-[12px] text-ink-tertiary">
                Rooms in this channel inherit these instructions. The working folder applies only to bots in the roster; an empty roster allows all bots.
              </p>
              <div className="grid gap-2 md:grid-cols-2">
                <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
                  Name
                  <input className="ui-input" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
                  Working folder
                  <input className="ui-input font-mono text-[12px]" value={edit.workingFolder} onChange={(e) => setEdit({ ...edit, workingFolder: e.target.value })} />
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-ink-secondary md:col-span-2">
                  Description
                  <input className="ui-input" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-ink-secondary md:col-span-2">
                  Instructions
                  <textarea className="ui-input min-h-[80px]" value={edit.instructions} onChange={(e) => setEdit({ ...edit, instructions: e.target.value })} />
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
                  Knowledge scope
                  <select className="ui-input" value={edit.knowledgeScope} onChange={(e) => setEdit({ ...edit, knowledgeScope: e.target.value })}>
                    <option value="none">none</option>
                    <option value="memory">memory</option>
                    <option value="project">project</option>
                    <option value="vault">vault</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
                  Knowledge reference id
                  <input className="ui-input" value={edit.knowledgeRef} onChange={(e) => setEdit({ ...edit, knowledgeRef: e.target.value })} disabled={edit.knowledgeScope === "none"} />
                </label>
              </div>
              <div className="mt-3">
                <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveChannel()} disabled={busy}>
                  <Save size={13} /> Save channel
                </button>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-xl border border-hairline bg-card p-4">
                <h3 className="mb-2 text-[13px] font-medium text-ink">Rooms</h3>
                <div className="mb-2 flex flex-col gap-1">
                  {(selected.rooms ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No rooms in this channel yet.</p> : null}
                  {(selected.rooms ?? []).map((r: any) => (
                    <div key={r.id} className="flex items-center gap-2 rounded-lg border border-hairline px-2.5 py-1.5 text-[12.5px]">
                      <span className="min-w-0 flex-1 truncate text-ink">{r.name}</span>
                      <button type="button" className="ui-icon-button h-6 w-6" onClick={() => void removeRoom(r.id)} aria-label={`Remove ${r.name} from channel`} title="Remove from channel">
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
                <div className="flex gap-2">
                  <select className="ui-input" value={newRoomId} onChange={(e) => setNewRoomId(e.target.value)} aria-label="Room to add">
                    <option value="">Choose a room…</option>
                    {availableRooms.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void addRoom()} disabled={!newRoomId || busy}>
                    <Plus size={13} /> Add
                  </button>
                </div>
                <p className="mt-2 text-[11.5px] text-ink-tertiary">A room belongs to one channel. Adding a room that is already assigned returns an error.</p>
              </div>

              <div className="rounded-xl border border-hairline bg-card p-4">
                <h3 className="mb-2 text-[13px] font-medium text-ink">Roster</h3>
                <p className="mb-2 text-[11.5px] text-ink-tertiary">Only roster bots receive this channel's instructions and working folder. Leave all unchecked to allow every bot.</p>
                <div className="flex flex-col gap-1">
                  {bots
                    .filter((b) => !b.deletedAt)
                    .map((b) => {
                      const checked = (selected.memberIds ?? []).includes(b.id);
                      return (
                        <label key={b.id} className="flex items-center gap-2 rounded-lg px-1.5 py-1 text-[12.5px] text-ink hover:bg-ink/[0.04]">
                          <input type="checkbox" checked={checked} onChange={() => void toggleMember(b.id)} disabled={busy} />
                          <BotIcon size={13} className="text-ink-tertiary" />
                          <span className="truncate">{b.name}</span>
                          {b.archived ? <span className="text-[10.5px] text-ink-tertiary">archived</span> : null}
                        </label>
                      );
                    })}
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-hairline bg-card p-4">
              <h3 className="mb-2 text-[13px] font-medium text-ink">Knowledge sources</h3>
              <div className="mb-2 flex flex-col gap-1">
                {(selected.knowledge ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No knowledge sources linked.</p> : null}
                {(selected.knowledge ?? []).map((k: any) => (
                  <div key={`${k.kind}:${k.refId}`} className="flex items-center gap-2 rounded-lg border border-hairline px-2.5 py-1.5 text-[12.5px]">
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px] text-ink-secondary">{k.kind}</span>
                    <span className="min-w-0 flex-1 truncate text-ink">{k.label || k.refId}</span>
                    <span className="truncate font-mono text-[11px] text-ink-tertiary">{k.refId}</span>
                    <button type="button" className="ui-icon-button h-6 w-6" onClick={() => void removeKnowledge(k.kind, k.refId)} aria-label={`Remove knowledge ${k.refId}`} title="Remove">
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                <select className="ui-input w-auto" value={kn.kind} onChange={(e) => setKn({ ...kn, kind: e.target.value })} aria-label="Knowledge kind">
                  <option value="memory">memory</option>
                  <option value="project">project</option>
                  <option value="vault">vault</option>
                </select>
                <input className="ui-input w-auto flex-1" placeholder="Reference id" value={kn.refId} onChange={(e) => setKn({ ...kn, refId: e.target.value })} aria-label="Knowledge reference id" />
                <input className="ui-input w-auto flex-1" placeholder="Label (optional)" value={kn.label} onChange={(e) => setKn({ ...kn, label: e.target.value })} aria-label="Knowledge label" />
                <button type="button" className="ui-button ui-button-sm" onClick={() => void addKnowledge()} disabled={busy}>
                  <Plus size={13} /> Add source
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── Team Board ───────────────────────────────────────────────

function BoardTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [board, setBoard] = useState<any | null>(null);
  const [assignee, setAssignee] = useState("");
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyTask, setBusyTask] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.teamBoard({ assigneeBotId: assignee || undefined, q: q.trim() || undefined });
      setBoard(res);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load the Team Board."));
    }
  }, [assignee, q]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function move(taskId: string, column: string, assigneeBotId?: string | null) {
    setBusyTask(taskId);
    setError(null);
    try {
      await api.moveBoardCard(taskId, { column, ...(assigneeBotId !== undefined ? { assigneeBotId } : {}) });
      await load();
      notify("Task moved");
    } catch (err) {
      setError(errMsg(err, "Could not move the card."));
    } finally {
      setBusyTask(null);
    }
  }

  const columns: any[] = board?.columns ?? [];
  const botOptions = board?.filters?.bots ?? bots.filter((b) => !b.deletedAt).map((b) => ({ id: b.id, name: b.name }));
  const botName = (id: string | null | undefined) => (id ? (botOptions.find((b: any) => b.id === id)?.name ?? "Bot") : "Unassigned");

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
          Assignee
          <select className="ui-input" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">All bots</option>
            {botOptions.map((b: any) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-[180px] flex-1 flex-col gap-1 text-[11.5px] text-ink-secondary">
          Search tasks
          <input className="ui-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Title or objective" />
        </label>
        <button type="button" className="ui-button ui-button-sm" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
        <span className="text-[12px] text-ink-tertiary">{board?.total ?? 0} task(s). Moving a card updates the real task.</span>
      </div>
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      <div className="grid gap-3 overflow-x-auto pb-2 md:grid-cols-3 xl:grid-cols-6">
        {columns.map((col: any) => {
          const idx = columns.findIndex((c: any) => c.key === col.key);
          return (
            <div key={col.key} className="flex min-w-[190px] flex-col gap-2 rounded-xl border border-hairline bg-card p-2">
              <div className="flex items-center justify-between px-1">
                <span className="text-[12.5px] font-medium text-ink">{col.label ?? col.key}</span>
                <span className="rounded-full bg-ink/[0.07] px-1.5 py-0.5 text-[10.5px] tabular-nums text-ink-secondary">{(col.cards ?? []).length}</span>
              </div>
              <div className="flex flex-col gap-2">
                {(col.cards ?? []).length === 0 ? <p className="px-1 pb-2 text-[11.5px] text-ink-tertiary">No tasks</p> : null}
                {(col.cards ?? []).map((card: any) => {
                  const cost = card.cost ?? {};
                  const prev = idx > 0 ? columns[idx - 1].key : null;
                  const next = idx < columns.length - 1 ? columns[idx + 1].key : null;
                  return (
                    <div key={card.id} className="flex flex-col gap-1.5 rounded-lg border border-hairline bg-app p-2 text-[12px]">
                      <span className="text-[12.5px] font-medium leading-[17px] text-ink">{card.title}</span>
                      <span className="text-[11px] text-ink-tertiary">
                        {botName(card.assigneeBotId)} · P{card.priority ?? 2}
                      </span>
                      {card.blocked ? (
                        <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning">Blocked by {(card.blockedBy ?? []).map((b: any) => b.title).join(", ")}</span>
                      ) : null}
                      <span className="font-mono text-[10.5px] text-ink-tertiary" title="Own cost and rollup including delegated child tasks">
                        {fmtUsd(cost.ownUsd)} own · {fmtUsd(cost.rollupUsd)} rollup · {cost.tokens ?? 0} tok
                        {cost.unknownCalls ? ` · ${cost.unknownCalls} unknown` : ""}
                      </span>
                      <select
                        className="ui-input h-7 py-0.5 text-[11.5px]"
                        value={card.assigneeBotId ?? ""}
                        onChange={(e) => void move(card.id, col.key, e.target.value || null)}
                        disabled={busyTask === card.id}
                        aria-label={`Assignee for ${card.title}`}
                      >
                        <option value="">Unassigned</option>
                        {botOptions.map((b: any) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                      <div className="flex items-center justify-between gap-1">
                        <button type="button" className="ui-button ui-button-sm" disabled={!prev || busyTask === card.id} onClick={() => prev && void move(card.id, prev)} title={prev ? `Move to ${prev}` : "First column"}>
                          ←
                        </button>
                        <button type="button" className="ui-button ui-button-sm" disabled={!next || busyTask === card.id} onClick={() => next && void move(card.id, next)} title={next ? `Move to ${next}` : "Last column"}>
                          →
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        {!board ? <p className="p-3 text-[13px] text-ink-tertiary">Loading the board…</p> : null}
      </div>
    </div>
  );
}

// ── Team Map ─────────────────────────────────────────────────

const MAP_STATUS_TONE: Record<string, string> = {
  active: "bg-ink/[0.07] text-ink-secondary",
  busy: "bg-accent/15 text-accent",
  waiting: "bg-warning/15 text-warning",
  overloaded: "bg-danger/10 text-danger",
};

function MapTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [map, setMap] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyBot, setBusyBot] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setMap(await api.teamMap());
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load the Team Map."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function setManager(botId: string, managerBotId: string) {
    setBusyBot(botId);
    setError(null);
    try {
      const res = await api.setReportingLine(botId, managerBotId || null);
      setMap(res.map);
      notify(managerBotId ? "Reporting line updated" : "Reporting line cleared");
    } catch (err) {
      setError(errMsg(err, "Could not update the reporting line."));
    } finally {
      setBusyBot(null);
    }
  }

  const nodes: any[] = map?.bots ?? [];
  const departments: any[] = map?.departments ?? [];
  const nameOf = (id: string) => nodes.find((n) => n.id === id)?.name ?? departments.find((d) => d.id === id)?.name ?? "—";

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12.5px] text-ink-secondary">Departments: {departments.length} · Bots: {nodes.length} · Edges: {map?.edges?.length ?? 0}</span>
        <span className="me-auto" />
        <button type="button" className="ui-button ui-button-sm" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {nodes.map((b: any) => (
          <div key={b.id} className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-3">
            <div className="flex items-center gap-2">
              <span className="truncate text-[13.5px] font-medium text-ink">{b.name}</span>
              <span className="me-auto" />
              <span className={cn("rounded-full px-2 py-0.5 text-[10.5px]", MAP_STATUS_TONE[b.status?.key] ?? MAP_STATUS_TONE.active)} title={b.status?.key}>
                {b.status?.label ?? b.status?.key}
              </span>
            </div>
            <span className="text-[11.5px] text-ink-tertiary">
              {b.role || "No role"} · open {b.status?.openTasks ?? 0} · running {b.status?.runningTasks ?? 0} · approvals {b.status?.pendingApprovals ?? 0}
            </span>
            <div className="flex flex-wrap gap-1">
              {(b.departmentIds ?? []).map((id: string) => (
                <span key={id} className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px] text-ink-secondary">
                  {nameOf(id)}
                </span>
              ))}
              {b.isChief ? <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10.5px] text-accent">Chief</span> : null}
            </div>
            <label className="flex items-center gap-2 text-[11.5px] text-ink-secondary">
              Reports to
              <select
                className="ui-input h-7 flex-1 py-0.5 text-[11.5px]"
                value={b.managerBotId ?? ""}
                disabled={busyBot === b.id}
                onChange={(e) => void setManager(b.id, e.target.value)}
                aria-label={`Manager for ${b.name}`}
              >
                <option value="">Nobody</option>
                {nodes
                  .filter((n) => n.id !== b.id)
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}
                    </option>
                  ))}
              </select>
            </label>
            {b.summary?.soulPreview ? <p className="line-clamp-2 text-[11.5px] text-ink-tertiary">{b.summary.soulPreview}</p> : null}
          </div>
        ))}
        {nodes.length === 0 ? <p className="text-[13px] text-ink-tertiary">No active bots to show.</p> : null}
      </div>
      <div className="rounded-xl border border-hairline bg-card p-3">
        <h3 className="mb-1.5 text-[13px] font-medium text-ink">Reporting and department edges</h3>
        {(map?.edges ?? []).length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">No reporting lines or department leads yet.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-[12px] text-ink-secondary">
            {map.edges.map((e: any, i: number) => (
              <li key={i} className="flex items-center gap-1.5">
                <span className="text-ink">{nameOf(e.from)}</span>
                <span className="text-ink-tertiary">{e.kind === "reports_to" ? "reports to" : "leads"}</span>
                <span className="text-ink">{nameOf(e.to)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-[11.5px] text-ink-tertiary">{(map?.notes ?? []).join(" ")}</p>
      </div>
    </div>
  );
}

// ── Bot Graph ────────────────────────────────────────────────

const GRAPH_W = 960;
const GRAPH_H = 600;

const GRAPH_STATUS_COLOR: Record<string, string> = {
  active: "#94a3b8",
  busy: "#3b82f6",
  waiting: "#f59e0b",
  overloaded: "#ef4444",
};

interface GraphNode {
  id: string;
  type: "bot" | "dept";
  label: string;
  x: number;
  y: number;
  raw: any;
}

/** Simple force layout: dots push each other apart, links pull them together, gravity keeps the graph centered. */
function computeGraphLayout(bots: any[], depts: any[], edges: any[]): GraphNode[] {
  const nodes: GraphNode[] = [];
  const cx = GRAPH_W / 2;
  const cy = GRAPH_H / 2;
  bots.forEach((b, i) => {
    const angle = (2 * Math.PI * i) / Math.max(1, bots.length) - Math.PI / 2;
    const rad = bots.length <= 1 ? 0 : 170;
    nodes.push({ id: b.id, type: "bot", label: String(b.name ?? "Bot"), x: cx + Math.cos(angle) * rad, y: cy + Math.sin(angle) * rad, raw: b });
  });
  depts.forEach((d, i) => {
    const angle = (2 * Math.PI * i) / Math.max(1, depts.length) + 0.5;
    nodes.push({ id: d.id, type: "dept", label: String(d.name ?? "Department"), x: cx + Math.cos(angle) * 300, y: cy + Math.sin(angle) * 210, raw: d });
  });
  if (nodes.length === 0) return nodes;
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const links = edges
    .map((e) => ({ a: index.get(e.from), b: index.get(e.to), kind: String(e.kind ?? "") }))
    .filter((l): l is { a: number; b: number; kind: string } => l.a !== undefined && l.b !== undefined && l.a !== l.b);
  const kBase = Math.sqrt((GRAPH_W * GRAPH_H) / Math.max(1, nodes.length)) * 0.55;
  const iterations = 260;
  for (let it = 0; it < iterations; it++) {
    const disp = nodes.map(() => ({ x: 0, y: 0 }));
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        let dx = nodes[j].x - nodes[i].x;
        let dy = nodes[j].y - nodes[i].y;
        const dist = Math.hypot(dx, dy) || 0.01;
        dx /= dist;
        dy /= dist;
        const force = Math.min(45, (kBase * kBase) / Math.max(dist, 24));
        disp[i].x -= dx * force;
        disp[i].y -= dy * force;
        disp[j].x += dx * force;
        disp[j].y += dy * force;
      }
    }
    for (const l of links) {
      const a = nodes[l.a];
      const b = nodes[l.b];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 0.01;
      dx /= dist;
      dy /= dist;
      const force = (dist - kBase * 0.9) * (l.kind === "leads" ? 0.035 : 0.055);
      disp[l.a].x += dx * force;
      disp[l.a].y += dy * force;
      disp[l.b].x -= dx * force;
      disp[l.b].y -= dy * force;
    }
    const stepCap = (1 - it / iterations) * 18 + 1;
    for (let i = 0; i < nodes.length; i++) {
      disp[i].x += (cx - nodes[i].x) * 0.012;
      disp[i].y += (cy - nodes[i].y) * 0.012;
      const len = Math.hypot(disp[i].x, disp[i].y);
      if (len > 0) {
        const step = Math.min(len, stepCap);
        nodes[i].x = Math.max(48, Math.min(GRAPH_W - 48, nodes[i].x + (disp[i].x / len) * step));
        nodes[i].y = Math.max(48, Math.min(GRAPH_H - 48, nodes[i].y + (disp[i].y / len) * step));
      }
    }
  }
  return nodes;
}

function GraphTab({ refreshKey, notify }: { refreshKey: number; notify: (m: string) => void }) {
  const [map, setMap] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [view, setView] = useState({ k: 1, x: 0, y: 0 });
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{ id: string; clientX: number; clientY: number; startX: number; startY: number } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.teamMap();
      setMap(res);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load the graph."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const baseNodes = useMemo(() => computeGraphLayout(map?.bots ?? [], map?.departments ?? [], map?.edges ?? []), [map]);

  useEffect(() => {
    const next: Record<string, { x: number; y: number }> = {};
    for (const n of baseNodes) next[n.id] = { x: n.x, y: n.y };
    setPositions(next);
  }, [baseNodes]);

  const nodes = baseNodes.map((n) => ({ ...n, ...(positions[n.id] ?? { x: n.x, y: n.y }) }));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const links = (map?.edges ?? []).filter((e: any) => nodeById.has(e.from) && nodeById.has(e.to));
  const selected = selectedId ? nodeById.get(selectedId) : null;

  function zoom(factor: number) {
    setView((v) => ({ ...v, k: Math.max(0.4, Math.min(2.6, v.k * factor)) }));
  }

  function resetView() {
    const next: Record<string, { x: number; y: number }> = {};
    for (const n of baseNodes) next[n.id] = { x: n.x, y: n.y };
    setPositions(next);
    setView({ k: 1, x: 0, y: 0 });
  }

  function onWheel(e: React.WheelEvent<SVGSVGElement>) {
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1.1 : 0.9);
  }

  function startDrag(e: React.PointerEvent<SVGGElement>, id: string) {
    e.stopPropagation();
    const node = nodeById.get(id);
    if (!node) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragRef.current = { id, clientX: e.clientX, clientY: e.clientY, startX: node.x, startY: node.y };
  }

  function onPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const scale = GRAPH_W / rect.width;
    const dx = ((e.clientX - drag.clientX) * scale) / view.k;
    const dy = ((e.clientY - drag.clientY) * scale) / view.k;
    setPositions((prev) => ({
      ...prev,
      [drag.id]: { x: Math.max(30, Math.min(GRAPH_W - 30, drag.startX + dx)), y: Math.max(30, Math.min(GRAPH_H - 30, drag.startY + dy)) },
    }));
  }

  function endDrag() {
    dragRef.current = null;
  }

  const botName = (id: string | null | undefined) => (id ? (nodeById.get(id)?.label ?? "—") : "Nobody");
  const botNodes = nodes.filter((n) => n.type === "bot");
  const deptNodes = nodes.filter((n) => n.type === "dept");

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[13px] font-medium text-ink">Bot network</h3>
        <span className="text-[12px] text-ink-tertiary">Bots are dots. Lines show reporting lines (solid) and department leads (dashed). Drag a dot to move it. Click a dot for details.</span>
        <span className="me-auto" />
        <button type="button" className="ui-button ui-button-sm" onClick={() => zoom(1.2)} aria-label="Zoom in" title="Zoom in">
          +
        </button>
        <button type="button" className="ui-button ui-button-sm" onClick={() => zoom(0.83)} aria-label="Zoom out" title="Zoom out">
          −
        </button>
        <button type="button" className="ui-button ui-button-sm" onClick={resetView} title="Reset positions and zoom">
          Reset view
        </button>
        <button type="button" className="ui-button ui-button-sm" onClick={() => void load()} title="Reload the network">
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_270px]">
        <div className="relative overflow-hidden rounded-xl border border-hairline bg-card">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${GRAPH_W} ${GRAPH_H}`}
            className="block h-auto w-full touch-none select-none"
            style={{ maxHeight: "68vh", background: "radial-gradient(circle at 50% 40%, color-mix(in srgb, currentColor 4%, transparent), transparent 70%)" }}
            role="img"
            aria-label={`Bot network graph with ${botNodes.length} bots and ${links.length} links`}
            onWheel={onWheel}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onPointerLeave={endDrag}
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) setSelectedId(null);
            }}
          >
            <defs>
              <marker id="graph-arrow" viewBox="0 0 10 10" refX="26" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="#94a3b8" />
              </marker>
              <marker id="graph-arrow-leads" viewBox="0 0 10 10" refX="30" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b" />
              </marker>
            </defs>
            <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
              {links.map((e: any, i: number) => {
                const a = nodeById.get(e.from)!;
                const b = nodeById.get(e.to)!;
                const hot = selectedId === e.from || selectedId === e.to;
                const leads = e.kind === "leads";
                return (
                  <line
                    key={`${e.from}-${e.to}-${i}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={hot ? "#6366f1" : leads ? "#64748b" : "#94a3b8"}
                    strokeWidth={hot ? 2.4 : 1.5}
                    strokeOpacity={hot ? 0.95 : 0.6}
                    strokeDasharray={leads ? "6 5" : undefined}
                    markerEnd={leads ? "url(#graph-arrow-leads)" : "url(#graph-arrow)"}
                  />
                );
              })}
              {nodes.map((n) => {
                const isBot = n.type === "bot";
                const isSelected = selectedId === n.id;
                const ring = isBot ? (GRAPH_STATUS_COLOR[n.raw?.status?.key] ?? GRAPH_STATUS_COLOR.active) : "#475569";
                const linksCount = links.filter((e: any) => e.from === n.id || e.to === n.id).length;
                return (
                  <g
                    key={n.id}
                    transform={`translate(${n.x} ${n.y})`}
                    style={{ cursor: "grab" }}
                    onPointerDown={(e) => startDrag(e, n.id)}
                    onClick={() => setSelectedId(n.id)}
                  >
                    <title>{`${n.label}${isBot ? ` · ${n.raw?.status?.label ?? "Active"}` : " · Department"} · ${linksCount} link(s)`}</title>
                    {isSelected ? <circle r={isBot ? 27 : 30} fill="none" stroke="#6366f1" strokeWidth={2} strokeDasharray="4 4" /> : null}
                    {isBot ? (
                      <>
                        <circle r={19} fill={ring} opacity={0.22} />
                        <circle
                          r={15}
                          style={{ fill: `var(--identity-${n.raw?.avatarColor ?? "blue"}, #64748b)` }}
                          stroke={n.raw?.isChief ? "#f59e0b" : ring}
                          strokeWidth={n.raw?.isChief ? 3 : 2.5}
                        />
                        <text textAnchor="middle" dy="0.35em" fontSize={12} fontWeight={600} fill="#ffffff" pointerEvents="none">
                          {n.label.trim().slice(0, 2).toUpperCase()}
                        </text>
                        <text textAnchor="middle" y={34} fontSize={13} fontWeight={500} fill="currentColor" className="text-ink" pointerEvents="none">
                          {n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label}
                        </text>
                      </>
                    ) : (
                      <>
                        <rect x={-22} y={-17} width={44} height={34} rx={9} fill="#475569" stroke={ring} strokeWidth={2} />
                        <text textAnchor="middle" dy="0.35em" fontSize={11} fontWeight={600} fill="#ffffff" pointerEvents="none">
                          {n.label.trim().slice(0, 2).toUpperCase()}
                        </text>
                        <text textAnchor="middle" y={32} fontSize={12} fill="currentColor" className="text-ink-secondary" pointerEvents="none">
                          {n.label.length > 16 ? `${n.label.slice(0, 15)}…` : n.label}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
          {nodes.length === 0 && map ? <p className="absolute inset-0 flex items-center justify-center text-[13px] text-ink-tertiary">No bots to show yet. Create a bot to see it here.</p> : null}
          {!map && !error ? <p className="absolute inset-0 flex items-center justify-center text-[13px] text-ink-tertiary">Loading the network…</p> : null}
        </div>

        <div className="flex flex-col gap-3">
          <div className="rounded-xl border border-hairline bg-card p-3">
            <h3 className="mb-2 text-[13px] font-medium text-ink">Selected</h3>
            {!selected ? (
              <p className="text-[12px] text-ink-tertiary">Click a dot to see the bot or department. Drag any dot to arrange the map. Use the mouse wheel or + / − to zoom.</p>
            ) : selected.type === "bot" ? (
              <div className="flex flex-col gap-1.5 text-[12px] text-ink-secondary">
                <div className="flex items-center gap-2">
                  <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: GRAPH_STATUS_COLOR[selected.raw?.status?.key] ?? GRAPH_STATUS_COLOR.active }} />
                  <span className="text-[14px] font-medium text-ink">{selected.label}</span>
                  <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px]">{selected.raw?.status?.label ?? "Active"}</span>
                </div>
                <div>{selected.raw?.role || "No role set"}</div>
                <div className="border-t border-hairline pt-1.5">Reports to: <strong className="text-ink">{botName(selected.raw?.managerBotId)}</strong></div>
                <div>Direct reports: <strong className="text-ink">{botNodes.filter((b) => b.raw?.managerBotId === selected.id).map((b) => b.label).join(", ") || "None"}</strong></div>
                <div>Departments: <strong className="text-ink">{(selected.raw?.departmentIds ?? []).map((id: string) => nodeById.get(id)?.label ?? "—").join(", ") || "None"}</strong></div>
                <div>
                  Open tasks: <strong className="text-ink">{selected.raw?.status?.openTasks ?? 0}</strong> · Running: <strong className="text-ink">{selected.raw?.status?.runningTasks ?? 0}</strong> · Approvals: <strong className="text-ink">{selected.raw?.status?.pendingApprovals ?? 0}</strong>
                </div>
                {selected.raw?.summary?.soulPreview ? <p className="mt-1 line-clamp-4 border-t border-hairline pt-1.5 text-[11.5px] text-ink-tertiary">{selected.raw.summary.soulPreview}</p> : null}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5 text-[12px] text-ink-secondary">
                <div className="flex items-center gap-2">
                  <span className="h-3 w-3 shrink-0 rounded-md bg-[#475569]" />
                  <span className="text-[14px] font-medium text-ink">{selected.label}</span>
                  <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px]">Department</span>
                </div>
                {selected.raw?.description ? <div>{selected.raw.description}</div> : null}
                <div className="border-t border-hairline pt-1.5">Lead: <strong className="text-ink">{botName(selected.raw?.leadBotId)}</strong></div>
                <div>Members: <strong className="text-ink">{(selected.raw?.memberIds ?? []).map((id: string) => nodeById.get(id)?.label ?? "—").join(", ") || "None"}</strong></div>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-hairline bg-card p-3 text-[11.5px] text-ink-secondary">
            <h3 className="mb-1.5 text-[13px] font-medium text-ink">Legend</h3>
            <div className="mb-2 flex flex-wrap gap-2">
              {(
                [
                  ["Active", GRAPH_STATUS_COLOR.active],
                  ["Busy", GRAPH_STATUS_COLOR.busy],
                  ["Waiting for you", GRAPH_STATUS_COLOR.waiting],
                  ["Overloaded", GRAPH_STATUS_COLOR.overloaded],
                ] as [string, string][]
              ).map(([label, color]) => (
                <span key={label} className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: color }} /> {label}
                </span>
              ))}
            </div>
            <div className="flex flex-col gap-1">
              <span>── Solid line: reports to</span>
              <span>- - Dashed line: department lead</span>
              <span>Ring: gold ring marks a chief bot</span>
            </div>
            <p className="mt-2 text-ink-tertiary">
              {botNodes.length} bot(s) · {deptNodes.length} department(s) · {links.length} link(s). Data comes from real reporting lines and departments. {map?.notes ? map.notes.join(" ") : ""}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Costs ────────────────────────────────────────────────────

function BucketTable({ title, rows, labelKey = "label" }: { title: string; rows: any[]; labelKey?: string }) {
  if (!rows?.length) return null;
  return (
    <div className="rounded-xl border border-hairline bg-card p-3">
      <h3 className="mb-1.5 text-[13px] font-medium text-ink">{title}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-start text-ink-tertiary">
              <th className="py-1 pe-3 text-start font-normal">Name</th>
              <th className="py-1 pe-3 text-end font-normal">Tokens</th>
              <th className="py-1 pe-3 text-end font-normal">Cost (USD)</th>
              <th className="py-1 pe-3 text-end font-normal">Calls</th>
              <th className="py-1 text-start font-normal">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r: any) => (
              <tr key={String(r.key ?? r.taskId)} className="border-t border-hairline/60">
                <td className="max-w-[220px] truncate py-1 pe-3 text-ink" title={r[labelKey] ?? r.title}>
                  {r[labelKey] ?? r.title}
                </td>
                <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{r.tokens ?? r.ownTokens ?? 0}</td>
                <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{fmtUsd(r.costUsd ?? r.ownUsd ?? 0)}</td>
                <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{r.calls ?? r.ownCalls ?? 0}</td>
                <td className="py-1 text-ink-tertiary">{r.costLabel}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CostsTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [summary, setSummary] = useState<any | null>(null);
  const [events, setEvents] = useState<any[]>([]);
  const [rooms, setRooms] = useState<any[]>([]);
  const [botId, setBotId] = useState("");
  const [roomId, setRoomId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const filters: Record<string, unknown> = {};
      if (botId) filters.botId = botId;
      if (roomId) filters.roomId = roomId;
      const [s, e] = await Promise.all([api.costSummary(filters), api.costEvents({ ...filters, limit: 50 })]);
      setSummary(s);
      setEvents(e.events);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load costs."));
    }
  }, [botId, roomId]);

  useEffect(() => {
    void api
      .listRooms()
      .then((res) => setRooms(res.rooms))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const filters = useMemo(() => {
    const f: Record<string, unknown> = {};
    if (botId) f.botId = botId;
    if (roomId) f.roomId = roomId;
    return f;
  }, [botId, roomId]);
  const totals = summary?.totals ?? {};

  function download(format: "csv" | "json") {
    const url = api.costExportUrl(filters, format);
    const a = document.createElement("a");
    a.href = url;
    a.download = `opencrew-costs.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    notify(`Costs export started (${format.toUpperCase()})`);
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
          Bot
          <select className="ui-input" value={botId} onChange={(e) => setBotId(e.target.value)}>
            <option value="">All bots</option>
            {bots.filter((b) => !b.deletedAt).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
          Room
          <select className="ui-input" value={roomId} onChange={(e) => setRoomId(e.target.value)}>
            <option value="">All rooms</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <span className="me-auto" />
        <button type="button" className="ui-button ui-button-sm" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
        <button type="button" className="ui-button ui-button-sm" onClick={() => download("csv")}>
          <Download size={13} /> CSV
        </button>
        <button type="button" className="ui-button ui-button-sm" onClick={() => download("json")}>
          <Download size={13} /> JSON
        </button>
      </div>
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
        {[
          ["Total cost (USD)", fmtUsd(totals.costUsd)],
          ["Tokens", String(totals.tokens ?? 0)],
          ["Calls", `${totals.calls ?? 0} (${totals.toolCalls ?? 0} tool)`],
          ["Unknown-price calls", String(totals.unknownCalls ?? 0)],
          ["Cost status", totals.costLabel ?? "—"],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-hairline bg-card px-3 py-2.5">
            <div className="text-[11px] text-ink-tertiary">{label}</div>
            <div className="truncate text-[16px] font-semibold tabular-nums text-ink" title={value}>
              {value}
            </div>
          </div>
        ))}
      </div>
      <p className="text-[11.5px] text-ink-tertiary">{summary?.costNote ?? "Costs are recorded from the price table; unknown prices are counted, never guessed."}</p>

      <div className="rounded-xl border border-hairline bg-card p-3">
        <h3 className="mb-1.5 flex flex-wrap items-center gap-2 text-[13px] font-medium text-ink">
          Task costs (own vs rollup)
          <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px] font-normal text-ink-secondary">{summary?.byTask?.length ?? 0} task(s) with usage</span>
        </h3>
        {(summary?.byTask ?? []).length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">No usage events are linked to tasks yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-ink-tertiary">
                  <th className="py-1 pe-3 text-start font-normal">Task</th>
                  <th className="py-1 pe-3 text-end font-normal">Own tokens</th>
                  <th className="py-1 pe-3 text-end font-normal">Own cost</th>
                  <th className="py-1 pe-3 text-end font-normal">Rollup tokens</th>
                  <th className="py-1 pe-3 text-end font-normal">Rollup cost</th>
                  <th className="py-1 pe-3 text-end font-normal">Unknown</th>
                  <th className="py-1 text-start font-normal">Note</th>
                </tr>
              </thead>
              <tbody>
                {(summary.byTask ?? []).map((t: any) => (
                  <tr key={t.taskId} className="border-t border-hairline/60">
                    <td className="max-w-[240px] truncate py-1 pe-3 text-ink" title={t.title}>
                      {t.title}
                    </td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{t.ownTokens}</td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{fmtUsd(t.ownUsd)}</td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{t.rollupTokens}</td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{fmtUsd(t.rollupUsd)}</td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{t.rollupUnknownCalls || "—"}</td>
                    <td className="py-1 text-[11.5px] text-ink-tertiary">{t.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <BucketTable title="By bot" rows={summary?.byBot ?? []} />
        <BucketTable title="By room" rows={summary?.byRoom ?? []} />
        <BucketTable title="By channel" rows={summary?.byChannel ?? []} />
        <BucketTable title="By project" rows={summary?.byProject ?? []} />
        <BucketTable title="By model or tool" rows={summary?.byModel ?? []} />
      </div>

      <div className="rounded-xl border border-hairline bg-card p-3">
        <h3 className="mb-1.5 text-[13px] font-medium text-ink">Recent usage events</h3>
        {events.length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">No usage events match these filters.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-ink-tertiary">
                  <th className="py-1 pe-3 text-start font-normal">Time</th>
                  <th className="py-1 pe-3 text-start font-normal">Bot</th>
                  <th className="py-1 pe-3 text-start font-normal">Thread / task</th>
                  <th className="py-1 pe-3 text-start font-normal">Model or tool</th>
                  <th className="py-1 pe-3 text-end font-normal">Tokens</th>
                  <th className="py-1 pe-3 text-end font-normal">Cost</th>
                  <th className="py-1 text-start font-normal">Status</th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev: any) => (
                  <tr key={ev.id} className="border-t border-hairline/60">
                    <td className="whitespace-nowrap py-1 pe-3 text-ink-tertiary">{fmtTime(ev.createdAt)}</td>
                    <td className="py-1 pe-3 text-ink-secondary">{ev.botName ?? "—"}</td>
                    <td className="max-w-[200px] truncate py-1 pe-3 text-ink-secondary" title={ev.threadTitle ?? ev.taskTitle ?? ""}>
                      {ev.threadTitle ?? ev.taskTitle ?? "—"}
                    </td>
                    <td className="max-w-[160px] truncate py-1 pe-3 font-mono text-[11px] text-ink-secondary">{ev.kind === "tool" ? `tool:${ev.toolName}` : ev.model ?? "unknown"}</td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{ev.tokens}</td>
                    <td className="py-1 pe-3 text-end tabular-nums text-ink-secondary">{fmtUsd(ev.costUsd)}</td>
                    <td className="py-1 text-[11.5px] text-ink-tertiary">{ev.costLabel}{ev.estimated ? " (estimated)" : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Bot API ──────────────────────────────────────────────────

const SCOPES = ["messages:write", "threads:read", "messages:read", "runs:read"];

function BotApiTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const active = bots.filter((b) => !b.deletedAt);
  const [botId, setBotId] = useState(active[0]?.id ?? "");
  const [keys, setKeys] = useState<any[]>([]);
  const [endpoint, setEndpoint] = useState<any | null>(null);
  const [secret, setSecret] = useState<{ secret: string; label: string } | null>(null);
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<string[]>([...SCOPES]);
  const [expiresHours, setExpiresHours] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!botId && active[0]) setBotId(active[0].id);
  }, [active, botId]);

  const load = useCallback(async () => {
    if (!botId) return;
    try {
      const res = await api.botKeys(botId);
      setKeys(res.keys);
      setEndpoint(res.endpoint);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load Bot API keys."));
    }
  }, [botId]);

  useEffect(() => {
    setSecret(null);
    void load();
  }, [load, refreshKey]);

  async function createKey() {
    if (!botId) return;
    if (scopes.length === 0) {
      setError("Choose at least one scope for the key.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { label: label.trim() || "API key", scopes };
      const hours = Number(expiresHours);
      if (expiresHours.trim() && Number.isFinite(hours) && hours > 0) body.expiresInHours = hours;
      const res = await api.createBotKey(botId, body);
      setSecret({ secret: res.secret, label: res.key?.label ?? body.label });
      setLabel("");
      setExpiresHours("");
      await load();
      notify("API key created. Copy it now; it is shown once.");
    } catch (err) {
      setError(errMsg(err, "Could not create the API key."));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(keyId: string) {
    setBusy(true);
    setError(null);
    try {
      await api.revokeBotKey(botId, keyId);
      await load();
      notify("API key revoked");
    } catch (err) {
      setError(errMsg(err, "Could not revoke the key."));
    } finally {
      setBusy(false);
    }
  }

  function toggleScope(scope: string) {
    setScopes((cur) => (cur.includes(scope) ? cur.filter((s) => s !== scope) : [...cur, scope]));
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
          Bot
          <select className="ui-input" value={botId} onChange={(e) => setBotId(e.target.value)}>
            {active.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <span className="me-auto" />
        <button type="button" className="ui-button ui-button-sm" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
        <button type="button" className="ui-button ui-button-sm" onClick={() => window.open("/api/bot-api/openapi.json", "_blank", "noreferrer")}>
          OpenAPI JSON
        </button>
      </div>
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      {active.length === 0 ? <p className="text-[13px] text-ink-tertiary">Create a bot first.</p> : null}

      {secret ? (
        <div className="rounded-xl border border-warning/60 bg-warning/10 p-3">
          <div className="flex items-start gap-2">
            <ShieldAlert size={16} className="mt-0.5 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium text-ink">Copy this key now — it is shown once</p>
              <p className="mt-0.5 text-[12px] text-ink-secondary">For “{secret.label}”. The server stores only a hash. You cannot see it again after you leave this page.</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded-lg border border-hairline bg-app px-2.5 py-1.5 font-mono text-[12px] text-ink">{secret.secret}</code>
                <button type="button" className="ui-button ui-button-sm" onClick={() => copyText(secret.secret, notify, "API key copied")}>
                  <Copy size={13} /> Copy
                </button>
                <button type="button" className="ui-button ui-button-sm" onClick={() => setSecret(null)}>
                  Hide
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex flex-col gap-3">
          <div className="rounded-xl border border-hairline bg-card p-3">
            <h3 className="mb-2 text-[13px] font-medium text-ink">Create a scoped key</h3>
            <div className="flex flex-wrap gap-2">
              <input className="ui-input flex-1" placeholder="Label (for example CI key)" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Key label" />
              <input className="ui-input w-[150px]" placeholder="Expires in hours (optional)" value={expiresHours} onChange={(e) => setExpiresHours(e.target.value)} aria-label="Expires in hours" />
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {SCOPES.map((s) => (
                <label key={s} className="flex items-center gap-1.5 rounded-full border border-hairline px-2.5 py-1 text-[12px] text-ink-secondary">
                  <input type="checkbox" checked={scopes.includes(s)} onChange={() => toggleScope(s)} />
                  <span className="font-mono text-[11.5px]">{s}</span>
                </label>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void createKey()} disabled={busy || !botId}>
                <KeyRound size={13} /> Create key
              </button>
              <span className="text-[11.5px] text-ink-tertiary">Keys are scoped to this bot only. Cross-bot calls are denied. Requests are rate limited and audited.</span>
            </div>
          </div>

          <div className="rounded-xl border border-hairline bg-card p-3">
            <h3 className="mb-2 text-[13px] font-medium text-ink">Keys</h3>
            {keys.length === 0 ? (
              <p className="text-[12px] text-ink-tertiary">No API keys for this bot yet.</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {keys.map((k: any) => (
                  <div key={k.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline px-2.5 py-2 text-[12px]">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-ink">{k.label}</span>
                        <code className="rounded bg-ink/[0.07] px-1.5 py-0.5 font-mono text-[10.5px] text-ink-secondary">{k.prefix}</code>
                        {k.revokedAt ? <span className="rounded-full bg-danger/10 px-2 py-0.5 text-[10.5px] text-danger">Revoked</span> : k.expired ? <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10.5px] text-warning">Expired</span> : <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10.5px] text-success">Active</span>}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-ink-tertiary">
                        <span>Scopes: {(k.scopes ?? []).join(", ")}</span>
                        <span>Created: {fmtTime(k.createdAt)}</span>
                        <span>Last used: {fmtTime(k.lastUsedAt)}</span>
                        {k.expiresAt ? <span>Expires: {fmtTime(k.expiresAt)}</span> : null}
                      </div>
                    </div>
                    {!k.revokedAt && !k.expired ? (
                      <button type="button" className="ui-button ui-button-sm" onClick={() => void revoke(k.id)} disabled={busy}>
                        Revoke
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div className="rounded-xl border border-hairline bg-card p-3">
            <h3 className="mb-1.5 text-[13px] font-medium text-ink">Endpoint</h3>
            {endpoint ? (
              <>
                <p className={cn("mb-2 rounded-lg px-2.5 py-1.5 text-[11.5px]", endpoint.localOnly ? "bg-warning/10 text-warning" : "bg-success/10 text-success")}>{endpoint.warning}</p>
                <code className="block break-all rounded-lg border border-hairline bg-app px-2.5 py-1.5 font-mono text-[11.5px] text-ink">{endpoint.endpoints?.sendMessage}</code>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <button type="button" className="ui-button ui-button-sm" onClick={() => copyText(endpoint.endpoints?.sendMessage ?? "", notify, "Endpoint copied")}>
                    <Copy size={12} /> Copy endpoint
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => copyText(endpoint.examples?.curl ?? "", notify, "cURL example copied")}>
                    <Copy size={12} /> Copy cURL
                  </button>
                </div>
                <pre className="mt-2 max-h-[180px] overflow-auto rounded-lg border border-hairline bg-inset p-2.5 font-mono text-[11px] leading-[16px] text-ink-secondary whitespace-pre-wrap break-words">{endpoint.examples?.curl}</pre>
                <p className="mt-2 text-[11.5px] text-ink-tertiary">{endpoint.auth}</p>
                <ul className="mt-1 list-disc ps-4 text-[11.5px] text-ink-tertiary">
                  {(endpoint.notes ?? []).map((n: string, i: number) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-[12px] text-ink-tertiary">Select a bot to see its endpoint.</p>
            )}
          </div>
          <div className="rounded-xl border border-hairline bg-card p-3 text-[11.5px] text-ink-tertiary">
            <p className="mb-1 flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
              <CheckCircle2 size={14} className="text-success" /> Safety limits
            </p>
            <p>Body limit 1 MB. Per-key rate limit. Idempotency-Key repeats return the first result without a second turn. Keys can be revoked at any time. External requests need an https public URL in Settings → Remote access.</p>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Voice & Dictation ────────────────────────────────────────

function VoiceTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [status, setStatus] = useState<any | null>(null);
  const [jobs, setJobs] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openai, setOpenai] = useState({ apiKey: "", baseUrl: "", model: "" });
  const [eleven, setEleven] = useState({ apiKey: "", baseUrl: "", model: "" });
  const [stt, setStt] = useState({ apiKey: "", baseUrl: "", model: "" });
  const active = bots.filter((b) => !b.deletedAt);
  const [botId, setBotId] = useState(active[0]?.id ?? "");
  const [profile, setProfile] = useState<any | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, j] = await Promise.all([api.voiceProviders(), api.dictationJobs(15)]);
      setStatus(s);
      setJobs(j.jobs);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load speech settings."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    if (!botId && active[0]) setBotId(active[0].id);
  }, [active, botId]);

  useEffect(() => {
    if (!botId) return;
    api
      .getVoiceProfile(botId)
      .then((res) => setProfile(res.profile))
      .catch(() => setProfile(null));
  }, [botId]);

  async function run(id: string, fn: () => Promise<void>, fallback: string) {
    setBusy(id);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errMsg(err, fallback));
    } finally {
      setBusy(null);
    }
  }

  async function saveTts(provider: "openai" | "elevenlabs", form: { apiKey: string; baseUrl: string; model: string }, clearKey = false) {
    await run(`tts-${provider}`, async () => {
      await api.saveTtsSetup({
        provider,
        apiKey: form.apiKey.trim() || undefined,
        baseUrl: form.baseUrl.trim() || undefined,
        model: form.model.trim() || undefined,
        clearKey: clearKey || undefined,
      });
      if (provider === "openai") setOpenai({ ...form, apiKey: "" });
      else setEleven({ ...form, apiKey: "" });
      await load();
      notify(clearKey ? "Speech key cleared" : "Speech setup saved. The key stays on the server.");
    }, "Could not save speech setup.");
  }

  async function saveStt(clearKey = false) {
    await run("stt", async () => {
      await api.saveSttSetup({ apiKey: stt.apiKey.trim() || undefined, baseUrl: stt.baseUrl.trim() || undefined, model: stt.model.trim() || undefined, clearKey: clearKey || undefined });
      setStt({ ...stt, apiKey: "" });
      await load();
      notify(clearKey ? "Dictation key cleared" : "Dictation setup saved. The key stays on the server.");
    }, "Could not save dictation setup.");
  }

  async function saveProfile() {
    if (!botId || !profile) return;
    await run("profile", async () => {
      const res = await api.saveVoiceProfile(botId, { provider: profile.provider, voiceId: profile.voiceId, speed: Number(profile.speed), pitch: Number(profile.pitch), autoSpeak: Boolean(profile.autoSpeak), format: profile.format || "mp3" });
      setProfile(res.profile);
      notify("Voice profile saved");
    }, "Could not save the voice profile.");
  }

  async function testVoice() {
    if (!botId) return;
    await run("test", async () => {
      const res = await api.testVoice(botId, { provider: profile?.provider, voiceId: profile?.voiceId });
      playPreview(res.preview as SpeechPreview, `voice-test-${botId}`, notify);
      notify(res.preview.mode === "browser" ? "Playing with the browser voice" : `Playing server speech (${res.preview.costLabel})`);
    }, "Could not speak the test line. Check the voice setup.");
  }

  const providers: any[] = status?.providers ?? [];
  const provider = (id: string) => providers.find((p) => p.id === id);
  const sttStatus = status?.stt;

  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="rounded-xl border border-hairline bg-card p-3">
          <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-medium text-ink">
            <Volume2 size={14} /> Browser speech
            <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10.5px] font-normal text-success">Ready · free</span>
          </h3>
          <p className="text-[12px] text-ink-secondary">Replies are redacted on the server, then spoken locally by your browser's speechSynthesis. Voice names depend on your browser and operating system.</p>
        </div>

        <div className="rounded-xl border border-hairline bg-card p-3">
          <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-medium text-ink">
            OpenAI-compatible speech
            <span className={cn("rounded-full px-2 py-0.5 text-[10.5px] font-normal", provider("openai")?.ready ? "bg-success/15 text-success" : "bg-warning/15 text-warning")}>{provider("openai")?.ready ? "Configured" : "Not configured"}</span>
          </h3>
          <p className="mb-2 text-[12px] text-ink-secondary">{provider("openai")?.detail ?? "Sends redacted text to an OpenAI-compatible /audio/speech endpoint."}</p>
          <div className="flex flex-col gap-2">
            <input className="ui-input" type="password" autoComplete="off" placeholder={provider("openai")?.keyConfigured ? "API key saved — enter a new key to replace it" : "API key"} value={openai.apiKey} onChange={(e) => setOpenai({ ...openai, apiKey: e.target.value })} aria-label="OpenAI speech API key" />
            <input className="ui-input font-mono text-[12px]" placeholder={provider("openai")?.baseUrl ?? "https://api.openai.com/v1"} value={openai.baseUrl} onChange={(e) => setOpenai({ ...openai, baseUrl: e.target.value })} aria-label="OpenAI speech base URL" />
            <input className="ui-input" placeholder={provider("openai")?.model ?? "gpt-4o-mini-tts"} value={openai.model} onChange={(e) => setOpenai({ ...openai, model: e.target.value })} aria-label="OpenAI speech model" />
            <div className="flex flex-wrap gap-2">
              <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveTts("openai", openai)} disabled={busy === "tts-openai"}>
                <Save size={13} /> Save
              </button>
              {provider("openai")?.keyConfigured ? (
                <button type="button" className="ui-button ui-button-sm" onClick={() => void saveTts("openai", openai, true)} disabled={busy === "tts-openai"}>
                  Clear key
                </button>
              ) : null}
              <span className="text-[11.5px] text-ink-tertiary">Estimated list price: ${provider("openai")?.ratePer1MCharsUsd ?? 15} per 1M characters. Not a bill.</span>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-hairline bg-card p-3">
          <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-medium text-ink">
            ElevenLabs speech
            <span className={cn("rounded-full px-2 py-0.5 text-[10.5px] font-normal", provider("elevenlabs")?.ready ? "bg-success/15 text-success" : "bg-warning/15 text-warning")}>{provider("elevenlabs")?.ready ? "Configured" : "Not configured"}</span>
          </h3>
          <p className="mb-2 text-[12px] text-ink-secondary">{provider("elevenlabs")?.detail ?? "Sends redacted text to ElevenLabs /text-to-speech."}</p>
          <div className="flex flex-col gap-2">
            <input className="ui-input" type="password" autoComplete="off" placeholder={provider("elevenlabs")?.keyConfigured ? "API key saved — enter a new key to replace it" : "ElevenLabs API key"} value={eleven.apiKey} onChange={(e) => setEleven({ ...eleven, apiKey: e.target.value })} aria-label="ElevenLabs API key" />
            <input className="ui-input font-mono text-[12px]" placeholder={provider("elevenlabs")?.baseUrl ?? "https://api.elevenlabs.io/v1"} value={eleven.baseUrl} onChange={(e) => setEleven({ ...eleven, baseUrl: e.target.value })} aria-label="ElevenLabs base URL" />
            <input className="ui-input" placeholder={provider("elevenlabs")?.model ?? "eleven_turbo_v2_5"} value={eleven.model} onChange={(e) => setEleven({ ...eleven, model: e.target.value })} aria-label="ElevenLabs model" />
            <div className="flex flex-wrap gap-2">
              <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveTts("elevenlabs", eleven)} disabled={busy === "tts-elevenlabs"}>
                <Save size={13} /> Save
              </button>
              {provider("elevenlabs")?.keyConfigured ? (
                <button type="button" className="ui-button ui-button-sm" onClick={() => void saveTts("elevenlabs", eleven, true)} disabled={busy === "tts-elevenlabs"}>
                  Clear key
                </button>
              ) : null}
              <span className="text-[11.5px] text-ink-tertiary">Estimated list price: ${provider("elevenlabs")?.ratePer1MCharsUsd ?? 150} per 1M characters. Not a bill.</span>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-hairline bg-card p-3">
          <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-medium text-ink">
            Dictation (speech to text)
            <span className={cn("rounded-full px-2 py-0.5 text-[10.5px] font-normal", sttStatus?.available ? "bg-success/15 text-success" : "bg-warning/15 text-warning")}>{sttStatus?.available ? "Server configured" : "Browser fallback only"}</span>
          </h3>
          <p className="mb-2 text-[12px] text-ink-secondary">{sttStatus?.setup ?? "Add an OpenAI-compatible /audio/transcriptions API key below, or use a browser with Web Speech dictation."}</p>
          <div className="flex flex-col gap-2">
            <input className="ui-input" type="password" autoComplete="off" placeholder={sttStatus?.keyConfigured ? "API key saved — enter a new key to replace it" : "Dictation API key"} value={stt.apiKey} onChange={(e) => setStt({ ...stt, apiKey: e.target.value })} aria-label="Dictation API key" />
            <input className="ui-input font-mono text-[12px]" placeholder={sttStatus?.baseUrl ?? "https://api.openai.com/v1"} value={stt.baseUrl} onChange={(e) => setStt({ ...stt, baseUrl: e.target.value })} aria-label="Dictation base URL" />
            <input className="ui-input" placeholder={sttStatus?.model ?? "whisper-1"} value={stt.model} onChange={(e) => setStt({ ...stt, model: e.target.value })} aria-label="Dictation model" />
            <div className="flex flex-wrap gap-2">
              <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveStt()} disabled={busy === "stt"}>
                <Save size={13} /> Save
              </button>
              {sttStatus?.keyConfigured ? (
                <button type="button" className="ui-button ui-button-sm" onClick={() => void saveStt(true)} disabled={busy === "stt"}>
                  Clear key
                </button>
              ) : null}
              <span className="text-[11.5px] text-ink-tertiary">Limits: {(sttStatus?.limits?.maxBytes ?? 26214400) / (1024 * 1024)} MB, {Math.round((sttStatus?.limits?.maxDurationMs ?? 120000) / 1000)} s. Audio is held in memory only; the transcript is returned for editing and is never sent or stored automatically.</span>
            </div>
          </div>
          {jobs.length > 0 ? (
            <div className="mt-3">
              <h4 className="mb-1 text-[12px] font-medium text-ink">Recent dictation jobs (metadata only)</h4>
              <div className="flex flex-col gap-1">
                {jobs.map((j: any) => (
                  <div key={j.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline px-2 py-1 text-[11.5px] text-ink-secondary">
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px]">{j.status}</span>
                    <span>{j.provider}</span>
                    <span>{j.durationMs ? `${Math.round(j.durationMs / 1000)} s` : "—"}</span>
                    <span>{j.chars ?? 0} chars</span>
                    <span className="text-ink-tertiary">{fmtTime(j.createdAt)}</span>
                    {j.error ? <span className="text-danger">{j.error}</span> : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="rounded-xl border border-hairline bg-card p-3">
        <h3 className="mb-2 text-[13px] font-medium text-ink">Per-bot voice</h3>
        {active.length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">Create a bot first.</p>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
                Bot
                <select className="ui-input" value={botId} onChange={(e) => setBotId(e.target.value)}>
                  {active.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
              {profile ? (
                <>
                  <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
                    Provider
                    <select className="ui-input" value={profile.provider} onChange={(e) => setProfile({ ...profile, provider: e.target.value })}>
                      <option value="browser">Browser speech (free)</option>
                      <option value="openai">OpenAI-compatible</option>
                      <option value="elevenlabs">ElevenLabs</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
                    Voice
                    <input className="ui-input w-[170px]" placeholder={profile.provider === "browser" ? "System voice name or lang (optional)" : profile.provider === "openai" ? "alloy" : "Voice id"} value={profile.voiceId} onChange={(e) => setProfile({ ...profile, voiceId: e.target.value })} />
                  </label>
                  <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
                    Speed
                    <input className="ui-input w-[90px]" type="number" min={0.5} max={2} step={0.05} value={profile.speed} onChange={(e) => setProfile({ ...profile, speed: e.target.value })} />
                  </label>
                  <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
                    Pitch
                    <input className="ui-input w-[90px]" type="number" min={0.5} max={2} step={0.05} value={profile.pitch} onChange={(e) => setProfile({ ...profile, pitch: e.target.value })} />
                  </label>
                  <label className="flex items-center gap-2 pb-2 text-[12px] text-ink-secondary">
                    <input type="checkbox" checked={Boolean(profile.autoSpeak)} onChange={(e) => setProfile({ ...profile, autoSpeak: e.target.checked })} /> Auto-speak replies
                  </label>
                  <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveProfile()} disabled={busy === "profile"}>
                    <Save size={13} /> Save
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void testVoice()} disabled={busy === "test"}>
                    <Volume2 size={13} /> Test voice
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => stopSpeech()}>
                    Stop
                  </button>
                </>
              ) : (
                <span className="pb-1 text-[12px] text-ink-tertiary">Loading voice profile…</span>
              )}
            </div>
            <p className="mt-2 text-[11.5px] text-ink-tertiary">Secrets are redacted before every spoken reply. Server audio is cached for {status?.cache?.retentionDays ?? 7} day(s) under tts-cache/ and only served to the owning bot.</p>
          </>
        )}
      </div>
    </div>
  );
}

// ── Remote access (Settings tab) ─────────────────────────────

export function RemoteAccessTab({ notify }: { notify: (m: string) => void }) {
  const [config, setConfig] = useState<any | null>(null);
  const [diag, setDiag] = useState<any | null>(null);
  const [publicUrl, setPublicUrl] = useState("");
  const [trustedProxies, setTrustedProxies] = useState("");
  const [allowedOrigins, setAllowedOrigins] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [cfg, d] = await Promise.all([api.remoteConfig(), api.remoteDiagnostics()]);
      setConfig(cfg.config);
      setDiag(d);
      setPublicUrl(cfg.config.publicUrl ?? "");
      setTrustedProxies((cfg.config.trustedProxies ?? []).join(", "));
      setAllowedOrigins((cfg.config.allowedOrigins ?? []).join(", "));
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load remote access settings."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await api.saveRemoteConfig({ publicUrl: publicUrl.trim(), trustedProxies: trustedProxies.trim(), allowedOrigins: allowedOrigins.trim() });
      setConfig(res.config);
      setDiag(await api.remoteDiagnostics());
      setSaved(true);
      notify("Remote access settings saved");
    } catch (err) {
      setError(errMsg(err, "Could not save remote access settings."));
    } finally {
      setBusy(false);
    }
  }

  const checks: any[] = diag?.checks ?? [];
  const tone = (s: string) => (s === "ok" ? "bg-success/15 text-success" : s === "fail" ? "bg-danger/10 text-danger" : "bg-warning/15 text-warning");

  return (
    <div className="flex max-w-[900px] flex-col gap-3">
      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
          <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      {config ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Bind address", `${config.bindHost}:${config.port}`],
            ["Public URL", config.publicUrl || "Not set (local only)"],
            ["HTTPS ready", config.httpsReady ? "Yes" : "No"],
            ["Secure cookies", config.cookieSecure ? "On https requests" : "Not on plain http"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl border border-hairline bg-card px-3 py-2">
              <div className="text-[11px] text-ink-tertiary">{label}</div>
              <div className="truncate text-[12.5px] font-medium text-ink" title={value}>
                {value}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {(config?.warnings ?? []).length > 0 ? (
        <div className="rounded-xl border border-warning/50 bg-warning/10 p-3">
          <p className="mb-1 flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
            <ShieldAlert size={14} className="text-warning" /> Warnings
          </p>
          <ul className="list-disc space-y-0.5 ps-4 text-[12px] text-ink-secondary">
            {config.warnings.map((w: string, i: number) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="rounded-xl border border-hairline bg-card p-4">
        <h3 className="mb-1 text-[13.5px] font-medium text-ink">Configuration</h3>
        <p className="mb-3 text-[12px] text-ink-secondary">
          OpenCrew stays on 127.0.0.1 by default. Put a reverse proxy or Tailscale in front for https. The server trusts X-Forwarded-* headers only from the proxies listed here. Valid https public links are used for shares, webhooks and the Bot API; http URLs are saved with a warning but are not used.
        </p>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
            Public URL (https origin)
            <input className="ui-input font-mono text-[12px]" placeholder="https://crew.example.com" value={publicUrl} onChange={(e) => setPublicUrl(e.target.value)} disabled={Boolean(config?.envOverrides?.publicUrl)} />
            {config?.envOverrides?.publicUrl ? <span className="text-[11px] text-ink-tertiary">Overridden by the OPENCREW_PUBLIC_URL environment variable.</span> : null}
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
            Trusted proxies (IPs or CIDRs, comma separated)
            <input className="ui-input font-mono text-[12px]" placeholder="127.0.0.1, 10.0.0.0/8" value={trustedProxies} onChange={(e) => setTrustedProxies(e.target.value)} disabled={Boolean(config?.envOverrides?.trustedProxies)} />
            {config?.envOverrides?.trustedProxies ? <span className="text-[11px] text-ink-tertiary">Overridden by the OPENCREW_TRUSTED_PROXIES environment variable.</span> : null}
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
            Allowed origins for CORS and cross-origin checks (comma separated)
            <input className="ui-input font-mono text-[12px]" placeholder="https://app.example.com" value={allowedOrigins} onChange={(e) => setAllowedOrigins(e.target.value)} disabled={Boolean(config?.envOverrides?.allowedOrigins)} />
            {config?.envOverrides?.allowedOrigins ? <span className="text-[11px] text-ink-tertiary">Overridden by the OPENCREW_ALLOWED_ORIGINS environment variable.</span> : null}
            <span className="text-[11px] text-ink-tertiary">CORS headers are sent only for the public Bot API (/api/v1). The main app API stays same-origin.</span>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void save()} disabled={busy}>
              <Save size={13} /> Save
            </button>
            <button type="button" className="ui-button ui-button-sm" onClick={() => void load()}>
              <RefreshCw size={13} /> Refresh
            </button>
            {saved ? <span className="text-[12px] text-success">Saved.</span> : null}
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-hairline bg-card p-4">
        <h3 className="mb-2 text-[13.5px] font-medium text-ink">Diagnostics</h3>
        <div className="flex flex-col gap-1.5">
          {checks.map((c: any) => (
            <div key={c.id} className="flex items-start gap-2 rounded-lg border border-hairline px-2.5 py-2 text-[12px]">
              <span className={cn("mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[10.5px]", tone(c.status))}>{c.status}</span>
              <div className="min-w-0">
                <div className="font-medium text-ink">{c.label}</div>
                <div className="text-ink-secondary">{c.detail}</div>
              </div>
            </div>
          ))}
        </div>
        {diag?.testLinks ? (
          <div className="mt-3 flex flex-col gap-1.5 text-[12px]">
            <div className="font-medium text-ink">Test links {diag.testLinks.localOnly ? "(local only)" : "(public https)"}</div>
            {(
              [
                ["App", diag.testLinks.app],
                ["Bot API", diag.testLinks.botApi],
                ["Share link", diag.testLinks.share],
                ["Webhook", diag.testLinks.webhook],
              ] as [string, string][]
            ).map(([label, link]) => (
              <div key={label} className="flex flex-wrap items-center gap-2">
                <span className="w-[80px] shrink-0 text-ink-tertiary">{label}</span>
                <code className="min-w-0 flex-1 break-all rounded-lg border border-hairline bg-app px-2 py-1 font-mono text-[11.5px] text-ink-secondary">{link}</code>
                <button type="button" className="ui-button ui-button-sm" onClick={() => copyText(link, notify, `${label} link copied`)}>
                  <Copy size={12} /> Copy
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {diag?.instructions ? (
        <div className="flex flex-col gap-3">
          {(
            [
              ["Tailscale", diag.instructions.tailscale],
              ["Caddy", diag.instructions.caddy],
              ["nginx", diag.instructions.nginx],
              ["Firewall", diag.instructions.firewall],
            ] as [string, string][]
          ).map(([label, text]) => (
            <div key={label} className="rounded-xl border border-hairline bg-card p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <h4 className="text-[12.5px] font-medium text-ink">{label} guidance</h4>
                <button type="button" className="ui-button ui-button-sm" onClick={() => copyText(text, notify, `${label} snippet copied`)}>
                  <Copy size={12} /> Copy
                </button>
              </div>
              <pre className="overflow-x-auto rounded-lg border border-hairline bg-inset p-2.5 font-mono text-[11px] leading-[16px] text-ink-secondary whitespace-pre-wrap break-words">{text}</pre>
            </div>
          ))}
          <div className="rounded-xl border border-hairline bg-card p-3 text-[12px] text-ink-secondary">
            <p className="mb-1 text-[12.5px] font-medium text-ink">Notes</p>
            <ul className="list-disc space-y-1 ps-4">
              {(diag.instructions.notes ?? []).map((n: string, i: number) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  );
}
