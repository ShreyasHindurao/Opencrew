import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Skill, SkillVersion } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import { redactSecrets } from "./redact.ts";
import { createZip, readZip } from "./zip.ts";

const MAX_CONTENT_BYTES = 64 * 1024;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_FILES = 200;

export interface ParsedSkillMarkdown {
  name: string;
  description: string;
  version: string;
  tags: string[];
  useWhen: string;
  content: string;
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseTags(v: string): string[] {
  const t = v.trim();
  if (!t) return [];
  if (t.startsWith("[") && t.endsWith("]")) {
    return t
      .slice(1, -1)
      .split(",")
      .map((x) => unquote(x))
      .filter(Boolean);
  }
  return t
    .split(",")
    .map((x) => unquote(x))
    .filter(Boolean);
}

/** Parse a SKILL.md document with simple YAML frontmatter. */
export function parseSkillMarkdown(markdown: string): ParsedSkillMarkdown {
  const text = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) throw new AppError(400, "SKILL.md must start with YAML frontmatter between --- lines.");
  const end = text.indexOf("\n---", 4);
  if (end < 0) throw new AppError(400, "SKILL.md frontmatter is not closed with ---.");
  const fm = text.slice(4, end);
  let body = text.slice(end + 4);
  if (body.startsWith("\n")) body = body.slice(1);
  const meta: Record<string, string> = {};
  for (const line of fm.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase().replace(/[-_]/g, "");
    let value = line.slice(idx + 1).trim();
    if (value.startsWith(">") || value.startsWith("|")) value = value.slice(1).trim();
    meta[key] = unquote(value);
  }
  const name = meta.name ?? "";
  if (!name) throw new AppError(400, "SKILL.md frontmatter needs a name.");
  return {
    name: name.slice(0, 120),
    description: meta.description ?? "",
    version: meta.version || "0.1.0",
    tags: parseTags(meta.tags ?? ""),
    useWhen: meta.usewhen ?? meta.usewhen ?? "",
    content: body.trim(),
  };
}

export function serializeSkillMarkdown(s: {
  name: string;
  description: string;
  version: string;
  tags: string[];
  useWhen: string;
  content: string;
}): string {
  const lines = ["---", `name: ${s.name}`, `description: ${s.description}`, `version: ${s.version}`];
  lines.push(`tags: [${s.tags.join(", ")}]`);
  if (s.useWhen) lines.push(`use-when: ${s.useWhen}`);
  lines.push("---", "", s.content.trim(), "");
  return lines.join("\n");
}

function safeTagList(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new AppError(400, "tags must be an array.");
  return input
    .map((t) => String(t).trim().slice(0, 30))
    .filter(Boolean)
    .slice(0, 10);
}

interface SkillRow {
  id: string;
  name: string;
  description: string;
  version: string;
  tags: string;
  use_when: string;
  content: string;
  scope: "shared" | "bot";
  bot_id: string | null;
  status: "draft" | "published";
  current_version_id: string | null;
  created_at: number;
  updated_at: number;
}

interface VersionRow {
  id: string;
  skill_id: string;
  version: string;
  content: string;
  meta: string;
  status: "draft" | "published";
  note: string;
  created_at: number;
}

function safeSegment(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "skill";
}

export class SkillsService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  root: string;

  constructor(db: DatabaseSync, store: Store, events: EventHub, dataDir: string) {
    this.db = db;
    this.store = store;
    this.events = events;
    this.root = join(dataDir, "skills");
    mkdirSync(this.root, { recursive: true });
  }

  private rowToSkill(r: SkillRow): Skill {
    let tags: string[] = [];
    try {
      const p = JSON.parse(r.tags || "[]");
      if (Array.isArray(p)) tags = p.map(String);
    } catch {
      tags = [];
    }
    const botIds = (this.db.prepare(`SELECT bot_id FROM bot_skills WHERE skill_id = ?`).all(r.id) as { bot_id: string }[]).map((x) => x.bot_id);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      version: r.version,
      tags,
      useWhen: r.use_when,
      content: r.content,
      scope: r.scope,
      botId: r.bot_id,
      status: r.status,
      currentVersionId: r.current_version_id,
      botIds,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private raw(id: string): SkillRow {
    const row = this.db.prepare(`SELECT * FROM skills WHERE id = ?`).get(id) as SkillRow | undefined;
    if (!row) throw new AppError(404, "Skill not found.");
    return row;
  }

  private dirFor(id: string): string {
    return join(this.root, id);
  }

  private writeSkillFile(id: string, markdown: string, extraFiles?: { path: string; content: string }[]): void {
    const dir = this.dirFor(id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), markdown, "utf8");
    for (const f of extraFiles ?? []) {
      const rel = f.path.replace(/\\/g, "/");
      const target = resolve(dir, rel);
      const base = resolve(dir);
      if (target !== base && !target.startsWith(base + sep)) throw new AppError(400, "Unsafe file path in skill.");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content, "utf8");
    }
  }

  private validateFields(input: {
    name?: string;
    description?: string;
    version?: string;
    useWhen?: string;
    content?: string;
    tags?: unknown;
  }): { name: string; description: string; version: string; useWhen: string; content: string; tags: string[] } {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A skill needs a name.");
    if (name.length > 120) throw new AppError(400, "Use a shorter skill name (120 characters or less).");
    const description = String(input.description ?? "").trim();
    if (description.length > 600) throw new AppError(400, "Use a shorter description (600 characters or less).");
    const version = String(input.version ?? "0.1.0").trim() || "0.1.0";
    if (version.length > 30) throw new AppError(400, "Use a shorter version string.");
    const useWhen = String(input.useWhen ?? "").trim();
    if (useWhen.length > 600) throw new AppError(400, "Use a shorter use-when text (600 characters or less).");
    const content = String(input.content ?? "").trim();
    if (Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) throw new AppError(400, "Skill content is too long (64 KB limit).");
    return { name, description, version, useWhen, content, tags: safeTagList(input.tags) };
  }

  private addVersion(
    skillId: string,
    fields: { version: string; content: string; description: string; tags: string[]; useWhen: string; name: string },
    status: "draft" | "published",
    note: string,
  ): string {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO skill_versions (id, skill_id, version, content, meta, status, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        skillId,
        fields.version,
        fields.content,
        JSON.stringify({ name: fields.name, description: fields.description, tags: fields.tags, useWhen: fields.useWhen }),
        status,
        String(note ?? "").slice(0, 300),
        Date.now(),
      );
    return id;
  }

  list(opts: { q?: string; status?: string; scope?: string; tag?: string; botId?: string } = {}): Skill[] {
    const rows = this.db.prepare(`SELECT * FROM skills ORDER BY updated_at DESC`).all() as unknown as SkillRow[];
    let out = rows.map((r) => this.rowToSkill(r));
    if (opts.status) out = out.filter((s) => s.status === opts.status);
    if (opts.scope) out = out.filter((s) => s.scope === opts.scope);
    if (opts.tag) out = out.filter((s) => s.tags.includes(String(opts.tag)));
    if (opts.botId) out = out.filter((s) => s.botIds.includes(String(opts.botId)));
    const q = (opts.q ?? "").trim().toLowerCase();
    if (q) {
      const words = q.split(/\s+/).filter(Boolean);
      out = out.filter((s) => {
        const hay = `${s.name} ${s.description} ${s.tags.join(" ")} ${s.useWhen} ${s.content}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
    }
    return out;
  }

  get(id: string): Skill {
    return this.rowToSkill(this.raw(id));
  }

  create(input: {
    name?: string;
    description?: string;
    version?: string;
    tags?: unknown;
    useWhen?: string;
    content?: string;
    markdown?: string;
    scope?: string;
    botId?: string | null;
    status?: string;
  }): Skill {
    let source = input;
    if (typeof input.markdown === "string" && input.markdown.trim()) {
      const parsed = parseSkillMarkdown(input.markdown);
      source = { ...input, ...parsed };
    }
    const fields = this.validateFields(source);
    const scope = input.scope === "bot" ? "bot" : "shared";
    let botId: string | null = null;
    if (scope === "bot") {
      if (!input.botId) throw new AppError(400, "A bot-scoped skill needs a botId.");
      this.store.getBot(String(input.botId));
      botId = String(input.botId);
    }
    const id = randomUUID();
    const now = Date.now();
    const publish = input.status === "published";
    const versionId = this.addVersion(id, fields, publish ? "published" : "draft", "Created");
    this.db
      .prepare(
        `INSERT INTO skills (id, name, description, version, tags, use_when, content, scope, bot_id, status, current_version_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        fields.name,
        fields.description,
        fields.version,
        JSON.stringify(fields.tags),
        fields.useWhen,
        fields.content,
        scope,
        botId,
        publish ? "published" : "draft",
        versionId,
        now,
        now,
      );
    this.writeSkillFile(id, serializeSkillMarkdown(fields));
    this.events.publish("skills.updated", { skillId: id });
    return this.get(id);
  }

  update(
    id: string,
    patch: {
      name?: string;
      description?: string;
      version?: string;
      tags?: unknown;
      useWhen?: string;
      content?: string;
      markdown?: string;
      note?: string;
    },
  ): Skill {
    const row = this.raw(id);
    const current = this.rowToSkill(row);
    let merged: any = {
      name: current.name,
      description: current.description,
      version: current.version,
      tags: current.tags,
      useWhen: current.useWhen,
      content: current.content,
      ...patch,
    };
    if (typeof patch.markdown === "string" && patch.markdown.trim()) {
      const parsed = parseSkillMarkdown(patch.markdown);
      merged = { ...merged, ...parsed };
    }
    const fields = this.validateFields(merged);
    const versionId = this.addVersion(id, fields, "draft", patch.note ?? "Edited");
    this.db
      .prepare(
        `UPDATE skills SET name = ?, description = ?, version = ?, tags = ?, use_when = ?, content = ?, status = 'draft',
           current_version_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(fields.name, fields.description, fields.version, JSON.stringify(fields.tags), fields.useWhen, fields.content, versionId, Date.now(), id);
    this.writeSkillFile(id, serializeSkillMarkdown(fields));
    this.events.publish("skills.updated", { skillId: id });
    return this.get(id);
  }

  publish(id: string, note = ""): Skill {
    const row = this.raw(id);
    const now = Date.now();
    if (row.current_version_id) {
      this.db.prepare(`UPDATE skill_versions SET status = 'published' WHERE id = ?`).run(row.current_version_id);
    }
    this.db.prepare(`UPDATE skills SET status = 'published', updated_at = ? WHERE id = ?`).run(now, id);
    this.events.publish("skills.updated", { skillId: id });
    void note;
    return this.get(id);
  }

  delete(id: string): void {
    this.raw(id);
    this.db.prepare(`DELETE FROM bot_skills WHERE skill_id = ?`).run(id);
    this.db.prepare(`DELETE FROM department_skills WHERE skill_id = ?`).run(id);
    this.db.prepare(`DELETE FROM skill_versions WHERE skill_id = ?`).run(id);
    this.db.prepare(`DELETE FROM skills WHERE id = ?`).run(id);
    try {
      rmSync(this.dirFor(id), { recursive: true, force: true });
    } catch {
      // ignore
    }
    this.events.publish("skills.updated", { skillId: id, deleted: true });
  }

  versions(skillId: string): SkillVersion[] {
    this.raw(skillId);
    const rows = this.db.prepare(`SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY created_at DESC`).all(skillId) as unknown as VersionRow[];
    return rows.map((r) => {
      let meta: Record<string, unknown> = {};
      try {
        const p = JSON.parse(r.meta || "{}");
        if (p && typeof p === "object") meta = p as Record<string, unknown>;
      } catch {
        meta = {};
      }
      return {
        id: r.id,
        skillId: r.skill_id,
        version: r.version,
        content: r.content,
        meta,
        status: r.status,
        note: r.note,
        createdAt: r.created_at,
      };
    });
  }

  assignBot(botId: string, skillIds: string[]): string[] {
    this.store.getBot(botId);
    if (!Array.isArray(skillIds)) throw new AppError(400, "skillIds must be an array.");
    const clean = [...new Set(skillIds.map(String))];
    for (const sid of clean) this.raw(sid);
    this.db.prepare(`DELETE FROM bot_skills WHERE bot_id = ?`).run(botId);
    const now = Date.now();
    for (const sid of clean) {
      this.db.prepare(`INSERT INTO bot_skills (bot_id, skill_id, created_at) VALUES (?, ?, ?)`).run(botId, sid, now);
    }
    this.events.publish("skills.updated", { botId });
    return clean;
  }

  /** Published skills available to a bot: direct assignment, department assignment, or personal scope. */
  listForBot(botId: string): Skill[] {
    const deptIds = (
      this.db.prepare(`SELECT department_id FROM department_members WHERE bot_id = ?`).all(botId) as { department_id: string }[]
    ).map((r) => r.department_id);
    const ids = new Set<string>();
    const rows = this.db
      .prepare(
        `SELECT s.* FROM skills s WHERE s.status = 'published' AND (
           (s.scope = 'bot' AND s.bot_id = ?)
           OR EXISTS (SELECT 1 FROM bot_skills bs WHERE bs.skill_id = s.id AND bs.bot_id = ?)
           OR EXISTS (SELECT 1 FROM department_skills ds WHERE ds.skill_id = s.id AND ds.department_id IN (${deptIds.length ? deptIds.map(() => "?").join(",") : "''"}))
         ) ORDER BY s.name ASC`,
      )
      .all(botId, botId, ...deptIds) as unknown as SkillRow[];
    const out: Skill[] = [];
    for (const r of rows) {
      if (ids.has(r.id)) continue;
      ids.add(r.id);
      out.push(this.rowToSkill(r));
    }
    return out;
  }

  readForBot(botId: string, nameOrId: string): Skill | null {
    const key = String(nameOrId ?? "").trim().toLowerCase();
    const list = this.listForBot(botId);
    return list.find((s) => s.id === nameOrId || s.name.toLowerCase() === key) ?? null;
  }

  /** Folder files of a skill for export (SKILL.md is regenerated from current content). */
  private extraFilesOf(id: string): { path: string; content: string }[] {
    const dir = this.dirFor(id);
    if (!existsSync(dir)) return [];
    const out: { path: string; content: string }[] = [];
    const walk = (folder: string) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const full = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (out.length < MAX_IMPORT_FILES) walk(full);
        } else if (entry.isFile()) {
          const st = statSync(full);
          if (st.size > 256 * 1024) continue;
          const rel = relative(dir, full).split(sep).join("/");
          if (rel === "SKILL.md") continue;
          out.push({ path: rel, content: readFileSync(full, "utf8") });
        }
      }
    };
    walk(dir);
    return out;
  }

  exportBundle(id: string): { filename: string; mime: string; base64: string; files: { path: string; content: string }[] } {
    const skill = this.get(id);
    const files: { path: string; content: string }[] = [
      {
        path: "SKILL.md",
        content: serializeSkillMarkdown({
          name: skill.name,
          description: skill.description,
          version: skill.version,
          tags: skill.tags,
          useWhen: skill.useWhen,
          content: skill.content,
        }),
      },
      ...this.extraFilesOf(id),
    ];
    const zip = createZip(files);
    return {
      filename: `${safeSegment(skill.name)}-${safeSegment(skill.version)}.zip`,
      mime: "application/zip",
      base64: zip.toString("base64"),
      files,
    };
  }

  importFiles(filesInput: { path: string; content: string }[], note = ""): Skill[] {
    if (!Array.isArray(filesInput) || filesInput.length === 0) throw new AppError(400, "Import needs at least one file.");
    if (filesInput.length > MAX_IMPORT_FILES) throw new AppError(400, `Too many files (limit ${MAX_IMPORT_FILES}).`);
    let total = 0;
    const files: { path: string; content: string }[] = [];
    for (const f of filesInput) {
      if (!f || typeof f.path !== "string" || typeof f.content !== "string") throw new AppError(400, "Each imported file needs a path and text content.");
      const path = f.path.replace(/\\/g, "/");
      if (path.length > 300 || path.includes("\u0000")) throw new AppError(400, "Invalid file path in import.");
      if (path.startsWith("/") || /^[a-zA-Z]:/.test(path) || path.startsWith("~")) throw new AppError(400, "Absolute paths are not allowed in imports.");
      const parts = path.split("/").filter(Boolean);
      if (parts.some((p) => p === ".." || p === ".")) throw new AppError(400, "Folder traversal ( .. ) is not allowed in imports.");
      const bytes = Buffer.byteLength(f.content, "utf8");
      if (bytes > 256 * 1024) throw new AppError(400, `File is too large: ${parts[parts.length - 1]}`);
      total += bytes;
      if (total > MAX_IMPORT_BYTES) throw new AppError(400, "The import is too large.");
      files.push({ path: parts.join("/"), content: f.content });
    }
    // Group by top-level folder; a root SKILL.md is a single-skill import.
    const groups = new Map<string, { path: string; content: string }[]>();
    for (const f of files) {
      const idx = f.path.lastIndexOf("/");
      const root = idx > 0 ? f.path.slice(0, idx) : "";
      const list = groups.get(root) ?? [];
      list.push(f);
      groups.set(root, list);
    }
    let candidates: { skillMd: { path: string; content: string }; extras: { path: string; content: string }[] }[] = [];
    const rootFiles = groups.get("");
    if (rootFiles?.some((f) => f.path === "SKILL.md")) {
      candidates = [{ skillMd: rootFiles.find((f) => f.path === "SKILL.md")!, extras: rootFiles.filter((f) => f.path !== "SKILL.md") }];
    } else {
      for (const [, list] of groups) {
        const md = list.find((f) => f.path.endsWith("/SKILL.md"));
        if (!md) continue;
        const prefix = md.path.slice(0, md.path.length - "SKILL.md".length);
        const extras = list
          .filter((f) => f !== md && f.path.startsWith(prefix))
          .map((f) => ({ path: f.path.slice(prefix.length), content: f.content }));
        candidates.push({ skillMd: md, extras });
      }
    }
    if (candidates.length === 0) throw new AppError(400, "Import needs a SKILL.md file with frontmatter.");
    if (candidates.length > 50) throw new AppError(400, "Too many skills in one import (limit 50).");
    const created: Skill[] = [];
    for (const c of candidates) {
      const parsed = parseSkillMarkdown(c.skillMd.content);
      const skill = this.create({
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        tags: parsed.tags,
        useWhen: parsed.useWhen,
        content: parsed.content,
      });
      this.writeSkillFile(skill.id, serializeSkillMarkdown(parsed), c.extras);
      // Record the import note on the first version.
      if (note && skill.currentVersionId) {
        this.db.prepare(`UPDATE skill_versions SET note = ? WHERE id = ?`).run(`Imported: ${note}`.slice(0, 300), skill.currentVersionId);
      }
      created.push(skill);
    }
    this.events.publish("skills.imported", { count: created.length });
    return created;
  }

  importZip(buf: Buffer): Skill[] {
    if (buf.length > 6 * 1024 * 1024) throw new AppError(413, "The zip file is too large.");
    let files: { path: string; content: string }[];
    try {
      files = readZip(buf);
    } catch (err) {
      throw new AppError(400, redactSecrets((err as Error).message));
    }
    return this.importFiles(files, "zip");
  }
}
