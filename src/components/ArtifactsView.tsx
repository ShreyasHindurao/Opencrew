import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, Boxes, Download, FilePlus2, Link2, RefreshCw, Trash2, Upload } from "lucide-react";
import type { Artifact, ArtifactDetail, Bot, ProjectSummary } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

const KINDS = ["", "text", "markdown", "image", "pdf", "data", "archive", "document", "chat_export", "task_output", "other"];

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtifactsView({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [items, setItems] = useState<Artifact[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ q: "", projectId: "", ownerBotId: "", kind: "", tag: "" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ArtifactDetail | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState("");
  const [projectDraft, setProjectDraft] = useState("");
  const [linkKind, setLinkKind] = useState("task");
  const [linkRef, setLinkRef] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [note, setNote] = useState({ name: "", content: "", tags: "" });
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q: Record<string, string> = {};
      if (filters.q.trim()) q.q = filters.q.trim();
      if (filters.projectId) q.projectId = filters.projectId;
      if (filters.ownerBotId) q.ownerBotId = filters.ownerBotId;
      if (filters.kind) q.kind = filters.kind;
      if (filters.tag.trim()) q.tag = filters.tag.trim();
      const res = await api.listArtifacts({ ...q, limit: 100 });
      setItems(res.artifacts);
      setTotal(res.total);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load artifacts.");
    } finally {
      setLoading(false);
    }
  }, [filters, notify]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    api
      .listProjects()
      .then((res) => setProjects(res.projects))
      .catch(() => undefined);
  }, [refreshKey]);

  const loadDetail = useCallback(
    async (id: string) => {
      try {
        const res = await api.getArtifact(id);
        setDetail(res);
        setNameDraft(res.artifact.name);
        setTagsDraft(res.artifact.tags.join(", "));
        setProjectDraft(res.artifact.projectId ?? "");
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not load the artifact.");
      }
    },
    [notify],
  );

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail, refreshKey]);

  async function uploadFile(file: File) {
    try {
      const res = await api.uploadArtifact(file, { tags: filters.tag || undefined });
      notify(`Uploaded ${res.artifact.name}`);
      await load();
      setSelectedId(res.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Upload failed.");
    }
  }

  async function createNote() {
    if (!note.name.trim() || !note.content.trim()) {
      notify("A name and some text are needed.");
      return;
    }
    try {
      const res = await api.createArtifact({
        name: note.name.trim(),
        content: note.content,
        tags: note.tags.split(",").map((t) => t.trim()).filter(Boolean),
      });
      setNote({ name: "", content: "", tags: "" });
      setShowCreate(false);
      notify("Artifact created");
      await load();
      setSelectedId(res.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the artifact.");
    }
  }

  async function saveMeta() {
    if (!detail) return;
    try {
      await api.updateArtifact(detail.artifact.id, {
        name: nameDraft.trim(),
        tags: tagsDraft.split(",").map((t) => t.trim()).filter(Boolean),
        projectId: projectDraft || null,
      });
      notify("Artifact saved");
      await load();
      await loadDetail(detail.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not save the artifact.");
    }
  }

  async function addVersion() {
    if (!detail) return;
    try {
      const res = await api.addArtifactVersion(detail.artifact.id, { content: String(detail.preview.content ?? ""), note: "Edited in artifact hub" });
      notify(`Version ${res.artifact.version} saved`);
      await load();
      await loadDetail(detail.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not add a version.");
    }
  }

  async function addLink() {
    if (!detail || !linkRef.trim()) return;
    try {
      await api.addArtifactLink(detail.artifact.id, linkKind, linkRef.trim());
      setLinkRef("");
      notify("Link added");
      await loadDetail(detail.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not add the link.");
    }
  }

  async function removeLink(linkId: string) {
    if (!detail) return;
    try {
      await api.removeArtifactLink(detail.artifact.id, linkId);
      await loadDetail(detail.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not remove the link.");
    }
  }

  async function archive() {
    if (!detail) return;
    try {
      await api.deleteArtifact(detail.artifact.id, false);
      notify("Artifact archived");
      await load();
      await loadDetail(detail.artifact.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not archive the artifact.");
    }
  }

  async function removePermanently() {
    if (!detail) return;
    try {
      await api.deleteArtifact(detail.artifact.id, true);
      notify("Artifact deleted permanently");
      setSelectedId(null);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not delete the artifact.");
    }
  }

  function botName(id: string | null): string {
    if (!id) return "No owner bot";
    return bots.find((b) => b.id === id)?.name ?? "Unknown bot";
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-app">
      <header className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 py-3">
        <Boxes size={17} className="text-ink-tertiary" />
        <h1 className="text-[15px] font-semibold text-ink">Artifacts</h1>
        <span className="text-[12px] text-ink-tertiary">One registry for deliverables from uploads, tools and task results.</span>
        <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void load()} title="Refresh">
          <RefreshCw size={13} /> Refresh
        </button>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void uploadFile(f);
            e.target.value = "";
          }}
        />
        <button type="button" className="ui-button ui-button-sm" onClick={() => fileInput.current?.click()}>
          <Upload size={13} /> Upload
        </button>
        <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => setShowCreate((v) => !v)}>
          <FilePlus2 size={13} /> New text artifact
        </button>
      </header>

      {showCreate ? (
        <div className="shrink-0 border-b border-hairline bg-card px-4 py-3">
          <div className="grid gap-2 md:grid-cols-2">
            <input className="ui-input" placeholder="File name (for example plan.md)" value={note.name} onChange={(e) => setNote({ ...note, name: e.target.value })} />
            <input className="ui-input" placeholder="Tags (comma separated)" value={note.tags} onChange={(e) => setNote({ ...note, tags: e.target.value })} />
            <textarea className="ui-input min-h-[90px] md:col-span-2" placeholder="Content" value={note.content} onChange={(e) => setNote({ ...note, content: e.target.value })} />
          </div>
          <div className="mt-2 flex gap-2">
            <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void createNote()}>
              Create artifact
            </button>
            <button type="button" className="ui-button ui-button-sm" onClick={() => setShowCreate(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-2">
        <input className="ui-input h-8 w-[180px] py-1 text-[12px]" placeholder="Search name or tag" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
        <select className="ui-input h-8 max-w-[170px] py-1 text-[12px]" value={filters.projectId} onChange={(e) => setFilters({ ...filters, projectId: e.target.value })}>
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select className="ui-input h-8 max-w-[150px] py-1 text-[12px]" value={filters.ownerBotId} onChange={(e) => setFilters({ ...filters, ownerBotId: e.target.value })}>
          <option value="">All bots</option>
          {bots
            .filter((b) => !b.deletedAt)
            .map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
        </select>
        <select className="ui-input h-8 max-w-[140px] py-1 text-[12px]" value={filters.kind} onChange={(e) => setFilters({ ...filters, kind: e.target.value })}>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {k || "All types"}
            </option>
          ))}
        </select>
        <input className="ui-input h-8 w-[120px] py-1 text-[12px]" placeholder="Tag" value={filters.tag} onChange={(e) => setFilters({ ...filters, tag: e.target.value })} />
        <span className="ms-auto text-[11px] text-ink-tertiary">{total} artifact{total === 1 ? "" : "s"}</span>
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto p-3">
          {loading ? <p className="p-3 text-[12px] text-ink-tertiary">Loading…</p> : null}
          {!loading && items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-hairline px-4 py-10 text-center">
              <Boxes size={22} className="mx-auto text-ink-tertiary" />
              <p className="mt-2 text-[13px] text-ink-secondary">No artifacts match these filters.</p>
              <p className="mt-1 text-[12px] text-ink-tertiary">Upload a file, create a text artifact, or let a bot publish one with publish_artifact.</p>
            </div>
          ) : null}
          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {items.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => setSelectedId(a.id)}
                className={`rounded-xl border p-3 text-start transition-colors ${a.id === selectedId ? "border-accent-border bg-card" : "border-hairline bg-card hover:bg-ink/[0.03]"}`}
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={a.name}>
                    {a.name}
                  </span>
                  <span className="shrink-0 rounded-full bg-ink/[0.06] px-1.5 py-0.5 text-[10px] text-ink-secondary">{a.kind}</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1 text-[11px] text-ink-tertiary">
                  <span>{formatBytes(a.size)}</span>
                  <span>· v{a.version}</span>
                  {a.ownerBotId ? <span>· {botName(a.ownerBotId)}</span> : null}
                  {a.projectId ? <span>· {projects.find((p) => p.id === a.projectId)?.name ?? "project"}</span> : null}
                  {a.lifecycle !== "active" ? <span className="text-warning">· {a.lifecycle}</span> : null}
                </div>
                {a.tags.length ? (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {a.tags.map((t) => (
                      <span key={t} className="rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                        #{t}
                      </span>
                    ))}
                  </div>
                ) : null}
              </button>
            ))}
          </div>
        </div>

        <aside className="w-[380px] shrink-0 overflow-y-auto border-s border-hairline bg-panel p-4 max-lg:w-[320px]">
          {!detail ? (
            <p className="text-[12px] text-ink-tertiary">Select an artifact to see its preview, metadata and links.</p>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex items-start gap-2">
                <h2 className="min-w-0 flex-1 break-words text-[15px] font-semibold text-ink">{detail.artifact.name}</h2>
                <a className="ui-button ui-button-sm" href={api.artifactDownloadUrl(detail.artifact.id)} title="Download">
                  <Download size={13} /> Download
                </a>
              </div>
              <div className="flex flex-wrap gap-1 text-[11px] text-ink-tertiary">
                <span>{detail.artifact.kind}</span>
                <span>· {detail.artifact.mime}</span>
                <span>· v{detail.artifact.version}</span>
                <span>· {formatBytes(detail.artifact.size)}</span>
                <span>· {detail.artifact.lifecycle}</span>
              </div>
              <div className="rounded-lg border border-hairline bg-card p-2 text-[11px] text-ink-secondary">
                <div className="flex justify-between gap-2">
                  <span>Owner bot</span>
                  <span className="text-ink">{botName(detail.artifact.ownerBotId)}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>Hash (SHA-256)</span>
                  <code title={detail.artifact.hash}>{detail.artifact.hash.slice(0, 16)}…</code>
                </div>
                <div className="flex justify-between gap-2">
                  <span>Created</span>
                  <span>{new Date(detail.artifact.createdAt).toLocaleString()}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>Updated</span>
                  <span>{new Date(detail.artifact.updatedAt).toLocaleString()}</span>
                </div>
                {detail.artifact.folderPath ? (
                  <div className="mt-1 break-all">
                    <span>Folder: </span>
                    <code>{detail.artifact.folderPath}</code>
                  </div>
                ) : null}
              </div>

              <section>
                <h3 className="mb-1 text-[12px] font-medium text-ink-secondary">Preview</h3>
                <div className="max-h-[260px] overflow-auto rounded-lg border border-hairline bg-app p-2.5">
                  {detail.preview.type === "text" ? (
                    <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[18px] text-ink">{detail.preview.content}</pre>
                  ) : detail.preview.type === "image" ? (
                    <img src={detail.preview.url} alt={detail.artifact.name} className="max-w-full rounded" />
                  ) : (
                    <p className="text-[12px] text-ink-tertiary">{detail.preview.note ?? "No preview is available for this file type."}</p>
                  )}
                </div>
                {detail.preview.truncated ? <p className="mt-1 text-[11px] text-ink-tertiary">Preview is cut at 64 KB. Download for the full file.</p> : null}
                {detail.preview.type === "text" && detail.artifact.lifecycle !== "deleted" ? (
                  <button type="button" className="ui-button ui-button-sm mt-1.5" onClick={() => void addVersion()}>
                    Save preview text as a new version
                  </button>
                ) : null}
              </section>

              <section className="flex flex-col gap-2">
                <label className="text-[12px] font-medium text-ink-secondary">
                  Name
                  <input className="ui-input mt-1 h-8 py-1 text-[12px]" value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} />
                </label>
                <label className="text-[12px] font-medium text-ink-secondary">
                  Tags (comma separated)
                  <input className="ui-input mt-1 h-8 py-1 text-[12px]" value={tagsDraft} onChange={(e) => setTagsDraft(e.target.value)} />
                </label>
                <label className="text-[12px] font-medium text-ink-secondary">
                  Project
                  <select className="ui-input mt-1 h-8 py-1 text-[12px]" value={projectDraft} onChange={(e) => setProjectDraft(e.target.value)}>
                    <option value="">No project</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void saveMeta()}>
                  Save metadata
                </button>
              </section>

              <section>
                <h3 className="mb-1 flex items-center gap-1 text-[12px] font-medium text-ink-secondary">
                  <Link2 size={12} /> Links to sources
                </h3>
                {detail.artifact.links.length === 0 ? <p className="text-[11px] text-ink-tertiary">No links yet.</p> : null}
                <ul className="flex flex-col gap-1">
                  {detail.artifact.links.map((l) => (
                    <li key={l.id} className="flex items-center gap-2 rounded border border-hairline bg-card px-2 py-1 text-[11.5px]">
                      <span className="text-ink-secondary">{l.kind}</span>
                      <code className="min-w-0 flex-1 truncate text-ink" title={l.refId}>
                        {l.refId}
                      </code>
                      <button type="button" className="ui-button ui-button-sm" onClick={() => void removeLink(l.id)}>
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  <select className="ui-input h-8 max-w-[100px] py-1 text-[12px]" value={linkKind} onChange={(e) => setLinkKind(e.target.value)}>
                    {["task", "message", "thread", "project", "bot"].map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                  <input className="ui-input h-8 min-w-0 flex-1 py-1 text-[12px]" placeholder="Reference id" value={linkRef} onChange={(e) => setLinkRef(e.target.value)} />
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void addLink()} disabled={!linkRef.trim()}>
                    Add link
                  </button>
                </div>
              </section>

              <section>
                <h3 className="mb-1 text-[12px] font-medium text-ink-secondary">Versions</h3>
                <ul className="flex flex-col gap-1 text-[11.5px]">
                  {detail.versions.map((v) => (
                    <li key={v.id} className="flex items-center gap-2 rounded border border-hairline bg-card px-2 py-1">
                      <span className="font-medium text-ink">v{v.version}</span>
                      <code title={v.hash}>{v.hash.slice(0, 10)}</code>
                      <span className="truncate text-ink-tertiary">{v.note}</span>
                      <span className="ms-auto shrink-0 text-ink-tertiary">{new Date(v.createdAt).toLocaleDateString()}</span>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="flex flex-wrap gap-1.5 border-t border-hairline pt-3">
                {detail.artifact.lifecycle !== "archived" && detail.artifact.lifecycle !== "deleted" ? (
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void archive()}>
                    <Archive size={13} /> Archive
                  </button>
                ) : null}
                {detail.artifact.lifecycle === "archived" ? (
                  <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => void removePermanently()}>
                    <Trash2 size={13} /> Delete permanently
                  </button>
                ) : null}
                <span className="text-[11px] text-ink-tertiary">Archive first. Permanent delete is refused while a task or message link exists.</span>
              </section>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
