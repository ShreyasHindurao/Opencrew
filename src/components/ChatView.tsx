import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  Activity,
  Camera,
  Coins,
  Columns2,
  Cpu,
  Database,
  Download,
  Menu,
  MessageSquarePlus,
  PanelRight,
  Pin,
  PinOff,
  Search,
  Share2,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  Workflow,
} from "lucide-react";
import type { Bot, Handoff, Message, Thread } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { getSpeechState, speakMessage, stopSpeech, subscribeSpeech, type SpeechState } from "@/lib/speech";
import { Avatar, Modal } from "./base";
import { Composer, type ComposerHandle } from "./Composer";
import { MessageItem } from "./MessageItem";

const HANDOFF_LABEL: Record<Handoff["status"], string> = {
  offered: "Waiting for answer",
  accepted: "Accepted",
  running: "In progress",
  returned: "Returned",
  declined: "Declined",
  failed: "Failed",
};

export function ChatView({
  bots,
  handoffs,
  onAcceptHandoff,
  onDeclineHandoff,
  onOpenTask,
  bot,
  thread,
  messages,
  busy,
  showToolCalls,
  onToggleShowTools,
  modelLabel,
  activeModelLabel,
  onOpenInspector,
  panelOpen,
  onTogglePanel,
  onOpenSearch,
  onOpenMobileSidebar,
  onNewThread,
  onRenameThread,
  onExport,
  onShare,
  onSend,
  onStop,
  onEdit,
  onBranch,
  onRewind,
  onPin,
  onReact,
  onSibling,
  onRemoveQueued,
  onDecideApproval,
  onOpenThreadModel,
  onOpenContext,
  threadFolder,
  onOpenThreadFolder,
  highlightId,
  notify,
  activityTick = 0,
  pinnedThread = false,
  onTogglePinnedThread,
  onOpenSplit,
  splitOpen = false,
  onCaptureScreenshot,
  onOpenPinnedPanel,
}: {
  bots: Bot[];
  activityTick?: number;
  pinnedThread?: boolean;
  onTogglePinnedThread?: () => void;
  onOpenSplit?: () => void;
  splitOpen?: boolean;
  onCaptureScreenshot?: () => Promise<void>;
  onOpenPinnedPanel?: (panel: "inspector" | "artifacts" | "team" | "inbox") => void;
  handoffs: Handoff[];
  onAcceptHandoff: (h: Handoff) => void;
  onDeclineHandoff: (h: Handoff) => void;
  onOpenTask: (taskId: string) => void;
  bot: Bot | null;
  thread: Thread | null;
  messages: Message[];
  busy: boolean;
  showToolCalls: boolean;
  onToggleShowTools: () => void;
  modelLabel: string;
  activeModelLabel: string | null;
  onOpenInspector: () => void;
  panelOpen: boolean;
  onTogglePanel: () => void;
  onOpenSearch: () => void;
  onOpenMobileSidebar: () => void;
  onNewThread: () => void;
  onRenameThread: (title: string) => void;
  onExport: () => void;
  onShare: () => void;
  onSend: (content: string, attachmentIds: string[], mode: "send" | "queue" | "steer") => Promise<void>;
  onStop: () => void;
  onEdit: (m: Message, content: string) => Promise<void>;
  onBranch: (m: Message) => void;
  onRewind: (m: Message) => void;
  onPin: (m: Message) => void;
  onReact: (m: Message, emoji: string) => void;
  onSibling: (m: Message, siblingId: string) => void;
  onRemoveQueued: (m: Message) => void;
  onDecideApproval: (approvalId: string, decision: "allow" | "deny") => Promise<void>;
  onOpenThreadModel: () => void;
  onOpenContext: () => void;
  threadFolder: import("../../shared/types").ThreadFolderView | null;
  onOpenThreadFolder: () => void;
  highlightId: string | null;
  notify: (message: string) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const [titleDraft, setTitleDraft] = useState(thread?.title ?? "");
  const [dragging, setDragging] = useState(false);
  const [titleEditing, setTitleEditing] = useState(false);
  const dragDepth = useRef(0);
  const [context, setContext] = useState<any | null>(null);
  const [cost, setCost] = useState<any | null>(null);
  const [costOpen, setCostOpen] = useState(false);
  const [costEvents, setCostEvents] = useState<any[]>([]);
  const [costError, setCostError] = useState<string | null>(null);
  const [profile, setProfile] = useState<any | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [speech, setSpeech] = useState<SpeechState>(getSpeechState());
  const autoSpeakSeenRef = useRef<{ threadId: string | null; ids: Set<string> }>({ threadId: null, ids: new Set() });

  useEffect(() => subscribeSpeech(setSpeech), []);

  // Channel context for the header chip.
  useEffect(() => {
    let cancelled = false;
    if (!thread?.id) {
      setContext(null);
      return;
    }
    api
      .getWorkspaceContext({ threadId: thread.id })
      .then((res) => {
        if (!cancelled) setContext(res.context);
      })
      .catch(() => {
        if (!cancelled) setContext(null);
      });
    return () => {
      cancelled = true;
    };
  }, [thread?.id, thread?.roomId, activityTick]);

  // Thread cost chip (real usage events for this thread).
  useEffect(() => {
    let cancelled = false;
    if (!thread?.id) {
      setCost(null);
      return;
    }
    api
      .threadCost(thread.id)
      .then((res) => {
        if (!cancelled) setCost(res);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [thread?.id, activityTick]);

  useEffect(() => {
    if (!costOpen || !thread?.id) return;
    let cancelled = false;
    setCostError(null);
    Promise.all([api.threadCost(thread.id), api.costEvents({ threadId: thread.id, limit: 30 })])
      .then(([c, e]) => {
        if (cancelled) return;
        setCost(c);
        setCostEvents(e.events);
      })
      .catch((err) => {
        if (!cancelled) setCostError(err instanceof ApiError ? err.message : "Could not load thread costs.");
      });
    return () => {
      cancelled = true;
    };
  }, [costOpen, thread?.id, activityTick]);

  // Voice profile (provider, auto-speak) for the current bot.
  useEffect(() => {
    let cancelled = false;
    if (!bot?.id) {
      setProfile(null);
      return;
    }
    api
      .getVoiceProfile(bot.id)
      .then((res) => {
        if (!cancelled) setProfile(res.profile);
      })
      .catch(() => {
        if (!cancelled) setProfile(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bot?.id, activityTick]);

  // Auto-speak new completed assistant replies once per message when the bot profile asks for it.
  useEffect(() => {
    if (!bot || !thread) return;
    const seen = autoSpeakSeenRef.current;
    const currentIds = new Set(messages.map((m) => m.id));
    if (seen.threadId !== thread.id) {
      autoSpeakSeenRef.current = { threadId: thread.id, ids: currentIds };
      return;
    }
    const fresh = messages.filter((m) => !seen.ids.has(m.id));
    autoSpeakSeenRef.current = { threadId: thread.id, ids: currentIds };
    if (!profile?.autoSpeak || busy) return;
    for (const m of fresh) {
      if (m.role === "assistant" && m.kind === "text" && m.status === "complete" && m.content.trim()) {
        void speakMessage({ botId: bot.id, messageId: m.id, text: m.content, onError: (msg) => notify(msg) });
      }
    }
  }, [messages, profile?.autoSpeak, busy, bot, thread, notify]);

  async function toggleAutoSpeak() {
    if (!bot) return;
    const next = !profile?.autoSpeak;
    try {
      const res = await api.saveVoiceProfile(bot.id, { autoSpeak: next });
      setProfile(res.profile);
      notify(next ? "Auto-speak is on for this bot." : "Auto-speak is off for this bot.");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not save the auto-speak setting.");
    }
  }

  async function capture() {
    if (!onCaptureScreenshot || capturing) return;
    setCapturing(true);
    try {
      await onCaptureScreenshot();
    } finally {
      setCapturing(false);
    }
  }

  useEffect(() => {
    setTitleDraft(thread?.title ?? "");
    setTitleEditing(false);
  }, [thread?.id, thread?.title]);

  const visible = messages.filter((m) => !(m.kind === "tool" && !showToolCalls));
  const lastMessage = visible[visible.length - 1];
  const lastLen = lastMessage?.content.length ?? 0;

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [visible.length, lastLen, thread?.id]);

  useEffect(() => {
    if (!highlightId) return;
    const el = document.getElementById(`msg-${highlightId}`);
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [highlightId, messages.length]);

  const pinned = [...messages].reverse().find((m) => m.pinned);
  const waitingApproval = messages.some((m) => m.kind === "approval" && m.toolState === "waiting");

  function onDragEnter(e: DragEvent) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }
  function onDragOver(e: DragEvent) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
  }
  function onDragLeave(e: DragEvent) {
    if (!e.dataTransfer.types.includes("Files")) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }
  function onDrop(e: DragEvent) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length) composerRef.current?.addFiles(files);
  }

  function commitTitle() {
    setTitleEditing(false);
    const next = titleDraft.trim();
    if (thread && next && next !== thread.title) onRenameThread(next);
    else setTitleDraft(thread?.title ?? "");
  }

  return (
    <section
      className="relative flex min-w-0 flex-1 flex-col bg-app"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      aria-label="Chat"
    >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-hairline px-2 py-2.5 md:px-4">
        <button type="button" className="ui-icon-button md:hidden" onClick={onOpenMobileSidebar} aria-label="Open sidebar" title="Bots">
          <Menu size={17} />
        </button>
        {bot ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Avatar name={bot.name} color={bot.avatarColor} size={26} />
            <span className="hidden truncate text-[14px] font-medium text-ink sm:inline">{bot.name}</span>
            <span className="hidden text-ink-tertiary sm:inline">/</span>
            {thread ? (
              titleEditing ? (
                <input
                  className="ui-input h-8 min-w-0 max-w-[260px] flex-1 py-1"
                  autoFocus
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitTitle}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitTitle();
                    if (e.key === "Escape") {
                      setTitleDraft(thread.title);
                      setTitleEditing(false);
                    }
                  }}
                  aria-label="Thread title"
                  dir="auto"
                />
              ) : (
                <button
                  type="button"
                  className="min-w-0 truncate rounded-md px-1.5 py-1 text-[13px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
                  onClick={() => setTitleEditing(true)}
                  title="Rename thread"
                >
                  {thread.title}
                </button>
              )
            ) : null}
          </div>
        ) : (
          <div className="flex-1" />
        )}

        {bot && thread ? (
          <div className="flex shrink-0 items-center gap-0.5 md:gap-1">
            {context?.channel ? (
              <span
                className={cn(
                  "ui-chip hidden h-8 max-w-[180px] gap-1.5 px-2.5 lg:inline-flex",
                  context.restricted ? "border-warning/60 text-warning" : "",
                )}
                title={[
                  `Channel: ${context.channel.name}${context.channel.isDefault ? " (default)" : ""}`,
                  context.room ? `Room: ${context.room.name}` : "",
                  context.folderGranted ? `Working folder: ${context.workingFolder}` : context.channel.workingFolder ? `Working folder not granted to this bot` : "",
                  context.knowledgeScope?.scope && context.knowledgeScope.scope !== "none" ? `Knowledge: ${context.knowledgeScope.scope}${context.knowledgeScope.ref ? ` (${context.knowledgeScope.ref})` : ""}` : "",
                  context.restricted ? context.reason : "",
                ]
                  .filter(Boolean)
                  .join("\n")}
              >
                <Workflow size={13} className="shrink-0" />
                <span className="truncate text-[11.5px]">{context.channel.name}</span>
                {context.folderGranted && context.workingFolder ? <span className="truncate font-mono text-[10.5px] text-ink-tertiary">{context.workingFolder}</span> : null}
              </span>
            ) : null}
            {cost?.totals ? (
              <button
                type="button"
                className="ui-chip hidden h-8 max-w-[170px] cursor-pointer gap-1.5 px-2.5 hover:bg-ink/[0.06] sm:inline-flex"
                onClick={() => setCostOpen(true)}
                title={`Thread cost so far: ${cost.totals.costLabel}. ${cost.totals.unknownCalls ? `${cost.totals.unknownCalls} call(s) have no price row.` : ""} Click for breakdown.`}
              >
                <Coins size={13} className="shrink-0" />
                <span className="truncate text-[11.5px] text-ink tabular-nums">${Number(cost.totals.costUsd ?? 0).toFixed(4)}{cost.totals.unknownCalls ? "+" : ""}</span>
                {cost.totals.unknownCalls ? <span className="text-[10px] text-warning">partial</span> : null}
              </button>
            ) : null}
            {busy && activeModelLabel && activeModelLabel !== modelLabel ? (
              <span
                className="ui-chip hidden h-8 max-w-[180px] gap-1.5 px-3 lg:inline-flex"
                title={`This running turn uses ${activeModelLabel}. The next turn will use ${modelLabel}.`}
              >
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden="true" />
                <span className="truncate text-[11.5px] text-ink-secondary">Running: {activeModelLabel}</span>
              </span>
            ) : null}
            <button
              type="button"
              className="ui-chip h-8 max-w-[160px] cursor-pointer gap-1.5 px-3 hover:bg-ink/[0.06]"
              onClick={onOpenThreadModel}
              title={busy ? `Next turn model: ${modelLabel}. A running turn keeps its model. Click to change.` : "Thread model, helper model and fallbacks"}
            >
              <Cpu size={13} className="shrink-0" />
              <span className="truncate text-[12px] text-ink">{modelLabel}</span>
              {busy ? <span className="shrink-0 rounded bg-ink/[0.08] px-1 text-[10px] text-ink-tertiary">next</span> : null}
            </button>
            {profile ? (
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(profile.autoSpeak)}
                aria-label="Auto-speak replies"
                title={profile.autoSpeak ? "Auto-speak is on for this bot. Click to turn it off." : "Auto-speak is off for this bot. Click to turn it on."}
                className={cn("ui-icon-button hidden sm:inline-flex", profile.autoSpeak ? "text-accent" : "")}
                onClick={() => void toggleAutoSpeak()}
              >
                {profile.autoSpeak ? <Volume2 size={16} /> : <VolumeX size={16} />}
              </button>
            ) : null}
            {speech.speakingId || speech.loadingId ? (
              <button type="button" className="ui-icon-button text-accent" onClick={() => stopSpeech()} aria-label="Stop speaking" title="Stop speaking">
                <Square size={14} fill="currentColor" />
              </button>
            ) : null}
            {onCaptureScreenshot ? (
              <button type="button" className="ui-icon-button hidden sm:inline-flex" onClick={() => void capture()} disabled={capturing} aria-label="Capture screenshot" title="Capture a screenshot from this bot's computer into the chat">
                {capturing ? <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ink-tertiary border-t-transparent" aria-hidden="true" /> : <Camera size={16} />}
              </button>
            ) : null}
            {onTogglePinnedThread ? (
              <button
                type="button"
                className={cn("ui-icon-button", pinnedThread ? "text-accent" : "")}
                onClick={onTogglePinnedThread}
                aria-label={pinnedThread ? "Unpin thread" : "Pin thread"}
                aria-pressed={pinnedThread}
                title={pinnedThread ? "Unpin this thread" : "Pin this thread to the sidebar"}
              >
                {pinnedThread ? <PinOff size={16} /> : <Pin size={16} />}
              </button>
            ) : null}
            {onOpenSplit ? (
              <button
                type="button"
                className={cn("ui-icon-button hidden lg:inline-flex", splitOpen ? "bg-ink/[0.08] text-ink" : "")}
                onClick={onOpenSplit}
                aria-label="Open in split pane"
                aria-pressed={splitOpen}
                title={splitOpen ? "Close the split pane" : "Open this thread in a split pane"}
              >
                <Columns2 size={16} />
              </button>
            ) : null}
            <button
              type="button"
              className="ui-icon-button"
              onClick={onOpenInspector}
              aria-label="Open inspector"
              title="Inspector: tool calls, file diffs, approvals, context"
            >
              <Activity size={16} />
            </button>
            <button
              type="button"
              className={cn("ui-icon-button", waitingApproval ? "text-warning" : "")}
              onClick={onOpenContext}
              aria-label="Context and compaction"
              title="Context and compaction"
            >
              <Database size={16} />
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={showToolCalls}
              aria-label="Show tool calls"
              title="Show tool calls"
              className="hidden h-8 items-center gap-1.5 rounded-full px-2 text-[12px] text-ink-secondary hover:bg-ink/[0.06] sm:inline-flex"
              onClick={onToggleShowTools}
            >
              <span>Tool calls</span>
              <span className={cn("relative h-4 w-7 rounded-full transition-colors", showToolCalls ? "bg-ink" : "bg-ink/25")} aria-hidden="true">
                <span
                  className={cn(
                    "absolute top-0.5 h-3 w-3 rounded-full bg-app transition-transform",
                    showToolCalls ? "translate-x-3.5 rtl:-translate-x-3.5" : "translate-x-0.5 rtl:-translate-x-0.5",
                  )}
                />
              </span>
            </button>
            <button type="button" className="ui-icon-button" onClick={onOpenSearch} aria-label="Search messages" title="Search messages (Ctrl+K)">
              <Search size={16} />
            </button>
            <button type="button" className="ui-icon-button" onClick={onExport} aria-label="Export thread" title="Export as Markdown">
              <Download size={16} />
            </button>
            <button type="button" className="ui-icon-button" onClick={onShare} aria-label="Share conversation" title="Share read-only link">
              <Share2 size={16} />
            </button>
            <button type="button" className="ui-icon-button" onClick={onNewThread} aria-label="New thread" title="New thread">
              <MessageSquarePlus size={16} />
            </button>
            <button
              type="button"
              className={cn("ui-icon-button", panelOpen ? "bg-ink/[0.08] text-ink" : "")}
              onClick={onTogglePanel}
              aria-label="Toggle bot panel"
              aria-pressed={panelOpen}
              title="Bot panel"
            >
              <PanelRight size={16} />
            </button>
          </div>
        ) : null}
      </header>

      {pinned ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline bg-card px-3 py-1.5 text-[12px] text-ink-secondary md:px-4">
          <Pin size={12} className="shrink-0 text-ink-tertiary" />
          <span className="min-w-0 flex-1 truncate">{pinned.content || "Attachment"}</span>
          <button type="button" className="ui-icon-button h-6 w-6" onClick={() => onPin(pinned)} aria-label="Unpin message" title="Unpin">
            <PinOff size={12} />
          </button>
        </div>
      ) : null}

      {handoffs.length > 0 ? (
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-hairline bg-card px-3 py-2 md:px-4" aria-label="Handoffs and delegations">
          {handoffs.map((h) => {
            const from = bots.find((b) => b.id === h.fromBotId)?.name ?? "Bot";
            const to = bots.find((b) => b.id === h.toBotId)?.name ?? "Bot";
            return (
              <div key={h.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                <span className="font-medium text-ink">{h.mode === "delegate" ? "Delegated" : "Handoff"}</span>
                <span className="min-w-0 flex-1 truncate text-ink-secondary">
                  {h.taskTitle ?? h.taskId.slice(0, 8)} · {from} → {to}
                  {h.result ? ` · ${h.result.slice(0, 80)}` : ""}
                </span>
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-[11px]",
                    h.status === "returned" ? "bg-success/15 text-success" : h.status === "failed" || h.status === "declined" ? "bg-danger/10 text-danger" : "bg-ink/[0.06] text-ink-secondary",
                  )}
                >
                  {HANDOFF_LABEL[h.status]}
                </span>
                {h.status === "offered" ? (
                  <>
                    <button type="button" className="ui-button ui-button-sm" onClick={() => onAcceptHandoff(h)}>
                      Accept
                    </button>
                    <button type="button" className="ui-button ui-button-sm" onClick={() => onDeclineHandoff(h)}>
                      Decline
                    </button>
                  </>
                ) : null}
                <button type="button" className="ui-button ui-button-sm" onClick={() => onOpenTask(h.taskId)}>
                  Open task
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto">
        {!bot || !thread ? (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-ink text-app">
              <Sparkles size={22} />
            </span>
            <h1 className="text-[20px] font-semibold tracking-[-0.01em] text-ink">
              {bot ? "No threads yet" : "Welcome to OpenCrew"}
            </h1>
            <p className="mt-1 max-w-[340px] text-[13px] text-ink-secondary">
              {bot ? "Start a new thread to talk to this bot." : "Create a bot in the sidebar, then start a conversation."}
            </p>
            {bot ? (
              <button type="button" className="ui-button ui-button-primary mt-4" onClick={onNewThread}>
                <MessageSquarePlus size={15} /> New thread
              </button>
            ) : null}
          </div>
        ) : visible.length === 0 ? (
          <div className="mx-auto flex h-full max-w-[45rem] flex-col items-center justify-center px-6 text-center">
            <Avatar name={bot.name} color={bot.avatarColor} size={56} />
            <h1 className="mt-3 text-[20px] font-semibold tracking-[-0.01em] text-ink">Chat with {bot.name}</h1>
            <p className="mt-1 max-w-[380px] text-[13px] text-ink-secondary">
              {bot.description || bot.role || "Send a message to start. Replies stream here as they arrive."}
            </p>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-[45rem] flex-col gap-4 px-4 py-6">
            {visible.map((m) => (
              <MessageItem
                key={m.id}
                message={m}
                bot={bot}
                showToolCalls={showToolCalls}
                highlight={highlightId === m.id}
                onEdit={onEdit}
                onBranch={onBranch}
                onRewind={onRewind}
                onPin={onPin}
                onReact={onReact}
                onSibling={onSibling}
                onRemoveQueued={onRemoveQueued}
                onDecideApproval={onDecideApproval}
                onSpeak={(mm) => {
                  if (!bot) return;
                  void speakMessage({ botId: bot.id, messageId: mm.id, text: mm.content, onError: (msg) => notify(msg) });
                }}
                speaking={speech.speakingId === m.id}
                speakingBusy={speech.loadingId === m.id}
                notify={notify}
              />
            ))}
            {busy || waitingApproval ? (
              <p className={cn("ps-1 text-[12px]", waitingApproval && !busy ? "text-warning" : "text-ink-tertiary")} role="status">
                {waitingApproval ? "Waiting for your approval on the card above." : `${bot.name} is working…`}
              </p>
            ) : null}
          </div>
        )}
      </div>

      {thread && threadFolder ? (
        <div className="flex shrink-0 items-center gap-2 border-t border-hairline bg-card px-3 py-1.5 text-[11.5px] text-ink-secondary md:px-4" aria-label="Task folder">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-start hover:bg-ink/[0.06]"
            onClick={onOpenThreadFolder}
            title={`${threadFolder.effectiveLabel} — ${threadFolder.effectivePath}`}
          >
            <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10.5px]", threadFolder.bound ? "bg-accent/15 text-accent" : "bg-ink/[0.06] text-ink-tertiary")}>
              {threadFolder.bound ? "Task folder" : "Working folder"}
            </span>
            <span className="min-w-0 truncate font-mono text-[11px] text-ink-tertiary">{threadFolder.effectivePath}</span>
          </button>
          <button type="button" className="ui-button ui-button-sm shrink-0" onClick={onOpenThreadFolder}>
            {threadFolder.bound ? "Change folder" : "Bind task folder"}
          </button>
        </div>
      ) : null}

      <Composer
        ref={composerRef}
        botId={bot?.id ?? ""}
        threadId={thread?.id ?? ""}
        busy={busy}
        disabled={!bot || !thread || !!bot.deletedAt}
        onSend={onSend}
        onStop={onStop}
        notify={notify}
      />

      {dragging ? (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-app/80 backdrop-blur-sm">
          <div className="rounded-2xl border-2 border-dashed border-accent-border bg-card px-6 py-4 text-[14px] font-medium text-ink">
            Drop files to attach
          </div>
        </div>
      ) : null}

      {costOpen && thread ? (
        <Modal title="Thread cost" subtitle={thread.title} onClose={() => setCostOpen(false)} wide>
          <div className="flex flex-col gap-3">
            {costError ? (
              <p className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
                {costError}
              </p>
            ) : null}
            {cost?.totals ? (
              <>
                <div className="grid gap-2 sm:grid-cols-4">
                  {[
                    ["Cost (USD)", `$${Number(cost.totals.costUsd ?? 0).toFixed(4)}`],
                    ["Tokens", String(cost.totals.tokens ?? 0)],
                    ["Calls", String(cost.totals.calls ?? 0)],
                    ["Unknown price", String(cost.totals.unknownCalls ?? 0)],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-xl border border-hairline bg-card px-3 py-2">
                      <div className="text-[11px] text-ink-tertiary">{label}</div>
                      <div className="text-[15px] font-semibold tabular-nums text-ink">{value}</div>
                    </div>
                  ))}
                </div>
                <p className="text-[12px] text-ink-secondary">
                  Status: <strong className="text-ink">{cost.totals.costLabel}</strong>. {cost.costNote}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    onClick={() => {
                      const a = document.createElement("a");
                      a.href = api.costExportUrl({ threadId: thread.id }, "csv");
                      a.download = "opencrew-thread-costs.csv";
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                    }}
                  >
                    <Download size={13} /> Export CSV
                  </button>
                  <button
                    type="button"
                    className="ui-button ui-button-sm"
                    onClick={() => {
                      const a = document.createElement("a");
                      a.href = api.costExportUrl({ threadId: thread.id }, "json");
                      a.download = "opencrew-thread-costs.json";
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                    }}
                  >
                    <Download size={13} /> Export JSON
                  </button>
                </div>
              </>
            ) : !costError ? (
              <p className="text-[12px] text-ink-tertiary">Loading usage…</p>
            ) : null}
            <div>
              <h3 className="mb-1.5 text-[12.5px] font-medium text-ink">Usage events in this thread</h3>
              {costEvents.length === 0 ? (
                <p className="text-[12px] text-ink-tertiary">No usage events are recorded for this thread yet.</p>
              ) : (
                <div className="max-h-[260px] overflow-auto rounded-lg border border-hairline">
                  <table className="w-full text-[12px]">
                    <thead className="sticky top-0 bg-card">
                      <tr className="text-ink-tertiary">
                        <th className="px-2 py-1 text-start font-normal">Time</th>
                        <th className="px-2 py-1 text-start font-normal">Model or tool</th>
                        <th className="px-2 py-1 text-end font-normal">Tokens</th>
                        <th className="px-2 py-1 text-end font-normal">Cost</th>
                        <th className="px-2 py-1 text-start font-normal">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {costEvents.map((ev: any) => (
                        <tr key={ev.id} className="border-t border-hairline/60">
                          <td className="whitespace-nowrap px-2 py-1 text-ink-tertiary">{new Date(ev.createdAt).toLocaleTimeString()}</td>
                          <td className="px-2 py-1 font-mono text-[11px] text-ink-secondary">{ev.kind === "tool" ? `tool:${ev.toolName}` : ev.model ?? "unknown"}</td>
                          <td className="px-2 py-1 text-end tabular-nums text-ink-secondary">{ev.tokens}</td>
                          <td className="px-2 py-1 text-end tabular-nums text-ink-secondary">${Number(ev.costUsd ?? 0).toFixed(4)}</td>
                          <td className="px-2 py-1 text-[11px] text-ink-tertiary">{ev.costLabel}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </Modal>
      ) : null}
    </section>
  );
}
