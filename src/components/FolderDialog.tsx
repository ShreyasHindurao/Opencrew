import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Copy, FileText, Folder, FolderOpen, HardDrive, RefreshCw, Trash2, Upload, X } from "lucide-react";
import type { Bot, FolderEntry, FolderView } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function FolderDialog({ bot, onClose, notify }: { bot: Bot; onClose: () => void; notify: (m: string) => void }) {
  const [folder, setFolder] = useState<FolderView | null>(null);
  const [subPath, setSubPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [mountPath, setMountPath] = useState("");
  const [newFolder, setNewFolder] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [preview, setPreview] = useState<{ name: string; text: string | null; note?: string; truncated: boolean; size: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(
    async (path = subPath) => {
      setLoading(true);
      setError("");
      try {
        const res = await api.getBotFolder(bot.id, path);
        setFolder(res.folder);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not load the folder.");
      } finally {
        setLoading(false);
      }
    },
    [bot.id, subPath],
  );

  useEffect(() => {
    void load("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id]);

  async function openFolder(path: string) {
    setSubPath(path);
    setPreview(null);
    await load(path);
  }

  async function upload(file: File) {
    try {
      await api.uploadBotFile(bot.id, subPath, file);
      notify(`Uploaded ${file.name}`);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Upload failed.");
    }
  }

  async function mkdir() {
    const name = newFolder.trim();
    if (!name) return;
    try {
      const target = subPath ? `${subPath}/${name}` : name;
      await api.mkdirBotFolder(bot.id, target);
      setNewFolder("");
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the folder.");
    }
  }

  async function remove(entry: FolderEntry) {
    try {
      await api.deleteBotPath(bot.id, entry.path);
      notify(`Deleted ${entry.name}`);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not delete.");
    }
  }

  async function previewEntry(entry: FolderEntry) {
    try {
      const res = await api.readBotFile(bot.id, entry.path);
      setPreview({ name: res.file.name, text: res.file.text, note: res.file.note, truncated: res.file.truncated, size: res.file.size });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not read the file.");
    }
  }

  async function mount() {
    try {
      const res = await api.mountBotFolder(bot.id, mountPath.trim());
      setFolder(res.folder);
      setSubPath("");
      setMountPath("");
      notify("Folder mounted");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not mount the folder.");
    }
  }

  async function unmount() {
    try {
      const res = await api.unmountBotFolder(bot.id);
      setFolder(res.folder);
      setSubPath("");
      notify("Using the default folder again");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not reset the folder.");
    }
  }

  async function clearFolder() {
    try {
      const res = await api.clearBotFolder(bot.id, true);
      setFolder(res.folder);
      setSubPath("");
      setConfirmClear(false);
      notify("Working folder cleared. Memory notes were kept.");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not clear the folder.");
    }
  }

  function copyPath() {
    if (!folder) return;
    void navigator.clipboard?.writeText(folder.path).then(
      () => notify("Path copied"),
      () => notify("Could not copy the path."),
    );
  }

  const crumbs = subPath ? subPath.split("/").filter(Boolean) : [];

  return (
    <Modal
      title={`${bot.name} — working folder`}
      subtitle="Files inside this folder are what the bot reads and writes with its tools. The browser cannot open your file manager."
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
      {error ? <p className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p> : null}
      {folder ? (
        <>
          <div className="mb-3 rounded-xl border border-hairline bg-card p-3">
            <div className="flex flex-wrap items-center gap-2">
              <HardDrive size={14} className="text-ink-tertiary" />
              <code className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary" title={folder.path}>
                {folder.displayPath}
              </code>
              <button type="button" className="ui-button ui-button-sm" onClick={copyPath} title="Copy path">
                <Copy size={12} /> Copy
              </button>
              <button type="button" className="ui-button ui-button-sm" onClick={() => void load()} title="Refresh">
                <RefreshCw size={12} /> Refresh
              </button>
              {folder.mounted ? (
                <button type="button" className="ui-button ui-button-sm" onClick={() => void unmount()}>
                  Use default folder
                </button>
              ) : null}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-3 text-[12px] text-ink-tertiary">
              <span>{folder.stats.files} files</span>
              <span>{folder.stats.folders} folders</span>
              <span>{formatBytes(folder.stats.bytes)}</span>
              <span className="rounded-full bg-ink/[0.06] px-2 py-0.5">{folder.mounted ? "Mounted existing folder" : "Managed default folder"}</span>
            </div>
            {!folder.mounted ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {confirmClear ? (
                  <>
                    <span className="text-[12px] text-danger">Clear all working files? MEMORY.md and memory notes stay.</span>
                    <button type="button" className="ui-button ui-button-sm ui-button-danger" onClick={() => void clearFolder()}>
                      Yes, clear files
                    </button>
                    <button type="button" className="ui-button ui-button-sm" onClick={() => setConfirmClear(false)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button type="button" className="ui-button ui-button-sm" onClick={() => setConfirmClear(true)}>
                    Clear working files (keeps memory)
                  </button>
                )}
              </div>
            ) : null}
            <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-hairline pt-3">
              <label className="min-w-0 flex-1">
                <span className="mb-1 block text-[12px] font-medium text-ink-secondary">Use an existing folder instead</span>
                <input
                  className="ui-input"
                  value={mountPath}
                  onChange={(e) => setMountPath(e.target.value)}
                  placeholder="C:\\Users\\you\\Documents\\bot-folder or /home/you/bot-folder"
                />
              </label>
              <button type="button" className="ui-button ui-button-sm" onClick={() => void mount()} disabled={!mountPath.trim()}>
                Mount folder
              </button>
            </div>
            <p className="mt-1 text-[11px] text-ink-tertiary">Reserved system folders and folders inside the OpenCrew data folder are refused. Tools stay inside the working folder.</p>
          </div>

          <div className="mb-2 flex flex-wrap items-center gap-1 text-[12px]">
            <button type="button" className="ui-button ui-button-sm" onClick={() => void openFolder("")} disabled={!subPath}>
              Root
            </button>
            {crumbs.map((c, i) => {
              const path = crumbs.slice(0, i + 1).join("/");
              return (
                <span key={path} className="flex items-center gap-1">
                  <span className="text-ink-tertiary">/</span>
                  <button type="button" className="rounded px-1.5 py-0.5 text-ink-secondary hover:bg-ink/[0.06]" onClick={() => void openFolder(path)}>
                    {c}
                  </button>
                </span>
              );
            })}
            {folder.entries.some((e) => e.name === "..") || subPath ? (
              <button
                type="button"
                className="ui-button ui-button-sm ms-auto"
                onClick={() => {
                  const parent = crumbs.slice(0, -1).join("/");
                  void openFolder(parent);
                }}
              >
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
              className="ui-input h-8 max-w-[200px] py-1 text-[12px]"
              value={newFolder}
              onChange={(e) => setNewFolder(e.target.value)}
              placeholder="New folder name"
              onKeyDown={(e) => {
                if (e.key === "Enter") void mkdir();
              }}
            />
            <button type="button" className="ui-button ui-button-sm" onClick={() => void mkdir()} disabled={!newFolder.trim()}>
              New folder
            </button>
          </div>

          {loading ? (
            <p className="py-4 text-[12px] text-ink-tertiary">Loading…</p>
          ) : folder.entries.length === 0 ? (
            <p className="rounded-lg border border-dashed border-hairline px-3 py-6 text-center text-[12px] text-ink-tertiary">This folder is empty.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-hairline rounded-xl border border-hairline bg-card">
              {folder.entries.map((entry) => (
                <li key={entry.path} className="flex items-center gap-2 px-3 py-2 text-[12px]">
                  {entry.type === "dir" ? <Folder size={14} className="shrink-0 text-ink-tertiary" /> : <FileText size={14} className="shrink-0 text-ink-tertiary" />}
                  {entry.type === "dir" ? (
                    <button type="button" className="min-w-0 flex-1 truncate text-start font-medium text-ink hover:underline" onClick={() => void openFolder(entry.path)}>
                      {entry.name}
                    </button>
                  ) : (
                    <button type="button" className="min-w-0 flex-1 truncate text-start text-ink hover:underline" onClick={() => void previewEntry(entry)} title="Preview">
                      {entry.name}
                    </button>
                  )}
                  <span className="shrink-0 text-[11px] text-ink-tertiary">{entry.type === "dir" ? "folder" : formatBytes(entry.size)}</span>
                  <button type="button" className="ui-icon-button h-7 w-7 text-ink-tertiary hover:text-danger" onClick={() => void remove(entry)} aria-label={`Delete ${entry.name}`} title="Delete">
                    <Trash2 size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {preview ? (
            <div className="mt-4 rounded-xl border border-hairline bg-app">
              <div className="flex items-center gap-2 border-b border-hairline px-3 py-2">
                <FolderOpen size={13} className="text-ink-tertiary" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{preview.name}</span>
                <span className="text-[11px] text-ink-tertiary">{formatBytes(preview.size)}</span>
                <button type="button" className="ui-icon-button h-6 w-6" onClick={() => setPreview(null)} aria-label="Close preview">
                  <X size={12} />
                </button>
              </div>
              <div className="max-h-[240px] overflow-auto p-3">
                {preview.text !== null ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[18px] text-ink">{preview.text}</pre>
                ) : (
                  <p className="text-[12px] text-ink-tertiary">{preview.note ?? "No preview is available for this file type."}</p>
                )}
                {preview.truncated ? <p className="mt-2 text-[11px] text-ink-tertiary">Preview is cut at 64 KB. Download the file for all of it.</p> : null}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <p className="py-6 text-center text-[12px] text-ink-tertiary">{loading ? "Loading…" : "No folder data."}</p>
      )}
    </Modal>
  );
}
