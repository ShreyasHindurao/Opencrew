import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Download, FileArchive, Plus, RefreshCw, Save, Search, Send, Trash2, Upload } from "lucide-react";
import type { Bot, Skill, SkillVersion } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { ConfirmDialog, Field } from "./base";

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function base64ToBlob(base64: string, mime: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || "application/octet-stream" });
}

interface EditorState {
  id: string | null;
  name: string;
  description: string;
  version: string;
  tags: string;
  useWhen: string;
  content: string;
  note: string;
}

function emptyEditor(): EditorState {
  return { id: null, name: "", description: "", version: "1.0.0", tags: "", useWhen: "", content: "", note: "" };
}

export function SkillsView({
  bots,
  refreshKey,
  notify,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
}) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "draft" | "published">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState>(emptyEditor());
  const [versions, setVersions] = useState<SkillVersion[]>([]);
  const [selectedSkill, setSelectedSkill] = useState<Skill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Skill | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const activeBots = useMemo(() => bots.filter((b) => !b.deletedAt), [bots]);

  const load = useCallback(async () => {
    try {
      const res = await api.listSkills();
      setSkills(res.skills);
      setError(null);
      return res.skills;
    } catch (err) {
      setError(errMsg(err, "Could not load skills."));
      return [];
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const openSkill = useCallback(async (id: string) => {
    setSelectedId(id);
    setBusy("load");
    setError(null);
    try {
      const res = await api.getSkill(id);
      setSelectedSkill(res.skill);
      setVersions(res.versions);
      setEditor({
        id: res.skill.id,
        name: res.skill.name,
        description: res.skill.description,
        version: res.skill.version,
        tags: res.skill.tags.join(", "),
        useWhen: res.skill.useWhen,
        content: res.skill.content,
        note: "",
      });
    } catch (err) {
      setError(errMsg(err, "Could not open the skill."));
    } finally {
      setBusy(null);
    }
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (statusFilter !== "all" && s.status !== statusFilter) return false;
      if (!q) return true;
      return `${s.name} ${s.description} ${s.tags.join(" ")} ${s.useWhen} ${s.content}`.toLowerCase().includes(q);
    });
  }, [skills, query, statusFilter]);

  const dirty =
    editor.id === null
      ? Boolean(editor.name.trim() || editor.content.trim())
      : Boolean(
          selectedSkill &&
            (editor.name !== selectedSkill.name ||
              editor.description !== selectedSkill.description ||
              editor.version !== selectedSkill.version ||
              editor.tags !== selectedSkill.tags.join(", ") ||
              editor.useWhen !== selectedSkill.useWhen ||
              editor.content !== selectedSkill.content),
        );

  function startNew() {
    setSelectedId(null);
    setSelectedSkill(null);
    setVersions([]);
    setEditor(emptyEditor());
  }

  function tagsFromEditor(): string[] {
    return editor.tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  async function saveDraft(quiet = false): Promise<Skill | null> {
    if (!editor.name.trim()) {
      setError("A skill needs a name.");
      return null;
    }
    if (!editor.content.trim()) {
      setError("A skill needs instructions in its content.");
      return null;
    }
    setBusy("save");
    setError(null);
    try {
      const payload = {
        name: editor.name.trim(),
        description: editor.description.trim(),
        version: editor.version.trim() || "1.0.0",
        tags: tagsFromEditor(),
        useWhen: editor.useWhen.trim(),
        content: editor.content,
      };
      const res = editor.id
        ? await api.updateSkill(editor.id, { ...payload, note: editor.note.trim() })
        : await api.createSkill(payload);
      if (!quiet) notify("Draft saved. Publishing makes it available to bots.");
      await load();
      await openSkill(res.skill.id);
      return res.skill;
    } catch (err) {
      setError(errMsg(err, "Could not save the skill."));
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function publish() {
    setBusy("publish");
    setError(null);
    try {
      let id = editor.id;
      if (!id || dirty) {
        const saved = await saveDraft(true);
        if (!saved) return;
        id = saved.id;
      }
      const res = await api.publishSkill(id, editor.note.trim());
      notify(`Published ${res.skill.name} v${res.skill.version}`);
      await load();
      await openSkill(id);
    } catch (err) {
      setError(errMsg(err, "Could not publish the skill."));
    } finally {
      setBusy(null);
    }
  }

  async function confirmDelete() {
    const s = deleteTarget;
    setDeleteTarget(null);
    if (!s) return;
    setBusy("delete");
    try {
      await api.deleteSkill(s.id);
      notify(`Skill ${s.name} deleted`);
      if (selectedId === s.id) startNew();
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not delete the skill."));
    } finally {
      setBusy(null);
    }
  }

  async function exportSkill(s: Skill) {
    setBusy("export");
    setError(null);
    try {
      const res = await api.exportSkill(s.id);
      const blob = base64ToBlob(res.base64, res.mime);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      notify(`Exported ${res.filename}`);
    } catch (err) {
      setError(errMsg(err, "Could not export the skill."));
    } finally {
      setBusy(null);
    }
  }

  async function importFiles(fileList: FileList | null, mode: "files" | "folder") {
    if (!fileList || fileList.length === 0) return;
    setBusy("import");
    setError(null);
    try {
      const files = Array.from(fileList);
      const zip = files.find((f) => f.name.toLowerCase().endsWith(".zip"));
      if (zip && files.length === 1) {
        const buf = await zip.arrayBuffer();
        let binary = "";
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i += 256) {
          binary += String.fromCharCode(...bytes.slice(i, i + 256));
        }
        const res = await api.importSkills({ zipBase64: btoa(binary) });
        notify(`Imported ${res.skills.length} skill${res.skills.length === 1 ? "" : "s"} from zip`);
        await refreshAfterImport(res.skills);
        return;
      }
      const allowed = files.filter((f) => /\.(md|markdown|txt|json)$/i.test(f.name));
      if (allowed.length === 0) {
        setError("Choose a .zip bundle, or Markdown/text files (or a folder with SKILL.md and helper files).");
        return;
      }
      const payloadFiles: { path: string; content: string }[] = [];
      for (const f of allowed) {
        const rel = mode === "folder" ? (f as any).webkitRelativePath || f.name : f.name;
        // Keep bundle-relative paths without the top folder for folder imports.
        const path = rel.split(/[\\/]/).slice(mode === "folder" ? 1 : 0).join("/") || f.name;
        payloadFiles.push({ path, content: await f.text() });
      }
      const res = await api.importSkills({ files: payloadFiles });
      notify(`Imported ${res.skills.length} skill${res.skills.length === 1 ? "" : "s"}`);
      await refreshAfterImport(res.skills);
    } catch (err) {
      setError(errMsg(err, "Could not import the files."));
    } finally {
      setBusy(null);
      if (fileInput.current) fileInput.current.value = "";
      if (folderInput.current) folderInput.current.value = "";
    }
  }

  async function refreshAfterImport(created: Skill[]) {
    await load();
    if (created[0]) await openSkill(created[0].id);
  }

  async function toggleBotAssign(botId: string, on: boolean) {
    if (!editor.id) return;
    setBusy(`assign:${botId}`);
    setError(null);
    try {
      const current = await api.getBotSkills(botId);
      const ids = new Set(current.skills.map((s) => s.id));
      if (on) ids.add(editor.id);
      else ids.delete(editor.id);
      await api.assignBotSkills(botId, [...ids]);
      await load();
      if (editor.id) await openSkill(editor.id);
    } catch (err) {
      setError(errMsg(err, "Could not change bot assignment."));
    } finally {
      setBusy(null);
    }
  }

  function loadVersion(v: SkillVersion) {
    setEditor((cur) => ({ ...cur, content: v.content, version: v.version, note: `Restored from v${v.version}` }));
    notify(`Loaded v${v.version} into the editor. Save to keep it as a new draft version.`);
  }

  const selectedPublished = Boolean(selectedSkill && selectedSkill.status === "published" && !dirty);

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-app" aria-label="Skills">
      <header className="shrink-0 border-b border-hairline px-4 py-3 md:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <h1 className="flex items-center gap-2 text-[19px] font-semibold tracking-[-0.01em] text-ink">
              <BookOpen size={18} /> Skills
            </h1>
            <p className="mt-0.5 text-[12px] text-ink-tertiary">
              Reusable skill packages. A skill is visible to a bot only after you publish it and assign it to that bot or its department. Use{" "}
              <span className="font-mono">$skill-name</span> to request one in chat.
            </p>
          </div>
          <button type="button" className="ui-button ui-button-primary" onClick={startNew}>
            <Plus size={14} /> New skill
          </button>
          <button type="button" className="ui-button" disabled={busy === "import"} onClick={() => fileInput.current?.click()}>
            <Upload size={14} /> Import files
          </button>
          <button type="button" className="ui-button" disabled={busy === "import"} onClick={() => folderInput.current?.click()}>
            <FileArchive size={14} /> Import folder
          </button>
          <input ref={fileInput} type="file" accept=".zip,.md,.markdown,.txt,.json" multiple className="hidden" onChange={(e) => void importFiles(e.target.files, "files")} aria-label="Import skill files" />
          <input ref={folderInput} type="file" multiple className="hidden" {...({ webkitdirectory: "" } as any)} onChange={(e) => void importFiles(e.target.files, "folder")} aria-label="Import skill folder" />
        </div>
      </header>

      {error ? (
        <p className="mx-4 mt-3 rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger md:mx-6" role="alert">
          {error}
        </p>
      ) : null}

      <div className="flex min-h-0 flex-1 max-lg:flex-col">
        {/* Left: Finder-like list */}
        <aside className="flex w-[300px] shrink-0 flex-col border-e border-hairline max-lg:w-full max-lg:border-b max-lg:border-e-0">
          <div className="border-b border-hairline p-3">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-ink-tertiary" />
              <input
                className="ui-input h-8 ps-8 text-[12px]"
                placeholder="Search skills, tags, when to use"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search skills"
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1">
              {(["all", "published", "draft"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={cn("h-7 rounded-full px-2.5 text-[12px]", statusFilter === f ? "bg-ink text-app" : "text-ink-secondary hover:bg-ink/[0.06]")}
                  onClick={() => setStatusFilter(f)}
                  aria-pressed={statusFilter === f}
                >
                  {f === "all" ? "All" : f === "draft" ? "Drafts" : "Published"} ({f === "all" ? skills.length : skills.filter((s) => s.status === f).length})
                </button>
              ))}
              <button type="button" className="ui-icon-button ms-auto h-7 w-7" onClick={() => void load()} aria-label="Refresh skills" title="Refresh">
                <RefreshCw size={13} />
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2 max-lg:max-h-[260px]">
            {filtered.length === 0 ? (
              <p className="px-2 py-4 text-[12px] text-ink-tertiary">
                {skills.length === 0 ? "No skills yet. Create one or import files." : "No skill matches this search."}
              </p>
            ) : null}
            <div className="flex flex-col gap-1">
              {filtered.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => void openSkill(s.id)}
                  className={cn(
                    "rounded-xl border px-2.5 py-2 text-start transition-colors",
                    selectedId === s.id ? "border-accent-border bg-accent/10" : "border-transparent hover:bg-ink/[0.05]",
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{s.name}</span>
                    <span className={cn("rounded-full px-1.5 py-0.5 text-[10px]", s.status === "published" ? "bg-success/15 text-success" : "bg-warning/15 text-warning")}>
                      {s.status === "published" ? "Published" : "Draft"}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate text-[12px] text-ink-secondary">{s.description || "No description"}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-ink-tertiary">
                    <span className="font-mono">v{s.version}</span>
                    {s.tags.slice(0, 3).map((t) => (
                      <span key={t} className="rounded bg-ink/[0.06] px-1">
                        #{t}
                      </span>
                    ))}
                    {s.botIds.length > 0 ? <span>· {s.botIds.length} bot{s.botIds.length === 1 ? "" : "s"}</span> : null}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </aside>

        {/* Right: editor */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
          <div className="mx-auto flex max-w-[760px] flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="me-auto text-[15px] font-medium text-ink">
                {editor.id ? (selectedSkill?.name ?? "Skill") : "New skill"}
                {selectedSkill ? (
                  <span className="ms-2 text-[12px] font-normal text-ink-tertiary">
                    {selectedSkill.status === "published" ? `Published · current version ${selectedSkill.version}` : "Draft · not available to bots"}
                  </span>
                ) : null}
              </h2>
              {editor.id ? (
                <button type="button" className="ui-button ui-button-sm" disabled={busy === "export"} onClick={() => selectedSkill && void exportSkill(selectedSkill)}>
                  <Download size={13} /> Export zip
                </button>
              ) : null}
              {editor.id ? (
                <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => selectedSkill && setDeleteTarget(selectedSkill)}>
                  <Trash2 size={13} /> Delete
                </button>
              ) : null}
            </div>

            {dirty && editor.id ? (
              <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-warning">
                Unsaved or edited content. Saving makes this skill a draft and removes it from bot use until you publish it again.
              </p>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Name" hint="Shown to bots and used for $name mentions.">
                <input className="ui-input" value={editor.name} onChange={(e) => setEditor({ ...editor, name: e.target.value })} placeholder="weekly-report" maxLength={100} />
              </Field>
              <Field label="Version">
                <input className="ui-input font-mono text-[12px]" value={editor.version} onChange={(e) => setEditor({ ...editor, version: e.target.value })} placeholder="1.0.0" maxLength={30} />
              </Field>
            </div>
            <Field label="Description">
              <input className="ui-input" value={editor.description} onChange={(e) => setEditor({ ...editor, description: e.target.value })} placeholder="One line about what this skill helps with." maxLength={240} />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Tags" hint="Comma separated.">
                <input className="ui-input" value={editor.tags} onChange={(e) => setEditor({ ...editor, tags: e.target.value })} placeholder="reports, writing" />
              </Field>
              <Field label="When to use">
                <input className="ui-input" value={editor.useWhen} onChange={(e) => setEditor({ ...editor, useWhen: e.target.value })} placeholder="When the user asks for a weekly summary." maxLength={300} />
              </Field>
            </div>
            <Field label="Skill content (Markdown)" hint="These instructions are given to the bot when the skill is used. Imported files from a bundle are kept with it.">
              <textarea
                className="ui-input min-h-[300px] resize-y font-mono text-[12.5px] leading-[19px]"
                value={editor.content}
                onChange={(e) => setEditor({ ...editor, content: e.target.value })}
                placeholder={"# Steps\n1. Gather the numbers.\n2. Write a short summary.\n3. List open risks."}
              />
            </Field>
            <Field label="Change note (optional)">
              <input className="ui-input" value={editor.note} onChange={(e) => setEditor({ ...editor, note: e.target.value })} placeholder="What changed in this version?" maxLength={300} />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="ui-button" disabled={busy !== null || !dirty} onClick={() => void saveDraft()}>
                <Save size={14} /> {busy === "save" ? "Saving…" : editor.id ? "Save as draft" : "Create draft"}
              </button>
              <button type="button" className="ui-button ui-button-primary" disabled={busy !== null || !editor.name.trim() || !editor.content.trim()} onClick={() => void publish()}>
                <Send size={14} /> {busy === "publish" ? "Publishing…" : "Publish"}
              </button>
              {editor.id ? (
                <button type="button" className="ui-button" onClick={startNew}>
                  New blank skill
                </button>
              ) : null}
              {selectedPublished ? <span className="text-[12px] text-ink-tertiary">Published skills can be assigned to bots on the right below.</span> : null}
            </div>

            {editor.id ? (
              <>
                <section className="rounded-2xl border border-hairline bg-card p-4">
                  <h3 className="mb-1 text-[13px] font-medium text-ink">Assign to bots</h3>
                  <p className="mb-2 text-[12px] text-ink-tertiary">A bot gets the skill only when the skill is published and assigned to the bot or its department.</p>
                  {activeBots.length === 0 ? <p className="text-[12px] text-ink-tertiary">No bots yet.</p> : null}
                  <div className="flex flex-wrap gap-2">
                    {activeBots.map((b) => {
                      const checked = Boolean(selectedSkill?.botIds.includes(b.id));
                      return (
                        <label key={b.id} className="flex items-center gap-1.5 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                          <input type="checkbox" checked={checked} disabled={busy === `assign:${b.id}`} onChange={(e) => void toggleBotAssign(b.id, e.target.checked)} />
                          {b.name}
                        </label>
                      );
                    })}
                  </div>
                </section>

                <section className="rounded-2xl border border-hairline bg-card p-4">
                  <h3 className="mb-2 text-[13px] font-medium text-ink">Version history ({versions.length})</h3>
                  {versions.length === 0 ? (
                    <p className="text-[12px] text-ink-tertiary">No saved versions yet.</p>
                  ) : (
                    <ul className="flex flex-col gap-1.5">
                      {versions.map((v) => (
                        <li key={v.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-2.5 py-2 text-[12px]">
                          <span className="font-mono text-ink">v{v.version}</span>
                          <span className={cn("rounded-full px-1.5 py-0.5 text-[10px]", v.status === "published" ? "bg-success/15 text-success" : "bg-ink/[0.07] text-ink-secondary")}>{v.status}</span>
                          <span className="text-ink-tertiary">{new Date(v.createdAt).toLocaleString()}</span>
                          {v.note ? <span className="min-w-0 flex-1 truncate text-ink-secondary">{v.note}</span> : <span className="flex-1" />}
                          <button type="button" className="ui-button ui-button-sm" onClick={() => loadVersion(v)}>
                            Load into editor
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            ) : (
              <p className="text-[12px] text-ink-tertiary">
                Tip: import a zip bundle (SKILL.md inside a folder) or a folder with SKILL.md to create a skill with its helper files.
              </p>
            )}
          </div>
        </div>
      </div>

      {deleteTarget ? (
        <ConfirmDialog
          title={`Delete skill ${deleteTarget.name}?`}
          message="This removes the skill, all its versions and its bot assignments. This cannot be undone."
          confirmLabel="Delete skill"
          danger
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </section>
  );
}
