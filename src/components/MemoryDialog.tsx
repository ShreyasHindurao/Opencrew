import { useCallback, useEffect, useRef, useState } from "react";
import { Brain, History, Plus, RefreshCw, RotateCcw, Save, Trash2 } from "lucide-react";
import type { Bot, MemoryFileInfo, MemoryJournalEntry, MemoryRecallRecord, MemoryUpkeepJob } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";

function titleFor(path: string): string {
  if (path === "MEMORY.md") return "MEMORY.md (core)";
  return path.replace(/^memory\//, "").replace(/\.md$/, "");
}

function simpleDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const a = before.split("\n");
  const b = after.split("\n");
  const bSet = new Set(b);
  const aSet = new Set(a);
  return {
    added: b.filter((l) => l.trim() && !aSet.has(l)).slice(0, 12),
    removed: a.filter((l) => l.trim() && !bSet.has(l)).slice(0, 12),
  };
}

export function MemoryDialog({ bot, onClose, notify }: { bot: Bot; onClose: () => void; notify: (m: string) => void }) {
  const [files, setFiles] = useState<MemoryFileInfo[]>([]);
  const [activePath, setActivePath] = useState("MEMORY.md");
  const [content, setContent] = useState("");
  const [original, setOriginal] = useState("");
  const [hash, setHash] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState("");
  const [tab, setTab] = useState<"editor" | "journal" | "brain">("editor");
  const [journal, setJournal] = useState<MemoryJournalEntry[]>([]);
  const [recalls, setRecalls] = useState<MemoryRecallRecord[]>([]);
  const [upkeepJobs, setUpkeepJobs] = useState<MemoryUpkeepJob[]>([]);
  const [upkeepEnabled, setUpkeepEnabled] = useState(false);
  const [upkeepBusy, setUpkeepBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [newTopic, setNewTopic] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameTo, setRenameTo] = useState("");
  const saveRef = useRef<() => Promise<void>>(async () => {});

  const loadMeta = useCallback(async () => {
    try {
      const [mem, hist, rec, up] = await Promise.all([
        api.getMemory(bot.id),
        api.memoryHistory(bot.id, { limit: 60 }),
        api.memoryRecalls(bot.id, { limit: 15 }),
        api.getMemoryUpkeep(bot.id),
      ]);
      setFiles(mem.files);
      setJournal(hist.entries);
      setRecalls(rec.recalls);
      setUpkeepEnabled(up.enabled);
      setUpkeepJobs(up.jobs);
      return mem.files;
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load memory.");
      return [];
    }
  }, [bot.id, notify]);

  const openFile = useCallback(
    async (path: string) => {
      setLoading(true);
      setConflict("");
      setRenaming(false);
      try {
        const res = await api.readMemoryFile(bot.id, path);
        setActivePath(path);
        setContent(res.file.content);
        setOriginal(res.file.content);
        setHash(res.file.hash);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not open the memory file.");
      } finally {
        setLoading(false);
      }
    },
    [bot.id, notify],
  );

  useEffect(() => {
    void (async () => {
      const list = await loadMeta();
      const first = list.find((f) => f.isMain)?.path ?? "MEMORY.md";
      await openFile(first);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id]);

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const res = await api.saveMemoryFile(bot.id, { path: activePath, content, expectedHash: hash, reason: reason.trim() || undefined });
      setContent(res.file.content);
      setOriginal(res.file.content);
      setHash(res.file.hash);
      setReason("");
      setConflict("");
      notify(res.saved.redacted > 0 ? `Saved. ${res.saved.redacted} secret item(s) were redacted.` : "Memory saved");
      await loadMeta();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(err.message);
      } else {
        notify(err instanceof ApiError ? err.message : "Could not save memory.");
      }
    } finally {
      setSaving(false);
    }
  }
  saveRef.current = save;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  async function reloadFromServer() {
    await openFile(activePath);
    notify("Reloaded the latest version");
  }

  async function undo(entry: MemoryJournalEntry) {
    try {
      const res = await api.undoMemory(bot.id, entry.id);
      notify(`Restored ${res.restored.path}`);
      await loadMeta();
      if (res.restored.path === activePath || res.file) await openFile(res.restored.path);
      else await openFile(activePath);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not undo.");
    }
  }

  async function createTopic() {
    const name = newTopic.trim();
    if (!name) return;
    const path = `memory/${name.replace(/[^\w\- ]+/g, "_").replace(/\s+/g, "-").toLowerCase()}.md`;
    if (files.some((f) => f.path === path)) {
      notify("A note with that name already exists.");
      return;
    }
    try {
      await api.saveMemoryFile(bot.id, { path, content: `# ${name}\n\n`, reason: "New topic note" });
      setNewTopic("");
      await loadMeta();
      await openFile(path);
      setTab("editor");
      notify("Topic note created");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the note.");
    }
  }

  async function renameCurrent() {
    const target = renameTo.trim();
    if (!target || activePath === "MEMORY.md") return;
    const path = target.startsWith("memory/") ? target : `memory/${target.replace(/[^\w\- ]+/g, "_")}${target.endsWith(".md") ? "" : ".md"}`;
    try {
      await api.renameMemoryFile(bot.id, activePath, path);
      setRenaming(false);
      setRenameTo("");
      await loadMeta();
      await openFile(path);
      notify("Note renamed");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not rename the note.");
    }
  }

  async function deleteCurrent() {
    if (activePath === "MEMORY.md") {
      notify("MEMORY.md cannot be deleted. Clear its text instead.");
      return;
    }
    try {
      await api.deleteMemoryFile(bot.id, activePath);
      await loadMeta();
      await openFile("MEMORY.md");
      notify("Note deleted. You can undo this from the journal.");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not delete the note.");
    }
  }

  async function toggleUpkeep() {
    try {
      const res = await api.setMemoryUpkeep(bot.id, !upkeepEnabled);
      setUpkeepEnabled(res.enabled);
      notify(res.enabled ? "Daily memory upkeep is on" : "Daily memory upkeep is off");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not change upkeep.");
    }
  }

  async function runUpkeep(apply: boolean) {
    setUpkeepBusy(true);
    try {
      const res = await api.runMemoryUpkeep(bot.id, { apply });
      notify(apply ? `Upkeep saved ${res.job.applied.length} fact(s).` : `Upkeep proposed ${res.job.proposals.length} fact(s).`);
      await loadMeta();
      if (apply) await openFile(activePath);
      setTab("brain");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Memory upkeep failed.");
    } finally {
      setUpkeepBusy(false);
    }
  }

  const dirty = content !== original;
  const diff = dirty ? simpleDiff(original, content) : { added: [], removed: [] };

  return (
    <Modal
      title={`${bot.name} — memory`}
      subtitle="Markdown memory notes. Secrets are redacted before anything is saved. Every change is journaled and can be undone."
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="ui-button" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="mb-3 flex items-center gap-1 border-b border-hairline pb-2">
        {(["editor", "journal", "brain"] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={`ui-button ui-button-sm ${tab === t ? "bg-ink/[0.08] font-medium text-ink" : ""}`}
            onClick={() => setTab(t)}
          >
            {t === "editor" ? "Editor" : t === "journal" ? "Journal & undo" : "Recalls & upkeep"}
          </button>
        ))}
        <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void loadMeta()} title="Refresh">
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {tab === "editor" ? (
        <div className="grid gap-4 md:grid-cols-[200px_1fr]">
          <div>
            <div className="mb-2 flex flex-col gap-1">
              {files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => void openFile(f.path)}
                  className={`flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-[12px] ${
                    f.path === activePath ? "bg-ink/[0.08] font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.06]"
                  }`}
                  title={f.path}
                >
                  <Brain size={12} className="shrink-0 text-ink-tertiary" />
                  <span className="min-w-0 flex-1 truncate">{titleFor(f.path)}</span>
                </button>
              ))}
            </div>
            <div className="flex gap-1">
              <input
                className="ui-input h-8 min-w-0 flex-1 py-1 text-[12px]"
                value={newTopic}
                onChange={(e) => setNewTopic(e.target.value)}
                placeholder="New topic"
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createTopic();
                }}
              />
              <button type="button" className="ui-button ui-button-sm" onClick={() => void createTopic()} disabled={!newTopic.trim()} title="Create topic note">
                <Plus size={12} />
              </button>
            </div>
            <p className="mt-2 text-[11px] text-ink-tertiary">Topics live in memory/&lt;name&gt;.md inside the bot folder.</p>
          </div>

          <div className="min-w-0">
            {conflict ? (
              <div className="mb-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-ink">
                <p className="font-medium">Conflict: {conflict}</p>
                <p className="mt-1 text-ink-secondary">Your edit is still in the editor. Copy your text, reload the latest version, then paste it back.</p>
                <div className="mt-2 flex gap-2">
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void reloadFromServer()}>
                    Reload latest
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => setConflict("")}>
                    Keep editing
                  </button>
                </div>
              </div>
            ) : null}
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-ink">{activePath}</span>
              {dirty ? <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">Unsaved changes</span> : null}
              <span className="ms-auto flex items-center gap-1">
                {activePath !== "MEMORY.md" ? (
                  <>
                    {renaming ? (
                      <>
                        <input
                          className="ui-input h-7 w-[140px] py-0.5 text-[12px]"
                          value={renameTo}
                          onChange={(e) => setRenameTo(e.target.value)}
                          placeholder="new-name"
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void renameCurrent();
                            if (e.key === "Escape") setRenaming(false);
                          }}
                        />
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void renameCurrent()}>
                          Save name
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ui-button ui-button-sm"
                        onClick={() => {
                          setRenaming(true);
                          setRenameTo(activePath.replace(/^memory\//, "").replace(/\.md$/, ""));
                        }}
                      >
                        Rename
                      </button>
                    )}
                    <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => void deleteCurrent()}>
                      <Trash2 size={12} /> Delete
                    </button>
                  </>
                ) : null}
              </span>
            </div>
            {loading ? (
              <p className="py-8 text-center text-[12px] text-ink-tertiary">Loading…</p>
            ) : (
              <textarea
                className="ui-input min-h-[260px] w-full resize-y font-mono text-[12.5px] leading-[19px]"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                spellCheck={false}
                aria-label="Memory content"
              />
            )}
            {dirty ? (
              <div className="mt-2 rounded-lg border border-hairline bg-card p-2 text-[11px]">
                <p className="mb-1 font-medium text-ink-secondary">Before you save</p>
                {diff.removed.map((l, i) => (
                  <p key={`r${i}`} className="truncate text-danger" title={l}>
                    − {l}
                  </p>
                ))}
                {diff.added.map((l, i) => (
                  <p key={`a${i}`} className="truncate text-success" title={l}>
                    + {l}
                  </p>
                ))}
                {diff.added.length === 0 && diff.removed.length === 0 ? <p className="text-ink-tertiary">Whitespace changes only.</p> : null}
              </div>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                className="ui-input h-8 min-w-[160px] flex-1 py-1 text-[12px]"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Reason for this change (optional, shown in the journal)"
              />
              <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void save()} disabled={!dirty || saving}>
                <Save size={13} /> {saving ? "Saving…" : "Save memory"}
              </button>
            </div>
            <p className="mt-1 text-[11px] text-ink-tertiary">Preview is the raw Markdown. Secrets like API keys and passwords become [REDACTED] before the file is written.</p>
          </div>
        </div>
      ) : null}

      {tab === "journal" ? (
        <div className="flex flex-col gap-2">
          {journal.length === 0 ? <p className="py-6 text-center text-[12px] text-ink-tertiary">No memory changes yet.</p> : null}
          {journal.map((e) => (
            <div key={e.id} className="rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                <History size={13} className="text-ink-tertiary" />
                <span className="font-medium text-ink">
                  {e.action} · {e.path}
                </span>
                {e.undoneBy ? <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink-tertiary">Undone</span> : null}
                <span className="ms-auto text-[11px] text-ink-tertiary">{new Date(e.createdAt).toLocaleString()}</span>
              </div>
              <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-ink-tertiary">
                <span>Actor: {e.actor}</span>
                {e.reason ? <span>Reason: {e.reason}</span> : null}
                {e.beforeHash ? <span title={e.beforeHash}>Before: {e.beforeHash.slice(0, 8)}</span> : null}
                {e.afterHash ? <span title={e.afterHash}>After: {e.afterHash.slice(0, 8)}</span> : null}
              </div>
              {e.action !== "undo" && !e.undoneBy ? (
                <div className="mt-2">
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void undo(e)}>
                    <RotateCcw size={12} /> {e.beforeContent === null ? "Undo (remove file)" : "Undo (restore previous text)"}
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {tab === "brain" ? (
        <div className="flex flex-col gap-5">
          <section>
            <h3 className="mb-2 text-[13px] font-medium text-ink">Memory upkeep</h3>
            <p className="mb-2 text-[12px] text-ink-secondary">
              Upkeep reads recent turns with the helper model. It saves only facts that have a quote from the conversation, skips duplicates and writes a daily log in memory/log/. It never saves secrets.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="ui-button ui-button-sm" onClick={() => void toggleUpkeep()}>
                {upkeepEnabled ? "Daily upkeep is ON — click to turn off" : "Daily upkeep is OFF — click to opt in"}
              </button>
              <button type="button" className="ui-button ui-button-sm" onClick={() => void runUpkeep(true)} disabled={upkeepBusy}>
                {upkeepBusy ? "Working…" : "Run upkeep now (save facts)"}
              </button>
              <button type="button" className="ui-button ui-button-sm" onClick={() => void runUpkeep(false)} disabled={upkeepBusy}>
                Preview only
              </button>
            </div>
            {upkeepJobs.length > 0 ? (
              <div className="mt-3 flex flex-col gap-2">
                {upkeepJobs.slice(0, 5).map((job) => (
                  <div key={job.id} className="rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink">Upkeep {job.status}</span>
                      <span className="text-[11px] text-ink-tertiary">{new Date(job.createdAt).toLocaleString()}</span>
                      {job.logPath ? <span className="text-[11px] text-ink-tertiary">Log: {job.logPath}</span> : null}
                    </div>
                    {job.error ? <p className="mt-1 text-danger">{job.error}</p> : null}
                    {job.applied.map((a, i) => (
                      <p key={i} className="mt-1 text-success">
                        Saved to {a.path}: {a.text}
                      </p>
                    ))}
                    {job.proposals.filter((p) => !job.applied.some((a) => a.text === p.text)).map((p, i) => (
                      <p key={`p${i}`} className="mt-1 text-ink-secondary">
                        Proposed ({p.path}): {p.text}
                      </p>
                    ))}
                    {job.rejected.map((r, i) => (
                      <p key={`r${i}`} className="mt-1 text-ink-tertiary">
                        Skipped “{r.text}”: {r.reason}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
            ) : null}
          </section>
          <section>
            <h3 className="mb-2 text-[13px] font-medium text-ink">Recent auto-recalls</h3>
            {recalls.length === 0 ? (
              <p className="text-[12px] text-ink-tertiary">No memory notes were recalled yet. Recalls happen on new turns when words match your notes.</p>
            ) : (
              <div className="flex flex-col gap-2">
                {recalls.slice(0, 8).map((r) => (
                  <div key={r.id} className="rounded-lg border border-hairline bg-card px-3 py-2 text-[12px]">
                    <div className="flex items-center justify-between text-[11px] text-ink-tertiary">
                      <span>{r.threadId ? `Thread ${r.threadId.slice(0, 8)}` : "No thread"}</span>
                      <span>{new Date(r.createdAt).toLocaleString()}</span>
                    </div>
                    {r.items.map((it, i) => (
                      <p key={i} className="mt-1 text-ink-secondary">
                        <span className="font-medium text-ink">[{it.source}] {it.path}:</span> {it.excerpt}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}
    </Modal>
  );
}
