import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, FolderOpen, FolderPlus, RefreshCw, Trash2, Upload, Users } from "lucide-react";
import type { Bot, Department, FolderEntry, TeamFolder, TeamFolderGrant } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function TeamFilesView({
  bots,
  departments,
  refreshKey,
  notify,
}: {
  bots: Bot[];
  departments: Department[];
  refreshKey: number;
  notify: (m: string) => void;
}) {
  const [folders, setFolders] = useState<TeamFolder[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [folder, setFolder] = useState<TeamFolder | null>(null);
  const [entries, setEntries] = useState<FolderEntry[]>([]);
  const [activity, setActivity] = useState<{ type: string; summary: string; createdAt: number }[]>([]);
  const [subPath, setSubPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState({ name: "", description: "", quotaMb: "100", ownerBotId: "" });
  const [newFolder, setNewFolder] = useState("");
  const [showGrants, setShowGrants] = useState(false);
  const [grantForm, setGrantForm] = useState({ subjectType: "bot", subjectId: "", access: "read" });
  const [preview, setPreview] = useState<{ name: string; text: string | null; url?: string; note?: string } | null>(null);
  const [moving, setMoving] = useState<{ from: string } | null>(null);
  const [moveTo, setMoveTo] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const loadList = useCallback(async () => {
    try {
      const res = await api.listTeamFolders();
      setFolders(res.folders);
      setSelectedId((cur) => cur ?? res.folders[0]?.id ?? null);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load team folders.");
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const loadFolder = useCallback(
    async (id: string, path = subPath) => {
      try {
        const res = await api.getTeamFolder(id, path);
        setFolder(res.folder);
        setEntries(res.entries);
        setActivity(res.activity);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not load the folder.");
      }
    },
    [notify, subPath],
  );

  useEffect(() => {
    void loadList();
  }, [loadList, refreshKey]);

  useEffect(() => {
    if (selectedId) void loadFolder(selectedId, subPath);
    else {
      setFolder(null);
      setEntries([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, subPath, refreshKey]);

  async function createFolder() {
    if (!createForm.name.trim()) {
      notify("Enter a folder name.");
      return;
    }
    try {
      const quotaBytes = Math.max(1024, Math.round((Number(createForm.quotaMb) || 100) * 1024 * 1024));
      const res = await api.createTeamFolder({
        name: createForm.name.trim(),
        description: createForm.description.trim(),
        quotaBytes,
        ownerBotId: createForm.ownerBotId || null,
      });
      setCreateForm({ name: "", description: "", quotaMb: "100", ownerBotId: "" });
      setShowCreate(false);
      await loadList();
      setSelectedId(res.folder.id);
      setSubPath("");
      notify("Team folder created");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the folder.");
    }
  }

  async function upload(file: File) {
    if (!selectedId) return;
    try {
      await api.uploadTeamFile(selectedId, subPath, file);
      notify(`Uploaded ${file.name}`);
      await loadList();
      await loadFolder(selectedId);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Upload failed.");
    }
  }

  async function mkdir() {
    if (!selectedId || !newFolder.trim()) return;
    try {
      const target = subPath ? `${subPath}/${newFolder.trim()}` : newFolder.trim();
      await api.mkdirTeamFolder(selectedId, target);
      setNewFolder("");
      await loadFolder(selectedId);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the folder.");
    }
  }

  async function previewEntry(entry: FolderEntry) {
    if (!selectedId) return;
    const lower = entry.name.toLowerCase();
    if (/\.(png|jpe?g|gif|webp)$/.test(lower)) {
      setPreview({ name: entry.name, text: null, url: api.teamDownloadUrl(selectedId, entry.path, true) });
      return;
    }
    try {
      const res = await api.readTeamFile(selectedId, entry.path);
      setPreview({ name: res.file.name, text: res.file.text, note: res.file.text === null ? "No preview is available for this file type. Download it to open it." : undefined });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not read the file.");
    }
  }

  async function removeEntry(entry: FolderEntry) {
    if (!selectedId) return;
    try {
      await api.deleteTeamPath(selectedId, entry.path);
      notify(`Deleted ${entry.name}`);
      await loadList();
      await loadFolder(selectedId);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not delete.");
    }
  }

  async function moveEntry() {
    if (!selectedId || !moving || !moveTo.trim()) return;
    try {
      await api.moveTeamPath(selectedId, moving.from, moveTo.trim());
      setMoving(null);
      setMoveTo("");
      notify("Moved");
      await loadFolder(selectedId);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not move the item.");
    }
  }

  async function addGrant() {
    if (!selectedId || !grantForm.subjectId) return;
    try {
      await api.setTeamGrant(selectedId, grantForm);
      setGrantForm({ ...grantForm, subjectId: "" });
      await loadFolder(selectedId);
      await loadList();
      notify("Access saved");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not save the grant.");
    }
  }

  async function removeGrant(grant: TeamFolderGrant) {
    if (!selectedId) return;
    try {
      await api.removeTeamGrant(selectedId, grant.id);
      await loadFolder(selectedId);
      await loadList();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not remove the grant.");
    }
  }

  async function deleteFolder() {
    if (!selectedId) return;
    try {
      await api.deleteTeamFolder(selectedId);
      setSelectedId(null);
      setFolder(null);
      setSubPath("");
      await loadList();
      notify("Team folder deleted");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not delete the folder.");
    }
  }

  function subjectName(type: string, id: string): string {
    if (type === "bot") return bots.find((b) => b.id === id)?.name ?? id.slice(0, 8);
    if (type === "department") return departments.find((d) => d.id === id)?.name ?? id.slice(0, 8);
    if (type === "team") return "All bots (team)";
    return "Owner";
  }

  const crumbs = subPath ? subPath.split("/").filter(Boolean) : [];
  const activeBots = bots.filter((b) => !b.deletedAt);
  const quotaPct = folder ? Math.min(100, Math.round((folder.usedBytes / Math.max(1, folder.quotaBytes)) * 100)) : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-app">
      <header className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 py-3">
        <FolderOpen size={17} className="text-ink-tertiary" />
        <h1 className="text-[15px] font-semibold text-ink">Team Files</h1>
        <span className="hidden text-[12px] text-ink-tertiary sm:inline">Shared folders with explicit bot and department access.</span>
        <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void loadList()} title="Refresh">
          <RefreshCw size={13} /> Refresh
        </button>
        <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => setShowCreate((v) => !v)}>
          <FolderPlus size={13} /> New shared folder
        </button>
      </header>

      {showCreate ? (
        <div className="shrink-0 border-b border-hairline bg-card px-4 py-3">
          <div className="grid gap-2 md:grid-cols-4">
            <input className="ui-input" placeholder="Folder name" value={createForm.name} onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })} />
            <input className="ui-input" placeholder="Description" value={createForm.description} onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })} />
            <label className="flex items-center gap-1 text-[12px] text-ink-secondary">
              Quota (MB)
              <input className="ui-input h-8 py-1 text-[12px]" type="number" min={1} value={createForm.quotaMb} onChange={(e) => setCreateForm({ ...createForm, quotaMb: e.target.value })} />
            </label>
            <select className="ui-input" value={createForm.ownerBotId} onChange={(e) => setCreateForm({ ...createForm, ownerBotId: e.target.value })}>
              <option value="">Owner bot (optional)</option>
              {activeBots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          <div className="mt-2 flex gap-2">
            <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void createFolder()}>
              Create folder
            </button>
            <button type="button" className="ui-button ui-button-sm" onClick={() => setShowCreate(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <aside className="w-[240px] shrink-0 overflow-y-auto border-e border-hairline p-2 max-md:w-[170px]">
          {loading ? <p className="p-2 text-[12px] text-ink-tertiary">Loading…</p> : null}
          {!loading && folders.length === 0 ? <p className="p-2 text-[12px] text-ink-tertiary">No shared folders yet.</p> : null}
          <div className="flex flex-col gap-1">
            {folders.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => {
                  setSelectedId(f.id);
                  setSubPath("");
                  setPreview(null);
                  setShowGrants(false);
                }}
                className={`rounded-lg px-2.5 py-2 text-start ${f.id === selectedId ? "bg-ink/[0.08]" : "hover:bg-ink/[0.05]"}`}
              >
                <div className="truncate text-[13px] font-medium text-ink">{f.name}</div>
                <div className="mt-0.5 text-[11px] text-ink-tertiary">
                  {f.fileCount} files · {formatBytes(f.usedBytes)} / {formatBytes(f.quotaBytes)}
                </div>
                <div className="mt-1 h-1 overflow-hidden rounded-full bg-ink/10">
                  <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, Math.round((f.usedBytes / Math.max(1, f.quotaBytes)) * 100))}%` }} />
                </div>
              </button>
            ))}
          </div>
        </aside>

        <section className="min-w-0 flex-1 overflow-y-auto p-4">
          {!folder || !selectedId ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <FolderOpen size={28} className="text-ink-tertiary" />
              <p className="mt-2 text-[13px] text-ink-secondary">Select a shared folder or create one.</p>
              <p className="mx-auto mt-1 max-w-[380px] text-[12px] text-ink-tertiary">
                Bots see files only in folders where you give them an access grant. The read_team_file tool checks that grant on the server.
              </p>
            </div>
          ) : (
            <>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h2 className="text-[17px] font-semibold text-ink">{folder.name}</h2>
                {folder.description ? <span className="text-[12px] text-ink-tertiary">{folder.description}</span> : null}
                <div className="ms-auto flex flex-wrap gap-1.5">
                  <button type="button" className={`ui-button ui-button-sm ${showGrants ? "bg-ink/[0.08]" : ""}`} onClick={() => setShowGrants((v) => !v)}>
                    <Users size={13} /> Access & grants ({folder.grants.length})
                  </button>
                  <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => void deleteFolder()}>
                    <Trash2 size={13} /> Delete folder
                  </button>
                </div>
              </div>
              <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-hairline bg-card px-3 py-2 text-[12px]">
                <span className="text-ink-secondary">Quota</span>
                <div className="h-2 min-w-[120px] flex-1 overflow-hidden rounded-full bg-ink/10">
                  <div className={`h-full rounded-full ${quotaPct > 90 ? "bg-danger" : "bg-accent"}`} style={{ width: `${quotaPct}%` }} />
                </div>
                <span className="text-ink-tertiary">
                  {formatBytes(folder.usedBytes)} of {formatBytes(folder.quotaBytes)} ({quotaPct}%)
                </span>
                {folder.ownerBotId ? <span className="text-ink-tertiary">Owner bot: {subjectName("bot", folder.ownerBotId)} (admin)</span> : null}
              </div>
              <p className="mb-3 text-[11px] text-ink-tertiary">
                As the owner you can read every folder. Bots can read only folders with a grant for them, their department, or a team-wide grant. The
                owner bot has full access. Deleting a folder asks you to confirm first.
              </p>

              {showGrants ? (
                <div className="mb-3 rounded-xl border border-hairline bg-card p-3">
                  <h3 className="mb-2 text-[12px] font-medium text-ink-secondary">Access grants</h3>
                  {folder.grants.length === 0 ? <p className="mb-2 text-[12px] text-ink-tertiary">No grants yet. Bots cannot read this folder until you add one.</p> : null}
                  <ul className="mb-2 flex flex-col gap-1">
                    {folder.grants.map((g) => (
                      <li key={g.id} className="flex items-center gap-2 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                        <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink-secondary">{g.subjectType}</span>
                        <span className="min-w-0 flex-1 truncate text-ink">{subjectName(g.subjectType, g.subjectId)}</span>
                        <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[11px] text-accent">{g.access}</span>
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void removeGrant(g)}>
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap items-end gap-2">
                    <select
                      className="ui-input h-8 max-w-[130px] py-1 text-[12px]"
                      value={grantForm.subjectType}
                      onChange={(e) => setGrantForm({ ...grantForm, subjectType: e.target.value, subjectId: "" })}
                    >
                      <option value="bot">Bot</option>
                      <option value="department">Department</option>
                      <option value="team">All bots (team)</option>
                    </select>
                    {grantForm.subjectType === "bot" ? (
                      <select className="ui-input h-8 max-w-[180px] py-1 text-[12px]" value={grantForm.subjectId} onChange={(e) => setGrantForm({ ...grantForm, subjectId: e.target.value })}>
                        <option value="">Choose a bot…</option>
                        {activeBots.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    ) : grantForm.subjectType === "department" ? (
                      <select className="ui-input h-8 max-w-[180px] py-1 text-[12px]" value={grantForm.subjectId} onChange={(e) => setGrantForm({ ...grantForm, subjectId: e.target.value })}>
                        <option value="">Choose a department…</option>
                        {departments.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="self-center text-[12px] text-ink-tertiary">Every active bot gets this access.</span>
                    )}
                    <select className="ui-input h-8 max-w-[110px] py-1 text-[12px]" value={grantForm.access} onChange={(e) => setGrantForm({ ...grantForm, access: e.target.value })}>
                      <option value="read">Read</option>
                      <option value="write">Write</option>
                      <option value="admin">Admin</option>
                    </select>
                    <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => void addGrant()}>
                      Add grant
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-ink-tertiary">A team grant applies to every bot. A department grant applies to bots in that department. Write or admin access is needed for a bot to upload files.</p>
                </div>
              ) : null}

              <div className="mb-2 flex flex-wrap items-center gap-1 text-[12px]">
                <button type="button" className="ui-button ui-button-sm" onClick={() => setSubPath("")} disabled={!subPath}>
                  Root
                </button>
                {crumbs.map((c, i) => {
                  const path = crumbs.slice(0, i + 1).join("/");
                  return (
                    <span key={path} className="flex items-center gap-1">
                      <span className="text-ink-tertiary">/</span>
                      <button type="button" className="rounded px-1.5 py-0.5 text-ink-secondary hover:bg-ink/[0.06]" onClick={() => setSubPath(path)}>
                        {c}
                      </button>
                    </span>
                  );
                })}
                {subPath ? (
                  <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => setSubPath(crumbs.slice(0, -1).join("/"))}>
                    <ArrowUp size={12} /> Up
                  </button>
                ) : null}
              </div>

              <div className="mb-3 flex flex-wrap items-center gap-2">
                <input
                  ref={fileInput}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void upload(f);
                    e.target.value = "";
                  }}
                />
                <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => fileInput.current?.click()}>
                  <Upload size={13} /> Upload file
                </button>
                <input
                  className="ui-input h-8 max-w-[180px] py-1 text-[12px]"
                  placeholder="New subfolder"
                  value={newFolder}
                  onChange={(e) => setNewFolder(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void mkdir();
                  }}
                />
                <button type="button" className="ui-button ui-button-sm" onClick={() => void mkdir()} disabled={!newFolder.trim()}>
                  New folder
                </button>
              </div>

              {entries.length === 0 ? (
                <p className="rounded-lg border border-dashed border-hairline px-3 py-8 text-center text-[12px] text-ink-tertiary">
                  This folder is empty. Upload a file to share it with the team.
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-hairline rounded-xl border border-hairline bg-card">
                  {entries.map((entry) => (
                    <li key={entry.path} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[12px]">
                      {entry.type === "dir" ? (
                        <button type="button" className="min-w-0 flex-1 truncate text-start font-medium text-ink hover:underline" onClick={() => setSubPath(entry.path)}>
                          {entry.name}/
                        </button>
                      ) : (
                        <button type="button" className="min-w-0 flex-1 truncate text-start text-ink hover:underline" onClick={() => void previewEntry(entry)} title="Preview">
                          {entry.name}
                        </button>
                      )}
                      <span className="shrink-0 text-[11px] text-ink-tertiary">{entry.type === "dir" ? "folder" : formatBytes(entry.size)}</span>
                      {entry.type === "file" ? (
                        <a className="ui-button ui-button-sm" href={api.teamDownloadUrl(folder.id, entry.path)}>
                          Download
                        </a>
                      ) : null}
                      {moving?.from === entry.path ? (
                        <span className="flex items-center gap-1">
                          <input className="ui-input h-7 w-[150px] py-0.5 text-[12px]" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} placeholder="new/path.txt" autoFocus />
                          <button type="button" className="ui-button ui-button-sm" onClick={() => void moveEntry()}>
                            Move
                          </button>
                          <button type="button" className="ui-button ui-button-sm" onClick={() => setMoving(null)}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="ui-button ui-button-sm"
                          onClick={() => {
                            setMoving({ from: entry.path });
                            setMoveTo(entry.path);
                          }}
                        >
                          Rename / move
                        </button>
                      )}
                      <button
                        type="button"
                        className="ui-icon-button h-7 w-7 text-ink-tertiary hover:text-danger"
                        onClick={() => void removeEntry(entry)}
                        aria-label={`Delete ${entry.name}`}
                        title="Delete"
                      >
                        <Trash2 size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {preview ? (
                <div className="mt-4 rounded-xl border border-hairline bg-app">
                  <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{preview.name}</span>
                    <button type="button" className="ui-button ui-button-sm" onClick={() => setPreview(null)}>
                      Close preview
                    </button>
                  </div>
                  <div className="max-h-[260px] overflow-auto p-3">
                    {preview.url ? (
                      <img src={preview.url} alt={preview.name} className="max-w-full rounded" />
                    ) : preview.text !== null ? (
                      <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[18px] text-ink">{preview.text}</pre>
                    ) : (
                      <p className="text-[12px] text-ink-tertiary">{preview.note}</p>
                    )}
                  </div>
                  <p className="border-t border-hairline px-3 py-1.5 text-[11px] text-ink-tertiary">Previews are plain text or safe images only. HTML and SVG files are never opened inline.</p>
                </div>
              ) : null}

              <div className="mt-5">
                <h3 className="mb-1.5 text-[12px] font-medium text-ink-secondary">Recent activity</h3>
                {activity.length === 0 ? <p className="text-[12px] text-ink-tertiary">No activity yet.</p> : null}
                <ul className="flex flex-col gap-1 text-[12px]">
                  {activity.slice(0, 8).map((a, i) => (
                    <li key={i} className="flex gap-2">
                      <span className="shrink-0 text-ink-tertiary">{new Date(a.createdAt).toLocaleString()}</span>
                      <span className="text-ink-secondary">{a.summary}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
