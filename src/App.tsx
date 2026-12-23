import { useCallback, useEffect, useRef, useState } from "react";
import { PanelRight, Plus, X } from "lucide-react";
import type {
  Bot,
  Department,
  Handoff,
  LayoutState,
  LayoutTab,
  MeResponse,
  Message,
  ModelConfigView,
  SearchHit,
  Thread,
  ThreadFolderView,
  ThreadModelSettings,
} from "../shared/types";
import { InboxView } from "@/components/InboxView";
import { WorkspaceView } from "@/components/WorkspaceView";
import { api, ApiError, setCsrfToken } from "@/lib/api";
import { cn } from "@/lib/cn";
import { BotDialog } from "@/components/BotDialog";
import { BotPanel } from "@/components/BotPanel";
import { BotPermissionsDialog } from "@/components/BotPermissionsDialog";
import { BotWizard } from "@/components/BotWizard";
import { InspectorDialog } from "@/components/InspectorDialog";
import { ChatView } from "@/components/ChatView";
import { ConfirmDialog } from "@/components/base";
import { ContextDialog } from "@/components/ContextDialog";
import { ThreadModelDialog } from "@/components/ThreadModelDialog";
import { modelRef, useModels } from "@/components/ModelPicker";
import { SettingsView } from "@/components/SettingsView";
import { SkillsView } from "@/components/SkillsView";
import { SearchDialog } from "@/components/SearchDialog";
import { ShareDialog } from "@/components/ShareDialog";
import { SharePage } from "@/components/SharePage";
import { Sidebar, type AppView } from "@/components/Sidebar";
import { RoomsView } from "@/components/RoomsView";
import { TasksView } from "@/components/TasksView";
import { OrgView } from "@/components/OrgView";
import { TimelineView } from "@/components/TimelineView";
import { BriefsView } from "@/components/BriefsView";
import { ProjectsView } from "@/components/ProjectsView";
import { ArtifactsView } from "@/components/ArtifactsView";
import { TeamFilesView } from "@/components/TeamFilesView";
import { ThreadFolderDialog } from "@/components/ThreadFolderDialog";
import { EnvironmentsView } from "@/components/EnvironmentsView";
import { KnowledgeView } from "@/components/KnowledgeView";
import { AutomationView } from "@/components/AutomationView";
import { AutonomyView } from "@/components/AutonomyView";

const SSE_TYPES = [
  "bot.created",
  "bot.updated",
  "bot.deleted",
  "thread.created",
  "thread.updated",
  "thread.deleted",
  "message.created",
  "message.updated",
  "message.delta",
  "message.deleted",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.stopped",
  "turn.queued",
  "turn.steer",
  "tool.started",
  "tool.completed",
  "policy.updated",
  "always_allow.updated",
  "bot.permissions_updated",
  "credentials.updated",
  "usage.updated",
  "usage.cap_blocked",
  "backups.updated",
  "backup.restored",
  "storage.updated",
  "presets.updated",
  "environments.updated",
  "knowledge.updated",
  "apps.updated",
  "automation.updated",
  "pause.updated",
  "runs.updated",
  "proactive.updated",
  "followup.updated",
  "proposals.updated",
  "hiring.updated",
  "eval.updated",
  "audit.updated",
  "bot.lifecycle",
  "channels.updated",
  "board.updated",
  "team.updated",
  "layout.updated",
  "inbox.updated",
  "notifications.updated",
  "botapi.updated",
  "screenshots.updated",
  "voice.updated",
  "dictation.updated",
  "remote.updated",
];

interface ConfirmState {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  action: () => Promise<void> | void;
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx < 0) return [...list, item];
  const copy = list.slice();
  copy[idx] = item;
  return copy;
}

function readSkin(): "midnight" | "daylight" {
  try {
    return localStorage.getItem("opencrew.skin") === "daylight" ? "daylight" : "midnight";
  } catch {
    return "midnight";
  }
}

function readShowTools(): boolean {
  try {
    return localStorage.getItem("opencrew.showToolCalls") === "1";
  } catch {
    return false;
  }
}

export default function App() {
  const path = window.location.pathname;
  if (path.startsWith("/share/")) {
    const token = decodeURIComponent(path.slice("/share/".length).split("/")[0] ?? "");
    return <SharePage token={token} />;
  }
  return <Workspace />;
}

function Workspace() {
  const [checking, setChecking] = useState(true);
  const [me, setMe] = useState<MeResponse | null>(null);

  useEffect(() => {
    api
      .me()
      .then((res) => {
        setMe(res);
        setCsrfToken(res.csrfToken);
      })
      .catch(() => setMe({ authenticated: false, needsSetup: false, csrfToken: null }))
      .finally(() => setChecking(false));
  }, []);

  if (checking) {
    return (
      <div className="flex h-full items-center justify-center bg-app text-[13px] text-ink-tertiary">Opening OpenCrew…</div>
    );
  }
  if (!me?.authenticated) {
    // In local mode we are always authenticated.
    setMe({ authenticated: true, needsSetup: false, csrfToken: null });
    return <Main />;
  }
  return <Main />;
}

function Main() {
  const [bots, setBots] = useState<Bot[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [pendingTurn, setPendingTurn] = useState(false);
  const [showToolCalls, setShowToolCalls] = useState(readShowTools);
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [modelConfig, setModelConfigState] = useState<ModelConfigView | null>(null);
  const [skin, setSkin] = useState<"midnight" | "daylight">(readSkin);
  const [toast, setToast] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [threadModelOpen, setThreadModelOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [threadSettings, setThreadSettings] = useState<ThreadModelSettings | null>(null);
  const { models, defaultModel: workspaceDefaultModel, reload: reloadModels } = useModels(true);
  const reloadModelsRef = useRef(reloadModels);
  reloadModelsRef.current = reloadModels;
  const [botDialog, setBotDialog] = useState<{ bot: Bot | null } | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [activeModelInfo, setActiveModelInfo] = useState<{ busy: boolean; activeModel: string | null; nextModel: string | null } | null>(null);
  const [modelTick, setModelTick] = useState(0);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [chiefOfferOpen, setChiefOfferOpen] = useState(false);
  const [chiefInstalling, setChiefInstalling] = useState(false);
  const [view, setView] = useState<AppView>(() => {
    const v = new URLSearchParams(window.location.search).get("view");
    const allowed: AppView[] = ["chat", "inbox", "workspace", "rooms", "tasks", "projects", "artifacts", "teamfiles", "computers", "knowledge", "automation", "autonomy", "org", "timeline", "briefs", "skills", "settings"];
    return v && (allowed as string[]).includes(v) ? (v as AppView) : "chat";
  });
  const [layout, setLayout] = useState<LayoutState | null>(null);
  const [inboxBadge, setInboxBadge] = useState(0);
  const [workspaceTick, setWorkspaceTick] = useState(0);
  const [pinnedThreads, setPinnedThreads] = useState<{ id: string; title: string; botId: string }[]>([]);
  const [mobileSplitOpen, setMobileSplitOpen] = useState(false);
  const layoutRef = useRef<LayoutState | null>(null);
  layoutRef.current = layout;
  const seenInboxRef = useRef<Set<string> | null>(null);
  const deepLinkRef = useRef<(link: Record<string, any>) => void>(() => undefined);
  const refreshInboxRef = useRef<(notifyBrowser?: boolean) => Promise<void>>(async () => undefined);
  const openThreadInChatRef = useRef<(botId: string, threadId: string) => Promise<void>>(async () => undefined);
  const [crewTick, setCrewTick] = useState(0);
  const [handoffs, setHandoffs] = useState<Handoff[]>([]);
  const [threadFolder, setThreadFolder] = useState<ThreadFolderView | null>(null);
  const [threadFolderOpen, setThreadFolderOpen] = useState(false);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const crewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selectedBotIdRef = useRef<string | null>(null);
  const threadIdRef = useRef<string | null>(null);
  const threadRef = useRef<Thread | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    selectedBotIdRef.current = selectedBotId;
  }, [selectedBotId]);
  useEffect(() => {
    threadIdRef.current = threadId;
  }, [threadId]);
  useEffect(() => {
    threadRef.current = thread;
  }, [thread]);

  useEffect(() => {
    document.documentElement.dataset.skin = skin;
    try {
      localStorage.setItem("opencrew.skin", skin);
    } catch {
      // ignore
    }
  }, [skin]);

  useEffect(() => {
    try {
      localStorage.setItem("opencrew.showToolCalls", showToolCalls ? "1" : "0");
    } catch {
      // ignore
    }
  }, [showToolCalls]);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2800);
  }, []);

  const bumpCrew = useCallback(() => {
    if (crewTimer.current) return;
    crewTimer.current = setTimeout(() => {
      crewTimer.current = null;
      setCrewTick((v) => v + 1);
    }, 200);
  }, []);

  const refreshInbox = useCallback(async (notifyBrowser = false) => {
    try {
      const [res, prefRes] = await Promise.all([api.listInbox("needs_you", 30), api.getNotificationPrefs().catch(() => null)]);
      setInboxBadge(res.counts.unreadNeedsYou);
      const prefs = prefRes?.preferences;
      if (seenInboxRef.current === null) {
        seenInboxRef.current = new Set(res.items.map((i) => i.id));
        return;
      }
      const seen = seenInboxRef.current;
      const fresh = res.items.filter((i) => !seen.has(i.id) && !i.read);
      for (const i of res.items) seen.add(i.id);
      if (!notifyBrowser || !fresh.length) return;
      if (!prefs?.browser || typeof Notification === "undefined" || Notification.permission !== "granted") return;
      if (isQuietNow(prefs.quietStart, prefs.quietEnd)) return;
      for (const item of fresh) {
        try {
          const n = new Notification(item.title, { body: item.body.slice(0, 160), tag: item.id, data: { deepLink: item.deepLink } });
          n.onclick = () => {
            window.focus();
            n.close();
            deepLinkRef.current(item.deepLink ?? {});
          };
        } catch {
          // Browser notifications may be blocked by the browser; inbox still updates.
        }
      }
    } catch {
      // Inbox refresh is best-effort; errors stay in the Inbox page.
    }
  }, []);
  refreshInboxRef.current = refreshInbox;

  const updateLayout = useCallback(
    async (patch: Partial<LayoutState>) => {
      try {
        const res = await api.saveLayout(patch);
        setLayout(res.layout);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not save the layout.");
      }
    },
    [notify],
  );

  const loadLayout = useCallback(async () => {
    try {
      const res = await api.getLayout();
      setLayout(res.layout);
    } catch {
      // Layout persistence is optional for the first render; defaults stay in memory.
    }
  }, []);

  useEffect(() => {
    const ids = layout?.pinnedThreadIds ?? [];
    if (ids.length === 0) {
      setPinnedThreads([]);
      return;
    }
    let cancelled = false;
    Promise.all(
      ids.map((id) =>
        api
          .getMessages(id)
          .then((res) => ({ id, title: res.thread.title, botId: res.thread.botId }))
          .catch(() => null),
      ),
    ).then((list) => {
      if (!cancelled) setPinnedThreads(list.filter((x): x is { id: string; title: string; botId: string } => Boolean(x)));
    });
    return () => {
      cancelled = true;
    };
  }, [layout?.pinnedThreadIds]);

  useEffect(() => {
    if (!layout?.splitPane) setMobileSplitOpen(false);
  }, [layout?.splitPane]);

  const loadHandoffs = useCallback(async (id: string) => {
    try {
      const res = await api.listHandoffs({ threadId: id });
      if (threadIdRef.current === id) setHandoffs(res.handoffs);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (threadId) void loadHandoffs(threadId);
    else setHandoffs([]);
  }, [threadId, crewTick, loadHandoffs]);

  const refreshThreadFolder = useCallback(async (id: string) => {
    try {
      const res = await api.getThreadFolder(id);
      if (threadIdRef.current === id) setThreadFolder(res.folder);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    setThreadFolder(null);
    setThreadFolderOpen(false);
    if (threadId) void refreshThreadFolder(threadId);
  }, [threadId, refreshThreadFolder]);

  useEffect(() => {
    api
      .listDepartments()
      .then((res) => setDepartments(res.departments))
      .catch(() => undefined);
  }, [crewTick]);

  useEffect(() => {
    reloadModelsRef.current?.();
  }, [crewTick]);

  useEffect(() => {
    if (!threadId) {
      setThreadSettings(null);
      return;
    }
    let cancelled = false;
    api
      .getThreadModelSettings(threadId)
      .then((res) => {
        if (!cancelled && threadIdRef.current === threadId) setThreadSettings(res.settings);
      })
      .catch(() => {
        if (!cancelled) setThreadSettings(null);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId]);

  const loadBots = useCallback(async () => {
    try {
      const res = await api.listBots({ hidden: true, archived: true, deleted: true });
      setBots(res.bots);
      return res.bots;
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load bots.");
      return [];
    }
  }, [notify]);

  const loadMessages = useCallback(async (id: string) => {
    try {
      const res = await api.getMessages(id);
      if (threadIdRef.current !== id) return;
      setMessages(res.messages);
      setThread(res.thread);
      setThreads((prev) => (prev.some((t) => t.id === res.thread.id) ? upsertById(prev, res.thread) : prev));
    } catch (err) {
      if (threadIdRef.current === id) notify(err instanceof ApiError ? err.message : "Could not load messages.");
    }
  }, [notify]);

  const selectThread = useCallback(
    async (id: string) => {
      setThreadId(id);
      threadIdRef.current = id;
      setHighlightId(null);
      await loadMessages(id);
    },
    [loadMessages],
  );

  const selectBot = useCallback(
    async (botId: string, knownBot?: Bot) => {
      setSelectedBotId(botId);
      selectedBotIdRef.current = botId;
      setMobileOpen(false);
      try {
        const res = await api.listThreads(botId);
        setThreads(res.threads);
        const first = res.threads.find((t) => !t.archived) ?? null;
        if (first) {
          await selectThread(first.id);
          return;
        }
        const bot = knownBot ?? bots.find((b) => b.id === botId);
        if (!bot?.deletedAt) {
          const created = await api.createThread(botId);
          setThreads([created.thread]);
          await selectThread(created.thread.id);
          return;
        }
        setThreadId(null);
        threadIdRef.current = null;
        setThread(null);
        setMessages([]);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not open the bot.");
      }
    },
    [bots, notify, selectThread],
  );

  // Initial load: bots, model config, and the first bot.
  const initialised = useRef(false);
  useEffect(() => {
    if (initialised.current) return;
    initialised.current = true;
    void (async () => {
      void loadLayout();
      void refreshInbox(false);
      api
        .modelConfig()
        .then((res) => setModelConfigState(res.config))
        .catch(() => undefined);
      const list = await loadBots();
      const params = new URLSearchParams(window.location.search);
      const threadParam = params.get("thread");
      const botParam = params.get("bot");
      if (threadParam) {
        try {
          const res = await api.getMessages(threadParam);
          const botId = botParam || res.thread.botId;
          setSelectedBotId(botId);
          selectedBotIdRef.current = botId;
          const tl = await api.listThreads(botId);
          setThreads(tl.threads);
          await selectThread(threadParam);
          return;
        } catch {
          // Fall back to the normal first-bot flow.
        }
      }
      const first = list.find((b) => !b.deletedAt && !b.archived && !b.hidden);
      const hasChief = list.some((b) => b.isChief && !b.deletedAt);
      if (!hasChief) {
        // No Chief yet: offer to install one (persists even if other bots exist).
        setChiefOfferOpen(true);
      }
      if (first) void selectBot(first.id);
    })();
  }, [loadBots, selectBot, loadLayout, refreshInbox]);

  // Server-sent events.
  useEffect(() => {
    const es = new EventSource("/api/events");
    const handlers: { type: string; fn: (e: Event) => void }[] = [];
    const on = (type: string, fn: (data: any) => void) => {
      const listener = (e: Event) => {
        let data: any = null;
        try {
          data = JSON.parse((e as MessageEvent).data);
        } catch {
          return;
        }
        fn(data);
      };
      es.addEventListener(type, listener);
      handlers.push({ type, fn: listener });
    };

    on("bot.created", (d) => d.bot && setBots((prev) => upsertById(prev, d.bot)));
    on("bot.updated", (d) => d.bot && setBots((prev) => upsertById(prev, d.bot)));
    on("bot.deleted", (d) => {
      if (!d.soft && d.id === selectedBotIdRef.current) {
        setSelectedBotId(null);
        setThreadId(null);
        setThread(null);
        setMessages([]);
        setThreads([]);
      }
      void loadBots();
    });

    on("thread.created", (d) => {
      if (d.thread.botId === selectedBotIdRef.current) setThreads((prev) => upsertById(prev, d.thread));
    });
    on("thread.updated", (d) => {
      if (d.thread.botId === selectedBotIdRef.current) setThreads((prev) => upsertById(prev, d.thread));
      if (d.thread.id === threadIdRef.current) {
        const leafChanged = d.thread.activeLeafId !== threadRef.current?.activeLeafId;
        setThread(d.thread);
        if (leafChanged) void loadMessages(d.thread.id);
      }
    });
    on("thread.deleted", (d) => {
      if (d.id === threadIdRef.current) {
        setThreadId(null);
        setThread(null);
        setMessages([]);
        if (selectedBotIdRef.current) void selectBot(selectedBotIdRef.current);
      }
      if (selectedBotIdRef.current) {
        api
          .listThreads(selectedBotIdRef.current)
          .then((res) => setThreads(res.threads))
          .catch(() => undefined);
      }
    });

    on("message.created", (d) => {
      if (d.message?.threadId === threadIdRef.current) void loadMessages(d.message.threadId);
    });
    on("message.updated", (d) => {
      const msg = d.message as Message | undefined;
      if (!msg || msg.threadId !== threadIdRef.current) return;
      setMessages((prev) => {
        if (!prev.some((m) => m.id === msg.id)) {
          void loadMessages(msg.threadId);
          return prev;
        }
        return prev.map((m) => (m.id === msg.id ? msg : m));
      });
    });
    on("message.delta", (d) => {
      if (d.threadId !== threadIdRef.current) return;
      setMessages((prev) => {
        if (!prev.some((m) => m.id === d.messageId)) {
          void loadMessages(d.threadId);
          return prev;
        }
        return prev.map((m) => (m.id === d.messageId ? { ...m, content: d.content } : m));
      });
    });
    on("message.deleted", (d) => {
      if (d.threadId !== threadIdRef.current) return;
      setMessages((prev) => prev.filter((m) => m.id !== d.id));
    });
    on("approval.requested", (d) => {
      bumpCrew();
      if (d.threadId === threadIdRef.current) void loadMessages(d.threadId);
    });
    on("approval.decided", (d) => {
      bumpCrew();
      if (d.threadId === threadIdRef.current) void loadMessages(d.threadId);
    });
    on("thread.model_settings", (d) => {
      if (d.threadId === threadIdRef.current && d.settings) setThreadSettings(d.settings as ThreadModelSettings);
      bumpCrew();
    });
    on("turn.started", () => setModelTick((v) => v + 1));
    on("turn.completed", (d) => {
      setPendingTurn(false);
      setModelTick((v) => v + 1);
      if (d.threadId === threadIdRef.current) void loadMessages(d.threadId);
    });
    on("turn.failed", (d) => {
      setPendingTurn(false);
      setModelTick((v) => v + 1);
      if (d.threadId === threadIdRef.current) void loadMessages(d.threadId);
    });
    on("turn.stopped", (d) => {
      setPendingTurn(false);
      setModelTick((v) => v + 1);
      if (d.threadId === threadIdRef.current) void loadMessages(d.threadId);
    });
    on("usage.cap_blocked", (d) => {
      notify(typeof d?.reason === "string" && d.reason ? `Usage cap: ${d.reason}` : "A usage cap stopped a model call.");
      bumpCrew();
    });
    on("thread.folder_updated", (d) => {
      if (d.threadId && d.threadId === threadIdRef.current) void refreshThreadFolder(d.threadId);
      bumpCrew();
    });
    on("folder.updated", () => {
      if (threadIdRef.current) void refreshThreadFolder(threadIdRef.current);
      bumpCrew();
    });
    on("inbox.updated", () => {
      void refreshInboxRef.current?.(true);
      setWorkspaceTick((v) => v + 1);
    });
    on("notifications.updated", () => {
      void refreshInboxRef.current?.(false);
    });
    on("screenshots.updated", (d) => {
      if (d?.threadId && d.threadId === threadIdRef.current) void loadMessages(d.threadId);
      bumpCrew();
    });
    on("layout.updated", (d) => {
      if (d?.layout) setLayout(d.layout as LayoutState);
    });
    for (const type of ["channels.updated", "board.updated", "team.updated", "botapi.updated", "voice.updated", "dictation.updated", "remote.updated"]) {
      on(type, () => setWorkspaceTick((v) => v + 1));
    }
    for (const type of [
      "room.created",
      "room.updated",
      "room.deleted",
      "room.message",
      "task.created",
      "task.updated",
      "task.reviewed",
      "handoff.created",
      "handoff.updated",
      "department.created",
      "department.updated",
      "department.deleted",
      "brief.created",
      "activity.created",
      "provider.created",
      "provider.updated",
      "provider.deleted",
      "provider.models_refreshed",
      "models.updated",
      "routing.updated",
      "decision.created",
      "mcp.updated",
      "skills.updated",
      "skills.imported",
      "bot.tools_updated",
      "context.compacted",
      "memory.updated",
      "memory.recalled",
      "memory.upkeep_done",
      "memory.upkeep_settings",
      "artifacts.updated",
      "projects.updated",
      "team_files.updated",
      "policy.updated",
      "always_allow.updated",
      "bot.permissions_updated",
      "credentials.updated",
      "usage.updated",
      "backups.updated",
      "backup.restored",
      "storage.updated",
      "presets.updated",
      "environments.updated",
      "knowledge.updated",
      "apps.updated",
      "automation.updated",
      "pause.updated",
      "runs.updated",
      "proactive.updated",
      "followup.updated",
      "proposals.updated",
      "hiring.updated",
      "eval.updated",
      "audit.updated",
      "bot.lifecycle",
      "turn.started",
    ]) {
      on(type, () => bumpCrew());
    }

    return () => {
      for (const h of handlers) es.removeEventListener(h.type, h.fn);
      void SSE_TYPES;
      es.close();
    };
  }, [loadBots, loadMessages, selectBot, bumpCrew, refreshThreadFolder]);

  // Global keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      } else if (e.altKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void newThread();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedBotId, threads, threadId]);

  const selectedBot = bots.find((b) => b.id === selectedBotId) ?? null;
  const busy = pendingTurn || messages.some((m) => m.status === "streaming");

  useEffect(() => {
    if (!threadId) {
      setActiveModelInfo(null);
      return;
    }
    let cancelled = false;
    api
      .getActiveModel(threadId)
      .then((res) => {
        if (!cancelled) setActiveModelInfo(res.active);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [threadId, busy, modelTick]);
  const modelName = (ref: string | null): string => (ref ? (models.find((m) => modelRef(m) === ref)?.displayName ?? ref) : "");
  const activeModelLabel = busy && activeModelInfo?.activeModel ? modelName(activeModelInfo.activeModel) : null;
  const activeThreadSettings = threadSettings && thread && threadSettings.threadId === thread.id ? threadSettings : null;
  const effectiveModelRef =
    activeThreadSettings?.model ?? thread?.modelOverride ?? selectedBot?.model ?? workspaceDefaultModel ?? modelConfig?.model ?? null;
  const modelLabel = effectiveModelRef
    ? (models.find((m) => modelRef(m) === effectiveModelRef)?.displayName ?? effectiveModelRef)
    : "No model";

  async function newThread() {
    if (!selectedBotId) return;
    try {
      const res = await api.createThread(selectedBotId);
      setThreads((prev) => upsertById(prev, res.thread));
      await selectThread(res.thread.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create a thread.");
    }
  }

  async function handleBotAction(bot: Bot, action: string) {
    if (action === "edit") {
      setBotDialog({ bot });
      return;
    }
    if (action === "delete") {
      setConfirm({
        title: `Delete ${bot.name}?`,
        message: "The bot moves to Trash. You can restore it from there. Its threads stay attached to it.",
        confirmLabel: "Delete bot",
        danger: true,
        action: async () => {
          await api.botAction(bot.id, "delete");
          await loadBots();
          notify("Bot moved to Trash");
        },
      });
      return;
    }
    if (action === "delete_permanent") {
      setConfirm({
        title: `Delete ${bot.name} permanently?`,
        message: "This removes the bot, its threads, messages and uploads. This cannot be undone.",
        confirmLabel: "Delete permanently",
        danger: true,
        action: async () => {
          await api.botAction(bot.id, "delete_permanent");
          if (selectedBotIdRef.current === bot.id) {
            setSelectedBotId(null);
            setThreadId(null);
            setThread(null);
            setMessages([]);
            setThreads([]);
          }
          await loadBots();
          notify("Bot deleted permanently");
        },
      });
      return;
    }
    try {
      const res = await api.botAction(bot.id, action);
      if (res.bot) setBots((prev) => upsertById(prev, res.bot!));
      else await loadBots();
      if (action === "duplicate") notify("Bot duplicated");
      if (action === "restore" && !selectedBotIdRef.current) void selectBot(bot.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "That action failed.");
    }
  }

  function deleteThread(t: Thread) {
    setConfirm({
      title: `Delete “${t.title}”?`,
      message: "This deletes the thread, its messages and its uploads. This cannot be undone.",
      confirmLabel: "Delete thread",
      danger: true,
      action: async () => {
        await api.deleteThread(t.id);
        setThreads((prev) => prev.filter((x) => x.id !== t.id));
        if (threadIdRef.current === t.id) {
          const rest = threads.filter((x) => x.id !== t.id && !x.archived);
          if (rest[0]) await selectThread(rest[0].id);
          else if (selectedBotIdRef.current) {
            const created = await api.createThread(selectedBotIdRef.current);
            setThreads((prev) => [...prev.filter((x) => x.id !== t.id), created.thread]);
            await selectThread(created.thread.id);
          } else {
            setThreadId(null);
            setThread(null);
            setMessages([]);
          }
        }
        notify("Thread deleted");
      },
    });
  }

  async function sendMessage(content: string, attachmentIds: string[], mode: "send" | "queue" | "steer") {
    if (!threadId) throw new Error("Select a thread first.");
    try {
      const res = await api.sendMessage(threadId, { content, attachmentIds, mode });
      if (mode !== "steer") {
        if (mode === "send") setPendingTurn(true);
        await loadMessages(threadId);
      }
      if (res.steered) notify("Instruction queued for the next step");
    } catch (err) {
      throw new Error(err instanceof ApiError ? err.message : "Could not send the message.");
    }
  }

  async function stopTurn() {
    if (!threadId) return;
    try {
      const res = await api.stopTurn(threadId);
      if (res.stopped) notify("Stopping the turn…");
      await loadMessages(threadId);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not stop the turn.");
    }
  }

  async function exportThread() {
    if (!threadId || !thread) return;
    try {
      const res = await api.exportThread(threadId);
      const blob = new Blob([res.markdown], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${thread.title.replace(/[^\w\- ]+/g, "").trim() || "thread"}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not export the thread.");
    }
  }

  const messageActions = {
    onEdit: async (m: Message, content: string) => {
      try {
        await api.editMessage(m.id, content);
        await loadMessages(m.threadId);
        notify("Saved as a new branch");
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not edit the message.");
        throw err;
      }
    },
    onBranch: async (m: Message) => {
      try {
        await api.branchMessage(m.id);
        await loadMessages(m.threadId);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not branch the message.");
      }
    },
    onRewind: async (m: Message) => {
      try {
        await api.rewindTo(m.id);
        await loadMessages(m.threadId);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not rewind.");
      }
    },
    onPin: async (m: Message) => {
      try {
        const res = await api.togglePin(m.id);
        setMessages((prev) => prev.map((x) => (x.id === res.message.id ? res.message : x)));
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not pin the message.");
      }
    },
    onReact: async (m: Message, emoji: string) => {
      try {
        const res = await api.toggleReaction(m.id, emoji);
        setMessages((prev) => prev.map((x) => (x.id === res.message.id ? res.message : x)));
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not add the reaction.");
      }
    },
    onSibling: async (m: Message, siblingId: string) => {
      try {
        await api.rewindTo(siblingId);
        await loadMessages(m.threadId);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not switch branch.");
      }
    },
    onRemoveQueued: async (m: Message) => {
      try {
        await api.removeQueued(m.threadId, m.id);
        setMessages((prev) => prev.filter((x) => x.id !== m.id));
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "Could not remove the queued message.");
      }
    },
  };

  async function openHit(hit: SearchHit) {
    if (hit.botId !== selectedBotIdRef.current) {
      setSelectedBotId(hit.botId);
      selectedBotIdRef.current = hit.botId;
      try {
        const res = await api.listThreads(hit.botId);
        setThreads(res.threads);
      } catch {
        // ignore
      }
    }
    setThreadId(hit.threadId);
    threadIdRef.current = hit.threadId;
    await loadMessages(hit.threadId);
    setHighlightId(hit.messageId);
    setTimeout(() => setHighlightId((cur) => (cur === hit.messageId ? null : cur)), 5000);
  }

  async function openThreadInChat(botId: string, targetThreadId: string) {
    try {
      setSelectedBotId(botId);
      selectedBotIdRef.current = botId;
      const res = await api.listThreads(botId);
      setThreads(res.threads);
      await selectThread(targetThreadId);
      setView("chat");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not open the thread.");
    }
  }
  openThreadInChatRef.current = openThreadInChat;

  async function openDeepLink(link: Record<string, any>) {
    if (!link) return;
    if (link.threadId) {
      let botId = typeof link.botId === "string" ? link.botId : "";
      if (!botId) {
        try {
          const res = await api.getMessages(String(link.threadId));
          botId = res.thread.botId;
        } catch {
          botId = "";
        }
      }
      if (botId) {
        await openThreadInChat(botId, String(link.threadId));
        return;
      }
    }
    const v = String(link.view ?? "inbox");
    if (v === "automation" || v === "autonomy" || v === "settings" || v === "rooms" || v === "inbox") {
      setView(v as AppView);
      return;
    }
    if (v === "tasks") {
      if (typeof link.taskId === "string" && link.taskId) setFocusTaskId(link.taskId);
      setView("tasks");
      return;
    }
    if (v === "chat") {
      setView("chat");
      return;
    }
    setView("inbox");
  }
  deepLinkRef.current = openDeepLink;

  async function togglePinThread() {
    if (!threadId || !layout) return;
    const pinned = layout.pinnedThreadIds.includes(threadId);
    try {
      const res = await api.pinThread(threadId, !pinned);
      setLayout(res.layout);
      notify(!pinned ? "Thread pinned to the sidebar" : "Thread unpinned");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not change the pin.");
    }
  }

  function addCurrentThreadTab() {
    if (!thread || !layout) return;
    const id = `thread:${thread.id}`;
    const existing = layout.tabs.find((t) => t.id === id);
    const tabs: LayoutTab[] = existing ? layout.tabs : [...layout.tabs, { id, type: "thread" as const, refId: thread.id, title: thread.title }].slice(-12);
    void updateLayout({ tabs, activeTabId: id });
  }

  async function activateTab(tab: LayoutTab) {
    void updateLayout({ activeTabId: tab.id });
    if (tab.type === "thread") {
      try {
        const res = await api.getMessages(tab.refId);
        await openThreadInChat(res.thread.botId, tab.refId);
      } catch (err) {
        notify(err instanceof ApiError ? err.message : "That tab's thread is no longer available.");
      }
    } else if (tab.type === "room") setView("rooms");
    else if (tab.type === "artifact") setView("artifacts");
    else if (tab.type === "inbox") setView("inbox");
    else if (tab.type === "inspector") setInspectorOpen(true);
  }

  function closeTab(id: string) {
    if (!layout) return;
    const tabs = layout.tabs.filter((t) => t.id !== id);
    const activeTabId = layout.activeTabId === id ? (tabs[0]?.id ?? null) : layout.activeTabId;
    void updateLayout({ tabs, activeTabId });
  }

  async function toggleSplitForThread() {
    if (!thread || !layout) return;
    const isOpen = layout.splitPane?.type === "thread" && layout.splitPane.refId === thread.id;
    await updateLayout({ splitPane: isOpen ? null : { type: "thread", refId: thread.id, title: thread.title } });
  }

  async function captureScreenshot() {
    if (!threadId) return;
    try {
      const res = await api.captureScreenshot(threadId, {});
      notify(res.screenshot?.sensitive ? "Screenshot added to chat. It can contain secrets or private data. Check it before you share." : "Screenshot added to chat.");
      await loadMessages(threadId);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not capture a screenshot.");
    }
  }

  function openTask(taskId: string) {
    setFocusTaskId(taskId);
    setView("tasks");
  }

  async function handleAcceptHandoff(h: Handoff) {
    try {
      await api.acceptHandoff(h.id);
      notify("Handoff accepted");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not accept the handoff.");
    } finally {
      if (threadIdRef.current) void loadHandoffs(threadIdRef.current);
    }
  }

  async function handleDeclineHandoff(h: Handoff) {
    try {
      await api.declineHandoff(h.id);
      notify("Handoff declined");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not decline the handoff.");
    } finally {
      if (threadIdRef.current) void loadHandoffs(threadIdRef.current);
    }
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-panel">
      <Sidebar
        view={view}
        onView={setView}
        bots={bots}
        selectedBotId={selectedBotId}
        threads={threads}
        threadId={threadId}
        onSelectBot={(id) => void selectBot(id)}
        onSelectThread={(id) => void selectThread(id)}
        onNewThread={() => void newThread()}
        onNewBot={() => setWizardOpen(true)}
        onDeleteThread={deleteThread}
        onBotAction={(bot, action) => void handleBotAction(bot, action)}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenModelSettings={() => setView("settings")}
        skin={skin}
        onToggleSkin={() => setSkin((s) => (s === "midnight" ? "daylight" : "midnight"))}
        mobileOpen={mobileOpen}
        onCloseMobile={() => setMobileOpen(false)}
        inboxUnread={inboxBadge}
        pinnedThreads={pinnedThreads}
      />

      <main className="flex min-w-0 flex-1 flex-col border-s border-edge">
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-hairline bg-panel px-2 py-1.5" aria-label="Workspace tabs">
          <div className="flex items-center gap-1">
            {(layout?.tabs ?? []).map((tab) => (
              <span
                key={tab.id}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[12px]",
                  layout?.activeTabId === tab.id ? "border-ink/30 bg-ink/[0.08] text-ink" : "border-hairline text-ink-secondary",
                )}
              >
                <button type="button" className="inline-flex max-w-[160px] items-center gap-1" onClick={() => void activateTab(tab)} title={`Open ${tab.title}`}>
                  <span className="truncate">{tab.title}</span>
                </button>
                <button type="button" className="rounded-full p-0.5 hover:bg-ink/10" onClick={() => closeTab(tab.id)} aria-label={`Close tab ${tab.title}`} title="Close tab">
                  <X size={11} />
                </button>
              </span>
            ))}
            {(layout?.tabs.length ?? 0) === 0 ? <span className="px-1 text-[11.5px] text-ink-tertiary">No saved tabs</span> : null}
          </div>
          {view === "chat" && thread && layout && !layout.tabs.some((t) => t.id === `thread:${thread.id}`) ? (
            <button type="button" className="ui-button ui-button-sm h-7 shrink-0" onClick={addCurrentThreadTab} title="Add the open thread as a tab">
              <Plus size={12} /> Tab
            </button>
          ) : null}
          {layout?.splitPane ? (
            <button type="button" className="ui-button ui-button-sm h-7 shrink-0 lg:hidden" onClick={() => setMobileSplitOpen(true)}>
              Split: {layout.splitPane.title}
            </button>
          ) : null}
          <span className="me-auto" />
          {layout ? (
            <label className="flex shrink-0 items-center gap-1 text-[11.5px] text-ink-tertiary" title="Pinned side panel (saved in your layout)">
              <PanelRight size={13} /> Panel
              <select
                className="ui-input h-7 w-auto py-0.5 text-[11.5px]"
                value={layout.pinnedPanel ?? ""}
                onChange={(e) => void updateLayout({ pinnedPanel: (e.target.value || null) as LayoutState["pinnedPanel"] })}
                aria-label="Pinned panel"
              >
                <option value="">Off</option>
                <option value="inbox">Inbox</option>
                <option value="team">Team board</option>
                <option value="artifacts">Artifacts</option>
                <option value="inspector">Inspector</option>
              </select>
            </label>
          ) : null}
        </div>
        <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
        {view === "chat" ? (
        <ChatView
          bots={bots}
          handoffs={handoffs}
          onAcceptHandoff={(h) => void handleAcceptHandoff(h)}
          onDeclineHandoff={(h) => void handleDeclineHandoff(h)}
          onOpenTask={openTask}
          bot={selectedBot}
          thread={thread}
          messages={messages}
          busy={busy}
          showToolCalls={showToolCalls}
          onToggleShowTools={() => setShowToolCalls((v) => !v)}
          modelLabel={modelLabel}
          activeModelLabel={activeModelLabel}
          onOpenInspector={() => setInspectorOpen(true)}
          panelOpen={panelOpen}
          onTogglePanel={() => setPanelOpen((v) => !v)}
          onOpenSearch={() => setSearchOpen(true)}
          onOpenMobileSidebar={() => setMobileOpen(true)}
          onNewThread={() => void newThread()}
          onRenameThread={async (title) => {
            if (!thread) return;
            try {
              const res = await api.updateThread(thread.id, { title });
              setThread(res.thread);
              setThreads((prev) => upsertById(prev, res.thread));
            } catch (err) {
              notify(err instanceof ApiError ? err.message : "Could not rename the thread.");
            }
          }}
          onExport={() => void exportThread()}
          onShare={() => setShareOpen(true)}
          onSend={sendMessage}
          onStop={() => void stopTurn()}
          onEdit={messageActions.onEdit}
          onBranch={messageActions.onBranch}
          onRewind={messageActions.onRewind}
          onPin={messageActions.onPin}
          onReact={messageActions.onReact}
          onSibling={messageActions.onSibling}
          onRemoveQueued={messageActions.onRemoveQueued}
          onDecideApproval={async (approvalId, decision) => {
            try {
              await api.decideApproval(approvalId, decision);
              notify(decision === "allow" ? "Allowed once. The turn continues." : "Denied. The bot gets the denial and continues.");
            } catch (err) {
              notify(err instanceof ApiError ? err.message : "Could not send the approval decision.");
            } finally {
              if (threadIdRef.current) void loadMessages(threadIdRef.current);
            }
          }}
          onOpenThreadModel={() => setThreadModelOpen(true)}
          onOpenContext={() => setContextOpen(true)}
          threadFolder={threadFolder}
          onOpenThreadFolder={() => setThreadFolderOpen(true)}
          highlightId={highlightId}
          notify={notify}
          activityTick={crewTick + workspaceTick}
          pinnedThread={Boolean(threadId && layout?.pinnedThreadIds.includes(threadId))}
          onTogglePinnedThread={() => void togglePinThread()}
          splitOpen={Boolean(thread && layout?.splitPane?.type === "thread" && layout.splitPane.refId === thread.id)}
          onOpenSplit={() => void toggleSplitForThread()}
          onCaptureScreenshot={captureScreenshot}
        />
        ) : view === "inbox" ? (
          <InboxView bots={bots} refreshKey={crewTick + workspaceTick} notify={notify} onOpenDeepLink={(link) => void openDeepLink(link)} />
        ) : view === "workspace" ? (
          <WorkspaceView bots={bots} refreshKey={crewTick + workspaceTick} notify={notify} initialTab={new URLSearchParams(window.location.search).get("tab") ?? undefined} />
        ) : view === "rooms" ? (
          <RoomsView bots={bots} refreshKey={crewTick} notify={notify} onOpenTask={openTask} />
        ) : view === "tasks" ? (
          <TasksView
            bots={bots}
            refreshKey={crewTick}
            notify={notify}
            focusTaskId={focusTaskId}
            onFocusHandled={() => setFocusTaskId(null)}
            onOpenThread={(botId, tid) => void openThreadInChat(botId, tid)}
          />
        ) : view === "projects" ? (
          <ProjectsView bots={bots} refreshKey={crewTick} notify={notify} onOpenThread={(botId, tid) => void openThreadInChat(botId, tid)} />
        ) : view === "artifacts" ? (
          <ArtifactsView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "teamfiles" ? (
          <TeamFilesView bots={bots} departments={departments} refreshKey={crewTick} notify={notify} />
        ) : view === "org" ? (
          <OrgView bots={bots} refreshKey={crewTick} notify={notify} onBotsChanged={loadBots} />
        ) : view === "timeline" ? (
          <TimelineView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "skills" ? (
          <SkillsView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "settings" ? (
          <SettingsView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "computers" ? (
          <EnvironmentsView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "knowledge" ? (
          <KnowledgeView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "automation" ? (
          <AutomationView bots={bots} refreshKey={crewTick} notify={notify} />
        ) : view === "autonomy" ? (
          <AutonomyView bots={bots} refreshKey={crewTick} notify={notify} onBotsChanged={loadBots} />
        ) : (
          <BriefsView bots={bots} refreshKey={crewTick} notify={notify} onOpenThread={(botId, tid) => void openThreadInChat(botId, tid)} />
        )}
        </div>
        {layout?.splitPane ? (
          <SplitContent
            pane={layout.splitPane}
            bots={bots}
            refreshKey={crewTick + workspaceTick}
            notify={notify}
            mobileOpen={mobileSplitOpen}
            onCloseMobile={() => setMobileSplitOpen(false)}
            onClose={() => void updateLayout({ splitPane: null })}
            onOpenThread={(botId, tid) => {
              setMobileSplitOpen(false);
              void openThreadInChat(botId, tid);
            }}
            onOpenDeepLink={(link) => void openDeepLink(link)}
            onInspector={() => setInspectorOpen(true)}
          />
        ) : null}
        </div>
      </main>

      {layout?.pinnedPanel ? (
        <aside className="hidden w-[340px] shrink-0 flex-col overflow-hidden border-s border-edge bg-panel lg:flex" aria-label="Pinned panel">
          <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2">
            <span className="text-[13px] font-medium text-ink">
              {layout.pinnedPanel === "inbox" ? "Inbox" : layout.pinnedPanel === "team" ? "Team board" : layout.pinnedPanel === "artifacts" ? "Artifacts" : "Inspector"}
            </span>
            <span className="me-auto" />
            <button type="button" className="ui-button ui-button-sm" onClick={() => void updateLayout({ pinnedPanel: null })}>
              Unpin
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {layout.pinnedPanel === "inbox" ? <InboxView bots={bots} refreshKey={crewTick + workspaceTick} notify={notify} onOpenDeepLink={(link) => void openDeepLink(link)} compact /> : null}
            {layout.pinnedPanel === "team" ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <WorkspaceView bots={bots} refreshKey={crewTick + workspaceTick} notify={notify} initialTab="board" />
              </div>
            ) : null}
            {layout.pinnedPanel === "artifacts" ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <ArtifactsView bots={bots} refreshKey={crewTick} notify={notify} />
              </div>
            ) : null}
            {layout.pinnedPanel === "inspector" ? (
              <div className="flex flex-col gap-2 p-3 text-[12.5px] text-ink-secondary">
                <p>Inspector shows tool calls, file diffs, approvals and context for the open thread.</p>
                {thread ? (
                  <button type="button" className="ui-button ui-button-sm w-fit" onClick={() => setInspectorOpen(true)}>
                    Open inspector for this thread
                  </button>
                ) : (
                  <p className="text-ink-tertiary">Open a thread first.</p>
                )}
              </div>
            ) : null}
          </div>
        </aside>
      ) : view === "chat" && panelOpen && selectedBot ? (
        <BotPanel
          bot={selectedBot}
          defaultModel={workspaceDefaultModel ?? modelConfig?.model ?? ""}
          onUpdate={async (patch) => {
            try {
              const res = await api.updateBot(selectedBot.id, patch);
              setBots((prev) => upsertById(prev, res.bot));
              notify("Bot saved");
            } catch (err) {
              notify(err instanceof ApiError ? err.message : "Could not save the bot.");
              throw err;
            }
          }}
          onSetModel={async (model) => {
            try {
              const res = await api.setBotModel(selectedBot.id, model);
              setBots((prev) => upsertById(prev, res.bot));
              setModelTick((v) => v + 1);
              notify(busy ? "Model saved. The running turn keeps its model; the next turn uses the new one." : "Model saved. It applies from the next turn.");
            } catch (err) {
              notify(err instanceof ApiError ? err.message : "Could not save the model.");
              throw err;
            }
          }}
          onAction={(action) => void handleBotAction(selectedBot, action)}
          notify={notify}
          onClose={() => setPanelOpen(false)}
          busy={busy}
          activeModelLabel={activeModelLabel}
          onOpenPermissions={() => setPermissionsOpen(true)}
          onOpenModelSettings={() => {
            if (thread && selectedBot) setThreadModelOpen(true);
            else setView("settings");
          }}
        />
      ) : null}

      {wizardOpen ? (
        <BotWizard
          onClose={() => setWizardOpen(false)}
          notify={notify}
          onCreated={(bot) => {
            setWizardOpen(false);
            setBots((prev) => upsertById(prev, bot));
            setView("chat");
            void (async () => {
              await loadBots();
              await selectBot(bot.id, bot);
            })();
          }}
        />
      ) : null}

      {chiefOfferOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-[460px] rounded-2xl border border-hairline bg-card p-6 shadow-xl">
            <h2 className="text-[18px] font-semibold text-ink">Set up your Chief bot?</h2>
            <p className="mt-2 text-[13px] text-ink-secondary">
              The Chief is your CEO bot. It plans goals, delegates work to other bots, and can propose hiring new bots for a use case. It comes with instructions and 3 skills already added.
            </p>
            <p className="mt-2 text-[12px] text-ink-tertiary">
              You can agree now, or cancel and do it manually later from the sidebar.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="ui-button"
                disabled={chiefInstalling}
                onClick={() => {
                  setChiefOfferOpen(false);
                }}
              >
                Cancel, I'll do it manually
              </button>
              <button
                type="button"
                className="ui-button ui-button-primary"
                disabled={chiefInstalling}
                onClick={async () => {
                  setChiefInstalling(true);
                  try {
                    const res = await api.installChief({ name: "Atlas" });
                    setBots((prev) => upsertById(prev, res.chief));
                    setChiefOfferOpen(false);
                    setView("chat");
                    await loadBots();
                    await selectBot(res.chief.id, res.chief);
                    notify("Chief bot is ready. It can now plan, delegate and hire.");
                  } catch (err) {
                    notify(err instanceof ApiError ? err.message : "Could not create the Chief bot.");
                  } finally {
                    setChiefInstalling(false);
                  }
                }}
              >
                {chiefInstalling ? "Creating…" : "Agreed, create Chief bot"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {permissionsOpen && selectedBot ? (
        <BotPermissionsDialog
          bot={selectedBot}
          threadId={thread?.id ?? null}
          onClose={() => setPermissionsOpen(false)}
          notify={notify}
          onChanged={() => setModelTick((v) => v + 1)}
        />
      ) : null}
      {inspectorOpen && thread ? (
        <InspectorDialog threadId={thread.id} refreshKey={crewTick} onClose={() => setInspectorOpen(false)} notify={notify} />
      ) : null}
      {searchOpen ? <SearchDialog onClose={() => setSearchOpen(false)} onOpenHit={(hit) => void openHit(hit)} /> : null}
      {threadModelOpen && thread && selectedBot ? (
        <ThreadModelDialog
          threadId={thread.id}
          bot={selectedBot}
          onClose={() => setThreadModelOpen(false)}
          onSaved={(settings) => {
            setThreadSettings(settings);
            reloadModels();
          }}
          notify={notify}
        />
      ) : null}
      {contextOpen && thread ? (
        <ContextDialog threadId={thread.id} refreshKey={crewTick} onClose={() => setContextOpen(false)} notify={notify} />
      ) : null}
      {threadFolderOpen && thread ? (
        <ThreadFolderDialog
          threadId={thread.id}
          folder={threadFolder}
          hasProject={Boolean(thread.projectId)}
          onClose={() => setThreadFolderOpen(false)}
          onChanged={(folder) => {
            setThreadFolder(folder);
            notify(folder.bound ? "Task folder bound" : "Task folder cleared");
          }}
          notify={notify}
        />
      ) : null}
      {shareOpen && thread ? (
        <ShareDialog threadId={thread.id} threadTitle={thread.title} onClose={() => setShareOpen(false)} notify={notify} />
      ) : null}
      {botDialog ? (
        <BotDialog
          bot={botDialog.bot}
          onClose={() => setBotDialog(null)}
          onSaved={(bot) => {
            setBots((prev) => upsertById(prev, bot));
            setBotDialog(null);
            if (!botDialog.bot) {
              notify(`${bot.name} created`);
              void selectBot(bot.id);
            } else {
              notify("Bot saved");
            }
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title={confirm.title}
          message={confirm.message}
          confirmLabel={confirm.confirmLabel}
          danger={confirm.danger}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const action = confirm.action;
            setConfirm(null);
            void Promise.resolve(action()).catch((err) => {
              notify(err instanceof ApiError ? err.message : "That action failed.");
            });
          }}
        />
      ) : null}

      {toast ? (
        <div
          className="fixed bottom-5 left-1/2 z-[70] -translate-x-1/2 rounded-full border border-hairline bg-menu px-4 py-2 text-[13px] text-ink shadow-lg animate-fade-in"
          role="status"
          aria-live="polite"
        >
          {toast}
        </div>
      ) : null}
    </div>
  );
}

function isQuietNow(start?: string, end?: string): boolean {
  if (!start || !end || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return false;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  const s = sh * 60 + sm;
  const e = eh * 60 + em;
  if (s === e) return false;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

function SplitContent({
  pane,
  bots,
  refreshKey,
  notify,
  mobileOpen,
  onCloseMobile,
  onClose,
  onOpenThread,
  onOpenDeepLink,
  onInspector,
}: {
  pane: NonNullable<LayoutState["splitPane"]>;
  bots: Bot[];
  refreshKey: number;
  notify: (m: string) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onClose: () => void;
  onOpenThread: (botId: string, threadId: string) => void;
  onOpenDeepLink: (link: Record<string, any>) => void;
  onInspector: () => void;
}) {
  return (
    <aside
      className={cn(
        "flex-col overflow-hidden border-s border-edge bg-panel",
        mobileOpen ? "fixed inset-y-0 end-0 z-40 flex w-[min(380px,100vw)] shadow-2xl" : "hidden",
        "lg:static lg:z-auto lg:flex lg:w-[360px] lg:shrink-0 lg:shadow-none",
      )}
      aria-label="Split pane"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{pane.title}</span>
        <button type="button" className="ui-button ui-button-sm" onClick={mobileOpen ? onCloseMobile : onClose}>
          {mobileOpen ? "Hide" : "Close split"}
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {pane.type === "thread" ? <SplitThread threadId={pane.refId} refreshKey={refreshKey} onOpenThread={onOpenThread} /> : null}
        {pane.type === "artifact" ? <SplitArtifact artifactId={pane.refId} notify={notify} /> : null}
        {pane.type === "inbox" ? <InboxView bots={bots} refreshKey={refreshKey} notify={notify} onOpenDeepLink={onOpenDeepLink} compact /> : null}
        {pane.type === "inspector" ? (
          <div className="p-3 text-[12.5px] text-ink-secondary">
            <p className="mb-2">Open the inspector from the chat header to see tool calls, file diffs and approvals for the active thread.</p>
            <button type="button" className="ui-button ui-button-sm" onClick={onInspector}>
              Open inspector
            </button>
          </div>
        ) : null}
        {pane.type === "room" ? <div className="p-3 text-[12.5px] text-ink-secondary">Rooms open on the Rooms page. Use the Rooms link in the sidebar.</div> : null}
      </div>
    </aside>
  );
}

function SplitThread({ threadId, refreshKey, onOpenThread }: { threadId: string; refreshKey: number; onOpenThread: (botId: string, threadId: string) => void }) {
  const [data, setData] = useState<{ thread: Thread; messages: Message[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getMessages(threadId)
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load the thread.");
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, refreshKey]);
  if (error) return <p className="p-3 text-[12.5px] text-danger">{error}</p>;
  if (!data) return <p className="p-3 text-[12.5px] text-ink-tertiary">Loading thread…</p>;
  const msgs = data.messages.filter((m) => (m.kind === "text" || m.kind === "attachment") && m.content.trim());
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
      <div className="flex shrink-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink-tertiary">{data.thread.title}</span>
        <button type="button" className="ui-button ui-button-sm" onClick={() => onOpenThread(data.thread.botId, data.thread.id)}>
          Open in chat
        </button>
      </div>
      {msgs.length === 0 ? <p className="text-[12px] text-ink-tertiary">No messages yet.</p> : null}
      {msgs.map((m) => (
        <div
          key={m.id}
          className={cn(
            "rounded-xl border border-hairline px-2.5 py-2 text-[12.5px] whitespace-pre-wrap break-words",
            m.role === "user" ? "bg-inset text-ink-secondary" : "bg-card text-ink",
          )}
        >
          <div className="mb-0.5 text-[10.5px] uppercase tracking-wide text-ink-tertiary">{m.role}</div>
          {m.screenshots?.length ? <div className="mb-1 text-[11px] text-ink-tertiary">{m.screenshots.length} screenshot(s)</div> : null}
          {m.content.length > 1200 ? `${m.content.slice(0, 1200)}…` : m.content}
        </div>
      ))}
    </div>
  );
}

function SplitArtifact({ artifactId, notify }: { artifactId: string; notify: (m: string) => void }) {
  const [art, setArt] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getArtifact(artifactId)
      .then((res: any) => {
        if (!cancelled) {
          setArt(res?.artifact ?? res);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load the artifact.");
      });
    return () => {
      cancelled = true;
    };
  }, [artifactId]);
  if (error) return <p className="p-3 text-[12.5px] text-danger">{error}</p>;
  if (!art) return <p className="p-3 text-[12.5px] text-ink-tertiary">Loading artifact…</p>;
  const mime = String(art.mime ?? "");
  const id = String(art.id ?? artifactId);
  const url = `/api/artifacts/${encodeURIComponent(id)}/download`;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
      <div className="break-words text-[13px] font-medium text-ink">{art.name}</div>
      <div className="text-[11.5px] text-ink-tertiary">
        {mime || "unknown type"} · {Number(art.size ?? 0)} bytes
      </div>
      {mime.startsWith("image/") ? (
        <a href={`${url}?inline=1`} target="_blank" rel="noreferrer">
          <img src={`${url}?inline=1`} alt={art.name} className="w-full rounded-lg border border-hairline object-contain" />
        </a>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <a className="ui-button ui-button-sm" href={url} download>
          Download
        </a>
        <button
          type="button"
          className="ui-button ui-button-sm"
          onClick={() =>
            navigator.clipboard
              .writeText(`${window.location.origin}${url}`)
              .then(() => notify("Artifact link copied"))
              .catch(() => notify("Could not copy the link."))
          }
        >
          Copy link
        </button>
      </div>
    </div>
  );
}
