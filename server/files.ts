import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  FolderEntry,
  FolderGrantAccess,
  FolderGrantSubject,
  FolderView,
  TeamFolder,
  TeamFolderGrant,
  ThreadFolderView,
} from "../shared/types.ts";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import { MAX_UPLOAD_BYTES, UploadError, validateAndSniff } from "./attachments.ts";
import { resolveInsideRoot } from "./tools.ts";
import type { ArtifactService } from "./artifacts.ts";

type Row = Record<string, any>;

const MAX_FOLDER_FILE_BYTES = MAX_UPLOAD_BYTES;
const PREVIEW_BYTES = 64 * 1024;
const ACCESS_RANK: Record<FolderGrantAccess, number> = { read: 1, write: 2, admin: 3 };
const DEFAULT_TEAM_QUOTA = 100 * 1024 * 1024;

const RESERVED_WINDOWS_PREFIX = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
  "c:\\system volume information",
];
const RESERVED_WINDOWS_EXACT = ["c:\\users", "c:\\users\\public", "c:\\users\\default"];
const RESERVED_POSIX_PREFIX = ["/etc", "/bin", "/sbin", "/usr", "/lib", "/lib64", "/var", "/sys", "/proc", "/dev", "/boot", "/root", "/system", "/library", "/private"];

export function isReservedSystemPath(absPath: string): boolean {
  const norm = resolve(absPath);
  const lower = norm.toLowerCase().replace(/[\\/]+$/, "");
  if (dirname(norm) === norm) return true; // drive root or filesystem root
  if (/^[a-z]:\\?$/.test(lower + "\\")) return true;
  if (RESERVED_WINDOWS_EXACT.some((p) => lower === p)) return true;
  if (RESERVED_WINDOWS_PREFIX.some((p) => lower === p || lower.startsWith(`${p}\\`))) return true;
  if (RESERVED_POSIX_PREFIX.some((p) => lower === p || lower.startsWith(`${p}/`))) return true;
  return false;
}

function isInside(parent: string, child: string): boolean {
  const rel = resolve(parent) === resolve(child) ? "" : resolve(child).slice(resolve(parent).length);
  if (resolve(parent) === resolve(child)) return true;
  return resolve(child).startsWith(resolve(parent) + sep) && rel.length > 0;
}

export function safeName(name: string): string {
  const clean = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "_").trim();
  if (!clean || clean === "." || clean === "..") throw new AppError(400, "That name is not allowed.");
  if (clean.length > 180) throw new AppError(400, "Use a shorter name.");
  return clean;
}

function listDir(root: string, rel: string): FolderEntry[] {
  const full = resolveInsideRoot(root, rel || ".");
  if (!existsSync(full)) throw new AppError(404, "Folder not found.");
  if (!statSync(full).isDirectory()) throw new AppError(400, "That path is not a folder.");
  const entries = readdirSync(full, { withFileTypes: true }).sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const prefix = rel && rel !== "." ? `${rel.replace(/\\/g, "/").replace(/\/+$/, "")}/` : "";
  return entries.slice(0, 500).map((e) => {
    const childRel = `${prefix}${e.name}`;
    let size = 0;
    let modifiedAt = 0;
    try {
      const st = statSync(join(full, e.name));
      size = st.isDirectory() ? 0 : st.size;
      modifiedAt = Math.round(st.mtimeMs);
    } catch {
      // ignore dangling entries
    }
    return { name: e.name, path: childRel, type: e.isDirectory() ? "dir" : "file", size, modifiedAt } as FolderEntry;
  });
}

function folderStats(root: string): { files: number; folders: number; bytes: number } {
  let files = 0;
  let folders = 0;
  let bytes = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      if (e.isDirectory()) {
        folders += 1;
        walk(join(dir, e.name), depth + 1);
      } else if (e.isFile()) {
        files += 1;
        try {
          bytes += statSync(join(dir, e.name)).size;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(root, 0);
  return { files, folders, bytes };
}

function atomicWriteBytes(target: string, data: Buffer): void {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, target);
}

export interface EffectiveRoot {
  root: string;
  kind: "thread" | "bot";
  label: string;
  relative: string;
  mounted: boolean;
}

/** Effective working folder for a turn: thread task folder first, then a mounted bot folder, then the bot folder. */
export function resolveEffectiveRoot(db: DatabaseSync, dataDir: string, botId: string, threadId: string): EffectiveRoot {
  const tf = db.prepare(`SELECT kind, path FROM thread_folders WHERE thread_id = ?`).get(threadId) as { kind: string; path: string } | undefined;
  if (tf) {
    const root = join(dataDir, ...tf.path.split("/"));
    if (existsSync(root)) {
      return { root, kind: "thread", label: tf.path, relative: tf.path, mounted: false };
    }
  }
  const mounted = db.prepare(`SELECT root_path FROM workspace_roots WHERE kind = 'bot' AND ref_id = ? AND mounted = 1`).get(botId) as
    | { root_path: string }
    | undefined;
  if (mounted && existsSync(mounted.root_path)) {
    return { root: mounted.root_path, kind: "bot", label: mounted.root_path, relative: `workspaces/bots/${botId}`, mounted: true };
  }
  const rel = `workspaces/bots/${botId}`;
  return { root: join(dataDir, "workspaces", "bots", botId), kind: "bot", label: rel, relative: rel, mounted: false };
}

export class FileService {
  db: DatabaseSync;
  store: Store;
  dataDir: string;
  events: EventHub;
  artifacts: ArtifactService | null;

  constructor(opts: { db: DatabaseSync; store: Store; dataDir: string; events: EventHub; artifacts?: ArtifactService | null }) {
    this.db = opts.db;
    this.store = opts.store;
    this.dataDir = opts.dataDir;
    this.events = opts.events;
    this.artifacts = opts.artifacts ?? null;
    mkdirSync(join(this.dataDir, "workspaces", "bots"), { recursive: true });
    mkdirSync(join(this.dataDir, "workspaces", "projects"), { recursive: true });
    mkdirSync(join(this.dataDir, "teams"), { recursive: true });
  }

  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
  }

  // ── Bot working folder ──────────────────────────────────────

  botRoot(botId: string): { root: string; mounted: boolean; rel: string } {
    this.store.getBot(botId);
    const row = this.db.prepare(`SELECT root_path FROM workspace_roots WHERE kind = 'bot' AND ref_id = ? AND mounted = 1`).get(botId) as
      | { root_path: string }
      | undefined;
    if (row) {
      if (!existsSync(row.root_path) || !statSync(row.root_path).isDirectory()) {
        throw new AppError(400, "The mounted bot folder is missing or is not a folder. Unmount it to use the default folder.");
      }
      return { root: row.root_path, mounted: true, rel: row.root_path };
    }
    const root = join(this.dataDir, "workspaces", "bots", botId);
    mkdirSync(join(root, "memory"), { recursive: true });
    return { root, mounted: false, rel: `workspaces/bots/${botId}` };
  }

  botFolder(botId: string, subPath = ""): FolderView {
    const { root, mounted, rel } = this.botRoot(botId);
    const entries = listDir(root, subPath || ".");
    const sub = subPath && subPath !== "." ? subPath.replace(/\\/g, "/") : "";
    return {
      path: sub ? join(root, sub) : root,
      displayPath: mounted ? join(root, sub) : sub ? `${rel}/${sub}` : rel,
      mounted,
      kind: "bot",
      stats: folderStats(root),
      entries,
    };
  }

  mountBotFolder(botId: string, inputPath: string): FolderView {
    this.store.getBot(botId);
    const raw = String(inputPath ?? "").trim();
    if (!raw) throw new AppError(400, "Enter the folder path to use.");
    if (!isAbsolute(raw)) throw new AppError(400, "Use a full folder path, for example C:\\Users\\you\\Documents\\bot-folder.");
    let real: string;
    try {
      real = realpathSync(raw);
    } catch {
      throw new AppError(400, "That folder does not exist.");
    }
    if (!statSync(real).isDirectory()) throw new AppError(400, "That path is not a folder.");
    if (isReservedSystemPath(real)) throw new AppError(400, "That is a reserved system folder. Choose a different folder.");
    const dataReal = existsSync(this.dataDir) ? realpathSync(this.dataDir) : resolve(this.dataDir);
    if (isInside(dataReal, real)) throw new AppError(400, "Do not mount a folder inside the OpenCrew data folder. Use the default folder instead.");
    if (isInside(join(dataReal, "secrets"), real)) throw new AppError(400, "That folder is not allowed.");
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO workspace_roots (id, kind, ref_id, root_path, mounted, created_at, updated_at) VALUES (?, 'bot', ?, ?, 1, ?, ?)
         ON CONFLICT(kind, ref_id) DO UPDATE SET root_path = excluded.root_path, mounted = 1, updated_at = excluded.updated_at`,
      )
      .run(randomUUID(), botId, real, now, now);
    this.audit("folder.mounted", "Bot working folder mounted to an existing folder.", { botId, path: real });
    this.events.publish("folder.updated", { botId });
    return this.botFolder(botId);
  }

  unmountBotFolder(botId: string): FolderView {
    this.store.getBot(botId);
    this.db.prepare(`DELETE FROM workspace_roots WHERE kind = 'bot' AND ref_id = ?`).run(botId);
    this.audit("folder.unmounted", "Bot working folder reset to the default folder.", { botId });
    this.events.publish("folder.updated", { botId });
    return this.botFolder(botId);
  }

  /** Clear working files inside the managed default bot folder. Memory notes stay. */
  clearBotFolder(botId: string, confirm: boolean): FolderView {
    const { root, mounted } = this.botRoot(botId);
    if (mounted) throw new AppError(400, "A mounted folder cannot be cleared from here. Unmount it first.");
    if (!confirm) throw new AppError(400, "Set confirm to true to clear the working folder. Memory notes are kept.");
    for (const entry of readdirSync(root)) {
      if (entry === "memory" || entry === "MEMORY.md" || entry === "notes.md") continue;
      rmSync(join(root, entry), { recursive: true, force: true });
    }
    this.audit("folder.cleared", "Bot working folder cleared. Memory notes were kept.", { botId });
    this.events.publish("folder.updated", { botId });
    return this.botFolder(botId);
  }

  botFileRead(botId: string, relPath: string): { path: string; name: string; size: number; mime: string; text: string | null; truncated: boolean; note?: string } {
    const { root } = this.botRoot(botId);
    const rel = String(relPath ?? "").trim();
    if (!rel) throw new AppError(400, "A file path is required.");
    const full = resolveInsideRoot(root, rel);
    if (!existsSync(full)) throw new AppError(404, "File not found.");
    const st = statSync(full);
    if (!st.isFile()) throw new AppError(400, "That path is not a file.");
    const ext = basename(full).split(".").pop()?.toLowerCase() ?? "";
    const textExt = ["md", "markdown", "txt", "json", "csv", "log", "yml", "yaml", "js", "ts", "tsx", "jsx", "css", "html", "xml", "py", "sh", "sql"];
    const mimeMap: Record<string, string> = { md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json", csv: "text/csv", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", zip: "application/zip" };
    const mime = mimeMap[ext] ?? (textExt.includes(ext) ? "text/plain" : "application/octet-stream");
    if (textExt.includes(ext)) {
      const buf = readFileSync(full);
      return { path: rel, name: basename(full), size: st.size, mime, text: buf.subarray(0, PREVIEW_BYTES).toString("utf8"), truncated: st.size > PREVIEW_BYTES };
    }
    return { path: rel, name: basename(full), size: st.size, mime, text: null, truncated: false, note: "No text preview is available for this file type." };
  }

  botFileWriteUpload(botId: string, relDir: string, filename: string, data: Buffer): { path: string; size: number; mime: string; artifactId: string | null } {
    const { root } = this.botRoot(botId);
    let mime: string;
    try {
      const checked = validateAndSniff(filename, data);
      mime = checked.mime;
    } catch (err) {
      if (err instanceof UploadError) throw new AppError(400, err.message);
      throw err;
    }
    const cleanName = safeName(filename);
    const dirRel = String(relDir ?? "").trim();
    const rel = dirRel && dirRel !== "." ? `${dirRel.replace(/\\/g, "/").replace(/\/+$/, "")}/${cleanName}` : cleanName;
    const full = resolveInsideRoot(root, rel);
    if (existsSync(full) && statSync(full).isDirectory()) throw new AppError(400, "A folder with that name already exists.");
    atomicWriteBytes(full, data);
    let artifactId: string | null = null;
    if (this.artifacts) {
      const art = this.artifacts.create({
        name: cleanName,
        data,
        mime,
        ownerBotId: botId,
        folderPath: `bots/${botId}/files/${rel}`,
        tags: ["bot-folder"],
        note: "Uploaded to bot working folder",
      });
      artifactId = art.id;
    }
    this.audit("folder.file_uploaded", "File uploaded to a bot working folder.", { botId, path: rel });
    this.events.publish("folder.updated", { botId });
    return { path: rel, size: data.length, mime, artifactId };
  }

  botMkdir(botId: string, relDir: string): { path: string } {
    const { root } = this.botRoot(botId);
    const rel = String(relDir ?? "").trim();
    if (!rel) throw new AppError(400, "A folder path is required.");
    const full = resolveInsideRoot(root, rel);
    if (existsSync(full)) throw new AppError(409, "That folder already exists.");
    mkdirSync(full, { recursive: true });
    this.events.publish("folder.updated", { botId });
    return { path: rel };
  }

  botDelete(botId: string, relPath: string): { ok: true } {
    const { root } = this.botRoot(botId);
    const rel = String(relPath ?? "").trim();
    if (!rel) throw new AppError(400, "A path is required.");
    const full = resolveInsideRoot(root, rel);
    if (!existsSync(full)) throw new AppError(404, "File not found.");
    const st = statSync(full);
    if (st.isDirectory()) {
      if (readdirSync(full).length > 0) throw new AppError(400, "Only empty folders can be deleted.");
      rmSync(full, { recursive: true, force: true });
    } else {
      unlinkSync(full);
    }
    this.audit("folder.file_deleted", "Item deleted from a bot working folder.", { botId, path: rel });
    this.events.publish("folder.updated", { botId });
    return { ok: true };
  }

  // ── Thread task folder ──────────────────────────────────────

  threadFolder(threadId: string): ThreadFolderView {
    const thread = this.store.getThread(threadId);
    const db = this.db;
    const row = db.prepare(`SELECT kind, path FROM thread_folders WHERE thread_id = ?`).get(threadId) as { kind: string; path: string } | undefined;
    const eff = resolveEffectiveRoot(db, this.dataDir, thread.botId, threadId);
    return {
      threadId,
      bound: Boolean(row),
      kind: (row?.kind as ThreadFolderView["kind"]) ?? null,
      path: row?.path ?? null,
      effectivePath: eff.label,
      effectiveLabel: eff.kind === "thread" ? `Task folder: ${eff.label}` : eff.mounted ? `Mounted folder: ${eff.label}` : `Bot folder: ${eff.label}`,
    };
  }

  setThreadFolder(threadId: string, input: { kind?: string; path?: string }): ThreadFolderView {
    const thread = this.store.getThread(threadId);
    const kind = String(input.kind ?? "").trim();
    if (!["project_task", "bot_task", "custom"].includes(kind)) throw new AppError(400, "Choose project_task, bot_task or custom.");
    let rel: string;
    if (kind === "project_task") {
      const pid = thread.projectId ?? this.projectForThread(threadId);
      if (!pid) throw new AppError(400, "This thread is not in a project. Add it to a project first, or bind a bot task folder.");
      rel = `workspaces/projects/${pid}/tasks/${threadId}`;
    } else if (kind === "bot_task") {
      rel = `workspaces/bots/${thread.botId}/tasks/${threadId}`;
    } else {
      const raw = String(input.path ?? "").trim().replace(/\\/g, "/");
      if (!raw) throw new AppError(400, "Enter a relative folder path.");
      if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || raw.split("/").includes("..")) {
        throw new AppError(400, "Use a relative path without '..' inside the thread's project or bot folder.");
      }
      const pid = thread.projectId ?? this.projectForThread(threadId);
      rel = pid ? `workspaces/projects/${pid}/${raw}` : `workspaces/bots/${thread.botId}/${raw}`;
    }
    if (!rel.startsWith("workspaces/")) throw new AppError(400, "That folder path is not allowed.");
    const existing = this.db.prepare(`SELECT thread_id FROM thread_folders WHERE path = ? AND thread_id != ?`).get(rel, threadId) as { thread_id: string } | undefined;
    if (existing) throw new AppError(409, "Another thread already uses that task folder. Choose a different folder.");
    const full = join(this.dataDir, ...rel.split("/"));
    if (!isInside(join(this.dataDir, "workspaces"), full)) throw new AppError(400, "That folder is outside the workspace root.");
    mkdirSync(full, { recursive: true });
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO thread_folders (thread_id, kind, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET kind = excluded.kind, path = excluded.path, updated_at = excluded.updated_at`,
      )
      .run(threadId, kind, rel, now, now);
    this.db
      .prepare(`UPDATE threads SET updated_at = ? WHERE id = ?`)
      .run(now, threadId);
    this.audit("folder.thread_bound", "Thread task folder bound.", { threadId, kind, path: rel });
    this.events.publish("thread.folder_updated", { threadId, folder: this.threadFolder(threadId) });
    return this.threadFolder(threadId);
  }

  clearThreadFolder(threadId: string): ThreadFolderView {
    this.store.getThread(threadId);
    this.db.prepare(`DELETE FROM thread_folders WHERE thread_id = ?`).run(threadId);
    this.events.publish("thread.folder_updated", { threadId, folder: this.threadFolder(threadId) });
    return this.threadFolder(threadId);
  }

  private projectForThread(threadId: string): string | null {
    const row = this.db.prepare(`SELECT project_id FROM project_threads WHERE thread_id = ? LIMIT 1`).get(threadId) as { project_id: string } | undefined;
    return row?.project_id ?? null;
  }

  // ── Team Files ──────────────────────────────────────────────

  private teamRoot(folderId: string): { root: string; row: Row } {
    const row = this.db.prepare(`SELECT * FROM team_folders WHERE id = ?`).get(folderId) as Row | undefined;
    if (!row) throw new AppError(404, "Team folder not found.");
    const root = join(this.dataDir, ...String(row.root_path).split("/"));
    mkdirSync(root, { recursive: true });
    return { root, row };
  }

  private grants(folderId: string): TeamFolderGrant[] {
    const rows = this.db.prepare(`SELECT * FROM folder_grants WHERE folder_id = ? ORDER BY created_at ASC`).all(folderId) as Row[];
    return rows.map((g) => ({
      id: g.id,
      folderId: g.folder_id,
      subjectType: g.subject_type,
      subjectId: g.subject_id,
      access: g.access,
      createdAt: g.created_at,
    }));
  }

  private teamFolderFromRow(r: Row, root: string): TeamFolder {
    const stats = folderStats(root);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      rootPath: r.root_path,
      ownerBotId: r.owner_bot_id ?? null,
      quotaBytes: r.quota_bytes,
      usedBytes: stats.bytes,
      fileCount: stats.files,
      grants: this.grants(r.id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listTeamFolders(): TeamFolder[] {
    const rows = this.db.prepare(`SELECT * FROM team_folders ORDER BY updated_at DESC`).all() as Row[];
    return rows.map((r) => {
      const root = join(this.dataDir, ...String(r.root_path).split("/"));
      mkdirSync(root, { recursive: true });
      return this.teamFolderFromRow(r, root);
    });
  }

  getTeamFolder(id: string): TeamFolder {
    const { root, row } = this.teamRoot(id);
    return this.teamFolderFromRow(row, root);
  }

  createTeamFolder(input: { name?: string; description?: string; ownerBotId?: string | null; quotaBytes?: number }): TeamFolder {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A team folder needs a name.");
    if (name.length > 100) throw new AppError(400, "Use a shorter folder name.");
    if (input.ownerBotId) this.store.getBot(input.ownerBotId);
    const quota = Math.max(1024, Math.min(Number(input.quotaBytes) || DEFAULT_TEAM_QUOTA, 10 * 1024 * 1024 * 1024));
    const id = randomUUID();
    const rel = `teams/${id}`;
    mkdirSync(join(this.dataDir, "teams", id), { recursive: true });
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO team_folders (id, name, description, root_path, owner_bot_id, quota_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, String(input.description ?? "").trim().slice(0, 500), rel, input.ownerBotId ?? null, quota, now, now);
    this.audit("team_folder.created", `Team folder “${name}” created.`, { folderId: id });
    this.events.publish("team_files.updated", { folderId: id });
    return this.getTeamFolder(id);
  }

  updateTeamFolder(id: string, patch: { name?: string; description?: string; quotaBytes?: number; ownerBotId?: string | null }): TeamFolder {
    const { row } = this.teamRoot(id);
    const name = patch.name !== undefined ? String(patch.name).trim() : row.name;
    if (!name) throw new AppError(400, "A team folder needs a name.");
    if (patch.ownerBotId) this.store.getBot(patch.ownerBotId);
    const quota =
      patch.quotaBytes !== undefined ? Math.max(1024, Math.min(Number(patch.quotaBytes) || DEFAULT_TEAM_QUOTA, 10 * 1024 * 1024 * 1024)) : row.quota_bytes;
    this.db
      .prepare(`UPDATE team_folders SET name = ?, description = ?, quota_bytes = ?, owner_bot_id = ?, updated_at = ? WHERE id = ?`)
      .run(
        name,
        patch.description !== undefined ? String(patch.description).trim().slice(0, 500) : row.description,
        quota,
        patch.ownerBotId !== undefined ? (patch.ownerBotId ?? null) : row.owner_bot_id,
        Date.now(),
        id,
      );
    this.events.publish("team_files.updated", { folderId: id });
    return this.getTeamFolder(id);
  }

  deleteTeamFolder(id: string, confirm: boolean): { ok: true } {
    const { root, row } = this.teamRoot(id);
    if (!confirm) throw new AppError(400, "Set confirm to true to delete this folder and its files.");
    rmSync(root, { recursive: true, force: true });
    this.db.prepare(`DELETE FROM folder_grants WHERE folder_id = ?`).run(id);
    this.db.prepare(`DELETE FROM team_folders WHERE id = ?`).run(id);
    this.audit("team_folder.deleted", `Team folder “${row.name}” and its files were deleted.`, { folderId: id });
    this.events.publish("team_files.updated", { folderId: id });
    return { ok: true };
  }

  setGrant(folderId: string, input: { subjectType?: string; subjectId?: string; access?: string }): TeamFolder {
    this.teamRoot(folderId);
    const subjectType = String(input.subjectType ?? "") as FolderGrantSubject;
    if (!["bot", "department", "user", "team"].includes(subjectType)) throw new AppError(400, "Grant subject must be bot, department, user or team.");
    const subjectId = String(input.subjectId ?? "").trim();
    if (!subjectId) throw new AppError(400, "A grant needs a subject id.");
    if (subjectType === "bot") this.store.getBot(subjectId);
    if (subjectType === "department") {
      const dep = this.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(subjectId);
      if (!dep) throw new AppError(404, "Department not found.");
    }
    const access = String(input.access ?? "read") as FolderGrantAccess;
    if (!["read", "write", "admin"].includes(access)) throw new AppError(400, "Access must be read, write or admin.");
    this.db
      .prepare(
        `INSERT INTO folder_grants (id, folder_id, subject_type, subject_id, access, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(folder_id, subject_type, subject_id) DO UPDATE SET access = excluded.access`,
      )
      .run(randomUUID(), folderId, subjectType, subjectId, access, Date.now());
    this.audit("team_folder.grant", "Team folder access changed.", { folderId, subjectType, subjectId, access });
    this.events.publish("team_files.updated", { folderId });
    return this.getTeamFolder(folderId);
  }

  removeGrant(folderId: string, grantId: string): TeamFolder {
    this.teamRoot(folderId);
    this.db.prepare(`DELETE FROM folder_grants WHERE folder_id = ? AND id = ?`).run(folderId, grantId);
    this.audit("team_folder.grant_removed", "Team folder access removed.", { folderId, grantId });
    this.events.publish("team_files.updated", { folderId });
    return this.getTeamFolder(folderId);
  }

  /** Access for a bot: direct bot grant, any department grant, or a team grant. */
  botAccess(folderId: string, botId: string): FolderGrantAccess | null {
    const { row } = this.teamRoot(folderId);
    let access: FolderGrantAccess | null = null;
    const bump = (a: string) => {
      const g = a as FolderGrantAccess;
      if (!access || ACCESS_RANK[g] > ACCESS_RANK[access]) access = g;
    };
    if (row.owner_bot_id === botId) return "admin";
    const grants = this.grants(folderId);
    const deptRows = this.db.prepare(`SELECT department_id FROM department_members WHERE bot_id = ?`).all(botId) as { department_id: string }[];
    const depts = new Set(deptRows.map((d) => d.department_id));
    for (const g of grants) {
      if (g.subjectType === "bot" && g.subjectId === botId) bump(g.access);
      else if (g.subjectType === "department" && depts.has(g.subjectId)) bump(g.access);
      else if (g.subjectType === "team") bump(g.access); // team grant applies to every bot
    }
    return access;
  }

  botAccessLevel(folderId: string, botId: string): FolderGrantAccess | null {
    return this.botAccess(folderId, botId);
  }

  listTeamEntries(folderId: string, relPath = ""): FolderEntry[] {
    const { root } = this.teamRoot(folderId);
    return listDir(root, relPath || ".");
  }

  private checkQuota(folderId: string, root: string, addBytes: number): void {
    const { row } = this.teamRoot(folderId);
    const used = folderStats(root).bytes;
    if (used + addBytes > row.quota_bytes) {
      throw new AppError(413, `This upload would go over the folder quota (${row.quota_bytes} bytes). Free space or raise the quota first.`);
    }
  }

  uploadTeamFile(folderId: string, relDir: string, filename: string, data: Buffer, actorBotId?: string | null): { path: string; size: number; artifactId: string | null; mime: string } {
    const { root, row } = this.teamRoot(folderId);
    if (data.length > MAX_FOLDER_FILE_BYTES) throw new AppError(413, "The file is larger than 10 MB.");
    if (actorBotId) {
      const access = this.botAccess(folderId, actorBotId);
      if (!access || ACCESS_RANK[access] < ACCESS_RANK.write) throw new AppError(403, "This bot cannot write to that team folder.");
    }
    let mime: string;
    try {
      mime = validateAndSniff(filename, data).mime;
    } catch (err) {
      if (err instanceof UploadError) throw new AppError(400, err.message);
      throw err;
    }
    this.checkQuota(folderId, root, data.length);
    const cleanName = safeName(filename);
    const dirRel = String(relDir ?? "").trim();
    const rel = dirRel && dirRel !== "." ? `${dirRel.replace(/\\/g, "/").replace(/\/+$/, "")}/${cleanName}` : cleanName;
    const full = resolveInsideRoot(root, rel);
    if (existsSync(full) && statSync(full).isDirectory()) throw new AppError(400, "A folder with that name already exists.");
    atomicWriteBytes(full, data);
    let artifactId: string | null = null;
    if (this.artifacts) {
      const art = this.artifacts.create({
        name: cleanName,
        data,
        mime,
        folderPath: `teams/${folderId}/${rel}`,
        visibility: "workspace",
        tags: ["team-file"],
        note: `Team folder: ${row.name}`,
      });
      artifactId = art.id;
    }
    this.audit("team_folder.upload", "File uploaded to a team folder.", { folderId, path: rel });
    this.events.publish("team_files.updated", { folderId });
    return { path: rel, size: data.length, artifactId, mime };
  }

  mkdirTeam(folderId: string, relPath: string): { path: string } {
    const { root } = this.teamRoot(folderId);
    const rel = String(relPath ?? "").trim();
    if (!rel) throw new AppError(400, "A folder path is required.");
    const full = resolveInsideRoot(root, rel);
    if (existsSync(full)) throw new AppError(409, "That folder already exists.");
    mkdirSync(full, { recursive: true });
    this.events.publish("team_files.updated", { folderId });
    return { path: rel };
  }

  readTeamFile(folderId: string, relPath: string): { name: string; path: string; size: number; mime: string; text: string | null; truncated: boolean } {
    const { root } = this.teamRoot(folderId);
    const rel = String(relPath ?? "").trim();
    if (!rel) throw new AppError(400, "A file path is required.");
    const full = resolveInsideRoot(root, rel);
    if (!existsSync(full)) throw new AppError(404, "File not found.");
    const st = statSync(full);
    if (!st.isFile()) throw new AppError(400, "That path is not a file.");
    const ext = basename(full).split(".").pop()?.toLowerCase() ?? "";
    const textExt = ["md", "markdown", "txt", "json", "csv", "log", "yml", "yaml", "js", "ts", "tsx", "jsx", "css", "html", "xml", "py", "sql"];
    if (!textExt.includes(ext)) {
      return { name: basename(full), path: rel, size: st.size, mime: "application/octet-stream", text: null, truncated: false };
    }
    const buf = readFileSync(full);
    const mimeMap: Record<string, string> = { md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json", csv: "text/csv" };
    return { name: basename(full), path: rel, size: st.size, mime: mimeMap[ext] ?? "text/plain", text: buf.subarray(0, PREVIEW_BYTES).toString("utf8"), truncated: st.size > PREVIEW_BYTES };
  }

  readTeamFileRaw(folderId: string, relPath: string): { full: string; name: string; mime: string; size: number } {
    const { root } = this.teamRoot(folderId);
    const rel = String(relPath ?? "").trim();
    if (!rel) throw new AppError(400, "A file path is required.");
    const full = resolveInsideRoot(root, rel);
    if (!existsSync(full)) throw new AppError(404, "File not found.");
    const st = statSync(full);
    if (!st.isFile()) throw new AppError(400, "That path is not a file.");
    const ext = basename(full).split(".").pop()?.toLowerCase() ?? "";
    const mimeMap: Record<string, string> = { md: "text/markdown", txt: "text/plain", json: "application/json", csv: "text/csv", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", zip: "application/zip" };
    return { full, name: basename(full), mime: mimeMap[ext] ?? "application/octet-stream", size: st.size };
  }

  moveTeamFile(folderId: string, from: string, to: string): { from: string; to: string } {
    const { root } = this.teamRoot(folderId);
    const srcRel = String(from ?? "").trim();
    const dstRel = String(to ?? "").trim();
    if (!srcRel || !dstRel) throw new AppError(400, "Both from and to paths are required.");
    if (srcRel === dstRel) throw new AppError(400, "Choose a different destination name.");
    const src = resolveInsideRoot(root, srcRel);
    const dst = resolveInsideRoot(root, dstRel);
    if (!existsSync(src)) throw new AppError(404, "File or folder not found.");
    if (existsSync(dst)) throw new AppError(409, "The destination already exists.");
    mkdirSync(dirname(dst), { recursive: true });
    renameSync(src, dst);
    this.audit("team_folder.moved", "Team file renamed or moved.", { folderId, from: srcRel, to: dstRel });
    this.events.publish("team_files.updated", { folderId });
    return { from: srcRel, to: dstRel };
  }

  deleteTeamPath(folderId: string, relPath: string): { ok: true } {
    const { root } = this.teamRoot(folderId);
    const rel = String(relPath ?? "").trim();
    if (!rel) throw new AppError(400, "A path is required.");
    const full = resolveInsideRoot(root, rel);
    if (!existsSync(full)) throw new AppError(404, "File not found.");
    const st = statSync(full);
    if (st.isDirectory()) {
      if (readdirSync(full).length > 0) throw new AppError(400, "Only empty folders can be deleted. Delete the files inside first.");
      rmSync(full, { recursive: true, force: true });
    } else {
      unlinkSync(full);
    }
    this.audit("team_folder.deleted_path", "Item deleted from a team folder.", { folderId, path: rel });
    this.events.publish("team_files.updated", { folderId });
    return { ok: true };
  }

  recentTeamActivity(folderId: string, limit = 20): { type: string; summary: string; createdAt: number }[] {
    const rows = this.db
      .prepare(`SELECT type, summary, created_at FROM audit_events WHERE data LIKE ? ORDER BY created_at DESC LIMIT ?`)
      .all(`%"folderId":"${folderId}"%`, limit) as Row[];
    return rows.map((r) => ({ type: r.type, summary: r.summary, createdAt: r.created_at }));
  }

  /** ACL-enforced read for the read_team_file agent tool. */
  readTeamFileForBot(botId: string, folderId: string, relPath: string): { output: string; summary: string } {
    const access = this.botAccess(folderId, botId);
    if (!access) throw new AppError(403, "This bot has no access to that team folder.");
    const file = this.readTeamFile(folderId, relPath);
    if (file.text === null) throw new AppError(400, "Only text files can be read with read_team_file.");
    const clipped = file.text.slice(0, 16 * 1024);
    return {
      output: clipped + (file.truncated || file.text.length > clipped.length ? "\n\n[truncated]" : ""),
      summary: `Read team file ${file.path}`,
    };
  }
}
