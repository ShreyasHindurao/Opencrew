import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  Artifact,
  ArtifactDetail,
  ArtifactKind,
  ArtifactPreview,
  ArtifactVersion,
  Bot,
} from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import { AppError } from "./store.ts";

type Row = Record<string, any>;

const TEXT_PREVIEW_BYTES = 64 * 1024;
const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const SAFE_IMAGE_DATA_URL = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function hashBytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function kindFor(name: string, mime: string): ArtifactKind {
  const ext = extname(name).toLowerCase();
  if (mime === "text/markdown" || ext === ".md" || ext === ".markdown") return "markdown";
  if (mime.startsWith("text/plain") || ext === ".txt" || ext === ".log") return "text";
  if (mime === "image/png" || mime === "image/jpeg" || mime === "image/gif" || mime === "image/webp") return "image";
  if (mime === "image/svg+xml" || ext === ".svg") return "image";
  if (mime === "application/pdf" || ext === ".pdf") return "pdf";
  if (mime === "application/json" || ext === ".json" || mime === "text/csv" || ext === ".csv") return "data";
  if (mime === "application/zip" || ext === ".zip") return "archive";
  if ([".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods"].includes(ext)) return "document";
  if (mime.startsWith("text/")) return "text";
  return "other";
}

function mimeForName(name: string): string {
  const ext = extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".log": "text/plain",
    ".json": "application/json",
    ".csv": "text/csv",
    ".html": "text/html",
    ".htm": "text/html",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
  };
  return map[ext] ?? "application/octet-stream";
}

export interface CreateArtifactInput {
  name: string;
  data: Buffer;
  mime?: string;
  kind?: ArtifactKind;
  ownerBotId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  threadId?: string | null;
  messageId?: string | null;
  folderPath?: string | null;
  visibility?: string;
  tags?: string[];
  links?: { kind: string; refId: string }[];
  note?: string;
  label?: string;
  createdBy?: string;
  sourceTurnId?: string | null;
  sourceTool?: string | null;
  sourceMessageId?: string | null;
  metadata?: Record<string, unknown>;
}

export class ArtifactService {
  db: DatabaseSync;
  dataDir: string;
  events: EventHub;

  constructor(db: DatabaseSync, dataDir: string, events: EventHub) {
    this.db = db;
    this.dataDir = dataDir;
    this.events = events;
    mkdirSync(join(dataDir, "blobs", "sha256"), { recursive: true });
  }

  blobPath(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new AppError(400, "Invalid artifact hash.");
    return join(this.dataDir, "blobs", "sha256", hash);
  }

  private storeBlob(data: Buffer): string {
    const hash = hashBytes(data);
    const target = this.blobPath(hash);
    if (!existsSync(target)) {
      const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`;
      writeFileSync(tmp, data);
      try {
        renameSync(tmp, target);
      } catch {
        // Another writer may have created the content-addressed blob first.
        if (!existsSync(target)) {
          try {
            writeFileSync(target, data);
          } catch {
            // keep going; readBytes will report a missing file
          }
        }
      } finally {
        try {
          if (existsSync(tmp)) unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
    this.db
      .prepare(`INSERT OR IGNORE INTO artifact_version_blobs (hash, size, created_at) VALUES (?, ?, ?)`)
      .run(hash, data.length, Date.now());
    return hash;
  }

  readBytes(id: string): Buffer {
    const art = this.get(id);
    const file = this.blobPath(art.hash);
    if (!existsSync(file)) throw new AppError(404, "The artifact content file is missing.");
    return readFileSync(file);
  }

  private artifactFromRow(r: Row): Artifact {
    const versionRow = this.db
      .prepare(`SELECT version FROM artifact_versions_seed WHERE id = ?`)
      .get(r.current_version_id ?? "") as { version: number } | undefined;
    const tags = (this.db.prepare(`SELECT tag FROM artifact_tags WHERE artifact_id = ? ORDER BY tag ASC`).all(r.id) as { tag: string }[]).map(
      (t) => t.tag,
    );
    const links = (this.db.prepare(`SELECT * FROM artifact_links WHERE artifact_id = ? ORDER BY created_at ASC`).all(r.id) as Row[]).map((l) => ({
      id: l.id,
      kind: l.kind,
      refId: l.ref_id,
      createdAt: l.created_at,
    }));
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      mime: r.mime,
      size: r.size,
      hash: r.hash,
      ownerBotId: r.owner_bot_id ?? null,
      projectId: r.project_id ?? null,
      taskId: r.task_id ?? null,
      threadId: r.thread_id ?? null,
      messageId: r.message_id ?? null,
      folderPath: r.folder_path ?? null,
      visibility: r.visibility ?? "workspace",
      lifecycle: r.lifecycle ?? "active",
      currentVersionId: r.current_version_id ?? null,
      version: versionRow?.version ?? 1,
      tags,
      links,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  get(id: string): Artifact {
    const row = this.db.prepare(`SELECT * FROM artifacts WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Artifact not found.");
    return this.artifactFromRow(row);
  }

  private normTags(tags: unknown): string[] {
    if (!Array.isArray(tags)) return [];
    const out: string[] = [];
    for (const raw of tags) {
      const tag = String(raw ?? "").trim().toLowerCase().slice(0, 40);
      if (tag && !out.includes(tag)) out.push(tag);
      if (out.length >= 20) break;
    }
    return out;
  }

  create(input: CreateArtifactInput): Artifact {
    const name = String(input.name ?? "").trim().slice(0, 200);
    if (!name) throw new AppError(400, "An artifact needs a name.");
    if (input.data.length > 50 * 1024 * 1024) throw new AppError(400, "The artifact is too large.");
    const hash = this.storeBlob(input.data);
    const mime = input.mime || mimeForName(name);
    const id = randomUUID();
    const versionId = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO artifacts (id, name, kind, mime, size, hash, owner_bot_id, project_id, task_id, thread_id, message_id, folder_path, visibility, lifecycle, current_version_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          id,
          name,
          input.kind ?? kindFor(name, mime),
          mime,
          input.data.length,
          hash,
          input.ownerBotId ?? null,
          input.projectId ?? null,
          input.taskId ?? null,
          input.threadId ?? null,
          input.messageId ?? null,
          input.folderPath ?? null,
          input.visibility ?? (input.projectId ? "project" : "workspace"),
          versionId,
          now,
          now,
        );
      const meta = {
        previousHash: null,
        previousSize: null,
        previousMime: null,
        sizeDelta: input.data.length,
        mimeChanged: false,
        ...(input.metadata ?? {}),
      };
      this.db
        .prepare(
          `INSERT INTO artifact_versions_seed (id, artifact_id, version, hash, size, mime, note, created_at,
             created_by, source_turn_id, source_tool, source_message_id, label, metadata)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          id,
          hash,
          input.data.length,
          mime,
          String(input.note ?? ""),
          now,
          input.createdBy ?? "owner",
          input.sourceTurnId ?? null,
          input.sourceTool ?? null,
          input.sourceMessageId ?? null,
          input.label ?? "",
          JSON.stringify(meta),
        );
      for (const tag of this.normTags(input.tags)) {
        this.db.prepare(`INSERT OR IGNORE INTO artifact_tags (artifact_id, tag, created_at) VALUES (?, ?, ?)`).run(id, tag, now);
      }
      if (input.projectId) this.linkProject(id, input.projectId);
      if (input.threadId) this.addLink(id, "thread", input.threadId);
      if (input.messageId) this.addLink(id, "message", input.messageId);
      if (input.taskId) this.addLink(id, "task", input.taskId);
      for (const link of input.links ?? []) {
        if (link && link.kind && link.refId) this.addLink(id, String(link.kind), String(link.refId));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.events.publish("artifacts.updated", { artifactId: id, action: "created" });
    return this.get(id);
  }

  private linkProject(artifactId: string, projectId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO project_artifacts (project_id, artifact_id, added_at) VALUES (?, ?, ?)`).run(projectId, artifactId, Date.now());
  }

  addVersion(
    id: string,
    data: Buffer,
    opts: {
      note?: string;
      mime?: string;
      label?: string;
      createdBy?: string;
      sourceTurnId?: string | null;
      sourceTool?: string | null;
      sourceMessageId?: string | null;
      metadata?: Record<string, unknown>;
    } = {},
  ): Artifact {
    const art = this.get(id);
    if (data.length > 50 * 1024 * 1024) throw new AppError(400, "The artifact is too large.");
    const hash = this.storeBlob(data);
    const mime = opts.mime || art.mime;
    const nextVersion = (this.db.prepare(`SELECT MAX(version) AS v FROM artifact_versions_seed WHERE artifact_id = ?`).get(id) as { v: number | null }).v ?? 0;
    const versionId = randomUUID();
    const now = Date.now();
    const meta = {
      previousHash: art.hash,
      previousSize: art.size,
      previousMime: art.mime,
      sizeDelta: data.length - art.size,
      mimeChanged: mime !== art.mime,
      previousVersionId: art.currentVersionId,
      ...(opts.metadata ?? {}),
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO artifact_versions_seed (id, artifact_id, version, hash, size, mime, note, created_at,
             created_by, source_turn_id, source_tool, source_message_id, label, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          id,
          nextVersion + 1,
          hash,
          data.length,
          mime,
          String(opts.note ?? "").slice(0, 500),
          now,
          opts.createdBy ?? "owner",
          opts.sourceTurnId ?? null,
          opts.sourceTool ?? null,
          opts.sourceMessageId ?? null,
          opts.label ?? "",
          JSON.stringify(meta),
        );
      this.db
        .prepare(`UPDATE artifacts SET hash = ?, size = ?, mime = ?, current_version_id = ?, updated_at = ? WHERE id = ?`)
        .run(hash, data.length, mime, versionId, now, id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.events.publish("artifacts.updated", { artifactId: id, action: "version" });
    return this.get(id);
  }

  update(
    id: string,
    patch: { name?: string; tags?: string[]; visibility?: string; projectId?: string | null; lifecycle?: "active" | "archived" },
  ): Artifact {
    const art = this.get(id);
    const now = Date.now();
    if (patch.name !== undefined) {
      const name = String(patch.name).trim().slice(0, 200);
      if (!name) throw new AppError(400, "An artifact needs a name.");
      this.db.prepare(`UPDATE artifacts SET name = ?, updated_at = ? WHERE id = ?`).run(name, now, id);
    }
    if (patch.visibility !== undefined) {
      const vis = ["private", "workspace", "project"].includes(String(patch.visibility)) ? String(patch.visibility) : art.visibility;
      this.db.prepare(`UPDATE artifacts SET visibility = ?, updated_at = ? WHERE id = ?`).run(vis, now, id);
    }
    if (patch.projectId !== undefined) {
      const pid = patch.projectId ? String(patch.projectId) : null;
      if (pid) {
        const exists = this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ?`).get(pid);
        if (!exists) throw new AppError(404, "Project not found.");
      }
      this.db.prepare(`UPDATE artifacts SET project_id = ?, updated_at = ? WHERE id = ?`).run(pid, now, id);
      this.db.prepare(`DELETE FROM project_artifacts WHERE artifact_id = ?`).run(id);
      if (pid) this.linkProject(id, pid);
    }
    if (patch.lifecycle !== undefined) {
      this.db.prepare(`UPDATE artifacts SET lifecycle = ?, updated_at = ? WHERE id = ?`).run(patch.lifecycle, now, id);
    }
    if (patch.tags !== undefined) {
      this.db.prepare(`DELETE FROM artifact_tags WHERE artifact_id = ?`).run(id);
      for (const tag of this.normTags(patch.tags)) {
        this.db.prepare(`INSERT OR IGNORE INTO artifact_tags (artifact_id, tag, created_at) VALUES (?, ?, ?)`).run(id, tag, now);
      }
    }
    this.events.publish("artifacts.updated", { artifactId: id, action: "updated" });
    return this.get(id);
  }

  setTags(id: string, tags: string[]): Artifact {
    return this.update(id, { tags });
  }

  addLink(id: string, kind: string, refId: string): Artifact {
    this.get(id);
    const k = String(kind ?? "").trim();
    const r = String(refId ?? "").trim();
    if (!k || !r) throw new AppError(400, "A link needs a kind and a reference id.");
    if (!["message", "task", "thread", "project", "bot"].includes(k)) throw new AppError(400, "Unknown link kind.");
    this.db
      .prepare(`INSERT OR IGNORE INTO artifact_links (id, artifact_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(randomUUID(), id, k, r, Date.now());
    if (k === "project") this.linkProject(id, r);
    this.events.publish("artifacts.updated", { artifactId: id, action: "links" });
    return this.get(id);
  }

  removeLink(id: string, linkId: string): Artifact {
    this.get(id);
    this.db.prepare(`DELETE FROM artifact_links WHERE artifact_id = ? AND id = ?`).run(id, linkId);
    this.events.publish("artifacts.updated", { artifactId: id, action: "links" });
    return this.get(id);
  }

  list(filters: {
    q?: string;
    projectId?: string;
    ownerBotId?: string;
    taskId?: string;
    threadId?: string;
    kind?: string;
    tag?: string;
    lifecycle?: string;
    from?: number;
    to?: number;
    limit?: number;
    offset?: number;
    includeDeleted?: boolean;
  } = {}): { artifacts: Artifact[]; total: number } {
    const where: string[] = [];
    const params: any[] = [];
    if (filters.includeDeleted) {
      // keep all
    } else if (filters.lifecycle) {
      where.push("lifecycle = ?");
      params.push(filters.lifecycle);
    } else {
      where.push("lifecycle != 'deleted'");
    }
    if (filters.projectId) {
      where.push("project_id = ?");
      params.push(filters.projectId);
    }
    if (filters.ownerBotId) {
      where.push("owner_bot_id = ?");
      params.push(filters.ownerBotId);
    }
    if (filters.taskId) {
      where.push("task_id = ?");
      params.push(filters.taskId);
    }
    if (filters.threadId) {
      where.push("thread_id = ?");
      params.push(filters.threadId);
    }
    if (filters.kind) {
      where.push("kind = ?");
      params.push(filters.kind);
    }
    if (filters.from) {
      where.push("updated_at >= ?");
      params.push(filters.from);
    }
    if (filters.to) {
      where.push("updated_at <= ?");
      params.push(filters.to);
    }
    if (filters.tag) {
      where.push(`EXISTS (SELECT 1 FROM artifact_tags t WHERE t.artifact_id = artifacts.id AND t.tag = ?)`);
      params.push(String(filters.tag).trim().toLowerCase());
    }
    if (filters.q) {
      where.push(`(LOWER(name) LIKE ? OR EXISTS (SELECT 1 FROM artifact_tags t WHERE t.artifact_id = artifacts.id AND t.tag LIKE ?))`);
      const like = `%${String(filters.q).trim().toLowerCase()}%`;
      params.push(like, like);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM artifacts ${clause}`).get(...params) as { c: number }).c;
    const limit = Math.min(Math.max(Number(filters.limit) || 50, 1), 200);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    const rows = this.db
      .prepare(`SELECT * FROM artifacts ${clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Row[];
    return { artifacts: rows.map((r) => this.artifactFromRow(r)), total };
  }

  preview(id: string): ArtifactPreview {
    const art = this.get(id);
    const file = this.blobPath(art.hash);
    if (!existsSync(file)) return { type: "unsupported", note: "The artifact content file is missing." };
    if (art.mime.startsWith("text/") || art.mime === "application/json") {
      if (art.mime === "text/html" || art.mime === "image/svg+xml") {
        return { type: "unsupported", note: "HTML and SVG files are not shown in the browser preview for safety. Download the file to open it." };
      }
      if (art.mime === "text/csv" || art.mime === "application/json" || art.mime === "text/plain" || art.mime === "text/markdown") {
        const stat = statSync(file);
        const buf = readFileSync(file);
        const slice = buf.subarray(0, TEXT_PREVIEW_BYTES);
        return {
          type: "text",
          content: slice.toString("utf8"),
          truncated: stat.size > TEXT_PREVIEW_BYTES,
        };
      }
    }
    if (SAFE_IMAGE_MIMES.has(art.mime)) {
      return { type: "image", url: `/api/artifacts/${art.id}/download?inline=1` };
    }
    if (art.mime === "application/pdf") {
      return { type: "unsupported", note: "PDF preview is not shown in the app. Download the file to open it." };
    }
    return { type: "unsupported", note: "No preview is available for this file type. Download the file to open it." };
  }

  private versionFromRow(r: Row, currentVersionId: string | null): ArtifactVersion {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(r.metadata ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    return {
      id: r.id,
      artifactId: r.artifact_id,
      version: r.version,
      hash: r.hash,
      size: r.size,
      mime: r.mime,
      note: r.note ?? "",
      label: r.label ?? "",
      createdBy: r.created_by ?? "owner",
      sourceTurnId: r.source_turn_id ?? null,
      sourceTool: r.source_tool ?? null,
      sourceMessageId: r.source_message_id ?? null,
      metadata,
      createdAt: r.created_at,
      current: currentVersionId ? r.id === currentVersionId : false,
    };
  }

  detail(id: string): ArtifactDetail {
    const artifact = this.get(id);
    const versions = this.listVersions(id);
    return { artifact, preview: this.preview(id), versions };
  }

  listVersions(id: string): ArtifactVersion[] {
    const art = this.get(id);
    const rows = this.db.prepare(`SELECT * FROM artifact_versions_seed WHERE artifact_id = ? ORDER BY version DESC`).all(id) as Row[];
    return rows.map((r) => this.versionFromRow(r, art.currentVersionId));
  }

  getVersion(id: string, versionId: string): ArtifactVersion {
    this.get(id);
    const row = this.db
      .prepare(`SELECT * FROM artifact_versions_seed WHERE artifact_id = ? AND id = ?`)
      .get(id, versionId) as Row | undefined;
    if (!row) throw new AppError(404, "Artifact version not found.");
    const art = this.get(id);
    return this.versionFromRow(row, art.currentVersionId);
  }

  readVersionBytes(id: string, versionId: string): { version: ArtifactVersion; data: Buffer } {
    const version = this.getVersion(id, versionId);
    const file = this.blobPath(version.hash);
    if (!existsSync(file)) throw new AppError(404, "The artifact version content file is missing.");
    return { version, data: readFileSync(file) };
  }

  /** Restore an old version by creating a new version that points at the old immutable blob. */
  restoreVersion(id: string, versionId: string, opts: { restoredBy?: string; sourceTurnId?: string | null } = {}): { artifact: Artifact; version: ArtifactVersion; restoredFrom: ArtifactVersion } {
    const art = this.get(id);
    const old = this.getVersion(id, versionId);
    if (art.currentVersionId === old.id) {
      throw new AppError(409, `Version ${old.version} is already the current version.`);
    }
    const file = this.blobPath(old.hash);
    if (!existsSync(file)) throw new AppError(404, "The old version content file is missing, so it cannot be restored.");
    const data = readFileSync(file);
    this.addVersion(id, data, {
      mime: old.mime,
      note: `Restored from version ${old.version}`,
      label: `Restore of v${old.version}`,
      createdBy: opts.restoredBy ?? "owner",
      sourceTurnId: opts.sourceTurnId ?? old.sourceTurnId,
      sourceTool: "artifact_restore",
      metadata: { restoredFromVersionId: old.id, restoredFromVersion: old.version },
    });
    const updated = this.get(id);
    const version = this.listVersions(id).find((v) => v.id === updated.currentVersionId)!;
    return { artifact: updated, version, restoredFrom: old };
  }

  diffVersions(id: string, fromVersionId: string, toVersionId?: string): Record<string, unknown> {
    const art = this.get(id);
    const toId = toVersionId ?? art.currentVersionId ?? "";
    const from = this.readVersionBytes(id, fromVersionId);
    const to = toId ? this.readVersionBytes(id, toId) : { version: from.version, data: Buffer.alloc(0) };
    const textLike = (mime: string) =>
      mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" || mime === "text/csv";
    if (textLike(from.version.mime) && textLike(to.version.mime)) {
      const a = from.data.toString("utf8").replace(/\r\n/g, "\n").split("\n");
      const b = to.data.toString("utf8").replace(/\r\n/g, "\n").split("\n");
      const MAX_LINES = 1500;
      const aCut = a.slice(0, MAX_LINES);
      const bCut = b.slice(0, MAX_LINES);
      const lines = diffLines(aCut, bCut);
      const added = lines.filter((l) => l.type === "add").length;
      const removed = lines.filter((l) => l.type === "remove").length;
      return {
        type: "text",
        artifactId: id,
        from: { id: from.version.id, version: from.version.version, hash: from.version.hash },
        to: { id: to.version.id, version: to.version.version, hash: to.version.hash },
        lines,
        stats: { added, removed, truncated: a.length > MAX_LINES || b.length > MAX_LINES },
        metadata: { fromSize: from.version.size, toSize: to.version.size, fromMime: from.version.mime, toMime: to.version.mime },
      };
    }
    if (from.version.mime.startsWith("image/") && to.version.mime.startsWith("image/")) {
      return {
        type: "image",
        artifactId: id,
        from: { id: from.version.id, version: from.version.version, mime: from.version.mime, size: from.version.size, hash: from.version.hash },
        to: { id: to.version.id, version: to.version.version, mime: to.version.mime, size: to.version.size, hash: to.version.hash },
        summary: `Image changed from ${from.version.mime} (${from.version.size} bytes) to ${to.version.mime} (${to.version.size} bytes).`,
        metadata: { sizeDelta: to.version.size - from.version.size, hashChanged: from.version.hash !== to.version.hash },
      };
    }
    return {
      type: "binary",
      artifactId: id,
      from: { id: from.version.id, version: from.version.version, mime: from.version.mime, size: from.version.size, hash: from.version.hash },
      to: { id: to.version.id, version: to.version.version, mime: to.version.mime, size: to.version.size, hash: to.version.hash },
      summary: `Binary changed from ${from.version.size} to ${to.version.size} bytes (${to.version.hash === from.version.hash ? "same content" : "new content"}).`,
      metadata: { sizeDelta: to.version.size - from.version.size, mimeChanged: from.version.mime !== to.version.mime },
    };
  }

  /** Soft delete first. Permanent delete needs an archived artifact with no message/task links. */
  delete(id: string, opts: { permanent?: boolean; force?: boolean } = {}): { ok: true; permanent: boolean } {
    const art = this.get(id);
    if (!opts.permanent) {
      if (art.lifecycle !== "deleted") this.update(id, { lifecycle: "archived" });
      return { ok: true, permanent: false };
    }
    if (art.lifecycle !== "archived") {
      throw new AppError(409, "Archive the artifact first. Then you can delete it permanently.");
    }
    const refs = this.db
      .prepare(`SELECT kind, ref_id FROM artifact_links WHERE artifact_id = ? AND kind IN ('message','task')`)
      .all(id) as { kind: string; ref_id: string }[];
    if (refs.length > 0 && !opts.force) {
      throw new AppError(409, `This artifact is linked to ${refs.length} task or message record. Remove the links first or keep it archived.`);
    }
    const versionHashes = (this.db.prepare(`SELECT DISTINCT hash FROM artifact_versions_seed WHERE artifact_id = ?`).all(id) as { hash: string }[]).map((r) => r.hash);
    this.db.prepare(`UPDATE artifacts SET lifecycle = 'deleted', updated_at = ? WHERE id = ?`).run(Date.now(), id);
    this.db.prepare(`DELETE FROM project_artifacts WHERE artifact_id = ?`).run(id);
    this.db.prepare(`DELETE FROM artifact_versions_seed WHERE artifact_id = ?`).run(id);
    // Blob GC: keep blobs still referenced by any version or any non-deleted artifact.
    for (const hash of new Set([art.hash, ...versionHashes])) {
      const refs = this.db.prepare(`SELECT COUNT(*) AS c FROM artifact_versions_seed WHERE hash = ?`).get(hash) as { c: number };
      const live = this.db.prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE hash = ? AND lifecycle != 'deleted'`).get(hash) as { c: number };
      if (refs.c === 0 && live.c === 0) {
        this.db.prepare(`DELETE FROM artifact_version_blobs WHERE hash = ?`).run(hash);
        try {
          unlinkSync(this.blobPath(hash));
        } catch {
          // ignore
        }
      }
    }
    this.events.publish("artifacts.updated", { artifactId: id, action: "deleted" });
    return { ok: true, permanent: true };
  }

  // ── Ingest hooks ─────────────────────────────────────────────

  ingestUpload(opts: { botId: string; threadId?: string | null; filename: string; buffer: Buffer; mime: string; messageId?: string | null }): Artifact {
    const existing = this.findByFolderSource(opts.botId, opts.filename);
    const links: { kind: string; refId: string }[] = [];
    if (opts.messageId) links.push({ kind: "message", refId: opts.messageId });
    if (existing) {
      return this.addVersion(existing.id, opts.buffer, {
        note: "Uploaded again",
        mime: opts.mime,
        label: "Upload",
        createdBy: "owner",
        sourceMessageId: opts.messageId ?? null,
        sourceTool: "upload",
      });
    }
    return this.create({
      name: opts.filename,
      data: opts.buffer,
      mime: opts.mime,
      ownerBotId: opts.botId,
      threadId: opts.threadId ?? null,
      messageId: opts.messageId ?? null,
      folderPath: `uploads/${opts.botId}`,
      links,
      label: "Upload",
      createdBy: "owner",
      sourceMessageId: opts.messageId ?? null,
      sourceTool: "upload",
    });
  }

  private findByFolderSource(botId: string, folderPath: string): Artifact | null {
    const row = this.db
      .prepare(`SELECT id FROM artifacts WHERE owner_bot_id = ? AND folder_path = ? AND lifecycle != 'deleted' ORDER BY updated_at DESC LIMIT 1`)
      .get(botId, folderPath) as { id: string } | undefined;
    return row ? this.get(row.id) : null;
  }

  /** Register or version a file written by a tool inside the effective workspace folder. */
  ingestToolFile(opts: { botId: string; threadId: string; relativePath: string; root: string }): Artifact | null {
    const clean = String(opts.relativePath ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.startsWith("tool-output/")) return null;
    if (clean === "MEMORY.md" || clean.startsWith("memory/")) return null; // memory has its own store
    if (clean === "notes.md" || clean === "tool-output") return null;
    const full = join(opts.root, clean);
    if (!existsSync(full) || !statSync(full).isFile()) return null;
    const stat = statSync(full);
    if (stat.size > 50 * 1024 * 1024) return null;
    const data = readFileSync(full);
    const name = basename(clean);
    const folderPath = `bots/${opts.botId}/${clean}`;
    let projectId: string | null = null;
    const pj = this.db.prepare(`SELECT project_id FROM threads WHERE id = ?`).get(opts.threadId) as { project_id: string | null } | undefined;
    projectId = pj?.project_id ?? null;
    const existing = this.findByFolderSource(opts.botId, folderPath);
    if (existing) {
      if (existing.hash === hashBytes(data)) return existing;
      return this.addVersion(existing.id, data, {
        note: `Updated by tool (${opts.relativePath})`,
        mime: existing.mime,
        label: "Tool update",
        createdBy: `bot:${opts.botId}`,
        sourceTurnId: opts.threadId,
        sourceTool: "file_tool",
      });
    }
    return this.create({
      name,
      data,
      mime: mimeForName(name),
      ownerBotId: opts.botId,
      projectId,
      threadId: opts.threadId,
      folderPath,
      note: `Created by tool (${opts.relativePath})`,
      label: "Tool output",
      createdBy: `bot:${opts.botId}`,
      sourceTurnId: opts.threadId,
      sourceTool: "file_tool",
    });
  }

  ingestTaskOutput(opts: { taskId: string; botId?: string | null; projectId?: string | null; threadId?: string | null; title: string; content: string }): Artifact | null {
    const content = String(opts.content ?? "").trim();
    if (!content) return null;
    const data = Buffer.from(content, "utf8");
    const existing = this.db
      .prepare(`SELECT id FROM artifacts WHERE task_id = ? AND hash = ? AND lifecycle != 'deleted' LIMIT 1`)
      .get(opts.taskId, hashBytes(data)) as { id: string } | undefined;
    if (existing) return this.get(existing.id);
    const name = `${opts.title.replace(/[^\w\- ]+/g, "_").slice(0, 80)}.md`;
    return this.create({
      name,
      data,
      mime: "text/markdown",
      kind: "task_output",
      ownerBotId: opts.botId ?? null,
      projectId: opts.projectId ?? null,
      taskId: opts.taskId,
      threadId: opts.threadId ?? null,
      folderPath: `tasks/${opts.taskId}`,
      tags: ["task-output"],
      note: `Task result for ${opts.title}`,
      links: [{ kind: "task", refId: opts.taskId }],
    });
  }

  ingestChatExport(opts: { threadId: string; botId: string; title: string; markdown: string }): Artifact {
    const name = `${opts.title.replace(/[^\w\- ]+/g, "_").slice(0, 80)}.md`;
    return this.create({
      name,
      data: Buffer.from(opts.markdown, "utf8"),
      mime: "text/markdown",
      kind: "chat_export",
      ownerBotId: opts.botId,
      threadId: opts.threadId,
      folderPath: `exports/${opts.threadId}`,
      tags: ["chat-export"],
      note: "Chat export",
      links: [{ kind: "thread", refId: opts.threadId }],
    });
  }
}

export function artifactOwnerName(bot: Bot | null): string {
  return bot?.name ?? "Unknown bot";
}

/** Bounded line diff (LCS) for artifact text versions. */
function diffLines(a: string[], b: string[]): { type: "equal" | "add" | "remove"; text: string; oldLine?: number; newLine?: number }[] {
  const n = a.length;
  const m = b.length;
  // Trim shared prefix and suffix to keep the DP small.
  let start = 0;
  while (start < n && start < m && a[start] === b[start]) start++;
  let endA = n;
  let endB = m;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const maxCells = 4_000_000;
  const useDp = midA.length * midB.length <= maxCells;
  const out: { type: "equal" | "add" | "remove"; text: string; oldLine?: number; newLine?: number }[] = [];
  for (let i = 0; i < start; i++) out.push({ type: "equal", text: a[i], oldLine: i + 1, newLine: i + 1 });
  if (!useDp) {
    // Very large change: report whole middle block as remove + add (bounded).
    for (let i = 0; i < midA.length; i++) out.push({ type: "remove", text: midA[i], oldLine: start + i + 1 });
    for (let i = 0; i < midB.length; i++) out.push({ type: "add", text: midB[i], newLine: start + i + 1 });
  } else {
    const dp: Uint32Array[] = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        out.push({ type: "equal", text: midA[i], oldLine: start + i + 1, newLine: start + j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ type: "remove", text: midA[i], oldLine: start + i + 1 });
        i++;
      } else {
        out.push({ type: "add", text: midB[j], newLine: start + j + 1 });
        j++;
      }
    }
    while (i < midA.length) {
      out.push({ type: "remove", text: midA[i], oldLine: start + i + 1 });
      i++;
    }
    while (j < midB.length) {
      out.push({ type: "add", text: midB[j], newLine: start + j + 1 });
      j++;
    }
  }
  for (let k = 0; k < n - endA; k++) {
    out.push({ type: "equal", text: a[endA + k], oldLine: endA + k + 1, newLine: endB + k + 1 });
  }
  return out;
}
