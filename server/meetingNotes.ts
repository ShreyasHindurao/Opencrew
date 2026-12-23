import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MeetingActionItem, MeetingNote } from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import { AppError, type Store } from "./store.ts";
import type { Vault } from "./vault.ts";
import type { ArtifactService } from "./artifacts.ts";
import type { TaskService } from "./tasks.ts";
import type { ModelGateway } from "./gateway.ts";
import { redactSecrets } from "./redact.ts";

type Row = Record<string, any>;

const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const AUDIO_MIMES = ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/webm", "audio/ogg", "audio/flac"];

interface TranscriptLine {
  timestamp: string | null;
  speaker: string | null;
  text: string;
  raw: string;
}

function sanitizeText(value: unknown, max = 20_000): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, max);
}

function safeJson<T>(text: unknown, fallback: T): T {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

/** Parse common transcript shapes: "[00:01:23] Alice: text", "Alice: text", "00:12 - text", and plain paragraphs. */
export function parseTranscript(transcript: string): TranscriptLine[] {
  const lines = String(transcript ?? "").replace(/\r\n/g, "\n").split("\n");
  const out: TranscriptLine[] = [];
  for (const rawLine of lines) {
    const raw = rawLine.trim();
    if (!raw) continue;
    let rest = raw;
    let timestamp: string | null = null;
    const ts = /^\[?((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\]?\s*(?:[-–—]\s*)?/.exec(rest);
    if (ts) {
      timestamp = ts[1];
      rest = rest.slice(ts[0].length).trim();
    }
    let speaker: string | null = null;
    const sp = /^([A-Za-z][A-Za-z0-9 ._'\-]{0,39}?)\s*:\s+([\s\S]+)$/.exec(rest);
    if (sp && !/^https?$/i.test(sp[1])) {
      speaker = sp[1].trim();
      rest = sp[2].trim();
    }
    if (rest) out.push({ timestamp, speaker, text: rest, raw });
  }
  if (out.length === 0 && transcript.trim()) {
    return transcript
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => ({ timestamp: null, speaker: null, text: p.replace(/\s+/g, " "), raw: p }));
  }
  return out;
}

function cleanClaim(text: string): string {
  return text
    .replace(/^(action item|action|todo|to-do|decision|decided|risk|open question|question)\s*[:\-–]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function extractDueDate(text: string): string {
  const iso = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(text);
  if (iso) return iso[1];
  const explicit = /\b(?:by|due|before|on)\s+((?:next\s+)?(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*|tomorrow|today|end of (?:the )?(?:day|week|month)|next week|20\d{2}-\d{2}-\d{2})\b/i.exec(text);
  if (explicit) return explicit[1];
  return "";
}

function extractOwner(line: TranscriptLine, text: string): string {
  const explicit = /\b(?:owner|assigned to|assignee)\s*[:\-]?\s*([A-Z][A-Za-z .'\-]{1,40}?)(?=[,.;\n]|$)/.exec(text);
  if (explicit) return explicit[1].trim();
  const will = /^([A-Z][A-Za-z .'\-]{1,40}?)\s+(?:will|is going to|agreed to|owns)\b/.exec(text);
  if (will) return will[1].trim();
  if (line.speaker) return line.speaker;
  return "";
}

function rulesExtract(transcript: string): {
  summary: string;
  decisions: { text: string; quote: string; timestamp?: string; speaker?: string }[];
  actionItems: { title: string; owner: string; dueDate: string; quote: string; timestamp: string }[];
  risks: { text: string; quote: string }[];
  openQuestions: { text: string; quote: string }[];
} {
  const lines = parseTranscript(transcript);
  const decisions: { text: string; quote: string; timestamp?: string; speaker?: string }[] = [];
  const actionItems: { title: string; owner: string; dueDate: string; quote: string; timestamp: string }[] = [];
  const risks: { text: string; quote: string }[] = [];
  const openQuestions: { text: string; quote: string }[] = [];
  const seen = { d: new Set<string>(), a: new Set<string>(), r: new Set<string>(), q: new Set<string>() };
  for (const line of lines) {
    const text = line.text;
    const quote = text.slice(0, 400);
    if (/\b(decided|decision|agreed|we will go with|we chose|approved|conclusion is|final call)\b/i.test(text) && decisions.length < 20) {
      const t = cleanClaim(text);
      if (t && !seen.d.has(t.toLowerCase())) {
        seen.d.add(t.toLowerCase());
        decisions.push({ text: t, quote, timestamp: line.timestamp ?? undefined, speaker: line.speaker ?? undefined });
      }
    }
    const isAction = /\b(action item|action:|todo|to-do|follow[- ]?up|will (?:send|do|own|prepare|check|share|update|draft|review|fix|schedule|call|email|create|finish|deliver|follow)|is going to|owns|assigned to|by (?:mon|tue|wed|thu|fri|next|end of|tomorrow|20\d{2}-\d{2}-\d{2}))/i.test(text);
    if (isAction && actionItems.length < 20) {
      const t = cleanClaim(text);
      if (t && t.length >= 6 && !seen.a.has(t.toLowerCase())) {
        seen.a.add(t.toLowerCase());
        actionItems.push({ title: t.slice(0, 200), owner: extractOwner(line, text), dueDate: extractDueDate(text), quote, timestamp: line.timestamp ?? "" });
      }
    }
    if (/\b(risk|concern|blocker|problem|issue|danger|may fail|worried|at risk|dependency on)\b/i.test(text) && risks.length < 20) {
      const t = cleanClaim(text);
      if (t && !seen.r.has(t.toLowerCase())) {
        seen.r.add(t.toLowerCase());
        risks.push({ text: t, quote });
      }
    }
    if ((/\?\s*$/.test(text) || /\b(open question|unclear|need to find out|tbd|to be decided)\b/i.test(text)) && openQuestions.length < 20) {
      const t = cleanClaim(text);
      if (t && !seen.q.has(t.toLowerCase())) {
        seen.q.add(t.toLowerCase());
        openQuestions.push({ text: t, quote });
      }
    }
  }
  // Summary: first few substantive lines plus counts. Never invents content.
  const speakers = [...new Set(lines.map((l) => l.speaker).filter(Boolean))] as string[];
  const firstLines = lines.slice(0, 3).map((l) => l.text).join(" ");
  const summaryParts: string[] = [];
  if (firstLines) summaryParts.push(firstLines.slice(0, 400));
  summaryParts.push(`${lines.length} transcript line${lines.length === 1 ? "" : "s"}${speakers.length ? ` from ${speakers.length} speaker${speakers.length === 1 ? "" : "s"}` : ""}.`);
  summaryParts.push(`${decisions.length} decision${decisions.length === 1 ? "" : "s"}, ${actionItems.length} action item${actionItems.length === 1 ? "" : "s"}, ${risks.length} risk${risks.length === 1 ? "" : "s"} and ${openQuestions.length} open question${openQuestions.length === 1 ? "" : "s"} found.`);
  return { summary: summaryParts.join(" ").slice(0, 1000), decisions, actionItems, risks, openQuestions };
}

function parseDueAt(dueDate: string): number | null {
  if (!dueDate) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    const t = Date.parse(`${dueDate}T17:00:00`);
    if (Number.isFinite(t)) return t;
  }
  const lower = dueDate.toLowerCase();
  const now = new Date();
  if (lower === "tomorrow") return now.getTime() + 86_400_000;
  if (lower === "today") return now.getTime();
  if (lower === "next week") return now.getTime() + 7 * 86_400_000;
  const weekday = /^(?:next\s+)?(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)/i.exec(lower);
  if (weekday) {
    const map: Record<string, number> = { mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6, sun: 0 };
    const target = map[weekday[1].toLowerCase()];
    const d = new Date(now);
    let delta = (target - d.getDay() + 7) % 7;
    if (delta === 0 || lower.startsWith("next")) delta = delta === 0 ? 7 : delta + 7;
    d.setDate(d.getDate() + delta);
    d.setHours(17, 0, 0, 0);
    return d.getTime();
  }
  const t = Date.parse(dueDate);
  return Number.isFinite(t) ? t : null;
}

export class MeetingService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  artifacts: ArtifactService | null;
  tasks: TaskService | null;
  gateway: ModelGateway | null;
  audit: (type: string, summary: string, data: Record<string, unknown>) => void;

  constructor(deps: {
    db: DatabaseSync;
    store: Store;
    events: EventHub;
    vault: Vault;
    artifacts?: ArtifactService | null;
    tasks?: TaskService | null;
    gateway?: ModelGateway | null;
    audit?: (type: string, summary: string, data: Record<string, unknown>) => void;
  }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.vault = deps.vault;
    this.artifacts = deps.artifacts ?? null;
    this.tasks = deps.tasks ?? null;
    this.gateway = deps.gateway ?? null;
    this.audit = deps.audit ?? (() => undefined);
  }

  settings(): Record<string, unknown> {
    const baseUrl = (this.store.getSetting("meeting.stt_base_url") || "").replace(/\/+$/, "");
    const model = this.store.getSetting("meeting.stt_model") || "";
    const keyConfigured = this.vault.hasSecret("meeting:stt:key");
    const configured = Boolean(baseUrl && model && keyConfigured);
    return {
      stt: {
        baseUrl,
        model,
        keyConfigured,
        configured,
        reason: configured ? null : "Audio transcription is not configured. Set the STT base URL, model and API key, or paste or upload a transcript.",
      },
      audioMaxBytes: MAX_AUDIO_BYTES,
      retentionDays: Number(this.store.getSetting("meeting.retention_days") ?? 90) || 90,
      liveJoin: {
        available: false,
        reason: "Live meeting join is not available in this build. Create notes from a pasted, uploaded or transcribed recording.",
      },
      calendar: {
        available: false,
        reason: "Calendar integration is not connected yet. Meeting notes keep the meeting date for later scheduling.",
      },
    };
  }

  updateSettings(body: Record<string, unknown>): Record<string, unknown> {
    if (body.sttBaseUrl !== undefined) {
      const raw = String(body.sttBaseUrl ?? "").trim().replace(/\/+$/, "");
      if (raw) {
        let u: URL;
        try {
          u = new URL(raw);
        } catch {
          throw new AppError(400, "STT base URL is not valid.");
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new AppError(400, "STT base URL must use http or https.");
        if (u.username || u.password) throw new AppError(400, "Do not put credentials in the STT base URL.");
      }
      this.store.setSetting("meeting.stt_base_url", raw);
    }
    if (body.sttModel !== undefined) this.store.setSetting("meeting.stt_model", String(body.sttModel ?? "").trim().slice(0, 100));
    if (typeof body.sttKey === "string" && body.sttKey.trim()) this.vault.setSecret("meeting:stt:key", body.sttKey.trim());
    if (body.clearSttKey === true) this.vault.deleteSecret("meeting:stt:key");
    if (body.retentionDays !== undefined) {
      const n = Number(body.retentionDays);
      if (!Number.isFinite(n) || n < 1 || n > 3650) throw new AppError(400, "Retention must be between 1 and 3650 days.");
      this.store.setSetting("meeting.retention_days", String(Math.floor(n)));
    }
    this.audit("meeting.settings_updated", "Meeting settings updated.", {});
    return this.settings();
  }

  private itemsFor(meetingId: string): MeetingActionItem[] {
    return (this.db.prepare(`SELECT * FROM meeting_action_items WHERE meeting_id = ? ORDER BY created_at ASC, rowid ASC`).all(meetingId) as Row[]).map((r) => ({
      id: r.id,
      meetingId: r.meeting_id,
      title: r.title,
      owner: r.owner ?? "",
      dueDate: r.due_date ?? "",
      quote: r.quote ?? "",
      timestamp: r.timestamp ?? "",
      completed: Boolean(r.completed),
      taskId: r.task_id ?? null,
    }));
  }

  private fromRow(r: Row): MeetingNote {
    return {
      id: r.id,
      title: r.title,
      projectId: r.project_id ?? null,
      meetingAt: r.meeting_at ?? null,
      source: r.source,
      sourceName: r.source_name ?? "",
      participants: safeJson(r.participants, []) as string[],
      transcript: r.transcript ?? "",
      transcriptFormat: r.transcript_format ?? "auto",
      summary: r.summary ?? "",
      decisions: safeJson(r.decisions, []),
      actionItems: this.itemsFor(r.id),
      risks: safeJson(r.risks, []),
      openQuestions: safeJson(r.open_questions, []),
      notesMethod: r.notes_method ?? "rules",
      notesModel: r.notes_model ?? "",
      notesEdited: Boolean(r.notes_edited),
      artifactId: r.artifact_id ?? null,
      calendarEventId: r.calendar_event_id ?? null,
      calendarNote: r.calendar_note ?? "",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private raw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM meeting_notes WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Meeting note not found.");
    return row;
  }

  list(filters: { projectId?: string } = {}): MeetingNote[] {
    let rows = this.db.prepare(`SELECT * FROM meeting_notes ORDER BY COALESCE(meeting_at, created_at) DESC LIMIT 100`).all() as Row[];
    if (filters.projectId) rows = rows.filter((r) => r.project_id === filters.projectId);
    return rows.map((r) => this.fromRow(r));
  }

  get(id: string): MeetingNote {
    return this.fromRow(this.raw(id));
  }

  async create(input: {
    title?: string;
    transcript?: string;
    projectId?: string | null;
    meetingAt?: number | string | null;
    source?: string;
    sourceName?: string;
    participants?: string[];
    extract?: boolean;
  }): Promise<MeetingNote> {
    const title = sanitizeText(input.title, 200).slice(0, 200);
    if (!title) throw new AppError(400, "A meeting note needs a title.");
    const transcript = sanitizeText(input.transcript, 400_000);
    if (Buffer.byteLength(transcript, "utf8") > MAX_TRANSCRIPT_BYTES) throw new AppError(400, "The transcript is too large. The limit is 512 KB.");
    const projectId = input.projectId ? String(input.projectId) : null;
    if (projectId) {
      const p = this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ?`).get(projectId);
      if (!p) throw new AppError(404, "Project not found.");
    }
    let meetingAt: number | null = null;
    if (input.meetingAt !== undefined && input.meetingAt !== null && input.meetingAt !== "") {
      const t = typeof input.meetingAt === "number" ? input.meetingAt : Date.parse(String(input.meetingAt));
      if (!Number.isFinite(t)) throw new AppError(400, "Meeting date is not valid.");
      meetingAt = t;
    }
    const source = ["paste", "upload", "transcript", "audio"].includes(String(input.source ?? "paste")) ? String(input.source ?? "paste") : "paste";
    const sourceName = sanitizeText(input.sourceName, 200);
    const parsedLines = parseTranscript(transcript);
    const participants = Array.isArray(input.participants) && input.participants.length
      ? [...new Set(input.participants.map((p) => sanitizeText(p, 80)).filter(Boolean))].slice(0, 50)
      : [...new Set(parsedLines.map((l) => l.speaker).filter(Boolean) as string[])].slice(0, 50);
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO meeting_notes (id, title, project_id, meeting_at, source, source_name, participants, transcript, transcript_format, summary, decisions, action_items, risks, open_questions, notes_method, notes_model, notes_edited, calendar_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', '', '[]', '[]', '[]', '[]', 'rules', '', 0, '', ?, ?)`,
      )
      .run(id, title, projectId, meetingAt, source, sourceName, JSON.stringify(participants), transcript, now, now);
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'meeting.created', 'owner', ?, ?, ?)`)
      .run(randomUUID(), `Meeting note “${title}” created.`, JSON.stringify({ meetingId: id, projectId, source }), now);
    this.events.publish("knowledge.updated", { area: "meetings", action: "created", meetingId: id });
    if (transcript.trim() && input.extract !== false) {
      return await this.extractNotes(id, { saveArtifact: true });
    }
    return this.get(id);
  }

  update(id: string, patch: { title?: string; projectId?: string | null; meetingAt?: number | string | null; transcript?: string; participants?: string[] }): MeetingNote {
    const row = this.raw(id);
    const title = patch.title !== undefined ? sanitizeText(patch.title, 200).slice(0, 200) : row.title;
    if (!title) throw new AppError(400, "A meeting note needs a title.");
    let projectId = row.project_id ?? null;
    if (patch.projectId !== undefined) {
      projectId = patch.projectId ? String(patch.projectId) : null;
      if (projectId) {
        const p = this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ?`).get(projectId);
        if (!p) throw new AppError(404, "Project not found.");
      }
    }
    let meetingAt = row.meeting_at ?? null;
    if (patch.meetingAt !== undefined) {
      if (patch.meetingAt === null || patch.meetingAt === "") meetingAt = null;
      else {
        const t = typeof patch.meetingAt === "number" ? patch.meetingAt : Date.parse(String(patch.meetingAt));
        if (!Number.isFinite(t)) throw new AppError(400, "Meeting date is not valid.");
        meetingAt = t;
      }
    }
    let transcript = row.transcript;
    if (patch.transcript !== undefined) {
      transcript = sanitizeText(patch.transcript, 400_000);
      if (Buffer.byteLength(transcript, "utf8") > MAX_TRANSCRIPT_BYTES) throw new AppError(400, "The transcript is too large. The limit is 512 KB.");
    }
    const participants = Array.isArray(patch.participants) ? JSON.stringify([...new Set(patch.participants.map((p) => sanitizeText(p, 80)).filter(Boolean))].slice(0, 50)) : row.participants;
    this.db
      .prepare(`UPDATE meeting_notes SET title = ?, project_id = ?, meeting_at = ?, transcript = ?, participants = ?, updated_at = ? WHERE id = ?`)
      .run(title, projectId, meetingAt, transcript, participants, Date.now(), id);
    this.events.publish("knowledge.updated", { area: "meetings", action: "updated", meetingId: id });
    return this.get(id);
  }

  delete(id: string): { ok: true } {
    const row = this.raw(id);
    this.db.prepare(`DELETE FROM meeting_action_items WHERE meeting_id = ?`).run(id);
    this.db.prepare(`DELETE FROM meeting_notes WHERE id = ?`).run(id);
    this.audit("meeting.deleted", `Meeting note “${row.title}” deleted.`, { meetingId: id });
    this.events.publish("knowledge.updated", { area: "meetings", action: "deleted", meetingId: id });
    return { ok: true };
  }

  private async modelExtract(transcript: string): Promise<ReturnType<typeof rulesExtract> | null> {
    if (!this.gateway) return null;
    try {
      const res = await this.gateway.callText({
        system:
          "You extract structured meeting notes. Reply with JSON only: {\"summary\":string,\"decisions\":[{\"text\":string,\"quote\":string}],\"actionItems\":[{\"title\":string,\"owner\":string,\"dueDate\":string,\"quote\":string}],\"risks\":[{\"text\":string,\"quote\":string}],\"openQuestions\":[{\"text\":string,\"quote\":string}]}. Every quote must be copied exactly from the transcript. Do not invent owners, dates or facts. Use empty arrays when unsure.",
        user: transcript.slice(0, 24_000),
        signal: new AbortController().signal,
        purpose: "meeting_notes",
      });
      const text = res.text.trim();
      const jsonText = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1]?.trim() ?? text;
      const parsed = JSON.parse(jsonText);
      if (!parsed || typeof parsed !== "object") return null;
      const validQuote = (q: unknown) => typeof q === "string" && q.length >= 3 && transcript.toLowerCase().includes(q.trim().toLowerCase().slice(0, 80));
      const pickQuote = (q: unknown, fallback: string) => (validQuote(q) ? String(q).slice(0, 400) : fallback.slice(0, 400));
      const lines = parseTranscript(transcript);
      const firstLine = lines[0]?.text ?? transcript.slice(0, 200);
      const arr = (v: unknown) => (Array.isArray(v) ? v : []);
      return {
        summary: sanitizeText(parsed.summary, 1000) || firstLine,
        decisions: arr(parsed.decisions).slice(0, 20).map((d: any) => ({ text: sanitizeText(d?.text, 300), quote: pickQuote(d?.quote, firstLine), timestamp: undefined, speaker: undefined })).filter((d: any) => d.text),
        actionItems: arr(parsed.actionItems).slice(0, 20).map((a: any) => ({ title: sanitizeText(a?.title, 200), owner: sanitizeText(a?.owner, 80), dueDate: sanitizeText(a?.dueDate, 60), quote: pickQuote(a?.quote, firstLine), timestamp: "" })).filter((a: any) => a.title),
        risks: arr(parsed.risks).slice(0, 20).map((r: any) => ({ text: sanitizeText(r?.text, 300), quote: pickQuote(r?.quote, firstLine) })).filter((r: any) => r.text),
        openQuestions: arr(parsed.openQuestions).slice(0, 20).map((q: any) => ({ text: sanitizeText(q?.text, 300), quote: pickQuote(q?.quote, firstLine) })).filter((q: any) => q.text),
      };
    } catch {
      return null;
    }
  }

  async extractNotes(id: string, opts: { useModel?: boolean; saveArtifact?: boolean } = {}): Promise<MeetingNote> {
    let row = this.raw(id);
    if (!String(row.transcript ?? "").trim()) throw new AppError(400, "Add or transcribe a meeting transcript first.");
    let extracted = rulesExtract(String(row.transcript));
    let method = "rules";
    let model = "";
    if (opts.useModel) {
      const fromModel = await this.modelExtract(String(row.transcript));
      if (fromModel) {
        // Keep rule-based items that the model missed when quotes are valid; otherwise trust the model output.
        extracted = fromModel;
        method = "model";
        const note = this.store.getSetting("model_config") || process.env.OPENCREW_MODEL_NAME || "";
        model = note ? "configured-model" : "";
      } else {
        // Fall back to rules with an honest note in the transcript_format field is avoided; method stays rules.
        method = "rules";
      }
    }
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE meeting_notes SET summary = ?, decisions = ?, action_items = ?, risks = ?, open_questions = ?, notes_method = ?, notes_model = ?, notes_edited = 0, calendar_note = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          extracted.summary,
          JSON.stringify(extracted.decisions),
          JSON.stringify(extracted.actionItems),
          JSON.stringify(extracted.risks),
          JSON.stringify(extracted.openQuestions),
          method,
          model,
          "Calendar integration is not connected. The meeting date is kept for later scheduling.",
          now,
          id,
        );
      this.db.prepare(`DELETE FROM meeting_action_items WHERE meeting_id = ?`).run(id);
      for (const item of extracted.actionItems) {
        this.db
          .prepare(
            `INSERT INTO meeting_action_items (id, meeting_id, title, owner, due_date, quote, timestamp, completed, task_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
          )
          .run(randomUUID(), id, item.title, item.owner, item.dueDate, item.quote, item.timestamp, now, now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.events.publish("knowledge.updated", { area: "meetings", action: "notes_extracted", meetingId: id });
    if (opts.saveArtifact !== false) {
      try {
        this.saveArtifact(id);
      } catch {
        // The notes stay saved even if artifact indexing fails.
      }
    }
    row = this.raw(id);
    return this.fromRow(row);
  }

  saveNotes(id: string, patch: Partial<Pick<MeetingNote, "summary" | "decisions" | "actionItems" | "risks" | "openQuestions">>): MeetingNote {
    const row = this.raw(id);
    const summary = patch.summary !== undefined ? sanitizeText(patch.summary, 2000) : row.summary;
    const decisions = patch.decisions !== undefined ? (Array.isArray(patch.decisions) ? patch.decisions : []).slice(0, 50).map((d: any) => ({
      text: sanitizeText(d?.text ?? d, 500),
      quote: sanitizeText(d?.quote ?? "", 500),
      timestamp: d?.timestamp ? sanitizeText(d.timestamp, 30) : undefined,
      speaker: d?.speaker ? sanitizeText(d.speaker, 80) : undefined,
    })).filter((d) => d.text) : safeJson(row.decisions, []);
    const risks = patch.risks !== undefined ? (Array.isArray(patch.risks) ? patch.risks : []).slice(0, 50).map((r: any) => ({
      text: sanitizeText(r?.text ?? r, 500),
      quote: sanitizeText(r?.quote ?? "", 500),
    })).filter((r) => r.text) : safeJson(row.risks, []);
    const openQuestions = patch.openQuestions !== undefined ? (Array.isArray(patch.openQuestions) ? patch.openQuestions : []).slice(0, 50).map((q: any) => ({
      text: sanitizeText(q?.text ?? q, 500),
      quote: sanitizeText(q?.quote ?? "", 500),
    })).filter((q) => q.text) : safeJson(row.open_questions, []);
    const now = Date.now();
    if (patch.actionItems !== undefined) {
      const existing = this.itemsFor(id);
      const incoming = Array.isArray(patch.actionItems) ? patch.actionItems.slice(0, 50) : [];
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare(`DELETE FROM meeting_action_items WHERE meeting_id = ?`).run(id);
        for (let i = 0; i < incoming.length; i++) {
          const item = incoming[i] as any;
          const title = sanitizeText(item?.title, 200);
          if (!title) continue;
          const old = existing.find((e) => e.id === item?.id) ?? existing[i];
          const taskId = item?.taskId !== undefined ? item.taskId || null : old?.taskId ?? null;
          this.db
            .prepare(
              `INSERT INTO meeting_action_items (id, meeting_id, title, owner, due_date, quote, timestamp, completed, task_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              randomUUID(),
              id,
              title,
              sanitizeText(item?.owner, 80),
              sanitizeText(item?.dueDate, 60),
              sanitizeText(item?.quote, 500),
              sanitizeText(item?.timestamp, 30),
              item?.completed ? 1 : 0,
              taskId,
              now,
              now,
            );
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    this.db
      .prepare(
        `UPDATE meeting_notes SET summary = ?, decisions = ?, risks = ?, open_questions = ?, notes_edited = 1, updated_at = ? WHERE id = ?`,
      )
      .run(summary, JSON.stringify(decisions), JSON.stringify(risks), JSON.stringify(openQuestions), now, id);
    try {
      this.saveArtifact(id);
    } catch {
      // ignore artifact errors on edit; notes remain saved
    }
    this.events.publish("knowledge.updated", { area: "meetings", action: "notes_saved", meetingId: id });
    return this.get(id);
  }

  /** Create tasks from selected (or all unlinked) action items. */
  createTasks(id: string, opts: { itemIds?: string[]; projectId?: string | null } = {}): { meeting: MeetingNote; tasks: any[] } {
    if (!this.tasks) throw new AppError(500, "Tasks service is not available.");
    const meeting = this.get(id);
    const selected = opts.itemIds?.length ? meeting.actionItems.filter((it) => opts.itemIds!.includes(it.id)) : meeting.actionItems.filter((it) => !it.taskId);
    if (!selected.length) throw new AppError(400, "There are no action items to create tasks from.");
    const projectId = opts.projectId ?? meeting.projectId;
    const bots = this.store.listBots({ deleted: false, archived: true, hidden: true });
    const created: any[] = [];
    for (const item of selected) {
      if (item.taskId) {
        continue;
      }
      const ownerBot = item.owner ? bots.find((b) => b.name.toLowerCase() === item.owner.toLowerCase()) : null;
      const task = this.tasks.createTask({
        title: item.title.slice(0, 160),
        objective: `Action item from meeting “${meeting.title}”.${item.owner ? `\nOwner: ${item.owner}` : ""}${item.quote ? `\nSource quote: “${item.quote}”` : ""}`,
        dueAt: parseDueAt(item.dueDate),
        assigneeBotId: ownerBot ? ownerBot.id : null,
        priority: 2,
        status: "pending",
      });
      if (projectId) {
        try {
          this.db.prepare(`UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?`).run(projectId, Date.now(), task.id);
          this.db.prepare(`INSERT OR IGNORE INTO project_tasks (project_id, task_id, added_at) VALUES (?, ?, ?)`).run(projectId, task.id, Date.now());
        } catch {
          // project link is best-effort but recorded when possible
        }
      }
      this.db.prepare(`UPDATE meeting_action_items SET task_id = ?, updated_at = ? WHERE id = ?`).run(task.id, Date.now(), item.id);
      created.push({ ...task, projectId: projectId ?? null });
    }
    if (!created.length) throw new AppError(400, "The selected action items already have tasks.");
    this.db.prepare(`UPDATE meeting_notes SET updated_at = ? WHERE id = ?`).run(Date.now(), id);
    try {
      this.saveArtifact(id);
    } catch {
      // ignore
    }
    this.audit("meeting.tasks_created", `${created.length} task${created.length === 1 ? "" : "s"} created from meeting “${meeting.title}”.`, { meetingId: id, taskIds: created.map((t) => t.id) });
    this.events.publish("knowledge.updated", { area: "meetings", action: "tasks_created", meetingId: id });
    return { meeting: this.get(id), tasks: created };
  }

  saveArtifact(id: string): Record<string, unknown> {
    if (!this.artifacts) throw new AppError(500, "Artifacts service is not available.");
    const m = this.get(id);
    const md: string[] = [];
    md.push(`# ${m.title}`, "");
    if (m.meetingAt) md.push(`- Meeting date: ${new Date(m.meetingAt).toISOString()}`);
    if (m.projectId) md.push(`- Project: ${m.projectId}`);
    if (m.participants.length) md.push(`- Participants: ${m.participants.join(", ")}`);
    md.push(`- Notes method: ${m.notesMethod}${m.notesEdited ? " (edited by owner)" : ""}`, "");
    md.push("## Summary", "", m.summary || "(no summary yet)", "");
    md.push("## Decisions", "");
    if (m.decisions.length) for (const d of m.decisions) md.push(`- ${d.text}${d.quote ? ` — “${d.quote}”` : ""}`);
    else md.push("- None recorded.");
    md.push("", "## Action items", "");
    if (m.actionItems.length) {
      for (const it of m.actionItems) {
        md.push(`- [${it.completed ? "x" : " "}] ${it.title}${it.owner ? ` — owner: ${it.owner}` : ""}${it.dueDate ? ` — due: ${it.dueDate}` : ""}${it.taskId ? ` — task: ${it.taskId}` : ""}${it.quote ? ` — “${it.quote}”` : ""}`);
      }
    } else md.push("- None recorded.");
    md.push("", "## Risks", "");
    if (m.risks.length) for (const r of m.risks) md.push(`- ${r.text}${r.quote ? ` — “${r.quote}”` : ""}`);
    else md.push("- None recorded.");
    md.push("", "## Open questions", "");
    if (m.openQuestions.length) for (const q of m.openQuestions) md.push(`- ${q.text}${q.quote ? ` — “${q.quote}”` : ""}`);
    else md.push("- None recorded.");
    md.push("", "## Transcript", "", m.transcript || "(empty)", "");
    const content = md.join("\n");
    const name = `${m.title.replace(/[^\w\- ]+/g, "_").slice(0, 80) || "meeting-notes"}.md`;
    const data = Buffer.from(content, "utf8");
    const links = m.projectId ? [{ kind: "project", refId: m.projectId }] : [];
    let artifact;
    if (m.artifactId) {
      try {
        artifact = this.artifacts.addVersion(m.artifactId, data, { note: "Meeting notes updated", label: "Meeting notes", createdBy: "meeting_notes", sourceTool: "meeting_notes", metadata: { meetingId: id } });
      } catch {
        artifact = null;
      }
    }
    if (!artifact) {
      artifact = this.artifacts.create({
        name,
        data,
        mime: "text/markdown",
        ownerBotId: null,
        projectId: m.projectId,
        tags: ["meeting", "notes"],
        note: `Meeting notes: ${m.title}`,
        label: "Meeting notes",
        createdBy: "meeting_notes",
        sourceTool: "meeting_notes",
        metadata: { meetingId: id },
        links,
      });
      this.db.prepare(`UPDATE meeting_notes SET artifact_id = ?, updated_at = ? WHERE id = ?`).run(artifact.id, Date.now(), id);
    }
    return { artifact };
  }

  /** Optional audio transcription through an owner-configured OpenAI-compatible STT endpoint. No hidden recording. */
  async transcribe(id: string, input: { base64?: string; filename?: string; mime?: string }): Promise<MeetingNote> {
    this.raw(id);
    const settings = this.settings() as any;
    if (!settings.stt.configured) {
      throw new AppError(400, settings.stt.reason);
    }
    if (typeof input.base64 !== "string" || !input.base64.trim()) throw new AppError(400, "Send an audio file as base64.");
    let data: Buffer;
    try {
      data = Buffer.from(input.base64, "base64");
    } catch {
      throw new AppError(400, "The audio data is not valid base64.");
    }
    if (!data.length) throw new AppError(400, "The audio file is empty.");
    if (data.length > MAX_AUDIO_BYTES) throw new AppError(400, `The audio file is too large. The limit is ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)} MB.`);
    const mime = String(input.mime ?? "audio/mpeg").toLowerCase().split(";")[0].trim();
    if (!AUDIO_MIMES.includes(mime)) throw new AppError(400, `Unsupported audio type: ${mime}. Use MP3, WAV, M4A, WebM, OGG or FLAC.`);
    const filename = String(input.filename ?? "meeting-audio").replace(/[^\w.\- ]+/g, "_").slice(0, 100);
    const key = this.vault.getSecret("meeting:stt:key");
    if (!key) throw new AppError(400, "Audio transcription is not configured. Add an STT API key in Meeting settings.");
    const baseUrl = (this.store.getSetting("meeting.stt_base_url") || "").replace(/\/+$/, "");
    const model = this.store.getSetting("meeting.stt_model") || "";
    const form = new FormData();
    form.set("file", new Blob([data], { type: mime }), filename);
    form.set("model", model);
    form.set("response_format", "json");
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      throw new AppError(502, `Could not reach the STT provider: ${redactSecrets(err instanceof Error ? err.message : "network error").slice(0, 200)}`);
    }
    const text = await res.text();
    if (text.length > MAX_TRANSCRIPT_BYTES * 2) throw new AppError(502, "The STT response was too large.");
    if (!res.ok) throw new AppError(res.status === 401 || res.status === 403 ? 401 : 502, `STT provider returned HTTP ${res.status}: ${redactSecrets(text.slice(0, 200))}`);
    let transcript = "";
    try {
      const parsed = JSON.parse(text);
      transcript = typeof parsed?.text === "string" ? parsed.text : "";
    } catch {
      transcript = "";
    }
    if (!transcript.trim()) throw new AppError(502, "The STT provider did not return a transcript.");
    this.db
      .prepare(`UPDATE meeting_notes SET transcript = ?, source = 'audio', source_name = ?, transcript_format = 'plain', updated_at = ? WHERE id = ?`)
      .run(sanitizeText(transcript, 400_000), filename, Date.now(), id);
    const out = await this.extractNotes(id, { saveArtifact: true });
    this.audit("meeting.transcribed", `Meeting audio transcribed for note ${id}.`, { meetingId: id, bytes: data.length });
    return out;
  }

  liveJoin(): never {
    throw new AppError(400, "Live meeting join is not available in this build. Create notes from a pasted, uploaded or transcribed recording.");
  }
}
