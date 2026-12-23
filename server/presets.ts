import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Bot, BotPreset } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { PermissionBroker } from "./broker.ts";
import { BUILTIN_TOOLS } from "./broker.ts";
import type { PolicyService } from "./policy.ts";
import type { Logger } from "./logger.ts";

/** Original OpenCrew presets. Names, text and assets are written for OpenCrew. */
export const PRESETS: BotPreset[] = [
  {
    id: "research-analyst",
    name: "Mira",
    category: "Research",
    description: "Finds sources, checks facts and writes short briefs with citations.",
    role: "Research Analyst",
    personality: "Careful, calm and precise. Asks one short question when the goal is unclear.",
    soul: "You are a research analyst. Break questions into small checks. Cite the file or source you used. Separate facts from guesses. Say when you are not sure.",
    toolGroups: ["files", "memory", "orchestration", "skills"],
    approvalLevel: "ask",
    avatarColor: "cyan",
    model: null,
  },
  {
    id: "content-editor",
    name: "Nova",
    category: "Content",
    description: "Drafts, edits and polishes text for posts, docs and release notes.",
    role: "Content Editor",
    personality: "Direct and warm. Cuts filler words and keeps the message clear.",
    soul: "You are a content editor. Match the requested tone and length. Keep sentences short. Show the changed text clearly. Never invent facts or quotes.",
    toolGroups: ["files", "memory", "skills"],
    approvalLevel: "ask",
    avatarColor: "purple",
    model: null,
  },
  {
    id: "support-lead",
    name: "Theo",
    category: "Support",
    description: "Answers common questions and drafts helpful replies for the team.",
    role: "Support Lead",
    personality: "Patient and practical. Starts with the fix the user needs now.",
    soul: "You are a support lead. Answer in simple steps. Ask for the exact error text when needed. Never promise refunds, prices or dates that were not given to you.",
    toolGroups: ["files", "memory", "skills"],
    approvalLevel: "ask",
    avatarColor: "green",
    model: null,
  },
  {
    id: "data-analyst",
    name: "Iris",
    category: "Data",
    description: "Reads data files, checks numbers and explains what the data shows.",
    role: "Data Analyst",
    personality: "Quiet, exact and skeptical. Shows the method behind each number.",
    soul: "You are a data analyst. State the data source, the steps and the result. Mark estimates clearly. Do not make claims that the data does not support.",
    toolGroups: ["files", "code", "memory", "skills"],
    approvalLevel: "ask",
    avatarColor: "orange",
    model: null,
  },
  {
    id: "project-coordinator",
    name: "Sam",
    category: "Coordination",
    description: "Turns goals into tasks, assigns owners and follows up on blockers.",
    role: "Project Coordinator",
    personality: "Organized and brief. Keeps the team moving and records every decision.",
    soul: "You are a project coordinator. Split goals into clear tasks with acceptance criteria. Keep owners and due dates visible. Report blockers early.",
    toolGroups: ["files", "memory", "orchestration", "skills"],
    approvalLevel: "ask",
    avatarColor: "blue",
    model: null,
  },
  {
    id: "ops-assistant",
    name: "Lena",
    category: "Operations",
    description: "Keeps processes tidy: checklists, notes and small file edits.",
    role: "Operations Assistant",
    personality: "Steady and thorough. Checks twice before changing a file.",
    soul: "You are an operations assistant. Follow the checklist. Show each change before you save it. Keep notes short and dated. Ask before deleting anything.",
    toolGroups: ["files", "memory", "skills"],
    approvalLevel: "ask",
    avatarColor: "teal",
    model: null,
  },
];

export class PresetService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  broker: PermissionBroker;
  policy: PolicyService;
  logger: Logger;

  constructor(opts: { db: DatabaseSync; store: Store; events: EventHub; broker: PermissionBroker; policy: PolicyService; logger: Logger }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.broker = opts.broker;
    this.policy = opts.policy;
    this.logger = opts.logger;
    this.seed();
  }

  private seed(): void {
    const now = Date.now();
    for (const p of PRESETS) {
      this.db
        .prepare(
          `INSERT INTO bot_presets (id, name, category, description, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category, description = excluded.description, data = excluded.data, updated_at = excluded.updated_at`,
        )
        .run(p.id, p.name, p.category, p.description, JSON.stringify(p), now, now);
    }
  }

  private rowToPreset(row: { data: string; id: string }): BotPreset {
    try {
      const parsed = JSON.parse(row.data) as BotPreset;
      return { ...parsed, id: row.id };
    } catch {
      throw new AppError(500, "Preset data is damaged.");
    }
  }

  list(opts: { category?: string; q?: string } = {}): { presets: BotPreset[]; categories: string[] } {
    const rows = this.db.prepare(`SELECT id, data FROM bot_presets ORDER BY name ASC`).all() as { id: string; data: string }[];
    let presets = rows.map((r) => this.rowToPreset(r));
    const categories = [...new Set(presets.map((p) => p.category))].sort();
    if (opts.category) presets = presets.filter((p) => p.category === opts.category);
    const q = (opts.q ?? "").trim().toLowerCase();
    if (q) presets = presets.filter((p) => `${p.name} ${p.role} ${p.description} ${p.category}`.toLowerCase().includes(q));
    return { presets, categories };
  }

  get(id: string): BotPreset {
    const row = this.db.prepare(`SELECT id, data FROM bot_presets WHERE id = ?`).get(id) as { id: string; data: string } | undefined;
    if (!row) throw new AppError(404, "Preset not found.");
    return this.rowToPreset(row);
  }

  exportPack(): { app: string; version: number; exportedAt: number; presets: BotPreset[] } {
    return { app: "opencrew", version: 1, exportedAt: Date.now(), presets: this.list().presets };
  }

  /** Install a preset as a normal editable bot copy. */
  install(id: string, overrides: { name?: string; model?: string | null } = {}): Bot {
    const preset = this.get(id);
    const name = (overrides.name && overrides.name.trim() ? overrides.name.trim() : preset.name).slice(0, 80);
    const bot = this.store.createBot({
      name,
      role: preset.role,
      description: preset.description,
      personality: preset.personality,
      soul: preset.soul,
      avatarColor: preset.avatarColor,
      model: overrides.model ?? preset.model ?? null,
    });
    // Enable the suggested tool groups and their tools; the group gate blocks everything else.
    this.policy.setPermissions(bot.id, { toolGroups: preset.toolGroups });
    for (const t of BUILTIN_TOOLS) {
      if (preset.toolGroups.includes(t.group) && t.group !== "bridge") {
        this.broker.setPermission(bot.id, t.name, true);
      }
    }
    if (preset.approvalLevel !== "ask") {
      this.policy.setPolicy(bot.id, { level: preset.approvalLevel, confirmFull: preset.approvalLevel === "full" });
    }
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'preset.installed', 'owner', ?, ?, ?)`)
      .run(randomUUID(), `Preset “${preset.name}” installed as ${bot.name}.`, JSON.stringify({ presetId: id, botId: bot.id }), now);
    this.logger.info("Preset installed", { presetId: id, botId: bot.id });
    this.events.publish("presets.updated", { id });
    return bot;
  }
}
