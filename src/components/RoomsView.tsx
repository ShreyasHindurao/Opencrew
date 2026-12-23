import { useEffect, useRef, useState } from "react";
import { Plus, Send, Trash2, Users } from "lucide-react";
import type { Bot, Department, Room, RoomMessage, Task } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Avatar, ConfirmDialog, Field, Modal } from "./base";

function RoomDialog({
  room,
  bots,
  departments,
  onClose,
  onSaved,
}: {
  room: Room | null;
  bots: Bot[];
  departments: Department[];
  onClose: () => void;
  onSaved: (room: Room) => void;
}) {
  const [name, setName] = useState(room?.name ?? "");
  const [topic, setTopic] = useState(room?.topic ?? "");
  const [instructions, setInstructions] = useState(room?.instructions ?? "");
  const [leadBotId, setLeadBotId] = useState(room?.leadBotId ?? "");
  const [departmentId, setDepartmentId] = useState(room?.departmentId ?? "");
  const [autoRoute, setAutoRoute] = useState(room?.autoRoute ?? false);
  const [memberIds, setMemberIds] = useState<string[]>(room?.memberIds ?? []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const active = bots.filter((b) => !b.deletedAt && !b.archived);

  function toggleMember(id: string) {
    setMemberIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function save() {
    setError(null);
    if (!name.trim()) {
      setError("A room needs a name.");
      return;
    }
    setBusy(true);
    try {
      if (room) {
        const res = await api.updateRoom(room.id, {
          name: name.trim(),
          topic: topic.trim(),
          instructions,
          leadBotId: leadBotId || null,
          departmentId: departmentId || null,
          autoRoute,
        });
        // Add or remove members to match the checkboxes.
        for (const id of res.room.memberIds) {
          if (!memberIds.includes(id) && id !== res.room.leadBotId) await api.removeRoomMember(room.id, id);
        }
        for (const id of memberIds) {
          if (!res.room.memberIds.includes(id)) await api.addRoomMember(room.id, id);
        }
        const refreshed = await api.getRoom(room.id);
        onSaved(refreshed.room);
      } else {
        const res = await api.createRoom({
          name: name.trim(),
          topic: topic.trim(),
          instructions,
          leadBotId: leadBotId || null,
          departmentId: departmentId || null,
          autoRoute,
          memberIds,
        });
        onSaved(res.room);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the room.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={room ? "Edit room" : "New room"}
      subtitle="Bots in a room share one transcript. Mention a bot with @Name to route a message."
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="ui-button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={save} disabled={busy}>
            {busy ? "Saving…" : room ? "Save room" : "Create room"}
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
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Name">
            <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} dir="auto" />
          </Field>
          <Field label="Topic">
            <input className="ui-input" value={topic} onChange={(e) => setTopic(e.target.value)} dir="auto" />
          </Field>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Lead bot">
            <select className="ui-input" value={leadBotId} onChange={(e) => setLeadBotId(e.target.value)}>
              <option value="">No lead</option>
              {active.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Department">
            <select className="ui-input" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
              <option value="">No department</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Room instructions" hint="Added to the system prompt for every room reply.">
          <textarea
            className="ui-input min-h-[80px] resize-y font-mono text-[12.5px] leading-[19px]"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            dir="auto"
          />
        </Field>
        <label className="flex items-center gap-2 text-[13px] text-ink">
          <input type="checkbox" checked={autoRoute} onChange={(e) => setAutoRoute(e.target.checked)} />
          Auto-route messages without a mention to the lead bot (or the best-scoring bot)
        </label>
        <Field label="Members">
          <div className="flex flex-wrap gap-2">
            {active.length === 0 ? <span className="text-[12px] text-ink-tertiary">Create bots first.</span> : null}
            {active.map((b) => (
              <button
                key={b.id}
                type="button"
                role="checkbox"
                aria-checked={memberIds.includes(b.id)}
                onClick={() => toggleMember(b.id)}
                className={cn(
                  "ui-chip h-8 px-2.5",
                  memberIds.includes(b.id) ? "border-accent-border bg-accent/10 text-ink" : "text-ink-secondary",
                )}
              >
                <Avatar name={b.name} color={b.avatarColor} size={18} />
                {b.name}
              </button>
            ))}
          </div>
        </Field>
      </div>
    </Modal>
  );
}

export function RoomsView({
  bots,
  refreshKey,
  notify,
  onOpenTask,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ room: Room; members: Bot[]; messages: RoomMessage[]; tasks: Task[] } | null>(null);
  const [dialog, setDialog] = useState<{ room: Room | null } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Room | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [addMemberId, setAddMemberId] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  async function loadRooms() {
    try {
      const res = await api.listRooms();
      setRooms(res.rooms);
      setSelectedId((cur) => cur ?? res.rooms[0]?.id ?? null);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load rooms.");
    }
  }

  useEffect(() => {
    void loadRooms();
    api
      .listDepartments()
      .then((res) => setDepartments(res.departments))
      .catch(() => undefined);
  }, [refreshKey, notify]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    api
      .getRoom(selectedId)
      .then(setDetail)
      .catch(() => setDetail(null));
  }, [selectedId, refreshKey]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [detail?.messages.length, selectedId]);

  async function send() {
    const content = draft.trim();
    if (!content || !selectedId || sending) return;
    setSending(true);
    try {
      const res = await api.sendRoomMessage(selectedId, content);
      setDraft("");
      if (res.targets.length === 0) notify("Saved. Mention a bot with @Name or turn on auto-route to get a reply.");
      const next = await api.getRoom(selectedId);
      setDetail(next);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not send the message.");
    } finally {
      setSending(false);
    }
  }

  const activeBots = bots.filter((b) => !b.deletedAt && !b.archived);
  const availableMembers = activeBots.filter((b) => detail && !detail.room.memberIds.includes(b.id));

  return (
    <section className="flex min-w-0 flex-1 bg-app" aria-label="Rooms">
      <div className="flex w-[230px] shrink-0 flex-col border-e border-hairline bg-panel max-md:w-[180px]">
        <div className="flex items-center justify-between px-3 py-3">
          <span className="text-[13px] font-medium text-ink-secondary">Rooms</span>
          <button type="button" className="ui-icon-button" onClick={() => setDialog({ room: null })} aria-label="New room" title="New room">
            <Plus size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {rooms.length === 0 ? (
            <p className="px-2 py-2 text-[12px] text-ink-tertiary">No rooms yet. Create one for multi-bot work.</p>
          ) : null}
          {rooms.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setSelectedId(r.id)}
              className={cn(
                "flex w-full flex-col rounded-lg px-2 py-2 text-start",
                r.id === selectedId ? "bg-ink/[0.08]" : "hover:bg-ink/[0.06]",
              )}
            >
              <span className="truncate text-[13px] font-medium text-ink">{r.name}</span>
              <span className="truncate text-[11px] text-ink-tertiary">
                {r.memberIds.length} member{r.memberIds.length === 1 ? "" : "s"}
                {r.autoRoute ? " · auto-route" : ""}
              </span>
            </button>
          ))}
        </div>
      </div>

      {detail ? (
        <div className="flex min-w-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">
              <Users size={16} className="text-ink-tertiary" />
              <span className="text-[14px] font-medium text-ink">{detail.room.name}</span>
              {detail.room.topic ? <span className="truncate text-[12px] text-ink-tertiary">{detail.room.topic}</span> : null}
              <span className="ms-auto flex items-center gap-1.5">
                <button type="button" className="ui-button ui-button-sm" onClick={() => setDialog({ room: detail.room })}>
                  Edit
                </button>
                <button
                  type="button"
                  className="ui-button ui-button-sm"
                  onClick={async () => {
                    try {
                      const res = await api.updateRoom(detail.room.id, { autoRoute: !detail.room.autoRoute });
                      setDetail({ ...detail, room: res.room });
                    } catch (err) {
                      notify(err instanceof ApiError ? err.message : "Could not update the room.");
                    }
                  }}
                >
                  Auto-route: {detail.room.autoRoute ? "on" : "off"}
                </button>
                <button
                  type="button"
                  className="ui-icon-button text-danger"
                  onClick={() => setConfirmDelete(detail.room)}
                  aria-label="Delete room"
                  title="Delete room"
                >
                  <Trash2 size={15} />
                </button>
              </span>
            </header>

            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
              {detail.messages.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center text-center">
                  <h2 className="text-[18px] font-semibold text-ink">{detail.room.name}</h2>
                  <p className="mt-1 max-w-[360px] text-[13px] text-ink-secondary">
                    Mention a bot with @Name, for example “@Writer draft the plan”, or turn on auto-route.
                  </p>
                </div>
              ) : (
                <div className="mx-auto flex max-w-[46rem] flex-col gap-3">
                  {detail.messages.map((m) => (
                    <div key={m.id} className={cn("flex flex-col", m.role === "user" ? "items-end" : "items-start")}>
                      {m.role !== "user" ? (
                        <span className="mb-1 ps-1 text-[11px] text-ink-tertiary">{m.senderName || "Bot"}</span>
                      ) : null}
                      <div
                        className={cn(
                          "max-w-[85%] whitespace-pre-wrap break-words rounded-3xl px-4 py-2.5 text-[14px] leading-[21px]",
                          m.role === "user"
                            ? "rounded-ee-md bg-bubble-user text-bubble-user-ink"
                            : "rounded-es-md border border-hairline/70 bg-card text-ink",
                        )}
                        dir="auto"
                      >
                        {m.content}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="shrink-0 border-t border-hairline px-3 py-3 md:px-4">
              <div className="mx-auto flex max-w-[46rem] items-end gap-2">
                <textarea
                  className="ui-input max-h-[160px] min-h-[44px] flex-1 resize-none"
                  rows={1}
                  placeholder={`Message ${detail.room.name}. Use @Name to mention a bot.`}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                  dir="auto"
                />
                <button type="button" className="ui-button ui-button-primary" onClick={() => void send()} disabled={sending || !draft.trim()}>
                  <Send size={15} />
                  Send
                </button>
              </div>
            </div>
          </div>

          <aside className="hidden w-[280px] shrink-0 flex-col gap-4 overflow-y-auto border-s border-hairline bg-panel p-4 lg:flex" aria-label="Room details">
            <div>
              <h3 className="mb-1.5 text-[12px] font-medium text-ink-secondary">Instructions</h3>
              <p className="whitespace-pre-wrap rounded-lg border border-hairline bg-card p-2.5 text-[12px] leading-[18px] text-ink-secondary">
                {detail.room.instructions || "No room instructions yet."}
              </p>
            </div>
            <div>
              <h3 className="mb-1.5 text-[12px] font-medium text-ink-secondary">Members</h3>
              <div className="flex flex-col gap-1">
                {detail.members.map((m) => (
                  <div key={m.id} className="flex items-center gap-2 rounded-lg px-1.5 py-1">
                    <Avatar name={m.name} color={m.avatarColor} size={22} />
                    <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{m.name}</span>
                    {detail.room.leadBotId === m.id ? <span className="text-[10px] text-ink-tertiary">Lead</span> : null}
                    <button
                      type="button"
                      className="ui-icon-button h-6 w-6"
                      aria-label={`Remove ${m.name} from the room`}
                      title="Remove from room"
                      onClick={async () => {
                        try {
                          await api.removeRoomMember(detail.room.id, m.id);
                          const next = await api.getRoom(detail.room.id);
                          setDetail(next);
                        } catch (err) {
                          notify(err instanceof ApiError ? err.message : "Could not remove the member.");
                        }
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
              {availableMembers.length > 0 ? (
                <div className="mt-2 flex gap-1.5">
                  <select className="ui-input h-8 flex-1 py-1 text-[12px]" value={addMemberId} onChange={(e) => setAddMemberId(e.target.value)} aria-label="Bot to add">
                    <option value="">Add a bot…</option>
                    {availableMembers.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    disabled={!addMemberId}
                    onClick={async () => {
                      try {
                        await api.addRoomMember(detail.room.id, addMemberId);
                        setAddMemberId("");
                        setDetail(await api.getRoom(detail.room.id));
                      } catch (err) {
                        notify(err instanceof ApiError ? err.message : "Could not add the member.");
                      }
                    }}
                  >
                    Add
                  </button>
                </div>
              ) : null}
            </div>
            <div>
              <h3 className="mb-1.5 text-[12px] font-medium text-ink-secondary">Room tasks ({detail.tasks.length})</h3>
              {detail.tasks.length === 0 ? (
                <p className="text-[12px] text-ink-tertiary">No tasks linked to this room yet. Delegated tasks appear here.</p>
              ) : (
                <div className="flex flex-col gap-1">
                  {detail.tasks.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => onOpenTask(t.id)}
                      className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-card px-2 py-1.5 text-start text-[12px] hover:bg-ink/[0.04]"
                    >
                      <span className="min-w-0 flex-1 truncate text-ink">{t.title}</span>
                      <span className="shrink-0 text-[11px] text-ink-tertiary">{t.status}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </aside>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
          <Users size={22} className="text-ink-tertiary" />
          <p className="text-[14px] font-medium text-ink">No room selected</p>
          <p className="max-w-[320px] text-[13px] text-ink-secondary">Create a room to let several bots work together in one shared transcript.</p>
          <button type="button" className="ui-button ui-button-primary mt-2" onClick={() => setDialog({ room: null })}>
            <Plus size={15} /> New room
          </button>
        </div>
      )}

      {dialog ? (
        <RoomDialog
          room={dialog.room}
          bots={bots}
          departments={departments}
          onClose={() => setDialog(null)}
          onSaved={(room) => {
            setDialog(null);
            setSelectedId(room.id);
            void loadRooms();
            notify("Room saved");
          }}
        />
      ) : null}
      {confirmDelete ? (
        <ConfirmDialog
          title={`Delete “${confirmDelete.name}”`}
          message="This deletes the room and its shared transcript. Bot chat threads stay."
          confirmLabel="Delete room"
          danger
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => {
            const id = confirmDelete.id;
            setConfirmDelete(null);
            void api
              .deleteRoom(id)
              .then(async () => {
                setSelectedId(null);
                setDetail(null);
                await loadRooms();
                notify("Room deleted");
              })
              .catch((err) => notify(err instanceof ApiError ? err.message : "Could not delete the room."));
          }}
        />
      ) : null}
    </section>
  );
}
