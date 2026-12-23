import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  Ban,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerUpLeft,
  FileText,
  GitBranch as BranchIcon,
  Maximize2,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  ShieldAlert,
  SmilePlus,
  Square,
  Volume2,
  Wrench,
  X,
} from "lucide-react";
import type { Bot, Message } from "../../shared/types";
import { cn } from "@/lib/cn";
import { Modal } from "./base";

const QUICK_EMOJI = ["👍", "❤️", "🎉", "😂"];

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function AttachmentList({ message }: { message: Message }) {
  if (message.attachments.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap gap-2", message.content.trim() ? "mb-2" : "")}>
      {message.attachments.map((a) =>
        a.mime.startsWith("image/") ? (
          <a
            key={a.id}
            href={`/api/attachments/${a.id}`}
            target="_blank"
            rel="noreferrer"
            className="block overflow-hidden rounded-lg border border-hairline"
            title={a.filename}
          >
            <img src={`/api/attachments/${a.id}`} alt={a.filename} className="max-h-[240px] max-w-[260px] object-cover" loading="lazy" />
          </a>
        ) : (
          <a
            key={a.id}
            href={`/api/attachments/${a.id}`}
            className="inline-flex max-w-[260px] items-center gap-2 rounded-lg border border-hairline bg-ink/[0.04] px-2.5 py-1.5 text-[12px] text-ink hover:bg-ink/[0.08]"
            title={`Download ${a.filename}`}
          >
            <FileText size={14} className="shrink-0 text-ink-secondary" />
            <span className="truncate">{a.filename}</span>
            <span className="shrink-0 text-ink-tertiary">{formatBytes(a.size)}</span>
          </a>
        ),
      )}
    </div>
  );
}

function ScreenshotCards({ message }: { message: Message }) {
  const shots = message.screenshots ?? [];
  if (shots.length === 0) return null;
  return (
    <div className={cn("flex flex-col gap-2", message.content.trim() || message.attachments.length ? "mb-2" : "")}>
      {shots.map((s) => (
        <figure key={s.id} className="overflow-hidden rounded-xl border border-hairline bg-app">
          {s.previewUrl ? (
            <a href={s.previewUrl} target="_blank" rel="noreferrer" title="Open the full screenshot" className="block bg-inset">
              <img src={s.previewUrl} alt={s.label || "Screenshot"} className="max-h-[280px] w-full object-contain" loading="lazy" />
            </a>
          ) : (
            <div className="flex items-center justify-center bg-inset px-3 py-6 text-[12px] text-ink-tertiary">
              <Camera size={16} className="me-1.5" /> The screenshot image is not available. Open Computers to take over the machine.
            </div>
          )}
          <figcaption className="flex flex-col gap-1 px-2.5 py-2 text-[11.5px] text-ink-secondary">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-ink">{s.label || "Screenshot"}</span>
              <span className="rounded-full bg-ink/[0.07] px-1.5 py-0.5 text-[10.5px]">{s.source === "browser" ? "Browser" : "Computer"}</span>
              {s.viewport ? <span className="text-ink-tertiary">{s.viewport}</span> : null}
              <span className="text-ink-tertiary">{formatTime(s.capturedAt || s.createdAt)}</span>
            </div>
            {s.sensitive ? (
              <span className="flex items-start gap-1 rounded-md bg-warning/10 px-1.5 py-1 text-warning">
                <ShieldAlert size={12} className="mt-0.5 shrink-0" /> {s.warning || "Screenshots can contain passwords, tokens or private data. Check before you share."}
              </span>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {s.previewUrl ? (
                <a href={s.previewUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  Open full image
                </a>
              ) : null}
              {s.artifactId ? (
                <a href={s.artifactUrl ?? `/api/artifacts/${s.artifactId}/download`} className="text-accent hover:underline">
                  Download artifact
                </a>
              ) : null}
              <a href="/?view=computers" className="text-ink-tertiary hover:text-ink hover:underline">
                Take over in Computers
              </a>
            </div>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

function ToolChip({ message }: { message: Message }) {
  const [open, setOpen] = useState(false);
  const state = message.toolState;
  return (
    <div className="flex max-w-[min(560px,88%)] flex-col items-start animate-msg-in">
      <button
        type="button"
        className="ui-chip h-auto max-w-full gap-1.5 py-1.5"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {state === "running" || state === "waiting" ? (
          <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-ink-tertiary border-t-transparent" aria-hidden="true" />
        ) : state === "error" ? (
          <AlertCircle size={14} className="shrink-0 text-danger" />
        ) : (
          <Wrench size={14} className="shrink-0 text-success" />
        )}
        <span className="font-mono text-[12px] text-ink">{message.toolName}</span>
        <span className="truncate text-[12px] text-ink-secondary">
          {state === "running" ? "running…" : state === "waiting" ? "waiting for approval…" : message.toolSummary || (state === "error" ? "failed" : "done")}
        </span>
        {message.toolDurationMs != null ? (
          <span className="shrink-0 text-[11px] tabular-nums text-ink-tertiary">{message.toolDurationMs} ms</span>
        ) : null}
      </button>
      {open && message.toolOutput ? (
        <pre className="mt-1.5 max-h-[240px] w-full overflow-auto rounded-xl border border-hairline bg-inset p-3 font-mono text-[12px] leading-[18px] text-ink-secondary whitespace-pre-wrap break-words">
          {message.toolOutput}
        </pre>
      ) : null}
    </div>
  );
}

interface ApprovalCardData {
  approvalId: string;
  toolName: string;
  risk: string;
  preview: string;
  arguments: Record<string, unknown>;
  status: string;
  note: string;
  createdAt: number;
  decidedAt: number | null;
}

const RISK_TEXT: Record<string, string> = {
  read: "Read only",
  write: "Changes files",
  execute: "Runs code",
  network: "Uses network",
  destructive: "Deletes data",
};

const APPROVAL_STATUS: Record<string, { label: string; className: string }> = {
  pending: { label: "Needs approval", className: "bg-warning/15 text-warning" },
  allowed: { label: "Allowed once", className: "bg-success/15 text-success" },
  denied: { label: "Denied", className: "bg-danger/10 text-danger" },
  cancelled: { label: "Cancelled", className: "bg-ink/[0.07] text-ink-secondary" },
  expired: { label: "Expired", className: "bg-ink/[0.07] text-ink-secondary" },
};

function ApprovalCard({ message: m, onDecideApproval }: { message: Message; onDecideApproval: (approvalId: string, decision: "allow" | "deny") => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [showArgs, setShowArgs] = useState(false);
  const [showOutput, setShowOutput] = useState(false);
  let data: ApprovalCardData | null = null;
  try {
    data = JSON.parse(m.content) as ApprovalCardData;
  } catch {
    data = null;
  }
  if (!data) {
    return (
      <div className="rounded-2xl border border-danger/40 bg-card px-4 py-3 text-[13px] text-danger">
        This approval card is unreadable.
      </div>
    );
  }
  const pending = data.status === "pending" && m.toolState === "waiting";
  const statusInfo = APPROVAL_STATUS[data.status] ?? { label: data.status, className: "bg-ink/[0.07] text-ink-secondary" };
  const status = pending ? APPROVAL_STATUS.pending : statusInfo;
  const runsInWorkspace = data.toolName === "shell_exec" || data.toolName === "code_run";
  const output = m.toolOutput || "";
  const argsText = JSON.stringify(data.arguments ?? {}, null, 2);

  async function decide(decision: "allow" | "deny") {
    setBusy(decision);
    try {
      await onDecideApproval(data!.approvalId, decision);
    } catch {
      // The app shows the error message.
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      id={`msg-${m.id}`}
      className={cn(
        "w-full max-w-[min(560px,92%)] rounded-2xl border bg-card shadow-sm animate-msg-in",
        pending ? "border-warning/60" : m.toolState === "error" ? "border-danger/40" : "border-hairline",
      )}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">
        <ShieldAlert size={15} className={cn("shrink-0", pending ? "text-warning" : "text-ink-tertiary")} />
        <span className="text-[13px] font-medium text-ink">{pending ? "Approval needed" : "Tool approval"}</span>
        <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{RISK_TEXT[data.risk] ?? data.risk}</span>
        <span className={cn("rounded-full px-2 py-0.5 text-[11px]", status.className)}>{status.label}</span>
        <span className="ms-auto text-[11px] tabular-nums text-ink-tertiary">{formatTime(data.createdAt)}</span>
      </div>
      <div className="flex flex-col gap-2.5 px-4 py-3">
        <div>
          <p className="text-[12px] text-ink-secondary">
            The bot asks to run <span className="font-mono text-ink">{data.toolName}</span>:
          </p>
          <pre className="mt-1.5 max-h-[140px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[12px] leading-[18px] text-ink">
            {data.preview || "(no preview)"}
          </pre>
        </div>
        {runsInWorkspace ? (
          <p className="text-[12px] text-ink-tertiary">
            Working folder: this bot’s workspace folder.
            {data.toolName === "shell_exec" ? " Allowed commands only: echo, ls, cat, pwd, node, git status/log/diff/init/add/commit. Shell operators and absolute paths are rejected." : " It runs a .js/.mjs/.cjs script file from the workspace folder with Node.js."}
          </p>
        ) : null}
        <div>
          <button type="button" className="text-[12px] text-ink-secondary hover:text-ink" onClick={() => setShowArgs((v) => !v)} aria-expanded={showArgs}>
            {showArgs ? "Hide" : "Show"} full arguments
          </button>
          {showArgs ? (
            <pre className="mt-1.5 max-h-[180px] overflow-auto rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[11.5px] leading-[17px] text-ink-secondary whitespace-pre-wrap break-words">
              {argsText}
            </pre>
          ) : null}
        </div>

        {pending ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-2.5">
            <button type="button" className="ui-button ui-button-primary" disabled={busy !== null} onClick={() => void decide("allow")}>
              <Check size={14} /> {busy === "allow" ? "Allowing…" : "Allow once"}
            </button>
            <button type="button" className="ui-button" disabled={busy !== null} onClick={() => void decide("deny")}>
              <Ban size={14} /> {busy === "deny" ? "Denying…" : "Deny"}
            </button>
            <span className="text-[11px] text-ink-tertiary">Allow applies to this one call only. The bot continues after your choice.</span>
          </div>
        ) : null}

        {!pending && data.note ? <p className="text-[12px] text-ink-tertiary">{data.note}</p> : null}

        {m.toolState === "running" ? (
          <p className="flex items-center gap-2 text-[12px] text-ink-secondary" role="status">
            <span className="h-3 w-3 animate-spin rounded-full border-2 border-ink-tertiary border-t-transparent" aria-hidden="true" /> Running the tool…
          </p>
        ) : null}
        {output ? (
          <div className="border-t border-hairline pt-2.5">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className={cn("text-[12px] font-medium", m.toolState === "error" ? "text-danger" : "text-ink-secondary")}>
                {m.toolState === "error" ? "Tool error output" : "Tool output"}
              </span>
              <button type="button" className="ui-button ui-button-sm" onClick={() => setShowOutput(true)}>
                <Maximize2 size={12} /> Expand output
              </button>
            </div>
            <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[11.5px] leading-[17px] text-ink-secondary">
              {output}
            </pre>
          </div>
        ) : null}
      </div>
      {showOutput ? (
        <Modal title={`${data.toolName} output`} subtitle={data.preview} onClose={() => setShowOutput(false)} wide>
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-xl border border-hairline bg-inset p-3 font-mono text-[12px] leading-[18px] text-ink-secondary">{output}</pre>
        </Modal>
      ) : null}
    </div>
  );
}

export function MessageItem({
  message: m,
  bot,
  showToolCalls,
  highlight,
  onEdit,
  onBranch,
  onRewind,
  onPin,
  onReact,
  onSibling,
  onRemoveQueued,
  onDecideApproval,
  notify,
  onSpeak,
  speaking = false,
  speakingBusy = false,
}: {
  message: Message;
  bot: Bot;
  showToolCalls: boolean;
  highlight?: boolean;
  onSpeak?: (m: Message) => void;
  speaking?: boolean;
  speakingBusy?: boolean;
  onEdit: (m: Message, content: string) => Promise<void>;
  onBranch: (m: Message) => void;
  onRewind: (m: Message) => void;
  onPin: (m: Message) => void;
  onReact: (m: Message, emoji: string) => void;
  onSibling: (m: Message, siblingId: string) => void;
  onRemoveQueued: (m: Message) => void;
  onDecideApproval: (approvalId: string, decision: "allow" | "deny") => Promise<void>;
  notify: (message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m.content);
  const [saving, setSaving] = useState(false);
  const [showReact, setShowReact] = useState(false);
  const [copied, setCopied] = useState(false);

  if (m.kind === "approval") {
    return (
      <div className="flex justify-start ps-0 md:ps-12">
        <ApprovalCard message={m} onDecideApproval={onDecideApproval} />
      </div>
    );
  }

  if (m.kind === "tool") {
    if (!showToolCalls) return null;
    return (
      <div id={`msg-${m.id}`} className="flex justify-start ps-0 md:ps-12">
        <ToolChip message={m} />
      </div>
    );
  }

  const isUser = m.role === "user";
  const isQueued = m.status === "queued";

  async function copy() {
    try {
      await navigator.clipboard.writeText(m.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      notify("Could not copy. Select the text and copy it.");
    }
  }

  async function saveEdit() {
    if (!draft.trim()) {
      notify("A message cannot be empty.");
      return;
    }
    if (draft === m.content) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      await onEdit(m, draft);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  const siblingIndex = m.siblingIds.indexOf(m.id);
  const hasSiblings = m.siblingIds.length > 1;

  return (
    <div
      id={`msg-${m.id}`}
      className={cn(
        "group/msg flex flex-col animate-msg-in",
        isUser ? "items-end" : "items-start",
        highlight ? "rounded-xl bg-accent/10 p-1" : "",
      )}
    >
      {hasSiblings ? (
        <div className={cn("mb-1 flex items-center gap-1 text-[12px] text-ink-tertiary", isUser ? "me-1" : "ms-1")}>
          <button
            type="button"
            className="ui-icon-button h-6 w-6"
            disabled={siblingIndex <= 0}
            onClick={() => onSibling(m, m.siblingIds[siblingIndex - 1])}
            aria-label="Previous version"
            title="Previous version"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="tabular-nums">
            {siblingIndex + 1} / {m.siblingIds.length}
          </span>
          <button
            type="button"
            className="ui-icon-button h-6 w-6"
            disabled={siblingIndex >= m.siblingIds.length - 1}
            onClick={() => onSibling(m, m.siblingIds[siblingIndex + 1])}
            aria-label="Next version"
            title="Next version"
          >
            <ChevronRight size={14} />
          </button>
        </div>
      ) : null}

      <div
        className={cn(
          "flex max-w-[88%] flex-col md:max-w-[min(560px,80%)]",
          isUser ? "items-end" : "items-start",
        )}
      >
        <div
          className={cn(
            "relative rounded-4xl px-4 py-2.5 text-[15px] leading-[22px]",
            isUser
              ? "rounded-ee-md bg-bubble-user text-bubble-user-ink"
              : "rounded-es-md border border-hairline/70 bg-card text-ink",
            isQueued ? "border border-dashed border-hairline bg-transparent text-ink-secondary" : "",
            m.status === "failed" ? "border-danger/50" : "",
          )}
          dir="auto"
        >
          {editing ? (
            <div className="w-[min(520px,70vw)]">
              <textarea
                className="ui-input min-h-[90px] resize-y text-[15px] leading-[22px]"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                dir="auto"
                autoFocus
              />
              <p className="mt-1.5 text-[12px] text-ink-tertiary">
                Saving creates a new branch. The original message and replies stay in history.
              </p>
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  className="ui-button ui-button-sm"
                  onClick={() => {
                    setEditing(false);
                    setDraft(m.content);
                  }}
                >
                  Cancel
                </button>
                <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={saveEdit} disabled={saving}>
                  {saving ? "Saving…" : "Save as branch"}
                </button>
              </div>
            </div>
          ) : (
            <>
              <AttachmentList message={m} />
              <ScreenshotCards message={m} />
              {m.content ? (
                isUser ? (
                  <p className="whitespace-pre-wrap break-words">{m.content}</p>
                ) : (
                  <div className="chat-md">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
                      }}
                    >
                      {m.content}
                    </ReactMarkdown>
                    {m.status === "streaming" ? <span className="typing-caret" aria-label="Replying" /> : null}
                  </div>
                )
              ) : m.status === "streaming" ? (
                <span className="typing-caret" aria-label="Replying" />
              ) : null}
            </>
          )}
        </div>

        {isQueued ? (
          <div className="mt-1 flex items-center gap-1.5 text-[12px] text-ink-tertiary">
            <span>Queued — starts when the current turn ends</span>
            <button type="button" className="ui-icon-button h-6 w-6" onClick={() => onRemoveQueued(m)} aria-label="Remove queued message" title="Remove from queue">
              <X size={13} />
            </button>
          </div>
        ) : null}

        {m.status === "cancelled" ? (
          <p className="mt-1 text-[12px] text-ink-tertiary">Stopped — partial reply kept.</p>
        ) : null}
        {m.status === "failed" ? (
          <p className="mt-1 flex items-center gap-1 text-[12px] text-danger">
            <AlertCircle size={13} /> This turn failed.
          </p>
        ) : null}
        {m.editedAt ? <p className="mt-1 text-[11px] text-ink-tertiary">Edited</p> : null}
        {m.pinned ? (
          <p className="mt-1 flex items-center gap-1 text-[11px] text-ink-tertiary">
            <Pin size={11} /> Pinned
          </p>
        ) : null}

        {m.reactions.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {m.reactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                className="ui-chip h-6 px-2"
                onClick={() => onReact(m, r.emoji)}
                title={`${r.emoji} ${r.count}`}
                aria-label={`Remove ${r.emoji} reaction`}
              >
                <span>{r.emoji}</span>
                <span className="tabular-nums">{r.count}</span>
              </button>
            ))}
          </div>
        ) : null}

        {!editing && !isQueued && m.status !== "streaming" ? (
          <div
            className={cn(
              "mt-1 flex flex-wrap items-center gap-0.5 text-ink-tertiary transition-opacity",
              "opacity-0 group-focus-within/msg:opacity-100 group-hover/msg:opacity-100 touch:opacity-100",
              isUser ? "justify-end" : "justify-start",
            )}
          >
            <span className="me-1 text-[11px] tabular-nums">{formatTime(m.createdAt)}</span>
            <button type="button" className="ui-icon-button h-7 w-7" onClick={copy} aria-label="Copy message" title="Copy">
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
            {onSpeak && m.role === "assistant" && m.kind === "text" && m.content.trim() && m.status === "complete" ? (
              <button
                type="button"
                className={cn("ui-icon-button h-7 w-7", speaking ? "text-accent" : "")}
                onClick={() => onSpeak(m)}
                aria-label={speaking ? "Stop speaking" : "Speak reply"}
                aria-pressed={speaking}
                title={speaking ? "Stop speaking" : "Speak this reply with the bot voice"}
              >
                {speakingBusy ? (
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-ink-tertiary border-t-transparent" aria-hidden="true" />
                ) : speaking ? (
                  <Square size={13} fill="currentColor" />
                ) : (
                  <Volume2 size={14} />
                )}
              </button>
            ) : null}
            {m.role !== "system" ? (
              <button
                type="button"
                className="ui-icon-button h-7 w-7"
                onClick={() => {
                  setDraft(m.content);
                  setEditing(true);
                }}
                aria-label="Edit message"
                title="Edit (creates a branch)"
              >
                <Pencil size={14} />
              </button>
            ) : null}
            <button type="button" className="ui-icon-button h-7 w-7" onClick={() => onBranch(m)} aria-label="Branch from here" title="Branch from here">
              <BranchIcon size={14} />
            </button>
            <button type="button" className="ui-icon-button h-7 w-7" onClick={() => onRewind(m)} aria-label="Rewind to here" title="Rewind to here">
              <RotateCcw size={14} />
            </button>
            <button
              type="button"
              className="ui-icon-button h-7 w-7"
              onClick={() => onPin(m)}
              aria-label={m.pinned ? "Unpin message" : "Pin message"}
              title={m.pinned ? "Unpin message" : "Pin message"}
            >
              {m.pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
            <button
              type="button"
              className="ui-icon-button h-7 w-7"
              onClick={() => setShowReact((v) => !v)}
              aria-label="Add reaction"
              title="Add reaction"
              aria-expanded={showReact}
            >
              <SmilePlus size={14} />
            </button>
            {m.role === "assistant" ? (
              <button
                type="button"
                className="ui-icon-button h-7 w-7"
                onClick={() => onRewind(m)}
                aria-label="Use this as the active reply"
                title="Rewind to here"
                hidden
              >
                <CornerUpLeft size={14} />
              </button>
            ) : null}
            {showReact ? (
              <span className="ms-1 inline-flex items-center gap-0.5 rounded-full border border-hairline bg-menu px-1 py-0.5">
                {QUICK_EMOJI.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className="flex h-7 w-7 items-center justify-center rounded-full text-[15px] hover:bg-ink/[0.08]"
                    onClick={() => {
                      onReact(m, emoji);
                      setShowReact(false);
                    }}
                    aria-label={`React with ${emoji}`}
                  >
                    {emoji}
                  </button>
                ))}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <span className="sr-only">{isUser ? "You" : bot.name}</span>
    </div>
  );
}
