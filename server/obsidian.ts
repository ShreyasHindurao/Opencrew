import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { KnowledgeDocView, KnowledgeVaultView } from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import { AppError, type Store } from "./store.ts";
import type { MemoryService } from "./memory.ts";

type Row = Record<string, any>;
type AclEntry = { subjectType: string; subjectId: string; access: "read" | "write" };

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_DOCS = 2000;
const DEFAULT_LAYERS = ["company", "projects", "agents"];
const SUBJECT_TYPES = ["bot", "department", "project", "owner"];

class VaultPathError extends Error {}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function safeJson<T>(text: unknown, fallback: T): T {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function normalizeRel(input: string): string {
  const rel = String(input ?? "").replace(/\\/g, "/").trim();
  if (!rel || rel.length > 500 || rel.includes("\u0000") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) {
    throw new VaultPathError("Use a relative path inside a vault layer folder.");
  }
  const parts = rel.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === "..") throw new VaultPathError("Paths cannot contain empty, . or .. segments.");
  }
  return parts.join("/");
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function titleOf(content: string, relPath: string): string {
  const fm = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(content);
  if (fm) {
    const m = /^title\s*:\s*["']?(.+?)["']?\s*$/m.exec(fm[1]);
    if (m && m[1].trim()) return m[1].trim().slice(0, 200);
  }
  const h = /^#\s+(.+)$/m.exec(content);
  if (h && h[1].trim()) return h[1].trim().slice(0, 200);
  return basename(relPath).replace(/\.md$/i, "").slice(0, 200);
}

function snippetOf(content: string): string {
  return content.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "").replace(/[#>*`_\[\]()!-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}

export class KnowledgeVaultService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  memory: MemoryService | null;
  audit: (type: string, summary: string, data: Record<string, unknown>) => void;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: {
    db: DatabaseSync;
    store: Store;
    events: EventHub;
    dataDir: string;
    memory?: MemoryService | null;
    audit?: (type: string, summary: string, data: Record<string, unknown>) => void;
  }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.dataDir = deps.dataDir;
    this.memory = deps.memory ?? null;
    this.audit = deps.audit ?? (() => undefined);
  }

  startWatcher(): void {
    if (this.timer) return;
    const configured = Number(this.store.getSetting("knowledge.poll_ms"));
    const interval = Number.isFinite(configured) && configured >= 1000 ? Math.min(configured, 300_000) : 20_000;
    this.timer = setInterval(() => {
      try {
        for (const row of this.db.prepare(`SELECT * FROM knowledge_vaults`).all() as Row[]) {
          try {
            const diskOk = existsSync(row.path) && statSync(row.path).isDirectory();
            if (!diskOk) {
              this.markDisconnected(row);
            } else if (row.status === "disconnected") {
              this.syncVault(row.id);
            } else if (row.status === "active") {
              const changed = this.hasExternalChanges(row);
              if (changed) this.syncVault(row.id);
            }
          } catch {
            // Keep the watcher alive for other vaults.
          }
        }
      } catch {
        // ignore
      }
    }, interval);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private hasExternalChanges(row: Row): boolean {
    const root = row.path;
    const layers = safeJson(row.layers, DEFAULT_LAYERS) as string[];
    const docs = this.db.prepare(`SELECT rel_path, content_hash, missing FROM knowledge_docs WHERE vault_id = ?`).all(row.id) as Row[];
    const known = new Map(docs.map((d) => [d.rel_path, d]));
    let seen = 0;
    for (const layer of layers) {
      const dir = join(root, layer);
      if (!existsSync(dir)) continue;
      const stack = [dir];
      while (stack.length) {
        const cur = stack.pop()!;
        let entries;
        try {
          entries = readdirSync(cur, { withFileTypes: true });
        } catch {
          return true;
        }
        for (const e of entries) {
          if (e.name.startsWith(".")) continue;
          const full = join(cur, e.name);
          let st;
          try {
            st = lstatSync(full);
          } catch {
            return true;
          }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) stack.push(full);
          else if (st.isFile() && /\.md$/i.test(e.name)) {
            const rel = relative(root, full).split(sep).join("/");
            const doc = known.get(rel);
            if (!doc || doc.missing) return true;
            try {
              const content = readFileSync(full);
              if (content.length <= MAX_FILE_BYTES && sha256(content) !== doc.content_hash) return true;
            } catch {
              return true;
            }
            seen++;
          }
        }
      }
    }
    return seen !== docs.filter((d) => !d.missing).length;
  }

  // ── Vault config ─────────────────────────────────────────────
  private view(row: Row): KnowledgeVaultView {
    const obsidianName = row.obsidian_name ?? "";
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      obsidianName,
      obsidianUri: obsidianName ? `obsidian://open?vault=${encodeURIComponent(obsidianName)}` : null,
      layers: safeJson(row.layers, DEFAULT_LAYERS),
      acl: safeJson(row.acl, []),
      status: row.status,
      lastError: row.last_error ?? "",
      lastSyncAt: row.last_sync_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private raw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM knowledge_vaults WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Knowledge vault not found.");
    return row;
  }

  private validateLayers(raw: unknown): string[] {
    const input = raw === undefined || raw === null ? DEFAULT_LAYERS : Array.isArray(raw) ? raw.map((x) => String(x).trim()) : [];
    if (!input.length) throw new AppError(400, "Add at least one layer folder.");
    if (input.length > 8) throw new AppError(400, "Use at most 8 layer folders.");
    const out: string[] = [];
    for (const name of input) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/.test(name)) throw new AppError(400, `Layer folder name is not valid: ${name.slice(0, 40)}. Use letters, numbers, _ or -.`);
      if (name.startsWith(".")) throw new AppError(400, "Layer folder names cannot start with a dot.");
      if (!out.includes(name)) out.push(name);
    }
    return out;
  }

  private validateAcl(raw: unknown, existing?: AclEntry[]): AclEntry[] {
    if (raw === undefined || raw === null) return existing ?? [];
    if (!Array.isArray(raw)) throw new AppError(400, "ACL must be a list of grants.");
    const out: AclEntry[] = [];
    for (const g of raw.slice(0, 100)) {
      if (!g || typeof g !== "object") throw new AppError(400, "Each ACL grant must be an object.");
      const entry = g as Record<string, unknown>;
      const subjectType = String(entry.subjectType ?? entry.subject_type ?? "").trim();
      if (!SUBJECT_TYPES.includes(subjectType)) throw new AppError(400, "ACL subjectType must be bot, department, project or owner.");
      const subjectId = subjectType === "owner" ? "owner" : String(entry.subjectId ?? entry.subject_id ?? "").trim();
      if (subjectType !== "owner" && !subjectId) throw new AppError(400, "An ACL grant needs a subjectId.");
      if (subjectType === "bot") this.store.getBot(subjectId);
      else if (subjectType === "department" && !this.db.prepare(`SELECT 1 AS x FROM departments WHERE id = ?`).get(subjectId)) throw new AppError(404, "Department not found in ACL grant.");
      else if (subjectType === "project" && !this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ?`).get(subjectId)) throw new AppError(404, "Project not found in ACL grant.");
      const access = entry.access === "write" ? "write" : "read";
      if (!out.some((x) => x.subjectType === subjectType && x.subjectId === subjectId)) out.push({ subjectType, subjectId, access });
    }
    return out;
  }

  private checkVaultPath(rawPath: string): string {
    const value = String(rawPath ?? "").trim();
    if (!value || !isAbsolute(value)) throw new AppError(400, "Enter an absolute folder path for the vault (a local or mounted folder).");
    const resolved = resolve(value);
    const dataReal = resolve(this.dataDir);
    if (isInside(dataReal, resolved)) throw new AppError(400, "The vault folder must be outside the OpenCrew data folder. Choose a separate folder or mount.");
    return resolved;
  }

  private ensureLayerDirs(root: string, layers: string[]): void {
    mkdirSync(root, { recursive: true });
    for (const layer of layers) {
      const dir = join(root, layer);
      if (existsSync(dir)) {
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new AppError(400, `Layer folder “${layer}” exists but is not a normal folder. Rename it or choose another vault folder.`);
      } else {
        mkdirSync(dir, { recursive: true });
      }
    }
  }

  createVault(input: { name?: string; path?: string; obsidianName?: string; layers?: unknown; acl?: unknown }): KnowledgeVaultView {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new AppError(400, "A vault needs a name.");
    const path = this.checkVaultPath(String(input.path ?? ""));
    if (existsSync(path) && !statSync(path).isDirectory()) throw new AppError(400, "The vault path exists but is not a folder.");
    const layers = this.validateLayers(input.layers);
    const acl = this.validateAcl(input.acl);
    this.ensureLayerDirs(path, layers);
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO knowledge_vaults (id, name, path, obsidian_name, layers, acl, status, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', '', ?, ?)`)
      .run(id, name, path, String(input.obsidianName ?? "").trim().slice(0, 100), JSON.stringify(layers), JSON.stringify(acl), now, now);
    this.journal(id, "", "vault_created", { path, layers }, "done");
    this.audit("knowledge.vault_created", `Knowledge vault “${name}” configured.`, { vaultId: id, layers });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "created", vaultId: id });
    try {
      this.syncVault(id);
    } catch {
      // create still succeeds with status reflecting the sync result
    }
    return this.getVault(id);
  }

  updateVault(id: string, patch: { name?: string; path?: string; obsidianName?: string; layers?: unknown; acl?: unknown }): KnowledgeVaultView {
    const row = this.raw(id);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || row.name : row.name;
    const path = patch.path !== undefined ? this.checkVaultPath(String(patch.path)) : row.path;
    const layers = patch.layers !== undefined ? this.validateLayers(patch.layers) : (safeJson(row.layers, DEFAULT_LAYERS) as string[]);
    const acl = patch.acl !== undefined ? this.validateAcl(patch.acl, safeJson(row.acl, [])) : (safeJson(row.acl, []) as AclEntry[]);
    if (path !== row.path || patch.layers !== undefined) {
      const oldRoot = existsSync(row.path) ? realpathSync(row.path) : resolve(row.path);
      const newRoot = resolve(path);
      if (path !== row.path && isInside(oldRoot, newRoot)) throw new AppError(400, "The new vault path cannot be inside the old vault path.");
      this.ensureLayerDirs(path, layers);
    }
    this.db
      .prepare(`UPDATE knowledge_vaults SET name = ?, path = ?, obsidian_name = ?, layers = ?, acl = ?, updated_at = ? WHERE id = ?`)
      .run(name, path, patch.obsidianName !== undefined ? String(patch.obsidianName).trim().slice(0, 100) : row.obsidian_name, JSON.stringify(layers), JSON.stringify(acl), Date.now(), id);
    if (path !== row.path) {
      // Path changed: old docs no longer describe this vault folder. Keep journal, reset index without touching files.
      this.db.prepare(`DELETE FROM knowledge_docs WHERE vault_id = ?`).run(id);
      this.db.prepare(`DELETE FROM knowledge_docs_fts WHERE vault_id = ?`).run(id);
      this.journal(id, "", "vault_path_changed", { from: row.path, to: path }, "done");
      try {
        this.syncVault(id);
      } catch {
        // status reflects sync result
      }
    }
    this.audit("knowledge.vault_updated", `Knowledge vault “${name}” updated.`, { vaultId: id });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "updated", vaultId: id });
    return this.getVault(id);
  }

  deleteVault(id: string): { ok: true; note: string } {
    const row = this.raw(id);
    this.db.prepare(`DELETE FROM knowledge_docs_fts WHERE vault_id = ?`).run(id);
    this.db.prepare(`DELETE FROM knowledge_docs WHERE vault_id = ?`).run(id);
    this.db.prepare(`DELETE FROM knowledge_doc_versions WHERE vault_id = ?`).run(id);
    this.db.prepare(`DELETE FROM knowledge_sync_journal WHERE vault_id = ?`).run(id);
    this.db.prepare(`DELETE FROM knowledge_conflicts WHERE vault_id = ?`).run(id);
    this.db.prepare(`DELETE FROM knowledge_vaults WHERE id = ?`).run(id);
    this.audit("knowledge.vault_deleted", `Knowledge vault “${row.name}” removed from OpenCrew.`, { vaultId: id });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "deleted", vaultId: id });
    return { ok: true, note: "The vault was removed from OpenCrew. Notes in the vault folder were not deleted." };
  }

  listVaults(): KnowledgeVaultView[] {
    return (this.db.prepare(`SELECT * FROM knowledge_vaults ORDER BY created_at ASC`).all() as Row[]).map((r) => this.view(r));
  }

  getVault(id: string): KnowledgeVaultView {
    return this.view(this.raw(id));
  }

  // ── Path safety ───────────────────────────────────────────────
  private layerFor(vault: Row, relPath: string): { rel: string; layer: string } {
    const rel = normalizeRel(relPath);
    const layer = rel.split("/")[0];
    const layers = safeJson(vault.layers, DEFAULT_LAYERS) as string[];
    if (!layers.includes(layer)) throw new VaultPathError(`Notes can only be managed inside these layer folders: ${layers.join(", ")}.`);
    if (!/\.md$/i.test(rel)) throw new VaultPathError("Only Markdown (.md) notes are managed in the vault.");
    return { rel, layer };
  }

  private rootReal(vault: Row): string {
    if (!existsSync(vault.path) || !statSync(vault.path).isDirectory()) {
      throw new VaultPathError("Vault folder is unavailable (missing, disconnected drive or renamed folder). Reconnect it, then run Sync.");
    }
    return realpathSync(vault.path);
  }

  /** Resolve a note path inside the vault; reject traversal, symlink and junction escapes. */
  private resolveNotePath(vault: Row, relPath: string, opts: { createParents?: boolean } = {}): { full: string; rel: string; layer: string; root: string } {
    const { rel, layer } = this.layerFor(vault, relPath);
    const root = this.rootReal(vault);
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      cur = join(cur, parts[i]);
      const isLast = i === parts.length - 1;
      if (existsSync(cur)) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) throw new VaultPathError("Symbolic links are not followed inside the vault. Use a normal folder or note inside the vault.");
        if (!isLast && !st.isDirectory()) throw new VaultPathError("A parent of this note path is not a folder.");
        if (isLast && st.isDirectory()) throw new VaultPathError("That path is a folder, not a Markdown note.");
      } else if (opts.createParents) {
        if (!isLast) {
          mkdirSync(cur);
        }
      } else if (isLast) {
        // A new note is allowed only when the parent exists and is a real folder.
        break;
      } else {
        throw new VaultPathError("The note folder does not exist.");
      }
    }
    const parent = dirname(cur);
    if (!existsSync(parent)) throw new VaultPathError("The note folder does not exist.");
    const parentReal = realpathSync(parent);
    if (!isInside(root, parentReal)) throw new VaultPathError("This path escapes the vault folder.");
    const full = join(parentReal, basename(cur));
    if (!isInside(root, full)) throw new VaultPathError("This path escapes the vault folder.");
    return { full, rel, layer, root };
  }

  private docView(row: Row, vault: Row): KnowledgeDocView & { obsidianUri: string | null } {
    const obsidianName = vault.obsidian_name ?? "";
    return {
      id: row.id,
      vaultId: row.vault_id,
      relPath: row.rel_path,
      layer: row.layer,
      title: row.title,
      contentHash: row.content_hash,
      mtime: row.mtime,
      size: row.size,
      snippet: row.snippet,
      missing: Boolean(row.missing),
      indexedAt: row.indexed_at,
      obsidianUri: obsidianName ? `obsidian://open?vault=${encodeURIComponent(obsidianName)}&file=${encodeURIComponent(row.rel_path.replace(/\.md$/i, ""))}` : null,
    };
  }

  // ── Journal, versions, conflicts ──────────────────────────────
  private journal(vaultId: string, relPath: string, action: string, detail: Record<string, unknown>, status = "done"): string {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO knowledge_sync_journal (id, vault_id, rel_path, action, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, vaultId, relPath, action, status, JSON.stringify(detail), Date.now());
    return id;
  }

  private addVersion(vaultId: string, relPath: string, content: string, hash: string, actor: string, reason: string): void {
    this.db
      .prepare(`INSERT INTO knowledge_doc_versions (id, vault_id, rel_path, content, content_hash, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), vaultId, relPath, content.slice(0, MAX_WRITE_BYTES), hash, actor, reason.slice(0, 300), Date.now());
  }

  private indexDoc(vault: Row, rel: string, layer: string, content: string, hash: string, mtime: number, size: number, actor: string, reason: string): void {
    const now = Date.now();
    const title = titleOf(content, rel);
    const snippet = snippetOf(content);
    const existing = this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).get(vault.id, rel) as Row | undefined;
    if (existing) {
      this.db
        .prepare(`UPDATE knowledge_docs SET layer = ?, title = ?, content_hash = ?, mtime = ?, size = ?, snippet = ?, content = ?, missing = 0, indexed_at = ? WHERE id = ?`)
        .run(layer, title, hash, mtime, size, snippet, content.slice(0, MAX_FILE_BYTES), now, existing.id);
      this.db.prepare(`DELETE FROM knowledge_docs_fts WHERE doc_id = ?`).run(existing.id);
      this.db.prepare(`INSERT INTO knowledge_docs_fts (content, doc_id, vault_id) VALUES (?, ?, ?)`).run(`${title}\n${snippet}\n${content.slice(0, 100_000)}`, existing.id, vault.id);
    } else {
      const id = randomUUID();
      this.db
        .prepare(`INSERT INTO knowledge_docs (id, vault_id, rel_path, layer, title, content_hash, mtime, size, snippet, content, frontmatter, missing, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?)`)
        .run(id, vault.id, rel, layer, title, hash, mtime, size, snippet, content.slice(0, MAX_FILE_BYTES), now);
      this.db.prepare(`INSERT INTO knowledge_docs_fts (content, doc_id, vault_id) VALUES (?, ?, ?)`).run(`${title}\n${snippet}\n${content.slice(0, 100_000)}`, id, vault.id);
    }
    this.addVersion(vault.id, rel, content, hash, actor, reason);
    this.journal(vault.id, rel, existing ? "external_edit" : "indexed", { hash, actor, reason }, "done");
  }

  private markDisconnected(row: Row): void {
    const changed = row.status !== "disconnected";
    this.db
      .prepare(`UPDATE knowledge_vaults SET status = 'disconnected', last_error = ?, updated_at = ? WHERE id = ?`)
      .run("Vault folder is unavailable (missing, disconnected drive or renamed folder). Sync is paused. Reconnect the folder, then run Sync.", Date.now(), row.id);
    if (changed) {
      this.journal(row.id, "", "vault_missing", { path: row.path }, "pending");
      this.events.publish("knowledge.updated", { area: "obsidian", action: "disconnected", vaultId: row.id });
    }
  }

  // ── Sync ──────────────────────────────────────────────────────
  syncVault(id: string): { vault: KnowledgeVaultView; indexed: number; externalEdits: number; missing: number; skipped: number; duplicates: number } {
    const row = this.raw(id);
    const now = Date.now();
    if (!existsSync(row.path) || !statSync(row.path).isDirectory()) {
      this.markDisconnected(row);
      return { vault: this.getVault(id), indexed: 0, externalEdits: 0, missing: 0, skipped: 0, duplicates: 0 };
    }
    let root: string;
    try {
      root = realpathSync(row.path);
    } catch {
      this.markDisconnected(row);
      return { vault: this.getVault(id), indexed: 0, externalEdits: 0, missing: 0, skipped: 0, duplicates: 0 };
    }
    const layers = safeJson(row.layers, DEFAULT_LAYERS) as string[];
    const wasDisconnected = row.status === "disconnected";
    const known = new Map<string, Row>();
    for (const d of this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ?`).all(id) as Row[]) known.set(d.rel_path, d);
    const seen = new Set<string>();
    let indexed = 0;
    let externalEdits = 0;
    let skipped = 0;
    let total = 0;
    for (const layer of layers) {
      const layerDir = join(root, layer);
      if (!existsSync(layerDir)) {
        // Recreate only the empty layer folder when missing; do not touch files.
        try {
          mkdirSync(layerDir, { recursive: false });
        } catch {
          // ignore; parent exists
        }
        continue;
      }
      const layerStat = lstatSync(layerDir);
      if (layerStat.isSymbolicLink() || !layerStat.isDirectory()) {
        skipped++;
        this.journal(id, layer, "skipped_unsafe_layer", { reason: "Layer folder is a symlink or not a folder" }, "pending");
        continue;
      }
      const stack = [layerDir];
      while (stack.length) {
        const cur = stack.pop()!;
        let entries;
        try {
          entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          skipped++;
          continue;
        }
        for (const e of entries) {
          if (e.name.startsWith(".")) continue; // skip hidden management folders such as .conflicts and .archive
          const full = join(cur, e.name);
          let st;
          try {
            st = lstatSync(full);
          } catch {
            skipped++;
            continue;
          }
          if (st.isSymbolicLink()) {
            skipped++;
            continue;
          }
          if (st.isDirectory()) {
            if (!isInside(root, full)) {
              skipped++;
              continue;
            }
            stack.push(full);
            continue;
          }
          if (!st.isFile() || !/\.md$/i.test(e.name)) continue;
          if (total >= MAX_DOCS || st.size > MAX_FILE_BYTES) {
            skipped++;
            continue;
          }
          const fullReal = realpathSync(full);
          if (!isInside(root, fullReal)) {
            skipped++;
            continue;
          }
          const rel = relative(root, fullReal).split(sep).join("/");
          if (!layers.includes(rel.split("/")[0])) {
            skipped++;
            continue;
          }
          let content: string;
          try {
            content = readFileSync(fullReal, "utf8");
          } catch {
            skipped++;
            continue;
          }
          total++;
          seen.add(rel);
          const hash = sha256(Buffer.from(content, "utf8"));
          const prev = known.get(rel);
          if (!prev) {
            this.indexDoc(row, rel, layer, content, hash, st.mtimeMs, st.size, "external", "Indexed existing note");
            indexed++;
          } else if (prev.content_hash !== hash) {
            this.indexDoc(row, rel, layer, content, hash, st.mtimeMs, st.size, "external", "External edit detected");
            externalEdits++;
          } else if (prev.missing) {
            this.db.prepare(`UPDATE knowledge_docs SET missing = 0, mtime = ?, size = ?, indexed_at = ? WHERE id = ?`).run(st.mtimeMs, st.size, now, prev.id);
            this.journal(id, rel, "file_returned", { hash }, "done");
          } else if (prev.mtime !== st.mtimeMs || prev.size !== st.size) {
            this.db.prepare(`UPDATE knowledge_docs SET mtime = ?, size = ?, indexed_at = ? WHERE id = ?`).run(st.mtimeMs, st.size, now, prev.id);
          }
        }
      }
    }
    let missing = 0;
    for (const [rel, doc] of known) {
      if (!seen.has(rel) && !doc.missing) {
        this.db.prepare(`UPDATE knowledge_docs SET missing = 1, indexed_at = ? WHERE id = ?`).run(now, doc.id);
        this.journal(id, rel, "file_missing_external", { note: "The file is missing on disk. It was not deleted from the index." }, "pending");
        missing++;
      }
    }
    if (wasDisconnected) this.journal(id, "", "vault_reconnected", { path: row.path }, "done");
    const dupGroups = this.findDuplicateGroups(id);
    this.db
      .prepare(`UPDATE knowledge_vaults SET status = 'active', last_error = '', last_sync_at = ?, updated_at = ? WHERE id = ?`)
      .run(now, now, id);
    this.audit("knowledge.synced", `Knowledge vault “${row.name}” synced.`, { vaultId: id, indexed, externalEdits, missing, skipped });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "synced", vaultId: id });
    return { vault: this.getVault(id), indexed, externalEdits, missing, skipped, duplicates: dupGroups.length };
  }

  // ── Reads and search ──────────────────────────────────────────
  listDocs(vaultId: string, opts: { q?: string; includeMissing?: boolean } = {}): KnowledgeDocView[] {
    const vault = this.raw(vaultId);
    let rows = this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ? ORDER BY rel_path ASC`).all(vaultId) as Row[];
    if (!opts.includeMissing) rows = rows.filter((r) => !r.missing);
    if (opts.q) {
      const q = opts.q.toLowerCase();
      rows = rows.filter((r) => `${r.rel_path} ${r.title} ${r.snippet}`.toLowerCase().includes(q));
    }
    return rows.map((r) => this.docView(r, vault));
  }

  search(vaultId: string, query: string, opts: { limit?: number } = {}): { hits: (KnowledgeDocView & { obsidianUri: string | null })[] } {
    const vault = this.raw(vaultId);
    const q = String(query ?? "").trim();
    if (!q) throw new AppError(400, "Enter a search query.");
    const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean).map((t) => t.replace(/["*^()]/g, "")).filter(Boolean).slice(0, 12);
    let ids: string[] = [];
    if (tokens.length) {
      try {
        const match = tokens.map((t) => `"${t}"*`).join(" AND ");
        const rows = this.db
          .prepare(`SELECT d.id FROM knowledge_docs_fts f JOIN knowledge_docs d ON d.id = f.doc_id WHERE knowledge_docs_fts MATCH ? AND f.vault_id = ? AND d.missing = 0 LIMIT ?`)
          .all(match, vaultId, limit) as { id: string }[];
        ids = rows.map((r) => r.id);
      } catch {
        ids = [];
      }
    }
    if (!ids.length) {
      const like = `%${q.replace(/[%_]/g, "")}%`;
      const rows = this.db
        .prepare(`SELECT id FROM knowledge_docs WHERE vault_id = ? AND missing = 0 AND (LOWER(title) LIKE LOWER(?) OR LOWER(rel_path) LIKE LOWER(?) OR LOWER(content) LIKE LOWER(?)) LIMIT ?`)
        .all(vaultId, like, like, like, limit) as { id: string }[];
      ids = rows.map((r) => r.id);
    }
    const docs = ids
      .map((id) => this.db.prepare(`SELECT * FROM knowledge_docs WHERE id = ?`).get(id) as Row | undefined)
      .filter(Boolean) as Row[];
    return { hits: docs.map((d) => this.docView(d, vault)) };
  }

  getDoc(vaultId: string, relPath: string): { doc: KnowledgeDocView; content: string; history: Row[] } {
    const vault = this.raw(vaultId);
    const rel = normalizeRel(relPath);
    const row = this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).get(vaultId, rel) as Row | undefined;
    if (!row) throw new AppError(404, "Note is not indexed in this vault. Run Sync first.");
    const history = (this.db.prepare(`SELECT id, content_hash, actor, reason, created_at FROM knowledge_doc_versions WHERE vault_id = ? AND rel_path = ? ORDER BY created_at DESC LIMIT 50`).all(vaultId, rel) as Row[]).map((h) => ({
      id: h.id,
      contentHash: h.content_hash,
      actor: h.actor,
      reason: h.reason,
      createdAt: h.created_at,
    }));
    return { doc: this.docView(row, vault), content: row.content, history };
  }

  history(vaultId: string, relPath: string): Row[] {
    this.raw(vaultId);
    const rel = normalizeRel(relPath);
    return (this.db.prepare(`SELECT * FROM knowledge_doc_versions WHERE vault_id = ? AND rel_path = ? ORDER BY created_at DESC LIMIT 50`).all(vaultId, rel) as Row[]).map((v) => ({
      id: v.id,
      relPath: v.rel_path,
      contentHash: v.content_hash,
      content: v.content,
      actor: v.actor,
      reason: v.reason,
      createdAt: v.created_at,
    }));
  }

  // ── Safe writes ───────────────────────────────────────────────
  writeDoc(vaultId: string, relPath: string, contentInput: unknown, opts: { expectedHash?: string | null; actor?: string; reason?: string; force?: boolean } = {}): { doc: KnowledgeDocView; hash: string } {
    const vault = this.raw(vaultId);
    if (vault.status === "disconnected") {
      throw new AppError(409, "Vault folder is unavailable (missing, disconnected drive or renamed folder). Reconnect the folder, then run Sync before writing.");
    }
    if (typeof contentInput !== "string") throw new AppError(400, "Note content must be text.");
    if (Buffer.byteLength(contentInput, "utf8") > MAX_WRITE_BYTES) throw new AppError(400, "The note is too large. The limit is 1 MB.");
    const content = contentInput.replace(/\u0000/g, "");
    let resolvedPath: { full: string; rel: string; layer: string; root: string };
    try {
      resolvedPath = this.resolveNotePath(vault, relPath, { createParents: true });
    } catch (err) {
      if (err instanceof VaultPathError) throw new AppError(400, err.message);
      throw err;
    }
    const { full, rel, layer } = resolvedPath;
    const exists = existsSync(full);
    const actor = opts.actor ?? "owner";
    const expected = opts.expectedHash === undefined || opts.expectedHash === null ? undefined : String(opts.expectedHash);
    let diskContent: string | null = null;
    let diskHash: string | null = null;
    if (exists) {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) throw new AppError(400, "The target is not a normal note file.");
      diskContent = readFileSync(full, "utf8");
      diskHash = sha256(Buffer.from(diskContent, "utf8"));
    }
    let conflict: { expectedHash: string; actualHash: string } | null = null;
    if (exists) {
      if (expected === undefined) {
        if (!opts.force) throw new AppError(409, "This note already exists. Send its current content hash as expectedHash to update it safely, or use a new path.");
      } else if (expected === "") {
        throw new AppError(409, "This note already exists. Send its current content hash as expectedHash to update it safely.");
      } else if (expected !== diskHash) {
        conflict = { expectedHash: expected, actualHash: diskHash! };
      }
    } else if (expected !== undefined && expected !== "") {
      conflict = { expectedHash: expected, actualHash: "" };
    }
    if (conflict) {
      // Never overwrite silently: save the incoming text as a conflict copy and report the conflict.
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const conflictRel = `${layer}/.conflicts/${basename(rel, ".md")}-${stamp}.md`;
      const conflictDir = join(dirname(full), "..", ".conflicts");
      let conflictFull = full;
      try {
        const dir = resolve(dirname(full), "..", ".conflicts");
        if (!isInside(resolvedPath.root, dir)) throw new Error("escape");
        mkdirSync(dir, { recursive: true });
        conflictFull = join(dir, `${basename(rel, ".md")}-${stamp}.md`);
        writeFileSync(conflictFull, content, "utf8");
      } catch {
        conflictFull = join(dirname(full), `${basename(rel, ".md")}.conflict-${stamp}.md`);
        writeFileSync(conflictFull, content, "utf8");
      }
      void conflictRel;
      void conflictDir;
      const conflictId = randomUUID();
      const now = Date.now();
      this.db
        .prepare(`INSERT INTO knowledge_conflicts (id, vault_id, rel_path, expected_hash, actual_hash, conflict_path, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(conflictId, vaultId, rel, conflict.expectedHash, conflict.actualHash, relative(resolvedPath.root, conflictFull).split(sep).join("/"), "Content hash changed before write", now);
      this.journal(vaultId, rel, "conflict", { conflictId, expectedHash: conflict.expectedHash, actualHash: conflict.actualHash, savedCopy: relative(resolvedPath.root, conflictFull).split(sep).join("/") }, "pending");
      this.audit("knowledge.write_conflict", `Write conflict for note ${rel}; incoming text saved as a conflict copy.`, { vaultId, rel, conflictId });
      this.events.publish("knowledge.updated", { area: "obsidian", action: "conflict", vaultId, conflictId });
      throw new AppError(409, `The note changed on disk before this write. Nothing was overwritten. Your text was saved as ${relative(resolvedPath.root, conflictFull).split(sep).join("/")}. Sync and merge manually.`);
    }
    const nextHash = sha256(Buffer.from(content, "utf8"));
    // Snapshot the previous content before modifying the file.
    if (exists && diskContent !== null && diskHash) {
      const latest = this.db.prepare(`SELECT content_hash FROM knowledge_doc_versions WHERE vault_id = ? AND rel_path = ? ORDER BY created_at DESC LIMIT 1`).get(vaultId, rel) as { content_hash: string } | undefined;
      if (!latest || latest.content_hash !== diskHash) this.addVersion(vaultId, rel, diskContent, diskHash, actor, "Before change snapshot");
    }
    // Atomic write: temp file in the same folder then rename.
    const tmp = `${full}.tmp-${randomUUID().slice(0, 8)}`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, full);
    const st = statSync(full);
    const now = Date.now();
    const title = titleOf(content, rel);
    const snippet = snippetOf(content);
    const existingRow = this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).get(vaultId, rel) as Row | undefined;
    if (existingRow) {
      this.db
        .prepare(`UPDATE knowledge_docs SET layer = ?, title = ?, content_hash = ?, mtime = ?, size = ?, snippet = ?, content = ?, missing = 0, indexed_at = ? WHERE id = ?`)
        .run(layer, title, nextHash, st.mtimeMs, st.size, snippet, content, now, existingRow.id);
      this.db.prepare(`DELETE FROM knowledge_docs_fts WHERE doc_id = ?`).run(existingRow.id);
      this.db.prepare(`INSERT INTO knowledge_docs_fts (content, doc_id, vault_id) VALUES (?, ?, ?)`).run(`${title}\n${snippet}\n${content.slice(0, 100_000)}`, existingRow.id, vaultId);
    } else {
      const id = randomUUID();
      this.db
        .prepare(`INSERT INTO knowledge_docs (id, vault_id, rel_path, layer, title, content_hash, mtime, size, snippet, content, frontmatter, missing, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?)`)
        .run(id, vaultId, rel, layer, title, nextHash, st.mtimeMs, st.size, snippet, content, now);
      this.db.prepare(`INSERT INTO knowledge_docs_fts (content, doc_id, vault_id) VALUES (?, ?, ?)`).run(`${title}\n${snippet}\n${content.slice(0, 100_000)}`, id, vaultId);
    }
    this.addVersion(vaultId, rel, content, nextHash, actor, opts.reason ?? (exists ? "Note updated" : "Note created"));
    this.journal(vaultId, rel, exists ? "write" : "create", { hash: nextHash, actor }, "done");
    this.audit("knowledge.note_written", `Note ${rel} saved in vault.`, { vaultId, rel, actor, bytes: st.size });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "written", vaultId, relPath: rel });
    const row = this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).get(vaultId, rel) as Row;
    return { doc: this.docView(row, vault), hash: nextHash };
  }

  // ── ACL for bots ──────────────────────────────────────────────
  private botGrants(vault: Row, botId: string): { access: "read" | "write" | null; projectIds: Set<string> } {
    const acl = safeJson(vault.acl, []) as AclEntry[];
    let access: "read" | "write" | null = null;
    for (const g of acl) {
      if (g.subjectType === "owner") {
        if (access !== "write") access = "write";
        continue;
      }
      let match = false;
      if (g.subjectType === "bot") match = g.subjectId === botId;
      else if (g.subjectType === "department") {
        match = Boolean(this.db.prepare(`SELECT 1 AS x FROM department_members WHERE department_id = ? AND bot_id = ?`).get(g.subjectId, botId) || this.db.prepare(`SELECT 1 AS x FROM departments WHERE id = ? AND lead_bot_id = ?`).get(g.subjectId, botId));
      }
      if (match) {
        if (g.access === "write") access = "write";
        else if (access !== "write") access = "read";
      }
    }
    const projectIds = new Set<string>();
    for (const g of acl) {
      if (g.subjectType === "project") {
        const member = this.db.prepare(`SELECT 1 AS x FROM project_members WHERE project_id = ? AND subject_type = 'bot' AND subject_id = ?`).get(g.subjectId, botId);
        const owner = this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ? AND owner_bot_id = ?`).get(g.subjectId, botId);
        if (member || owner) projectIds.add(g.subjectId);
      }
    }
    return { access, projectIds };
  }

  private assertBotAccess(vault: Row, botId: string, need: "read" | "write", rel?: string): void {
    const { access, projectIds } = this.botGrants(vault, botId);
    if (access === "write") return;
    if (need === "read" && access === "read") return;
    if (rel) {
      const m = /^projects\/([^/]+)\//.exec(rel);
      if (m && projectIds.has(m[1]) && need === "read") return;
    }
    throw new AppError(403, need === "write" ? "This bot has no write access to that knowledge vault. Ask the owner to add an ACL grant." : "This bot has no read access to that knowledge vault. Ask the owner to add an ACL grant.");
  }

  private findVault(idOrName: string): Row {
    const key = String(idOrName ?? "").trim();
    let row = this.db.prepare(`SELECT * FROM knowledge_vaults WHERE id = ?`).get(key) as Row | undefined;
    if (!row) row = this.db.prepare(`SELECT * FROM knowledge_vaults WHERE LOWER(name) = LOWER(?) ORDER BY created_at ASC LIMIT 1`).get(key) as Row | undefined;
    if (!row) throw new AppError(404, "Knowledge vault not found.");
    return row;
  }

  botSearch(botId: string, vaultIdOrName: string, query: string, limit = 5): { vault: string; hits: Record<string, unknown>[] } {
    const vault = this.findVault(vaultIdOrName);
    this.assertBotAccess(vault, botId, "read");
    const { access, projectIds } = this.botGrants(vault, botId);
    const results = this.search(vault.id, query, { limit: 20 }).hits.filter((h) => {
      if (access) return true;
      const m = /^projects\/([^/]+)\//.exec(h.relPath);
      return Boolean(m && projectIds.has(m[1]));
    }).slice(0, limit);
    return { vault: vault.name, hits: results.map((h) => ({ relPath: h.relPath, title: h.title, snippet: h.snippet, hash: h.contentHash })) };
  }

  botRead(botId: string, vaultIdOrName: string, relPath: string): { vault: string; relPath: string; title: string; content: string; hash: string } {
    const vault = this.findVault(vaultIdOrName);
    const rel = normalizeRel(relPath);
    this.assertBotAccess(vault, botId, "read", rel);
    const out = this.getDoc(vault.id, rel);
    return { vault: vault.name, relPath: out.doc.relPath, title: out.doc.title, content: out.content, hash: out.doc.contentHash };
  }

  botWrite(botId: string, vaultIdOrName: string, relPath: string, content: string, expectedHash?: string | null): { vault: string; relPath: string; hash: string } {
    const vault = this.findVault(vaultIdOrName);
    const rel = normalizeRel(relPath);
    this.assertBotAccess(vault, botId, "write", rel);
    const out = this.writeDoc(vault.id, rel, content, { expectedHash, actor: `bot:${botId}`, reason: "Written by bot tool" });
    return { vault: vault.name, relPath: out.doc.relPath, hash: out.hash };
  }

  // ── Duplicate detection and Memory Manager proposals ──────────
  private findDuplicateGroups(vaultId: string): { kind: string; key: string; paths: string[] }[] {
    const docs = this.db.prepare(`SELECT rel_path, title, content_hash, content FROM knowledge_docs WHERE vault_id = ? AND missing = 0 ORDER BY rel_path ASC`).all(vaultId) as Row[];
    const groups: { kind: string; key: string; paths: string[] }[] = [];
    const byHash = new Map<string, string[]>();
    const byTitle = new Map<string, string[]>();
    for (const d of docs) {
      const h = String(d.content_hash);
      byHash.set(h, [...(byHash.get(h) ?? []), d.rel_path]);
      const norm = String(d.title).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (norm.length >= 4) byTitle.set(norm, [...(byTitle.get(norm) ?? []), d.rel_path]);
    }
    const seenPairs = new Set<string>();
    for (const [h, paths] of byHash) {
      if (paths.length > 1) {
        groups.push({ kind: "content", key: h.slice(0, 12), paths });
        for (const p of paths) seenPairs.add(`t:${p}`);
      }
    }
    for (const [title, paths] of byTitle) {
      if (paths.length > 1 && !paths.every((p) => seenPairs.has(`t:${p}`))) {
        groups.push({ kind: "title", key: title, paths });
      }
    }
    return groups;
  }

  listProposals(vaultId: string, status?: string): Row[] {
    this.raw(vaultId);
    const rows = this.db.prepare(`SELECT * FROM knowledge_sync_journal WHERE vault_id = ? AND action IN ('proposal_move','proposal_dedupe') ORDER BY created_at DESC LIMIT 100`).all(vaultId) as Row[];
    return rows
      .filter((r) => !status || r.status === status)
      .map((r) => ({ id: r.id, relPath: r.rel_path, action: r.action, status: r.status, detail: safeJson(r.detail, {}), createdAt: r.created_at }));
  }

  listJournal(vaultId: string, limit = 100): Row[] {
    this.raw(vaultId);
    return (this.db.prepare(`SELECT * FROM knowledge_sync_journal WHERE vault_id = ? ORDER BY created_at DESC LIMIT ?`).all(vaultId, Math.min(Math.max(limit, 1), 500)) as Row[]).map((r) => ({
      id: r.id,
      relPath: r.rel_path,
      action: r.action,
      status: r.status,
      detail: safeJson(r.detail, {}),
      createdAt: r.created_at,
    }));
  }

  listConflicts(vaultId: string): Row[] {
    this.raw(vaultId);
    return (this.db.prepare(`SELECT * FROM knowledge_conflicts WHERE vault_id = ? ORDER BY created_at DESC LIMIT 100`).all(vaultId) as Row[]).map((r) => ({
      id: r.id,
      relPath: r.rel_path,
      expectedHash: r.expected_hash,
      actualHash: r.actual_hash,
      conflictPath: r.conflict_path,
      reason: r.reason,
      resolvedAt: r.resolved_at ?? null,
      createdAt: r.created_at,
    }));
  }

  resolveConflict(vaultId: string, conflictId: string): { ok: true } {
    this.raw(vaultId);
    const row = this.db.prepare(`SELECT * FROM knowledge_conflicts WHERE id = ? AND vault_id = ?`).get(conflictId, vaultId) as Row | undefined;
    if (!row) throw new AppError(404, "Conflict not found.");
    this.db.prepare(`UPDATE knowledge_conflicts SET resolved_at = ? WHERE id = ?`).run(Date.now(), conflictId);
    this.journal(vaultId, row.rel_path, "conflict_resolved", { conflictId }, "done");
    return { ok: true };
  }

  /** Memory Manager scan: proposes duplicate cleanup; never moves or deletes notes without approval. */
  organize(vaultId: string): { proposals: Row[]; groups: { kind: string; key: string; paths: string[] }[] } {
    const vault = this.raw(vaultId);
    const groups = this.findDuplicateGroups(vaultId);
    const existing = new Set(
      this.listProposals(vaultId, "pending").map((p) => JSON.stringify((p.detail as any)?.paths ?? [])),
    );
    const created: Row[] = [];
    for (const g of groups) {
      const key = JSON.stringify(g.paths);
      if (existing.has(key)) continue;
      const keep = g.paths[0];
      const detail = {
        type: "dedupe",
        kind: g.kind,
        key: g.key,
        paths: g.paths,
        keep,
        move: g.paths.slice(1),
        reason: g.kind === "content" ? "These notes have the same content." : "These notes have the same or very similar title.",
        expectedHashes: Object.fromEntries(
          (this.db.prepare(`SELECT rel_path, content_hash FROM knowledge_docs WHERE vault_id = ? AND rel_path IN (${g.paths.map(() => "?").join(",")})`).all(vaultId, ...g.paths) as Row[]).map((d) => [d.rel_path, d.content_hash]),
        ),
      };
      const id = this.journal(vaultId, keep, "proposal_dedupe", detail, "pending");
      created.push({ id, relPath: keep, action: "proposal_dedupe", status: "pending", detail, createdAt: Date.now() });
    }
    this.audit("knowledge.organized", `Memory Manager proposed ${created.length} cleanup action${created.length === 1 ? "" : "s"}.`, { vaultId, proposals: created.length });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "proposals", vaultId });
    return { proposals: created, groups };
  }

  proposeMove(vaultId: string, from: string, to: string, reason = "Memory Manager move"): Row {
    const vault = this.raw(vaultId);
    const fromRel = normalizeRel(from);
    const toRel = normalizeRel(to);
    this.layerFor(vault, fromRel);
    this.layerFor(vault, toRel);
    if (fromRel === toRel) throw new AppError(400, "Source and target paths are the same.");
    const doc = this.db.prepare(`SELECT * FROM knowledge_docs WHERE vault_id = ? AND rel_path = ? AND missing = 0`).get(vaultId, fromRel) as Row | undefined;
    if (!doc) throw new AppError(404, "Source note is not indexed. Run Sync first.");
    const targetDoc = this.db.prepare(`SELECT 1 AS x FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).get(vaultId, toRel);
    if (targetDoc) throw new AppError(409, "A note already exists at the target path.");
    const detail = { type: "move", from: fromRel, to: toRel, expectedFromHash: doc.content_hash, reason };
    const id = this.journal(vaultId, fromRel, "proposal_move", detail, "pending");
    return { id, relPath: fromRel, action: "proposal_move", status: "pending", detail, createdAt: Date.now() };
  }

  approveProposal(vaultId: string, proposalId: string, opts: { approve?: boolean } = {}): Record<string, unknown> {
    const vault = this.raw(vaultId);
    const row = this.db.prepare(`SELECT * FROM knowledge_sync_journal WHERE id = ? AND vault_id = ?`).get(proposalId, vaultId) as Row | undefined;
    if (!row || !["proposal_move", "proposal_dedupe"].includes(row.action)) throw new AppError(404, "Proposal not found.");
    if (row.status !== "pending") throw new AppError(409, "This proposal is no longer pending.");
    const detail = safeJson(row.detail, {}) as Record<string, any>;
    if (opts.approve === false) {
      this.db.prepare(`UPDATE knowledge_sync_journal SET status = 'rejected' WHERE id = ?`).run(proposalId);
      this.journal(vaultId, row.rel_path, "proposal_rejected", { proposalId, type: detail.type }, "done");
      return { ok: true, status: "rejected" };
    }
    if (vault.status === "disconnected") throw new AppError(409, "Vault folder is unavailable. Reconnect it before approving moves.");
    const moves: { from: string; to: string }[] = [];
    if (detail.type === "move") moves.push({ from: String(detail.from), to: String(detail.to) });
    else if (detail.type === "dedupe") {
      const keep = String(detail.keep);
      const baseDir = keep.split("/").slice(0, -1).join("/");
      for (const p of Array.isArray(detail.move) ? detail.move : []) {
        const target = `${baseDir}/.archive/${String(p).split("/").slice(1).join("/")}`;
        moves.push({ from: String(p), to: target });
      }
    }
    if (!moves.length) throw new AppError(400, "This proposal has no moves to apply.");
    const applied: { from: string; to: string }[] = [];
    for (const mv of moves) {
      const expected = detail.type === "move" ? detail.expectedFromHash : detail.expectedHashes?.[mv.from];
      const srcResolved = this.resolveNotePathAllowArchive(vault, mv.from);
      const dstResolved = this.resolveNotePathAllowArchive(vault, mv.to);
      if (!existsSync(srcResolved.full)) throw new AppError(409, `Source note is missing on disk: ${mv.from}. Sync before you apply this proposal.`);
      const stat = lstatSync(srcResolved.full);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new AppError(409, "Source is not a normal file.");
      const currentHash = sha256(readFileSync(srcResolved.full));
      if (expected && currentHash !== expected) {
        throw new AppError(409, `The note changed on disk: ${mv.from}. Sync and review again before moving it.`);
      }
      if (existsSync(dstResolved.full)) throw new AppError(409, `Target already exists: ${mv.to}. Nothing was overwritten.`);
      mkdirSync(dirname(dstResolved.full), { recursive: true });
      renameSync(srcResolved.full, dstResolved.full);
      const content = readFileSync(dstResolved.full, "utf8");
      const newHash = sha256(Buffer.from(content, "utf8"));
      const st = statSync(dstResolved.full);
      const oldRow = this.db.prepare(`SELECT id FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).get(vaultId, mv.from) as Row | undefined;
      if (oldRow) this.db.prepare(`DELETE FROM knowledge_docs_fts WHERE doc_id = ?`).run(oldRow.id);
      this.db.prepare(`DELETE FROM knowledge_docs WHERE vault_id = ? AND rel_path = ?`).run(vaultId, mv.from);
      this.indexDoc(vault, dstResolved.rel, dstResolved.layer, content, newHash, st.mtimeMs, st.size, "memory_manager", `Moved from ${mv.from}`);
      this.journal(vaultId, dstResolved.rel, "move_applied", { proposalId, from: mv.from, to: mv.to, hash: newHash }, "done");
      applied.push(mv);
    }
    this.db.prepare(`UPDATE knowledge_sync_journal SET status = 'approved' WHERE id = ?`).run(proposalId);
    this.audit("knowledge.proposal_approved", `Memory Manager proposal approved (${moves.length} move${moves.length === 1 ? "" : "s"}).`, { vaultId, proposalId, moves: applied.map((m) => ({ from: m.from, to: m.to })) });
    this.events.publish("knowledge.updated", { area: "obsidian", action: "proposal_applied", vaultId });
    return { ok: true, status: "approved", applied };
  }

  /** Internal path resolver for approved moves inside a layer, including hidden management folders (.archive/.conflicts). */
  private resolveNotePathAllowArchive(vault: Row, relPath: string): { full: string; rel: string; layer: string; root: string } {
    const rel = normalizeRel(relPath);
    const layer = rel.split("/")[0];
    const layers = safeJson(vault.layers, DEFAULT_LAYERS) as string[];
    if (!layers.includes(layer)) throw new AppError(400, `Path is outside the vault layer folders: ${rel}`);
    if (!/\.md$/i.test(rel)) throw new AppError(400, "Only Markdown notes are managed.");
    const root = this.rootReal(vault);
    const full = join(root, ...rel.split("/"));
    const parent = dirname(full);
    if (existsSync(parent)) {
      const parentReal = realpathSync(parent);
      if (!isInside(root, parentReal)) throw new AppError(400, "Path escapes the vault folder.");
      const finalFull = join(parentReal, basename(full));
      if (!isInside(root, finalFull)) throw new AppError(400, "Path escapes the vault folder.");
      // Check each existing ancestor is not a symlink.
      let cur = root;
      for (const part of rel.split("/").slice(0, -1)) {
        cur = join(cur, part);
        if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) throw new AppError(400, "Symbolic links are not allowed in the vault path.");
      }
      return { full: finalFull, rel, layer, root };
    }
    let cur = root;
    for (const part of rel.split("/").slice(0, -1)) {
      cur = join(cur, part);
      if (existsSync(cur)) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) throw new AppError(400, "Symbolic links are not allowed in the vault path.");
        if (!st.isDirectory()) throw new AppError(400, "A parent of this path is not a folder.");
      }
    }
    if (!isInside(root, full)) throw new AppError(400, "Path escapes the vault folder.");
    return { full, rel, layer, root };
  }

  /** Explicit promote flow: copy one memory file into a vault note. Bot memory stays where it is. */
  promoteMemory(vaultId: string, input: { botId?: string; memoryPath?: string; targetPath?: string; expectedHash?: string | null }): { doc: KnowledgeDocView; hash: string; source: string } {
    if (!this.memory) throw new AppError(500, "Memory service is not available.");
    const botId = String(input.botId ?? "").trim();
    if (!botId) throw new AppError(400, "botId is required.");
    const bot = this.store.getBot(botId);
    const memoryPath = String(input.memoryPath ?? "MEMORY.md").trim() || "MEMORY.md";
    const mem = this.memory.readFile(botId, memoryPath);
    const safeBot = bot.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || botId.slice(0, 8);
    const targetPath = String(input.targetPath ?? `agents/${safeBot}/${memoryPath.replace(/^memory\//, "")}`).trim();
    if (!/^[a-zA-Z0-9_-]+\/.*\.md$/i.test(targetPath)) throw new AppError(400, "Target path must be inside a layer folder and end with .md.");
    const out = this.writeDoc(vaultId, targetPath, mem.content, {
      expectedHash: input.expectedHash ?? undefined,
      actor: "owner",
      reason: `Promoted from bot ${bot.name} memory (${memoryPath})`,
    });
    this.audit("knowledge.memory_promoted", `Memory file promoted into vault note ${out.doc.relPath}.`, { vaultId, botId, memoryPath, targetPath });
    return { ...out, source: mem.path };
  }
}
