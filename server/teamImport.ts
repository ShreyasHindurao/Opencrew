import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TeamImportPlan, TeamImportReceipt } from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import { transaction } from "./db.ts";
import type { CrewService } from "./crew.ts";
import type { SkillsService } from "./skills.ts";
import { createZipFiles, readZipFiles, isSafeZipPath } from "./zip.ts";

const MAX_MARKDOWN_BYTES = 256 * 1024;
const MAX_SECTION_ITEMS = 100;
const SECRET_KEY_RE = /^(api[_-]?key|token|access[_-]?token|secret|client[_-]?secret|password|passwd|private[_-]?key|env|credentials?)$/i;
const EXCLUDED_FROM_EXPORT = [
  "Chats and transcripts",
  "Bot memory and memory journal",
  "Secrets, API keys and credentials",
  "Environment and browser state",
  "Logs and usage data",
];

interface YamlLine {
  indent: number;
  text: string;
  line: number;
  raw: string;
}

class YamlError extends Error {
  line: number;
  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

function stripInlineComment(s: string): string {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
}

function parseScalar(raw: string, line: number): unknown {
  const s = raw.trim();
  if (s === "") return "";
  if (s.startsWith("[")) {
    if (!s.endsWith("]")) throw new YamlError("Inline lists must fit on one line. Use a YAML list instead.", line);
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const parts: string[] = [];
    let cur = "";
    let quote: string | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        if (ch === "\\" && quote === '"') {
          cur += ch + (inner[i + 1] ?? "");
          i++;
          continue;
        }
        cur += ch;
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ",") {
        parts.push(cur);
        cur = "";
      } else cur += ch;
    }
    if (quote) throw new YamlError("Unclosed quote in inline list.", line);
    parts.push(cur);
    return parts.map((p) => parseScalar(p, line));
  }
  if (s === "{}") return {};
  if (s.startsWith("{")) throw new YamlError("Inline objects are not supported. Use an indented YAML map.", line);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.length >= 2 && s[0] === '"') {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitKeyValue(text: string, line: number): { key: string; rest: string } {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      const key = text.slice(0, i).trim();
      if (!key) throw new YamlError("A YAML key cannot be empty.", line);
      return { key, rest: text.slice(i + 1).trimStart() };
    }
  }
  throw new YamlError("Expected `key: value` in the YAML frontmatter.", line);
}

/**
 * Small, strict YAML subset parser for team Markdown frontmatter: maps, lists,
 * inline lists, quoted/plain scalars and |/> block scalars. It never evaluates
 * code and reports the line of every syntax error.
 */
export function parseYamlSubset(source: string, startLine = 1): unknown {
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const lines: YamlLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (raw.includes("\t")) throw new YamlError("Tabs are not allowed for YAML indentation. Use spaces.", startLine + i);
    const trimmed = raw.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    lines.push({ indent: raw.length - trimmed.length, text: stripInlineComment(trimmed), line: startLine + i, raw });
  }
  const rawByLine = rawLines;
  const blockScalar = (idx: number, parentIndent: number, style: string): { value: string; next: number } => {
    const collected: string[] = [];
    let j = idx;
    let baseIndent: number | null = null;
    for (; j < rawByLine.length; j++) {
      const raw = rawByLine[j];
      if (!raw.trim()) {
        collected.push("");
        continue;
      }
      const ind = raw.length - raw.trimStart().length;
      if (ind <= parentIndent) break;
      if (baseIndent === null) baseIndent = ind;
      collected.push(raw.slice(Math.min(baseIndent, ind)));
    }
    while (collected.length && collected[collected.length - 1] === "") collected.pop();
    const value = style === ">" ? collected.join(" ").replace(/\n{2,}/g, "\n\n") : collected.join("\n");
    // Return the token index of the first line after the block scalar.
    let next = idx;
    while (next < lines.length && lines[next].line - startLine < j) next++;
    return { value, next };
  };
  const parseBlock = (idx: number, indent: number): { value: unknown; next: number } => {
    if (idx >= lines.length) return { value: null, next: idx };
    const first = lines[idx];
    if (first.indent < indent) return { value: null, next: idx };
    if (first.text === "-" || first.text.startsWith("- ")) return parseList(idx, first.indent);
    return parseMap(idx, first.indent);
  };
  const parseMap = (idx: number, indent: number): { value: Record<string, unknown>; next: number } => {
    const out: Record<string, unknown> = {};
    let i = idx;
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.indent < indent) break;
      if (cur.indent > indent) throw new YamlError("Unexpected indentation in YAML frontmatter.", cur.line);
      if (cur.text === "-" || cur.text.startsWith("- ")) break;
      const { key, rest } = splitKeyValue(cur.text, cur.line);
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(`Duplicate YAML key: ${key}`, cur.line);
      i++;
      if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
        const style = rest[0];
        const rawIdx = cur.line - startLine;
        const block = blockScalar(rawIdx + 1, cur.indent, style);
        out[key] = block.value;
        i = block.next;
        continue;
      }
      if (rest === "") {
        if (i < lines.length && lines[i].indent > indent) {
          const child = parseBlock(i, lines[i].indent);
          out[key] = child.value;
          i = child.next;
        } else {
          out[key] = null;
        }
        continue;
      }
      out[key] = parseScalar(rest, cur.line);
    }
    return { value: out, next: i };
  };
  const parseList = (idx: number, indent: number): { value: unknown[]; next: number } => {
    const out: unknown[] = [];
    let i = idx;
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.indent < indent) break;
      if (cur.indent > indent) throw new YamlError("Unexpected indentation in YAML list.", cur.line);
      if (!(cur.text === "-" || cur.text.startsWith("- "))) break;
      const rest = cur.text === "-" ? "" : cur.text.slice(2).trimStart();
      const itemLine = cur.line;
      const itemIndent = cur.indent;
      i++;
      if (!rest) {
        if (i < lines.length && lines[i].indent > indent) {
          const child = parseBlock(i, lines[i].indent);
          out.push(child.value);
          i = child.next;
        } else out.push(null);
        continue;
      }
      if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
        const block = blockScalar(itemLine - startLine, itemIndent, rest[0]);
        out.push(block.value);
        i = block.next;
        continue;
      }
      // A list item like `- key: value` starts a map; merge any following map keys.
      let looksLikeMap = false;
      try {
        const probe = splitKeyValue(rest, itemLine);
        // Avoid treating URLs or plain text with a colon-space as a map only if next lines are indented maps.
        looksLikeMap = Boolean(probe.key) && !/^https?:\/\//i.test(rest);
      } catch {
        looksLikeMap = false;
      }
      if (looksLikeMap) {
        const obj: Record<string, unknown> = {};
        const { key, rest: val } = splitKeyValue(rest, itemLine);
        if (val === "|" || val === ">" || val === "|-" || val === ">-") {
          const block = blockScalar(itemLine - startLine, itemIndent, val[0]);
          obj[key] = block.value;
          i = block.next;
        } else if (val === "") {
          if (i < lines.length && lines[i].indent > itemIndent) {
            const child = parseBlock(i, lines[i].indent);
            obj[key] = child.value;
            i = child.next;
          } else obj[key] = null;
        } else obj[key] = parseScalar(val, itemLine);
        // Remaining keys of this item are indented deeper than the dash.
        if (i < lines.length && lines[i].indent > itemIndent && !(lines[i].text === "-" || lines[i].text.startsWith("- "))) {
          const mapIndent = lines[i].indent;
          // Only treat as item map when the next line is a key, not an over-indented block.
          if (!lines[i].text.startsWith("- ")) {
            const more = parseMap(i, mapIndent);
            for (const [k, v] of Object.entries(more.value)) {
              if (Object.prototype.hasOwnProperty.call(obj, k)) throw new YamlError(`Duplicate YAML key: ${k}`, itemLine);
              obj[k] = v;
            }
            i = more.next;
          }
        }
        out.push(obj);
        continue;
      }
      out.push(parseScalar(rest, itemLine));
    }
    return { value: out, next: i };
  };
  if (!lines.length) return {};
  const parsed = parseBlock(0, lines[0].indent);
  if (parsed.next < lines.length) {
    throw new YamlError("Unexpected content after the YAML frontmatter block.", lines[parsed.next].line);
  }
  return parsed.value;
}

function sanitizeText(value: unknown, max = 20_000): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "")
    .slice(0, max)
    .trim();
}

function sanitizeName(value: unknown, max = 80): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u001f\u007f]/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function sanitizeKey(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

export function extractFrontmatter(markdown: string): { yamlSource: string; yamlStartLine: number; body: string; hasFrontmatter: boolean } {
  const text = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (!/^---\s*\n/.test(text)) return { yamlSource: "", yamlStartLine: 1, body: text, hasFrontmatter: false };
  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new YamlError("The frontmatter starts with --- but has no closing --- line.", 1);
  return {
    yamlSource: lines.slice(1, end).join("\n"),
    yamlStartLine: 2,
    body: lines.slice(end + 1).join("\n").trim(),
    hasFrontmatter: true,
  };
}

function scanForSecrets(value: unknown, section: string, errors: TeamImportPlan["errors"], trail = ""): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForSecrets(v, section, errors, `${trail}[${i}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) {
      errors.push({
        section,
        message: `Do not include credentials in a team file. Remove “${trail ? `${trail}.` : ""}${k}” and connect credentials after import.`,
      });
    }
    scanForSecrets(v, section, errors, trail ? `${trail}.${k}` : k);
  }
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === "") return [];
  return [value];
}

function asStringList(value: unknown): string[] {
  return asArray(value)
    .filter((v) => typeof v === "string" || typeof v === "number")
    .map((v) => sanitizeText(v, 200))
    .filter(Boolean);
}

export function validateTeamMarkdown(markdown: string): TeamImportPlan {
  const errors: TeamImportPlan["errors"] = [];
  const warnings: string[] = [];
  const plan: TeamImportPlan = {
    format: "",
    version: 0,
    name: "",
    description: "",
    departments: [],
    bots: [],
    rooms: [],
    skills: [],
    routines: [],
    connectors: [],
    errors,
    warnings,
    valid: false,
  };
  const size = Buffer.byteLength(String(markdown ?? ""), "utf8");
  if (size > MAX_MARKDOWN_BYTES) {
    errors.push({ line: 1, message: `The team file is too large (${size} bytes). The limit is ${MAX_MARKDOWN_BYTES} bytes.` });
    return plan;
  }
  let parsed: unknown;
  try {
    const fm = extractFrontmatter(String(markdown ?? ""));
    if (!fm.hasFrontmatter) {
      errors.push({ line: 1, message: "Add YAML frontmatter between --- lines. Use `format: opencrew-team`, `version: 1` and `name`." });
      return plan;
    }
    parsed = parseYamlSubset(fm.yamlSource, fm.yamlStartLine);
  } catch (err) {
    if (err instanceof YamlError) errors.push({ line: err.line, section: "frontmatter", message: err.message });
    else errors.push({ line: 1, section: "frontmatter", message: err instanceof Error ? err.message : "Could not read the YAML frontmatter." });
    return plan;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push({ line: 1, section: "frontmatter", message: "The YAML frontmatter must be a map of fields." });
    return plan;
  }
  const root = parsed as Record<string, unknown>;
  plan.format = String(root.format ?? "").trim();
  plan.version = Number(root.version ?? 0);
  if (plan.format !== "opencrew-team") {
    errors.push({ line: 2, section: "frontmatter", message: "Set `format: opencrew-team` in the frontmatter." });
  }
  if (plan.version !== 1) {
    errors.push({ line: 2, section: "frontmatter", message: "Set `version: 1` in the frontmatter. This build reads format version 1." });
  }
  plan.name = sanitizeName(root.name, 80);
  if (!plan.name) errors.push({ line: 2, section: "frontmatter", message: "Add a team `name` in the frontmatter." });
  plan.description = sanitizeText(root.description, 2000);

  for (const key of ["departments", "bots", "rooms", "skills", "routines", "connectors", "playbooks"]) {
    const value = root[key];
    if (value !== undefined && value !== null && !Array.isArray(value)) {
      errors.push({ section: key, message: `“${key}” must be a YAML list.` });
    }
    if (Array.isArray(value) && value.length > MAX_SECTION_ITEMS) {
      errors.push({ section: key, message: `“${key}” has ${value.length} items. The limit is ${MAX_SECTION_ITEMS}.` });
    }
  }
  scanForSecrets(root, "frontmatter", errors);

  // Departments
  const deptKeys = new Set<string>();
  for (const raw of asArray(root.departments)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ section: "departments", message: "Each department must be a map with a name." });
      continue;
    }
    const d = raw as Record<string, unknown>;
    const name = sanitizeName(d.name);
    if (!name) {
      errors.push({ section: "departments", message: "A department needs a name." });
      continue;
    }
    let key = sanitizeKey(d.key ?? name);
    if (!key) key = `dept-${plan.departments.length + 1}`;
    if (deptKeys.has(key)) {
      errors.push({ section: "departments", message: `Duplicate department key “${key}”. Each department key must be unique.` });
      continue;
    }
    deptKeys.add(key);
    const parentKey = d.parent !== undefined && d.parent !== null ? sanitizeKey(d.parent) : undefined;
    if (parentKey && parentKey === key) errors.push({ section: "departments", message: `Department “${name}” cannot be its own parent.` });
    plan.departments.push({
      key,
      name,
      description: sanitizeText(d.description, 2000),
      parentKey: parentKey || undefined,
      leadKey: d.lead ? sanitizeKey(d.lead) : undefined,
      instructions: sanitizeText(d.instructions, 10_000) || undefined,
      color: ["blue", "green", "purple", "orange", "red", "pink", "teal", "yellow"].includes(String(d.color ?? "")) ? String(d.color) : undefined,
    });
  }
  for (const d of plan.departments) {
    if (d.parentKey && !deptKeys.has(d.parentKey)) {
      errors.push({ section: "departments", message: `Department “${d.name}” refers to an unknown parent “${d.parentKey}”.` });
    }
  }
  // Department cycles
  const parentOf = new Map(plan.departments.map((d) => [d.key, d.parentKey]));
  for (const d of plan.departments) {
    const seen = new Set<string>([d.key]);
    let cur = parentOf.get(d.key);
    while (cur) {
      if (seen.has(cur)) {
        errors.push({ section: "departments", message: `Department “${d.name}” is in a parent cycle.` });
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur);
    }
  }

  // Skills
  const skillKeys = new Set<string>();
  const addSkill = (raw: unknown, playbook: boolean) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ section: playbook ? "playbooks" : "skills", message: "Each skill must be a map with a name and content." });
      return;
    }
    const s = raw as Record<string, unknown>;
    const name = sanitizeName(s.name);
    if (!name) {
      errors.push({ section: playbook ? "playbooks" : "skills", message: "A skill needs a name." });
      return;
    }
    let key = sanitizeKey(s.key ?? name);
    if (!key) key = `skill-${skillKeys.size + 1}`;
    if (skillKeys.has(key)) {
      errors.push({ section: playbook ? "playbooks" : "skills", message: `Duplicate skill key “${key}”.` });
      return;
    }
    skillKeys.add(key);
    const content = sanitizeText(s.content ?? s.instructions ?? s.body, 50_000);
    if (!content) {
      errors.push({ section: playbook ? "playbooks" : "skills", message: `Skill “${name}” needs content.` });
      return;
    }
    plan.skills.push({
      key,
      name,
      description: sanitizeText(s.description, 4000),
      version: s.version ? String(s.version).slice(0, 30) : "1.0.0",
      tags: asStringList(s.tags).slice(0, 20),
      useWhen: sanitizeText(s.useWhen ?? s.use_when, 2000),
      content,
      botKeys: s.bots !== undefined ? asStringList(s.bots).map(sanitizeKey) : undefined,
      playbook: playbook || undefined,
    });
  };
  for (const raw of asArray(root.skills)) addSkill(raw, false);
  for (const raw of asArray(root.playbooks)) addSkill(raw, true);

  // Bots
  const botKeys = new Set<string>();
  for (const raw of asArray(root.bots)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ section: "bots", message: "Each bot must be a map with a name and role." });
      continue;
    }
    const b = raw as Record<string, unknown>;
    const name = sanitizeName(b.name);
    if (!name) {
      errors.push({ section: "bots", message: "A bot needs a name." });
      continue;
    }
    let key = sanitizeKey(b.key ?? name);
    if (!key) key = `bot-${plan.bots.length + 1}`;
    if (botKeys.has(key)) {
      errors.push({ section: "bots", message: `Duplicate bot key “${key}”. Each bot key must be unique.` });
      continue;
    }
    botKeys.add(key);
    plan.bots.push({
      key,
      name,
      role: sanitizeName(b.role ?? b.title, 80),
      description: sanitizeText(b.description, 4000),
      personality: sanitizeText(b.personality, 2000) || undefined,
      soul: sanitizeText(b.soul, 20_000),
      instructions: sanitizeText(b.instructions, 10_000) || undefined,
      model: b.model ? sanitizeText(b.model, 200) : null,
      suggestedTools: asStringList(b.tools ?? b.suggested_tools ?? b.suggestedTools).slice(0, 50),
      departmentKey: b.department ? sanitizeKey(b.department) : undefined,
      managerKey: b.manager ? sanitizeKey(b.manager) : undefined,
      skillKeys: b.skills !== undefined ? asStringList(b.skills).map(sanitizeKey) : undefined,
    });
  }
  for (const b of plan.bots) {
    if (b.departmentKey && !deptKeys.has(b.departmentKey)) {
      errors.push({ section: "bots", message: `Bot “${b.name}” refers to an unknown department “${b.departmentKey}”.` });
    }
    if (b.managerKey && !botKeys.has(b.managerKey)) {
      errors.push({ section: "bots", message: `Bot “${b.name}” refers to an unknown manager “${b.managerKey}”.` });
    }
    if (b.managerKey === b.key) errors.push({ section: "bots", message: `Bot “${b.name}” cannot report to itself.` });
    if (b.skillKeys) {
      for (const sk of b.skillKeys) {
        if (!skillKeys.has(sk)) errors.push({ section: "bots", message: `Bot “${b.name}” refers to an unknown skill “${sk}”.` });
      }
    }
  }
  for (const d of plan.departments) {
    if (d.leadKey && !botKeys.has(d.leadKey)) {
      errors.push({ section: "departments", message: `Department “${d.name}” refers to an unknown lead bot “${d.leadKey}”.` });
    }
  }
  for (const s of plan.skills) {
    for (const bk of s.botKeys ?? []) {
      if (!botKeys.has(bk)) errors.push({ section: s.playbook ? "playbooks" : "skills", message: `Skill “${s.name}” refers to an unknown bot “${bk}”.` });
    }
  }

  // Rooms
  for (const raw of asArray(root.rooms)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ section: "rooms", message: "Each room must be a map with a name." });
      continue;
    }
    const r = raw as Record<string, unknown>;
    const name = sanitizeName(r.name);
    if (!name) {
      errors.push({ section: "rooms", message: "A room needs a name." });
      continue;
    }
    const departmentKey = r.department ? sanitizeKey(r.department) : undefined;
    if (departmentKey && !deptKeys.has(departmentKey)) {
      errors.push({ section: "rooms", message: `Room “${name}” refers to an unknown department “${departmentKey}”.` });
    }
    const leadKey = r.lead ? sanitizeKey(r.lead) : undefined;
    const memberKeys = asArray(r.members).map(sanitizeKey).filter(Boolean);
    for (const ref of [leadKey, ...memberKeys].filter(Boolean) as string[]) {
      if (!botKeys.has(ref)) errors.push({ section: "rooms", message: `Room “${name}” refers to an unknown bot “${ref}”.` });
    }
    plan.rooms.push({
      name,
      topic: sanitizeText(r.topic, 500) || undefined,
      instructions: sanitizeText(r.instructions, 10_000) || undefined,
      departmentKey,
      leadKey,
      memberKeys: [...new Set(memberKeys)],
      autoRoute: r.autoRoute === true || r.auto_route === true,
    });
  }

  // Routines (always imported paused)
  const routineNames = new Set<string>();
  for (const raw of asArray(root.routines)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ section: "routines", message: "Each routine must be a map with a name, schedule and prompt." });
      continue;
    }
    const r = raw as Record<string, unknown>;
    const name = sanitizeName(r.name);
    const schedule = sanitizeText(r.schedule, 120);
    const prompt = sanitizeText(r.prompt ?? r.instructions, 10_000);
    if (!name) errors.push({ section: "routines", message: "A routine needs a name." });
    if (!schedule) errors.push({ section: "routines", message: `Routine “${name || "unnamed"}” needs a schedule.` });
    if (!prompt) errors.push({ section: "routines", message: `Routine “${name || "unnamed"}” needs a prompt.` });
    const botKey = r.bot ? sanitizeKey(r.bot) : undefined;
    if (botKey && !botKeys.has(botKey)) {
      errors.push({ section: "routines", message: `Routine “${name}” refers to an unknown bot “${botKey}”.` });
    }
    if (name && schedule && prompt && !routineNames.has(name.toLowerCase())) {
      routineNames.add(name.toLowerCase());
      plan.routines.push({
        name,
        description: sanitizeText(r.description, 1000) || undefined,
        schedule,
        timezone: sanitizeText(r.timezone, 60) || "UTC",
        prompt,
        botKey,
      });
    }
  }

  // Connectors checklist (no connections or credentials are created)
  for (const raw of asArray(root.connectors)) {
    if (typeof raw === "string") {
      const name = sanitizeName(raw);
      if (name) plan.connectors.push({ name });
      continue;
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const c = raw as Record<string, unknown>;
      const name = sanitizeName(c.name);
      if (name) plan.connectors.push({ name, note: sanitizeText(c.note ?? c.setup, 1000) || undefined });
    } else {
      errors.push({ section: "connectors", message: "Each connector checklist item must be a name or a map with a name." });
    }
  }
  const knownTop = new Set(["format", "version", "name", "description", "departments", "bots", "rooms", "skills", "routines", "connectors", "playbooks"]);
  for (const k of Object.keys(root)) {
    if (!knownTop.has(k)) warnings.push(`Unknown top-level field “${k}” was ignored.`);
  }
  if (plan.routines.length > 0) warnings.push(`${plan.routines.length} routine${plan.routines.length === 1 ? "" : "s"} will be imported paused.`);
  if (plan.bots.some((b) => b.suggestedTools.length > 0)) warnings.push("Suggested tools are listed for review only. Tool permissions are not changed by import.");
  plan.valid = errors.length === 0;
  return plan;
}

type DraftTeamPlan = Omit<TeamImportPlan, "errors" | "warnings" | "valid" | "format" | "version">;

function markdownFromPlan(plan: DraftTeamPlan, opts: { scope?: string; targetName?: string } = {}): string {
  const q = (v: string) => (/^[\w ./@+-]+$/.test(v) && !/^(true|false|null|-?\d+(\.\d+)?)$/i.test(v) ? v : JSON.stringify(v));
  const lines: string[] = ["---", "format: opencrew-team", "version: 1", `name: ${q(plan.name)}`];
  if (plan.description) lines.push(`description: ${q(plan.description)}`);
  const pushList = (key: string, items: Record<string, unknown>[], blockFields: string[] = []) => {
    if (!items.length) return;
    lines.push(`${key}:`);
    for (const item of items) {
      let first = true;
      for (const [k, v] of Object.entries(item)) {
        if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) continue;
        if (Array.isArray(v)) {
          lines.push(`${first ? "  - " : "    "}${k}: [${v.map((x) => q(String(x))).join(", ")}]`);
        } else if (blockFields.includes(k) || (typeof v === "string" && v.includes("\n"))) {
          lines.push(`${first ? "  - " : "    "}${k}: |`);
          for (const l of String(v).split("\n")) lines.push(`      ${l}`);
        } else {
          lines.push(`${first ? "  - " : "    "}${k}: ${typeof v === "number" || typeof v === "boolean" ? v : q(String(v))}`);
        }
        first = false;
      }
    }
  };
  pushList(
    "departments",
    plan.departments.map((d) => ({ key: d.key, name: d.name, description: d.description, parent: d.parentKey, lead: d.leadKey, instructions: d.instructions })),
    ["instructions", "description"],
  );
  pushList(
    "bots",
    plan.bots.map((b) => ({
      key: b.key,
      name: b.name,
      role: b.role,
      description: b.description,
      soul: b.soul,
      instructions: b.instructions,
      model: b.model,
      department: b.departmentKey,
      manager: b.managerKey,
      tools: b.suggestedTools,
      skills: b.skillKeys,
    })),
    ["soul", "instructions", "description"],
  );
  pushList(
    "skills",
    plan.skills.filter((s) => !s.playbook).map((s) => ({ key: s.key, name: s.name, description: s.description, useWhen: s.useWhen, tags: s.tags, bots: s.botKeys, content: s.content })),
    ["content", "description"],
  );
  pushList(
    "playbooks",
    plan.skills.filter((s) => s.playbook).map((s) => ({ key: s.key, name: s.name, description: s.description, useWhen: s.useWhen, tags: s.tags, bots: s.botKeys, content: s.content })),
    ["content", "description"],
  );
  pushList(
    "rooms",
    plan.rooms.map((r) => ({ name: r.name, topic: r.topic, instructions: r.instructions, department: r.departmentKey, lead: r.leadKey, members: r.memberKeys, autoRoute: r.autoRoute })),
    ["instructions", "topic"],
  );
  pushList(
    "routines",
    plan.routines.map((r) => ({ name: r.name, description: r.description, schedule: r.schedule, timezone: r.timezone, bot: r.botKey, prompt: r.prompt })),
    ["prompt", "description"],
  );
  pushList("connectors", plan.connectors.map((c) => ({ name: c.name, note: c.note })), ["note"]);
  lines.push("---", "");
  lines.push(`# ${opts.targetName ?? plan.name}`, "");
  if (plan.description) lines.push(plan.description, "");
  lines.push("> Shared OpenCrew package. Chats, memory, secrets, credentials, environment state and logs are excluded.");
  lines.push("");
  return lines.join("\n");
}

export interface TeamImportDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  crew: CrewService;
  skills: SkillsService;
  resolveModel?: (ref: string) => string | null;
  audit?: (type: string, summary: string, data: Record<string, unknown>) => void;
}

export class TeamPackageService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  crew: CrewService;
  skills: SkillsService;
  resolveModel?: (ref: string) => string | null;
  audit: (type: string, summary: string, data: Record<string, unknown>) => void;

  constructor(deps: TeamImportDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.crew = deps.crew;
    this.skills = deps.skills;
    this.resolveModel = deps.resolveModel;
    this.audit = deps.audit ?? (() => undefined);
  }

  preview(markdown: string): TeamImportPlan {
    return validateTeamMarkdown(markdown);
  }

  private uniqueName(existing: Set<string>, wanted: string): string {
    let name = wanted.slice(0, 80);
    if (!existing.has(name.toLowerCase())) {
      existing.add(name.toLowerCase());
      return name;
    }
    for (let i = 2; i < 1000; i++) {
      const suffix = ` (${i})`;
      const candidate = `${wanted.slice(0, 80 - suffix.length)}${suffix}`;
      if (!existing.has(candidate.toLowerCase())) {
        existing.add(candidate.toLowerCase());
        return candidate;
      }
    }
    const fallback = `${wanted.slice(0, 70)} (${randomUUID().slice(0, 4)})`;
    existing.add(fallback.toLowerCase());
    return fallback;
  }

  importTeam(markdown: string, opts: { source?: string } = {}): { receipt: TeamImportReceipt; plan: TeamImportPlan } {
    const plan = validateTeamMarkdown(markdown);
    if (!plan.valid) {
      const first = plan.errors[0];
      throw new AppError(400, `The team file has ${plan.errors.length} error${plan.errors.length === 1 ? "" : "s"}.${first ? ` Line ${first.line ?? "?"}: ${first.message}` : ""}`);
    }
    const now = Date.now();
    const created: {
      departments: { key: string; id: string }[];
      bots: { key: string; id: string }[];
      rooms: { name: string; id: string }[];
      skills: { key: string; id: string }[];
      routines: { name: string; id: string }[];
    } = { departments: [], bots: [], rooms: [], skills: [], routines: [] };
    const warnings = [...plan.warnings];
    try {
      // Departments in parent-first order.
      const existingDeptNames = new Set(this.crew.listDepartments().map((d) => d.name.toLowerCase()));
      const deptIdByKey = new Map<string, string>();
      const pending = [...plan.departments];
      let guard = 0;
      while (pending.length) {
        if (guard++ > pending.length + 5) throw new AppError(400, "Department parent references form a cycle.");
        const progress: typeof pending = [];
        for (const d of pending) {
          if (d.parentKey && !deptIdByKey.has(d.parentKey)) {
            progress.push(d);
            continue;
          }
          const name = this.uniqueName(existingDeptNames, d.name);
          if (name !== d.name) warnings.push(`Department “${d.name}” was renamed to “${name}” because a department with that name exists.`);
          const dept = this.crew.createDepartment({
            name,
            description: d.description,
            instructions: d.instructions ?? "",
            parentId: d.parentKey ? deptIdByKey.get(d.parentKey) ?? null : null,
            color: d.color,
          });
          deptIdByKey.set(d.key, dept.id);
          created.departments.push({ key: d.key, id: dept.id });
        }
        if (progress.length === pending.length) throw new AppError(400, "Department parent references form a cycle.");
        pending.length = 0;
        pending.push(...progress);
      }
      // Bots.
      const existingBotNames = new Set(this.store.listBots({ deleted: false, archived: true, hidden: true }).map((b) => b.name.toLowerCase()));
      const botIdByKey = new Map<string, string>();
      for (const b of plan.bots) {
        const name = this.uniqueName(existingBotNames, b.name);
        if (name !== b.name) warnings.push(`Bot “${b.name}” was renamed to “${name}” because a bot with that name exists.`);
        let model: string | null = null;
        if (b.model) {
          model = this.resolveModel ? this.resolveModel(b.model) : null;
          if (!model) warnings.push(`Suggested model “${b.model}” for ${name} is not in the model catalog. The workspace default will be used.`);
        }
        const soulParts = [b.soul, b.instructions ? `## Instructions\n${b.instructions}` : ""].filter(Boolean).join("\n\n");
        const bot = this.store.createBot({
          name,
          role: b.role,
          description: b.description,
          personality: b.personality ?? "",
          soul: soulParts,
          model,
        });
        botIdByKey.set(b.key, bot.id);
        created.bots.push({ key: b.key, id: bot.id });
      }
      // Managers (reporting lines).
      for (const b of plan.bots) {
        if (!b.managerKey) continue;
        this.store.updateBot(botIdByKey.get(b.key)!, { managerBotId: botIdByKey.get(b.managerKey) ?? null });
      }
      // Department members and leads.
      for (const d of plan.departments) {
        const deptId = deptIdByKey.get(d.key)!;
        for (const b of plan.bots.filter((x) => x.departmentKey === d.key)) {
          this.crew.addDepartmentMember(deptId, botIdByKey.get(b.key)!);
        }
        if (d.leadKey) this.crew.updateDepartment(deptId, { leadBotId: botIdByKey.get(d.leadKey) ?? null });
      }
      // Skills and playbooks, then assignments.
      const existingSkillNames = new Set(this.skills.list().map((s) => s.name.toLowerCase()));
      const skillIdByKey = new Map<string, string>();
      for (const s of plan.skills) {
        const name = this.uniqueName(existingSkillNames, s.name);
        if (name !== s.name) warnings.push(`Skill “${s.name}” was renamed to “${name}” because a skill with that name exists.`);
        const tags = [...new Set([...(s.tags ?? []), ...(s.playbook ? ["playbook"] : [])])];
        const skill = this.skills.create({
          name,
          description: s.description,
          version: s.version ?? "1.0.0",
          tags,
          useWhen: s.useWhen ?? "",
          content: s.content,
          scope: "shared",
          status: "published",
        });
        if (!s.key) continue;
        skillIdByKey.set(s.key, skill.id);
        created.skills.push({ key: s.key, id: skill.id });
        const targets = s.botKeys?.length ? s.botKeys : s.playbook ? [] : plan.bots.map((b) => b.key);
        for (const bk of targets) {
          const botId = botIdByKey.get(bk);
          if (!botId) continue;
          const current = this.skills.listForBot(botId).map((x) => x.id);
          this.skills.assignBot(botId, [...new Set([...current, skill.id])]);
        }
      }
      for (const b of plan.bots) {
        if (!b.skillKeys?.length) continue;
        const botId = botIdByKey.get(b.key)!;
        const current = this.skills.listForBot(botId).map((x) => x.id);
        const ids = b.skillKeys.map((k) => skillIdByKey.get(k)).filter(Boolean) as string[];
        this.skills.assignBot(botId, [...new Set([...current, ...ids])]);
      }
      // Rooms.
      const existingRoomNames = new Set(this.crew.listRooms().map((r) => r.name.toLowerCase()));
      for (const r of plan.rooms) {
        const name = this.uniqueName(existingRoomNames, r.name);
        if (name !== r.name) warnings.push(`Room “${r.name}” was renamed to “${name}” because a room with that name exists.`);
        const room = this.crew.createRoom({
          name,
          topic: r.topic ?? "",
          instructions: r.instructions ?? "",
          departmentId: r.departmentKey ? deptIdByKey.get(r.departmentKey) ?? null : null,
          leadBotId: r.leadKey ? botIdByKey.get(r.leadKey) ?? null : null,
          memberIds: (r.memberKeys ?? []).map((k) => botIdByKey.get(k)).filter(Boolean) as string[],
          autoRoute: Boolean(r.autoRoute),
        });
        created.rooms.push({ name, id: room.id });
      }
      // Routines are always imported paused. No scheduler job is created here.
      for (const r of plan.routines) {
        const id = randomUUID();
        this.db
          .prepare(
            `INSERT INTO routines (id, name, description, schedule, timezone, prompt, bot_id, status, source, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'paused', 'team_import', ?, ?)`,
          )
          .run(id, r.name, r.description ?? "", r.schedule, r.timezone ?? "UTC", r.prompt, r.botKey ? botIdByKey.get(r.botKey) ?? null : null, now, now);
        created.routines.push({ name: r.name, id });
      }
      const summary = {
        teamName: plan.name,
        departments: created.departments.length,
        bots: created.bots.length,
        rooms: created.rooms.length,
        skills: created.skills.length,
        routinesPaused: created.routines.length,
        connectorsChecklist: plan.connectors.map((c) => ({ ...c })),
        created,
        warnings,
      };
      const receiptId = randomUUID();
      transaction(this.db, () => {
        this.db
          .prepare(`INSERT INTO team_imports (id, source, name, summary, plan, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(receiptId, opts.source ?? "markdown", plan.name, JSON.stringify(summary), JSON.stringify(plan), now);
        this.db
          .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'team.imported', 'owner', ?, ?, ?)`)
          .run(randomUUID(), `Team “${plan.name}” imported.`, JSON.stringify({ receiptId, counts: summary }), now);
      });
      this.events.publish("knowledge.updated", { area: "team", action: "imported", receiptId });
      this.events.publish("org.updated", { reason: "team_import" });
      const receipt: TeamImportReceipt = { id: receiptId, source: opts.source ?? "markdown", name: plan.name, summary, plan: plan as unknown as Record<string, unknown>, createdAt: now };
      return { receipt, plan };
    } catch (err) {
      // Roll back what this import created so a failed import never leaves partial teams.
      for (const r of created.routines) {
        try {
          this.db.prepare(`DELETE FROM routines WHERE id = ?`).run(r.id);
        } catch {
          // ignore
        }
      }
      for (const r of created.rooms) {
        try {
          this.crew.deleteRoom(r.id);
        } catch {
          // ignore
        }
      }
      for (const s of created.skills) {
        try {
          this.skills.delete(s.id);
        } catch {
          // ignore
        }
      }
      for (const b of created.bots) {
        try {
          this.db.prepare(`DELETE FROM departments SET lead_bot_id = NULL WHERE lead_bot_id = ?`).run(b.id);
          this.db.prepare(`DELETE FROM rooms SET lead_bot_id = NULL WHERE lead_bot_id = ?`).run(b.id);
          this.db.prepare(`DELETE FROM department_members WHERE bot_id = ?`).run(b.id);
          this.db.prepare(`DELETE FROM room_members WHERE bot_id = ?`).run(b.id);
          this.db.prepare(`DELETE FROM bot_skills WHERE bot_id = ?`).run(b.id);
          this.db.prepare(`DELETE FROM bots WHERE id = ?`).run(b.id);
        } catch {
          // ignore
        }
      }
      for (const d of created.departments) {
        try {
          this.crew.deleteDepartment(d.id);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  listImports(): TeamImportReceipt[] {
    const rows = this.db.prepare(`SELECT * FROM team_imports ORDER BY created_at DESC LIMIT 50`).all() as Record<string, any>[];
    return rows.map((r) => ({
      id: r.id,
      source: r.source,
      name: r.name,
      summary: safeJson(r.summary, {}),
      plan: safeJson(r.plan, {}),
      createdAt: r.created_at,
    }));
  }

  getImport(id: string): TeamImportReceipt {
    const row = this.db.prepare(`SELECT * FROM team_imports WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Team import receipt not found.");
    return { id: row.id, source: row.source, name: row.name, summary: safeJson(row.summary, {}), plan: safeJson(row.plan, {}), createdAt: row.created_at };
  }

  // ── Sanitized export packages ────────────────────────────────
  private botMarkdown(botId: string, deptIdByBot: Map<string, string>): string {
    const bot = this.store.getBot(botId);
    const depts = this.crew.listDepartments().map((d) => ({ ...d, key: sanitizeKey(d.name) || d.id }));
    const dept = depts.find((d) => d.memberIds.includes(botId));
    const skills = this.skills.listForBot(botId).filter((s) => s.status === "published");
    const routines = this.db.prepare(`SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at ASC`).all(botId) as Record<string, any>[];
    const plan = {
      name: bot.name,
      description: bot.description,
      departments: [],
      bots: [
        {
          key: sanitizeKey(bot.name) || "bot",
          name: bot.name,
          role: bot.role,
          description: bot.description,
          personality: bot.personality,
          soul: bot.soul,
          instructions: undefined,
          model: bot.model,
          suggestedTools: [],
          departmentKey: dept ? dept.key : undefined,
          managerKey: undefined,
          skillKeys: skills.map((s) => sanitizeKey(s.name) || s.id),
        },
      ],
      rooms: [],
      skills: skills.map((s) => ({
        key: sanitizeKey(s.name) || s.id,
        name: s.name,
        description: s.description,
        version: s.version,
        tags: s.tags,
        useWhen: s.useWhen,
        content: s.content,
        botKeys: undefined,
        playbook: false,
      })),
      routines: routines.map((r) => ({
        name: r.name,
        description: r.description,
        schedule: r.schedule,
        timezone: r.timezone,
        prompt: r.prompt,
        botKey: sanitizeKey(bot.name) || "bot",
      })),
      connectors: [],
    };
    void deptIdByBot;
    return markdownFromPlan(plan as DraftTeamPlan, { targetName: bot.name });
  }

  private snapshotForScope(scope: string, targetId: string | null): { markdown: string; plan: DraftTeamPlan; label: string } {
    const department = scope === "department" && targetId ? this.crew.listDepartments().find((d) => d.id === targetId) : null;
    if (scope === "department" && !department) throw new AppError(404, "Department not found.");
    if (scope === "bot") {
      if (!targetId) throw new AppError(400, "A bot export needs a bot id.");
      const bot = this.store.getBot(targetId);
      const md = this.botMarkdown(bot.id, new Map());
      const preview = validateTeamMarkdown(md);
      return { markdown: md, plan: preview, label: bot.name };
    }
    const depts = this.crew.listDepartments();
    const allBots = this.store.listBots({ deleted: false, archived: true, hidden: true });
    const deptById = new Map(depts.map((d) => [d.id, d]));
    let botList = allBots;
    let deptList = depts;
    let rooms = this.crew.listRooms();
    if (department) {
      deptList = depts.filter((d) => d.id === department.id || d.parentId === department.id || d.memberIds.some((b) => department.memberIds.includes(b)));
      if (!deptList.some((d) => d.id === department.id)) deptList = [department];
      // Include descendant departments.
      const seen = new Set(deptList.map((d) => d.id));
      let changed = true;
      while (changed) {
        changed = false;
        for (const d of depts) {
          if (d.parentId && seen.has(d.parentId) && !seen.has(d.id)) {
            seen.add(d.id);
            deptList.push(d);
            changed = true;
          }
        }
      }
      const memberIds = new Set(deptList.flatMap((d) => d.memberIds));
      botList = allBots.filter((b) => memberIds.has(b.id) || (b.managerBotId && memberIds.has(b.managerBotId)));
      rooms = rooms.filter((r) => (r.departmentId ? deptList.some((d) => d.id === r.departmentId) : false));
    }
    const deptKey = new Map(deptList.map((d) => [d.id, sanitizeKey(d.name) || d.id]));
    const botKey = new Map(botList.map((b) => [b.id, sanitizeKey(b.name) || b.id]));
    const skills = this.skills.list().filter((s) => s.status === "published");
    const skillKey = new Map(skills.map((s) => [s.id, sanitizeKey(s.name) || s.id]));
    const routines = this.db.prepare(`SELECT * FROM routines ORDER BY created_at ASC`).all() as Record<string, any>[];
    const filteredRoutines = department ? routines.filter((r) => (r.bot_id ? botKey.has(r.bot_id) : false)) : routines;
    const plan = {
      name: department ? department.name : scope === "team" ? "OpenCrew Team" : (this.store.getSetting("workspace_name") || "OpenCrew Team"),
      description: department ? department.description : "Exported OpenCrew team package",
      departments: deptList.map((d) => ({
        key: deptKey.get(d.id)!,
        name: d.name,
        description: d.description,
        parentKey: d.parentId && deptKey.has(d.parentId) ? deptKey.get(d.parentId) : undefined,
        leadKey: d.leadBotId && botKey.has(d.leadBotId) ? botKey.get(d.leadBotId) : undefined,
        instructions: d.instructions,
        color: d.color,
      })),
      bots: botList.map((b) => {
        const memberDept = deptList.find((d) => d.memberIds.includes(b.id));
        return {
          key: botKey.get(b.id)!,
          name: b.name,
          role: b.role,
          description: b.description,
          personality: b.personality,
          soul: b.soul,
          instructions: undefined,
          model: b.model,
          suggestedTools: [],
          departmentKey: memberDept ? deptKey.get(memberDept.id) : undefined,
          managerKey: b.managerBotId && botKey.has(b.managerBotId) ? botKey.get(b.managerBotId) : undefined,
          skillKeys: this.skills
            .listForBot(b.id)
            .filter((s) => skillKey.has(s.id))
            .map((s) => skillKey.get(s.id)!),
        };
      }),
      rooms: rooms
        .filter((r) => !department || (r.departmentId && deptKey.has(r.departmentId)))
        .map((r) => ({
          name: r.name,
          topic: r.topic,
          instructions: r.instructions,
          departmentKey: r.departmentId && deptKey.has(r.departmentId) ? deptKey.get(r.departmentId) : undefined,
          leadKey: r.leadBotId && botKey.has(r.leadBotId) ? botKey.get(r.leadBotId) : undefined,
          memberKeys: r.memberIds.filter((id) => botKey.has(id)).map((id) => botKey.get(id)!),
          autoRoute: r.autoRoute,
        })),
      skills: skills.map((s) => ({
        key: skillKey.get(s.id)!,
        name: s.name,
        description: s.description,
        version: s.version,
        tags: s.tags,
        useWhen: s.useWhen,
        content: s.content,
        botKeys: undefined,
        playbook: s.tags.includes("playbook") || undefined,
      })),
      routines: filteredRoutines.map((r) => ({
        name: r.name,
        description: r.description,
        schedule: r.schedule,
        timezone: r.timezone,
        prompt: r.prompt,
        botKey: r.bot_id && botKey.has(r.bot_id) ? botKey.get(r.bot_id) : undefined,
      })),
      connectors: [],
    };
    void deptById;
    const label = department ? department.name : plan.name;
    return { markdown: markdownFromPlan(plan as DraftTeamPlan, { targetName: label }), plan: plan as DraftTeamPlan, label };
  }

  exportPackage(input: { scope?: string; targetId?: string | null; format?: string }): Record<string, unknown> {
    const scope = ["team", "bot", "department"].includes(String(input.scope ?? "team")) ? String(input.scope ?? "team") : "team";
    const targetId = input.targetId ? String(input.targetId) : null;
    if (scope !== "team" && !targetId) throw new AppError(400, `A ${scope} export needs a targetId.`);
    const snap = this.snapshotForScope(scope, targetId);
    const manifest = {
      format: "opencrew-share",
      version: 1,
      scope,
      targetId,
      label: snap.label,
      createdAt: Date.now(),
      excluded: EXCLUDED_FROM_EXPORT,
      counts: {
        departments: snap.plan.departments.length,
        bots: snap.plan.bots.length,
        rooms: snap.plan.rooms.length,
        skills: snap.plan.skills.length,
        routines: snap.plan.routines.length,
      },
      files: {} as Record<string, string>,
    };
    const readme = [
      `# ${snap.label}`,
      "",
      "This package contains a sanitized OpenCrew team definition.",
      "",
      "## Included",
      `- Departments: ${manifest.counts.departments}`,
      `- Bots: ${manifest.counts.bots}`,
      `- Rooms: ${manifest.counts.rooms}`,
      `- Skills and playbooks: ${manifest.counts.skills}`,
      `- Routines (imported paused): ${manifest.counts.routines}`,
      "",
      "## Excluded",
      ...EXCLUDED_FROM_EXPORT.map((x) => `- ${x}`),
      "",
      "Import the team.md file in OpenCrew. Review the plan before you confirm. Routines start paused.",
      "",
    ].join("\n");
    const files = [
      { path: "team.md", content: snap.markdown },
      { path: "README.md", content: readme },
    ];
    for (const f of files) manifest.files[f.path] = createHash("sha256").update(f.content, "utf8").digest("hex");
    const manifestText = JSON.stringify(manifest, null, 2);
    const allFiles = [...files, { path: "manifest.json", content: manifestText }];
    const zip = createZipFiles(allFiles.map((f) => ({ path: f.path, data: Buffer.from(f.content, "utf8") })));
    const sha256 = createHash("sha256").update(zip).digest("hex");
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO share_packages (id, scope, target_id, manifest, files, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, scope, targetId, JSON.stringify(manifest), JSON.stringify(allFiles), sha256, now);
    this.audit("team.exported", `Team package exported (${scope}).`, { packageId: id, scope, targetId, bots: manifest.counts.bots });
    return {
      package: {
        id,
        scope,
        targetId,
        label: snap.label,
        manifest,
        files: allFiles.map((f) => ({ path: f.path, content: f.content, sha256: manifest.files[f.path] ?? createHash("sha256").update(f.content, "utf8").digest("hex") })),
        sha256,
        zipBase64: zip.toString("base64"),
        format: input.format === "folder" ? "folder" : "zip",
        excluded: EXCLUDED_FROM_EXPORT,
        counts: manifest.counts,
        createdAt: now,
      },
    };
  }

  getPackage(id: string): Record<string, unknown> {
    const row = this.db.prepare(`SELECT * FROM share_packages WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Share package not found.");
    const manifest = safeJson(row.manifest, {});
    const files = safeJson(row.files, []) as { path: string; content: string }[];
    const zip = createZipFiles(files.map((f) => ({ path: f.path, data: Buffer.from(f.content, "utf8") })));
    return {
      package: {
        id: row.id,
        scope: row.scope,
        targetId: row.target_id,
        manifest,
        files: files.map((f) => ({ path: f.path, content: f.content, sha256: (manifest as any)?.files?.[f.path] ?? "" })),
        sha256: row.sha256,
        zipBase64: zip.toString("base64"),
        excluded: EXCLUDED_FROM_EXPORT,
        counts: (manifest as any)?.counts ?? {},
        createdAt: row.created_at,
      },
    };
  }

  importPackage(input: { zipBase64?: string; files?: { path: string; content: string }[]; source?: string }): { receipt: TeamImportReceipt; plan: TeamImportPlan } {
    let files: { path: string; content: string }[];
    if (typeof input.zipBase64 === "string" && input.zipBase64.trim()) {
      let buf: Buffer;
      try {
        buf = Buffer.from(input.zipBase64, "base64");
      } catch {
        throw new AppError(400, "The package is not valid base64.");
      }
      try {
        files = readZipFiles(buf, { maxEntries: 30, maxEntryBytes: 512 * 1024, maxTotalBytes: 1024 * 1024, maxArchiveBytes: 2 * 1024 * 1024 }).map((f) => ({
          path: f.path,
          content: f.data.toString("utf8"),
        }));
      } catch (err) {
        throw new AppError(400, `Could not read the package: ${err instanceof Error ? err.message : "invalid zip"}`);
      }
    } else if (Array.isArray(input.files)) {
      files = input.files.map((f) => ({ path: String(f.path ?? ""), content: String(f.content ?? "") }));
      for (const f of files) {
        if (!isSafeZipPath(f.path)) throw new AppError(400, `Unsafe package path: ${f.path.slice(0, 80)}`);
        if (Buffer.byteLength(f.content, "utf8") > 512 * 1024) throw new AppError(400, `Package file is too large: ${f.path}`);
      }
    } else {
      throw new AppError(400, "Send a package zip or package files.");
    }
    const manifestFile = files.find((f) => f.path === "manifest.json");
    const teamFile = files.find((f) => f.path === "team.md");
    if (!manifestFile) throw new AppError(400, "The package has no manifest.json file.");
    if (!teamFile) throw new AppError(400, "The package has no team.md file.");
    let manifest: any;
    try {
      manifest = JSON.parse(manifestFile.content);
    } catch {
      throw new AppError(400, "The package manifest.json is not valid JSON.");
    }
    if (manifest?.format !== "opencrew-share" || Number(manifest?.version) !== 1) {
      throw new AppError(400, "This is not an OpenCrew share package (format opencrew-share, version 1).");
    }
    // Verify checksums when the manifest lists them.
    for (const [path, expected] of Object.entries(manifest.files ?? {})) {
      const file = files.find((f) => f.path === path);
      if (!file) continue;
      const actual = createHash("sha256").update(file.content, "utf8").digest("hex");
      if (actual !== expected) throw new AppError(400, `The package file ${path} does not match its checksum.`);
    }
    // Never import unexpected files or credential-looking content.
    for (const f of files) {
      if (!["team.md", "README.md", "manifest.json"].includes(f.path)) {
        throw new AppError(400, `The package contains an unexpected file: ${f.path.slice(0, 80)}`);
      }
    }
    return this.importTeam(teamFile.content, { source: input.source ?? "package" });
  }

  // ── Expiring read-only share links ───────────────────────────
  private publicBase(): string {
    const raw = (this.store.getSetting("remote.public_base_url") || "").trim().replace(/\/+$/, "");
    if (!raw) return "";
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname))) return "";
      return u.origin;
    } catch {
      return "";
    }
  }

  private linkMeta(r: Record<string, any>, token?: string): Record<string, unknown> {
    const base = this.publicBase();
    const path = `/api/share-links/public/${token ?? "…"}`;
    return {
      id: r.id,
      packageId: r.package_id,
      scope: r.scope,
      targetId: r.target_id,
      label: r.label,
      expiresAt: r.expires_at,
      revoked: Boolean(r.revoked_at),
      expired: r.expires_at <= Date.now(),
      createdAt: r.created_at,
      localOnly: !base,
      path,
      url: base ? `${base}${path}` : path,
      token: token ?? undefined,
      note: base ? "This link uses the configured public base URL." : "Local-only link: this address works only on this server until you configure a public HTTPS base URL in remote access settings.",
    };
  }

  createShareLink(input: { scope?: string; targetId?: string | null; packageId?: string; label?: string; expiresInHours?: number }): Record<string, unknown> {
    let pkgRow: Record<string, any> | undefined;
    if (input.packageId) {
      pkgRow = this.db.prepare(`SELECT * FROM share_packages WHERE id = ?`).get(String(input.packageId)) as Record<string, any> | undefined;
      if (!pkgRow) throw new AppError(404, "Share package not found.");
    } else {
      const out = this.exportPackage({ scope: input.scope, targetId: input.targetId ?? null });
      const id = (out.package as any).id as string;
      pkgRow = this.db.prepare(`SELECT * FROM share_packages WHERE id = ?`).get(id) as Record<string, any>;
    }
    const hours = Math.min(Math.max(Number(input.expiresInHours) || 72, 1), 24 * 30);
    const expiresAt = Date.now() + hours * 3600_000;
    const token = randomBytes(24).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const id = randomUUID();
    const now = Date.now();
    const files = safeJson(pkgRow.files, []) as { path: string; content: string; sha256?: string }[];
    const manifest = safeJson(pkgRow.manifest, {});
    const snapshot = JSON.stringify({ manifest, files: files.map((f) => ({ path: f.path, content: f.content })), exportedAt: now });
    this.db
      .prepare(`INSERT INTO share_links (id, token_hash, package_id, scope, target_id, label, snapshot, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, tokenHash, pkgRow.id, pkgRow.scope, pkgRow.target_id, sanitizeName(input.label ?? (manifest as any)?.label ?? pkgRow.scope), snapshot, expiresAt, now);
    this.audit("share_link.created", "Read-only team share link created.", { linkId: id, scope: pkgRow.scope, expiresAt });
    this.events.publish("knowledge.updated", { area: "team", action: "share_link_created", linkId: id });
    const row = this.db.prepare(`SELECT * FROM share_links WHERE id = ?`).get(id) as Record<string, any>;
    return { shareLink: this.linkMeta(row, token) };
  }

  listShareLinks(): Record<string, unknown>[] {
    const rows = this.db.prepare(`SELECT * FROM share_links ORDER BY created_at DESC LIMIT 100`).all() as Record<string, any>[];
    return rows.map((r) => this.linkMeta(r));
  }

  revokeShareLink(id: string): { ok: true } {
    const row = this.db.prepare(`SELECT * FROM share_links WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Share link not found.");
    this.db.prepare(`UPDATE share_links SET revoked_at = ? WHERE id = ?`).run(Date.now(), id);
    this.audit("share_link.revoked", "Team share link revoked.", { linkId: id });
    this.events.publish("knowledge.updated", { area: "team", action: "share_link_revoked", linkId: id });
    return { ok: true };
  }

  getPublicShare(token: string): Record<string, unknown> {
    const hash = createHash("sha256").update(String(token ?? "")).digest("hex");
    const row = this.db.prepare(`SELECT * FROM share_links WHERE token_hash = ?`).get(hash) as Record<string, any> | undefined;
    if (!row || row.revoked_at || row.expires_at <= Date.now()) {
      throw new AppError(404, "This share link is not valid, was revoked, or has expired.");
    }
    const snap = safeJson(row.snapshot, {}) as any;
    return {
      share: {
        scope: row.scope,
        label: row.label,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        readOnly: true,
        manifest: snap.manifest ?? {},
        files: (snap.files ?? []).map((f: any) => ({ path: f.path, content: f.content })),
        excluded: EXCLUDED_FROM_EXPORT,
      },
      localOnly: !this.publicBase(),
      note: this.publicBase() ? undefined : "Local-only link: it works only from this server until a public HTTPS base URL is configured.",
    };
  }

  importShareLink(id: string): { receipt: TeamImportReceipt; plan: TeamImportPlan } {
    const row = this.db.prepare(`SELECT * FROM share_links WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Share link not found.");
    if (row.revoked_at || row.expires_at <= Date.now()) throw new AppError(410, "This share link was revoked or has expired.");
    const snap = safeJson(row.snapshot, {}) as any;
    return this.importPackage({ files: snap.files ?? [], source: "share_link" });
  }
}

function safeJson<T>(text: unknown, fallback: T): T {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}
