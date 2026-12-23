import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Project, ProjectSummary } from "../shared/types.ts";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";

type Row = Record<string, any>;

function projectStatus(input: unknown, fallback: Project["status"] = "active"): Project["status"] {
  const s = String(input ?? "");
  return ["active", "paused", "completed", "archived"].includes(s) ? (s as Project["status"]) : fallback;
}

export interface ProjectContextSource {
  projectForThread(threadId: string): string | null;
  instructionsForThread(threadId: string, botId: string): string;
  isMember(projectId: string, botId: string): boolean;
}

export class ProjectService implements ProjectContextSource {
  db: DatabaseSync;
  store: Store;
  dataDir: string;
  events: EventHub;

  constructor(opts: { db: DatabaseSync; store: Store; dataDir: string; events: EventHub }) {
    this.db = opts.db;
    this.store = opts.store;
    this.dataDir = opts.dataDir;
    this.events = opts.events;
    mkdirSync(join(this.dataDir, "workspaces", "projects"), { recursive: true });
  }

  projectFolder(projectId: string): string {
    const dir = join(this.dataDir, "workspaces", "projects", projectId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  projectForThread(threadId: string): string | null {
    const t = this.db.prepare(`SELECT project_id FROM threads WHERE id = ?`).get(threadId) as { project_id: string | null } | undefined;
    if (t?.project_id) return t.project_id;
    const row = this.db.prepare(`SELECT project_id FROM project_threads WHERE thread_id = ? LIMIT 1`).get(threadId) as { project_id: string } | undefined;
    return row?.project_id ?? null;
  }

  isMember(projectId: string, botId: string): boolean {
    const p = this.db.prepare(`SELECT owner_bot_id FROM projects WHERE id = ?`).get(projectId) as { owner_bot_id: string | null } | undefined;
    if (!p) return false;
    if (p.owner_bot_id === botId) return true;
    const direct = this.db
      .prepare(`SELECT 1 AS x FROM project_members WHERE project_id = ? AND subject_type = 'bot' AND subject_id = ?`)
      .get(projectId, botId);
    if (direct) return true;
    const dept = this.db
      .prepare(
        `SELECT 1 AS x FROM project_members m JOIN department_members d ON d.department_id = m.subject_id
         WHERE m.project_id = ? AND m.subject_type = 'department' AND d.bot_id = ?`,
      )
      .get(projectId, botId);
    return Boolean(dept);
  }

  instructionsForThread(threadId: string, botId: string): string {
    const projectId = this.projectForThread(threadId);
    if (!projectId) return "";
    return this.instructionsForBot(projectId, botId);
  }

  instructionsForBot(projectId: string, botId: string): string {
    if (!this.isMember(projectId, botId)) return "";
    const row = this.db.prepare(`SELECT name, instructions, description FROM projects WHERE id = ? AND status != 'archived'`).get(projectId) as
      | { name: string; instructions: string; description: string }
      | undefined;
    if (!row || !String(row.instructions ?? "").trim()) return "";
    return `Project “${row.name}” instructions (follow them for work in this project):\n${String(row.instructions).trim().slice(0, 6000)}`;
  }

  private memberBotIds(projectId: string): string[] {
    const rows = this.db
      .prepare(`SELECT subject_id FROM project_members WHERE project_id = ? AND subject_type = 'bot' ORDER BY added_at ASC`)
      .all(projectId) as { subject_id: string }[];
    return rows.map((r) => r.subject_id);
  }

  private memberDepartmentIds(projectId: string): string[] {
    const rows = this.db
      .prepare(`SELECT subject_id FROM project_members WHERE project_id = ? AND subject_type = 'department' ORDER BY added_at ASC`)
      .all(projectId) as { subject_id: string }[];
    return rows.map((r) => r.subject_id);
  }

  private hydrate(row: Row): Project {
    const knowledge = (
      this.db.prepare(`SELECT * FROM project_knowledge WHERE project_id = ? ORDER BY created_at DESC`).all(row.id) as Row[]
    ).map((k) => ({ id: k.id, refType: k.ref_type, refId: k.ref_id ?? null, title: k.title, content: k.content, createdAt: k.created_at }));
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      instructions: row.instructions,
      status: row.status,
      ownerBotId: row.owner_bot_id ?? null,
      folderPath: row.folder_path,
      knowledgeScope: row.knowledge_scope === "bot" ? "bot" : "project",
      deadlineAt: row.deadline_at ?? null,
      memberBotIds: this.memberBotIds(row.id),
      memberDepartmentIds: this.memberDepartmentIds(row.id),
      threadIds: (this.db.prepare(`SELECT thread_id FROM project_threads WHERE project_id = ? ORDER BY added_at ASC`).all(row.id) as { thread_id: string }[]).map((r) => r.thread_id),
      taskIds: (this.db.prepare(`SELECT task_id FROM project_tasks WHERE project_id = ? ORDER BY added_at ASC`).all(row.id) as { task_id: string }[]).map((r) => r.task_id),
      artifactIds: (this.db.prepare(`SELECT artifact_id FROM project_artifacts WHERE project_id = ? ORDER BY added_at ASC`).all(row.id) as { artifact_id: string }[]).map((r) => r.artifact_id),
      knowledge,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  summary(row: Row): ProjectSummary {
    const tasks = this.db.prepare(`SELECT status FROM tasks WHERE project_id = ?`).all(row.id) as { status: string }[];
    const open = tasks.filter((t) => !["done", "failed", "cancelled"].includes(t.status)).length;
    const threadCount = (this.db.prepare(`SELECT COUNT(*) AS c FROM project_threads WHERE project_id = ?`).get(row.id) as { c: number }).c;
    const artifactCount = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE project_id = ? AND lifecycle != 'deleted'`).get(row.id) as { c: number }
    ).c;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      deadlineAt: row.deadline_at ?? null,
      ownerBotId: row.owner_bot_id ?? null,
      memberBotIds: this.memberBotIds(row.id),
      openTasks: open,
      totalTasks: tasks.length,
      threadCount,
      artifactCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  list(): ProjectSummary[] {
    const rows = this.db.prepare(`SELECT * FROM projects ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END, updated_at DESC`).all() as Row[];
    return rows.map((r) => this.summary(r));
  }

  get(id: string): Project {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Project not found.");
    return this.hydrate(row);
  }

  private row(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Project not found.");
    return row;
  }

  create(input: {
    name?: string;
    description?: string;
    instructions?: string;
    status?: string;
    ownerBotId?: string | null;
    knowledgeScope?: string;
    deadlineAt?: number | null;
    memberBotIds?: string[];
    memberDepartmentIds?: string[];
  }): Project {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A project needs a name.");
    if (name.length > 120) throw new AppError(400, "Use a shorter project name (120 characters or less).");
    if (input.ownerBotId) this.store.getBot(input.ownerBotId);
    const id = randomUUID();
    const folderPath = `workspaces/projects/${id}`;
    mkdirSync(join(this.dataDir, "workspaces", "projects", id), { recursive: true });
    const now = Date.now();
    const deadline = input.deadlineAt === undefined || input.deadlineAt === null ? null : Number(input.deadlineAt);
    if (deadline !== null && !Number.isFinite(deadline)) throw new AppError(400, "The deadline must be a timestamp.");
    this.db
      .prepare(
        `INSERT INTO projects (id, name, description, instructions, status, owner_bot_id, folder_path, knowledge_scope, deadline_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        String(input.description ?? "").trim().slice(0, 4000),
        String(input.instructions ?? "").trim().slice(0, 8000),
        projectStatus(input.status),
        input.ownerBotId ?? null,
        folderPath,
        input.knowledgeScope === "bot" ? "bot" : "project",
        deadline,
        now,
        now,
      );
    for (const botId of input.memberBotIds ?? []) {
      if (botId) this.addMember(id, "bot", String(botId));
    }
    for (const deptId of input.memberDepartmentIds ?? []) {
      if (deptId) this.addMember(id, "department", String(deptId));
    }
    this.events.publish("projects.updated", { projectId: id, action: "created" });
    return this.get(id);
  }

  update(
    id: string,
    patch: {
      name?: string;
      description?: string;
      instructions?: string;
      status?: string;
      ownerBotId?: string | null;
      knowledgeScope?: string;
      deadlineAt?: number | null;
    },
  ): Project {
    const row = this.row(id);
    const name = patch.name !== undefined ? String(patch.name).trim() : row.name;
    if (!name) throw new AppError(400, "A project needs a name.");
    if (patch.ownerBotId) this.store.getBot(patch.ownerBotId);
    let deadline = row.deadline_at ?? null;
    if (patch.deadlineAt !== undefined) {
      if (patch.deadlineAt === null) deadline = null;
      else {
        const n = Number(patch.deadlineAt);
        if (!Number.isFinite(n)) throw new AppError(400, "The deadline must be a timestamp.");
        deadline = n;
      }
    }
    this.db
      .prepare(
        `UPDATE projects SET name = ?, description = ?, instructions = ?, status = ?, owner_bot_id = ?, knowledge_scope = ?, deadline_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        name,
        patch.description !== undefined ? String(patch.description).trim().slice(0, 4000) : row.description,
        patch.instructions !== undefined ? String(patch.instructions).trim().slice(0, 8000) : row.instructions,
        patch.status !== undefined ? projectStatus(patch.status, row.status) : row.status,
        patch.ownerBotId !== undefined ? (patch.ownerBotId ?? null) : row.owner_bot_id,
        patch.knowledgeScope !== undefined ? (patch.knowledgeScope === "bot" ? "bot" : "project") : row.knowledge_scope,
        deadline,
        Date.now(),
        id,
      );
    this.events.publish("projects.updated", { projectId: id, action: "updated" });
    return this.get(id);
  }

  /** Projects keep their folder on disk; only the record and links are removed. */
  delete(id: string, confirm: boolean): { ok: true } {
    this.row(id);
    if (!confirm) throw new AppError(400, "Set confirm to true to delete this project record. Files stay on disk.");
    this.db.prepare(`DELETE FROM project_members WHERE project_id = ?`).run(id);
    this.db.prepare(`DELETE FROM project_threads WHERE project_id = ?`).run(id);
    this.db.prepare(`DELETE FROM project_tasks WHERE project_id = ?`).run(id);
    this.db.prepare(`DELETE FROM project_artifacts WHERE project_id = ?`).run(id);
    this.db.prepare(`DELETE FROM project_knowledge WHERE project_id = ?`).run(id);
    this.db.prepare(`UPDATE threads SET project_id = NULL WHERE project_id = ?`).run(id);
    this.db.prepare(`UPDATE tasks SET project_id = NULL WHERE project_id = ?`).run(id);
    this.db.prepare(`UPDATE artifacts SET project_id = NULL WHERE project_id = ?`).run(id);
    this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
    this.events.publish("projects.updated", { projectId: id, action: "deleted" });
    return { ok: true };
  }

  addMember(projectId: string, subjectType: string, subjectId: string): Project {
    this.row(projectId);
    if (!["bot", "department"].includes(subjectType)) throw new AppError(400, "Project members must be bots or departments.");
    const id = String(subjectId ?? "").trim();
    if (!id) throw new AppError(400, "A member id is required.");
    if (subjectType === "bot") this.store.getBot(id);
    if (subjectType === "department") {
      const d = this.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(id);
      if (!d) throw new AppError(404, "Department not found.");
    }
    this.db
      .prepare(`INSERT OR IGNORE INTO project_members (project_id, subject_type, subject_id, added_at) VALUES (?, ?, ?, ?)`)
      .run(projectId, subjectType, id, Date.now());
    this.events.publish("projects.updated", { projectId, action: "members" });
    return this.get(projectId);
  }

  removeMember(projectId: string, subjectType: string, subjectId: string): Project {
    this.row(projectId);
    this.db.prepare(`DELETE FROM project_members WHERE project_id = ? AND subject_type = ? AND subject_id = ?`).run(projectId, subjectType, subjectId);
    this.events.publish("projects.updated", { projectId, action: "members" });
    return this.get(projectId);
  }

  addThread(projectId: string, threadId: string): Project {
    this.row(projectId);
    const thread = this.store.getThread(threadId);
    const other = this.projectForThread(threadId);
    if (other && other !== projectId) throw new AppError(409, "That thread already belongs to another project.");
    const now = Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO project_threads (project_id, thread_id, added_at) VALUES (?, ?, ?)`).run(projectId, threadId, now);
    this.db.prepare(`UPDATE threads SET project_id = ?, updated_at = ? WHERE id = ?`).run(projectId, now, thread.id);
    // The bot that works in a project thread becomes a project member so instructions apply.
    this.db
      .prepare(`INSERT OR IGNORE INTO project_members (project_id, subject_type, subject_id, added_at) VALUES (?, 'bot', ?, ?)`)
      .run(projectId, thread.botId, now);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "threads" });
    return this.get(projectId);
  }

  removeThread(projectId: string, threadId: string): Project {
    this.row(projectId);
    this.db.prepare(`DELETE FROM project_threads WHERE project_id = ? AND thread_id = ?`).run(projectId, threadId);
    this.db.prepare(`UPDATE threads SET project_id = NULL WHERE id = ? AND project_id = ?`).run(threadId, projectId);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "threads" });
    return this.get(projectId);
  }

  addTask(projectId: string, taskId: string): Project {
    this.row(projectId);
    const task = this.db.prepare(`SELECT id, project_id FROM tasks WHERE id = ?`).get(taskId) as { id: string; project_id: string | null } | undefined;
    if (!task) throw new AppError(404, "Task not found.");
    if (task.project_id && task.project_id !== projectId) throw new AppError(409, "That task already belongs to another project.");
    const now = Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO project_tasks (project_id, task_id, added_at) VALUES (?, ?, ?)`).run(projectId, taskId, now);
    this.db.prepare(`UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?`).run(projectId, now, taskId);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "tasks" });
    return this.get(projectId);
  }

  removeTask(projectId: string, taskId: string): Project {
    this.row(projectId);
    this.db.prepare(`DELETE FROM project_tasks WHERE project_id = ? AND task_id = ?`).run(projectId, taskId);
    this.db.prepare(`UPDATE tasks SET project_id = NULL WHERE id = ? AND project_id = ?`).run(taskId, projectId);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "tasks" });
    return this.get(projectId);
  }

  addArtifact(projectId: string, artifactId: string): Project {
    this.row(projectId);
    const art = this.db.prepare(`SELECT id FROM artifacts WHERE id = ? AND lifecycle != 'deleted'`).get(artifactId);
    if (!art) throw new AppError(404, "Artifact not found.");
    this.db.prepare(`INSERT OR IGNORE INTO project_artifacts (project_id, artifact_id, added_at) VALUES (?, ?, ?)`).run(projectId, artifactId, Date.now());
    this.db.prepare(`UPDATE artifacts SET project_id = ?, visibility = 'project', updated_at = ? WHERE id = ?`).run(projectId, Date.now(), artifactId);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "artifacts" });
    return this.get(projectId);
  }

  removeArtifact(projectId: string, artifactId: string): Project {
    this.row(projectId);
    this.db.prepare(`DELETE FROM project_artifacts WHERE project_id = ? AND artifact_id = ?`).run(projectId, artifactId);
    this.db.prepare(`UPDATE artifacts SET project_id = NULL WHERE id = ? AND project_id = ?`).run(artifactId, projectId);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "artifacts" });
    return this.get(projectId);
  }

  addKnowledge(projectId: string, input: { title?: string; content?: string; refType?: string; refId?: string | null }): Project {
    this.row(projectId);
    const title = String(input.title ?? "").trim().slice(0, 200);
    const content = String(input.content ?? "").trim().slice(0, 8000);
    const refType = ["note", "artifact", "memory", "url"].includes(String(input.refType)) ? String(input.refType) : "note";
    if (!title && !content) throw new AppError(400, "Add a title or note text.");
    this.db
      .prepare(`INSERT INTO project_knowledge (id, project_id, ref_type, ref_id, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), projectId, refType, input.refId ?? null, title || "Note", content, Date.now());
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "knowledge" });
    return this.get(projectId);
  }

  removeKnowledge(projectId: string, knowledgeId: string): Project {
    this.row(projectId);
    this.db.prepare(`DELETE FROM project_knowledge WHERE project_id = ? AND id = ?`).run(projectId, knowledgeId);
    this.touch(projectId);
    this.events.publish("projects.updated", { projectId, action: "knowledge" });
    return this.get(projectId);
  }

  private touch(projectId: string): void {
    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(Date.now(), projectId);
  }

  // ── Project files for tools ─────────────────────────────────

  /** Bot access to project files follows project membership. */
  listFilesForBot(botId: string, projectId?: string | null, subPath = ""): { output: string; summary: string } {
    let pid = projectId ? String(projectId) : null;
    if (!pid) {
      const row = this.db
        .prepare(
          `SELECT p.id FROM projects p JOIN project_members m ON m.project_id = p.id AND m.subject_type = 'bot' AND m.subject_id = ?
           WHERE p.status != 'archived' ORDER BY p.updated_at DESC LIMIT 1`,
        )
        .get(botId) as { id: string } | undefined;
      pid = row?.id ?? null;
    }
    if (!pid) throw new AppError(400, "This bot is not a member of any project.");
    if (!this.isMember(pid, botId)) throw new AppError(403, "This bot is not a member of that project.");
    const project = this.get(pid);
    const root = this.projectFolder(pid);
    const clean = String(subPath ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    if (clean.includes("..") || clean.includes("\0")) throw new AppError(400, "Invalid path.");
    const dir = clean ? join(root, clean) : root;
    if (!dir.startsWith(root)) throw new AppError(400, "That path is outside the project folder.");
    if (!existsSync(dir)) throw new AppError(404, "Folder not found.");
    if (!statSync(dir).isDirectory()) throw new AppError(400, "That path is not a folder.");
    const entries = readdirSync(dir, { withFileTypes: true })
      .slice(0, 300)
      .map((e) => {
        let size = 0;
        try {
          size = e.isDirectory() ? 0 : statSync(join(dir, e.name)).size;
        } catch {
          // ignore
        }
        return { name: e.name, path: clean ? `${clean}/${e.name}` : e.name, type: e.isDirectory() ? "dir" : "file", size };
      });
    return {
      output: JSON.stringify({ project: project.name, path: clean || ".", entries }),
      summary: `Listed ${entries.length} project file(s) in ${project.name}`,
    };
  }
}
