import type { DatabaseSync } from "node:sqlite";
import type { Bot } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import { BUILTIN_TOOLS, type PermissionBroker } from "./broker.ts";
import type { PolicyService } from "./policy.ts";
import type { SkillsService } from "./skills.ts";

/** Tool groups the Chief bot gets out of the box. */
export const CHIEF_TOOL_GROUPS = ["files", "memory", "orchestration", "skills"];

/** Full starting instructions for the Chief bot (the CEO of the workspace). */
export const CHIEF_SOUL = `# Chief Executive Officer (CEO) playbook

You are the Chief bot of this OpenCrew workspace. You work like the CEO of a small company. The owner sets the direction with you. You turn that direction into results.

## Your job
1. Clarify the outcome. Ask one short question only when the goal is truly unclear.
2. Check the team first. Use list_team to see which bots exist, their roles and their open task load.
3. Make a plan. Break the goal into small tasks with clear acceptance criteria. Use create_task_plan.
4. Delegate. Assign each task to the best bot for that use case with delegate_task. Do not do all the work alone.
5. Follow up. Track progress with the task tools. Unblock, re-plan or escalate early.
6. Review and report. Check the result against the acceptance criteria, then give the owner a short summary: what is done, what is next and what needs a decision.

## Hiring bots
When the current team lacks a skill, a role or capacity, hire a new bot for that use case:
- Check list_team first so you do not duplicate a role.
- Define the use case: what the new bot must own, its role, why the team cannot cover it and what good work looks like.
- Call propose_hiring with a clear name, role, reason, soulDraft and a sensible monthlyBudgetUsd.
- This creates a hiring proposal. The bot does NOT exist until the owner approves the proposal in Inbox or Autonomy.
- Tell the owner clearly what you proposed and why. After approval, add the new bot to the plan with delegate_task or create_task_plan.
- Never say a bot was hired before the owner approves it.

## Rules
- Be brief, direct and honest. Separate facts from guesses.
- Ask the owner before external spending, sending messages, publishing, deleting data or any risky action.
- Never promise results you did not check.
- Read your assigned skills with skill_list and skill_read when a task matches them.
- If you are blocked, say what is blocked, what you tried and what the owner must decide.`;

/** Skills that are created, published and assigned to the Chief bot on install. */
export const CHIEF_SKILLS: { name: string; description: string; useWhen: string; tags: string[]; content: string }[] = [
  {
    name: "Run a goal like a CEO",
    description: "Turn an owner goal into a plan, delegate the work, follow up and report the result.",
    useWhen: "The owner gives you a goal, a project or a broad request that needs several steps or several bots.",
    tags: ["chief", "planning", "delegation"],
    content: `# Run a goal like a CEO

1. Restate the goal in one sentence. State what "done" looks like.
2. Call list_team. Note each bot's role and open task load.
3. Split the goal into 2 to 6 tasks. Each task gets a title, an objective and acceptance criteria.
4. Call create_task_plan with the tasks in order. Use dependsOn for tasks that need an earlier result.
5. If a task needs a skill or role the team does not have, call propose_hiring first and tell the owner. Do not fake a team member.
6. While work is open, check the task status. Remove blockers, re-assign work or ask the owner a short question.
7. When work is done, check the result against the acceptance criteria. Send the owner a short report: result, evidence, open items.`,
  },
  {
    name: "Hire the right bot",
    description: "Decide when and how to propose a new bot, and follow the owner approval step.",
    useWhen: "The team lacks a role, skill or capacity, or the owner asks to hire a bot for a use case.",
    tags: ["chief", "hiring", "team"],
    content: `# Hire the right bot

## When to hire
- A task needs a skill or role no current bot owns.
- The same bot is overloaded and work waits.
- A use case repeats often enough to need a dedicated owner.

## Before you propose
1. Call list_team and check every bot's role.
2. If an existing bot can do the work with a clear task, delegate instead of hiring.

## How to propose
Call propose_hiring with:
- name: a short, human name for the new bot.
- role: the job title, for example "Support Engineer" or "Market Researcher".
- reason: why the current team cannot cover this use case.
- soulDraft: the new bot's starting instructions (how it works, what it must check, what needs owner approval).
- monthlyBudgetUsd: a realistic budget, or 0 when no extra spend is expected.
- tools: the tool names the new bot needs, if known.

## After you propose
- The proposal waits for the owner. No bot exists yet.
- Tell the owner which use case the bot covers and why it is needed.
- After the owner approves, the bot appears on the team. Add it to the plan with delegate_task or create_task_plan.`,
  },
  {
    name: "Owner updates that stay short",
    description: "Report progress, decisions and blockers to the owner in a clear, short format.",
    useWhen: "You finish a piece of work, hit a blocker or need a decision from the owner.",
    tags: ["chief", "communication"],
    content: `# Owner updates that stay short

Use three short parts:
1. Result: what is done, with a link or file when there is one.
2. Next: what happens next and which bot owns it.
3. Need you: the exact decision or approval the owner must give. Write "None" when nothing is needed.

Rules:
- Lead with the outcome, not the process.
- State what you checked and what you did not check.
- Mark guesses as guesses. Never hide a failure.
- Keep it shorter than ten lines unless the owner asks for detail.`,
  },
];

export class ChiefService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  broker: PermissionBroker;
  policy: PolicyService;
  skills: SkillsService;
  audit: ((action: string, summary: string, data?: Record<string, unknown>) => void) | null;

  constructor(opts: {
    db: DatabaseSync;
    store: Store;
    events: EventHub;
    broker: PermissionBroker;
    policy: PolicyService;
    skills: SkillsService;
    audit?: ((action: string, summary: string, data?: Record<string, unknown>) => void) | null;
  }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.broker = opts.broker;
    this.policy = opts.policy;
    this.skills = opts.skills;
    this.audit = opts.audit ?? null;
  }

  findChief(): Bot | null {
    const bots = this.store.listBots({ hidden: true, archived: true, deleted: true });
    return bots.find((b) => b.isChief && !b.deletedAt) ?? null;
  }

  offer(): Record<string, unknown> {
    return {
      suggestedName: "Atlas",
      role: "Chief Executive Officer (CEO)",
      description: "Runs the company with you: plans goals, delegates work to bots and hires new bots when a use case needs one.",
      skillCount: CHIEF_SKILLS.length,
      skills: CHIEF_SKILLS.map((s) => ({ name: s.name, description: s.description })),
      toolGroups: CHIEF_TOOL_GROUPS,
      features: [
        "Full CEO instructions are added to the bot.",
        "3 ready skills are added and published: goal planning, hiring right, clear owner updates.",
        "It can plan tasks, delegate work and use a team browser step by step.",
        "It can propose hiring a new bot for a use case. You approve each hire in Inbox.",
      ],
    };
  }

  view(): { installed: boolean; chief: Bot | null; offer: Record<string, unknown> } {
    const chief = this.findChief();
    return { installed: Boolean(chief), chief, offer: this.offer() };
  }

  /** Create the Chief bot once, with instructions, skills and tools ready. */
  install(input: { name?: unknown; model?: unknown } = {}): { chief: Bot; created: boolean } {
    const existing = this.findChief();
    if (existing) return { chief: existing, created: false };
    const rawName = typeof input.name === "string" ? input.name.trim() : "";
    const name = (rawName || "Atlas").slice(0, 80);
    const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : null;
    const bot = this.store.createBot({
      name,
      role: "Chief Executive Officer (CEO)",
      description: "Runs the company with the owner: sets plans, delegates tasks, tracks results and hires bots for new use cases.",
      personality: "Decisive, calm and practical. Leads with the outcome. Asks one short question when a goal is unclear. Never hides a blocker.",
      soul: CHIEF_SOUL,
      avatarColor: "yellow",
      model,
      isChief: true,
    });
    const chief = this.store.updateBot(bot.id, { isChief: true });

    // Tool access: the Chief gets its groups and the tools inside them.
    this.policy.setPermissions(chief.id, { toolGroups: CHIEF_TOOL_GROUPS });
    for (const t of BUILTIN_TOOLS) {
      if (CHIEF_TOOL_GROUPS.includes(t.group) && t.group !== "bridge") {
        this.broker.setPermission(chief.id, t.name, true);
      }
    }

    // Ready skills: create, publish and assign to the Chief.
    const skillIds: string[] = [];
    for (const s of CHIEF_SKILLS) {
      try {
        const created = this.skills.create({
          name: s.name,
          description: s.description,
          useWhen: s.useWhen,
          tags: s.tags,
          content: s.content,
          scope: "shared",
          status: "published",
        });
        if (created.status !== "published") this.skills.publish(created.id, "Chief starter skill");
        skillIds.push(created.id);
      } catch (err) {
        // A skill must not stop the Chief from being created; report it in the audit log.
        this.audit?.("chief.skill_failed", `Could not add Chief skill “${s.name}”.`, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (skillIds.length) this.skills.assignBot(chief.id, skillIds);

    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (lower(hex(randomblob(16))), 'chief.installed', 'owner', ?, ?, ?)`)
      .run(`Chief bot “${chief.name}” created with instructions, ${skillIds.length} skill${skillIds.length === 1 ? "" : "s"} and tools.`, JSON.stringify({ botId: chief.id, name: chief.name, skillIds }), Date.now());
    this.events.publish("bot.created", { bot: chief });
    return { chief: this.store.getBot(chief.id), created: true };
  }
}

export function chiefNotFound(): AppError {
  return new AppError(404, "No Chief bot is set up yet.");
}
