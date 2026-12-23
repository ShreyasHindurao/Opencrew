import { useEffect, useRef, useState } from "react";
import {
  Anchor,
  Archive,
  Copy,
  Eye,
  EyeOff,
  Mail,
  MailOpen,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Settings2,
  Sun,
  Trash2,
  LogOut,
  Pencil,
  X,
  MessagesSquare,
  Users,
  ListChecks,
  Network,
  Activity,
  BookOpen,
  Sunrise,
  FolderKanban,
  Boxes,
  FolderOpen,
  Monitor,
  Database,
  CalendarClock,
  Gauge,
  Inbox,
  LayoutGrid,
} from "lucide-react";
import type { Bot, Thread } from "../../shared/types";
import { cn } from "@/lib/cn";
import { Avatar } from "./base";

export type AppView = "chat" | "inbox" | "workspace" | "rooms" | "tasks" | "org" | "timeline" | "briefs" | "skills" | "settings" | "projects" | "artifacts" | "teamfiles" | "computers" | "knowledge" | "automation" | "autonomy";

const NAV_ITEMS: { view: AppView; label: string; icon: React.ReactNode }[] = [
  { view: "inbox", label: "Inbox", icon: <Inbox size={15} /> },
  { view: "chat", label: "Chats", icon: <MessagesSquare size={15} /> },
  { view: "workspace", label: "Workspace", icon: <LayoutGrid size={15} /> },
  { view: "rooms", label: "Rooms", icon: <Users size={15} /> },
  { view: "tasks", label: "Tasks", icon: <ListChecks size={15} /> },
  { view: "projects", label: "Projects", icon: <FolderKanban size={15} /> },
  { view: "artifacts", label: "Artifacts", icon: <Boxes size={15} /> },
  { view: "teamfiles", label: "Team Files", icon: <FolderOpen size={15} /> },
  { view: "computers", label: "Computers", icon: <Monitor size={15} /> },
  { view: "knowledge", label: "Knowledge", icon: <Database size={15} /> },
  { view: "automation", label: "Automation", icon: <CalendarClock size={15} /> },
  { view: "autonomy", label: "Autonomy", icon: <Gauge size={15} /> },
  { view: "org", label: "Organization", icon: <Network size={15} /> },
  { view: "timeline", label: "Activity", icon: <Activity size={15} /> },
  { view: "briefs", label: "Morning brief", icon: <Sunrise size={15} /> },
  { view: "skills", label: "Skills", icon: <BookOpen size={15} /> },
  { view: "settings", label: "Settings", icon: <Settings2 size={15} /> },
];

export function Sidebar({
  view,
  onView,
  bots,
  selectedBotId,
  threads,
  threadId,
  onSelectBot,
  onSelectThread,
  onNewThread,
  onNewBot,
  onDeleteThread,
  onBotAction,
  onOpenSearch,
  onOpenModelSettings,
  skin,
  onToggleSkin,
  mobileOpen,
  onCloseMobile,
  inboxUnread = 0,
  pinnedThreads = [],
}: {
  view: AppView;
  inboxUnread?: number;
  pinnedThreads?: { id: string; title: string; botId: string }[];
  onView: (view: AppView) => void;
  bots: Bot[];
  selectedBotId: string | null;
  threads: Thread[];
  threadId: string | null;
  onSelectBot: (botId: string) => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  onNewBot: () => void;
  onDeleteThread: (thread: Thread) => void;
  onBotAction: (bot: Bot, action: string) => void;
  onOpenSearch: () => void;
  onOpenModelSettings: () => void;
  skin: "midnight" | "daylight";
  onToggleSkin: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}) {
  const [menu, setMenu] = useState<{ bot: Bot; x: number; y: number } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const active = bots.filter((b) => !b.deletedAt && !b.archived && !b.hidden);
  const archived = bots.filter((b) => !b.deletedAt && b.archived && !b.hidden);
  const hidden = bots.filter((b) => !b.deletedAt && b.hidden && !b.archived);
  const trashed = bots.filter((b) => b.deletedAt);

  function openMenu(bot: Bot, e: React.MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - 230));
    const y = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 320));
    setMenu({ bot, x, y });
  }

  function renderBotRow(bot: Bot, opts: { muted?: boolean } = {}) {
    const isSelected = bot.id === selectedBotId;
    return (
      <div key={bot.id}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => {
            onSelectBot(bot.id);
            onCloseMobile();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelectBot(bot.id);
              onCloseMobile();
            }
          }}
          className={cn(
            "group/row relative flex cursor-pointer items-center gap-2.5 rounded-lg p-2 transition-colors",
            isSelected ? "bg-ink/[0.08]" : "hover:bg-ink/[0.06]",
            opts.muted ? "opacity-60" : "",
          )}
        >
          <Avatar name={bot.name} color={bot.avatarColor} size={36} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[14px] font-medium leading-5 text-ink">{bot.name}</span>
              {bot.pinned ? <Pin size={11} className="shrink-0 text-ink-tertiary" aria-label="Pinned" /> : null}
            </div>
            {bot.role ? <div className="truncate text-[12px] leading-4 text-ink-tertiary">{bot.role}</div> : null}
          </div>
          {bot.unread ? <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-label="Unread" /> : null}
          <button
            type="button"
            className="ui-icon-button h-7 w-7 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 touch:opacity-100"
            onClick={(e) => openMenu(bot, e)}
            aria-label={`Actions for ${bot.name}`}
            title="More"
          >
            <MoreHorizontal size={15} />
          </button>
        </div>
        {isSelected && !opts.muted ? (
          <div className="mb-1 ms-6 mt-0.5 flex flex-col gap-0.5 border-s border-hairline ps-2">
            {threads
              .filter((t) => !t.archived)
              .map((t) => (
                <div
                  key={t.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    onSelectThread(t.id);
                    onCloseMobile();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectThread(t.id);
                      onCloseMobile();
                    }
                  }}
                  className={cn(
                    "group/thread flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] leading-[18px]",
                    t.id === threadId ? "bg-ink/[0.08] text-ink" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
                  )}
                >
                  <MessageSquare size={13} className="shrink-0 text-ink-tertiary" />
                  <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  {t.unread && t.id !== threadId ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-label="Unread" /> : null}
                  {t.pinned ? <Pin size={11} className="shrink-0 text-ink-tertiary" aria-label="Pinned" /> : null}
                  <button
                    type="button"
                    className="ui-icon-button h-6 w-6 opacity-0 group-focus-within/thread:opacity-100 group-hover/thread:opacity-100 touch:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteThread(t);
                    }}
                    aria-label={`Delete thread ${t.title}`}
                    title="Delete thread"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            {threads.filter((t) => !t.archived).length === 0 ? (
              <span className="px-2 py-1 text-[12px] text-ink-tertiary">No threads yet.</span>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const menuItems: { label: string; icon: React.ReactNode; action: string; danger?: boolean }[] = menu
    ? menu.bot.deletedAt
      ? [
          { label: "Restore", icon: <RotateCcw size={15} />, action: "restore" },
          { label: "Delete permanently", icon: <Trash2 size={15} />, action: "delete_permanent", danger: true },
        ]
      : menu.bot.archived
        ? [
            { label: "Unarchive", icon: <Archive size={15} />, action: "archive" },
            { label: "Delete bot", icon: <Trash2 size={15} />, action: "delete", danger: true },
          ]
        : menu.bot.hidden
          ? [
              { label: "Unhide", icon: <Eye size={15} />, action: "hide" },
              { label: "Delete bot", icon: <Trash2 size={15} />, action: "delete", danger: true },
            ]
          : [
              { label: menu.bot.pinned ? "Unpin" : "Pin", icon: menu.bot.pinned ? <PinOff size={15} /> : <Pin size={15} />, action: "pin" },
              {
                label: menu.bot.unread ? "Mark read" : "Mark unread",
                icon: menu.bot.unread ? <MailOpen size={15} /> : <Mail size={15} />,
                action: "unread",
              },
              { label: "Duplicate", icon: <Copy size={15} />, action: "duplicate" },
              { label: "Edit bot", icon: <Pencil size={15} />, action: "edit" },
              { label: "Hide", icon: <EyeOff size={15} />, action: "hide" },
              { label: "Archive", icon: <Archive size={15} />, action: "archive" },
              { label: "Delete bot", icon: <Trash2 size={15} />, action: "delete", danger: true },
            ]
    : [];

  return (
    <>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-scrim md:hidden" onClick={onCloseMobile} aria-hidden="true" /> : null}
      <aside
        className={cn(
          "flex h-full w-[280px] shrink-0 flex-col bg-panel",
          "max-md:fixed max-md:inset-y-0 max-md:start-0 max-md:z-40 max-md:transition-transform",
          mobileOpen ? "max-md:translate-x-0" : "max-md:-translate-x-full rtl:max-md:translate-x-full",
        )}
        aria-label="Sidebar"
      >
        <div className="flex items-center gap-1 px-3 pb-1 pt-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-ink text-app" aria-hidden="true">
            <Anchor size={16} />
          </span>
          <span className="me-auto text-[15px] font-semibold tracking-[-0.01em] text-ink">OpenCrew</span>
          <button type="button" className="ui-icon-button" onClick={onOpenSearch} aria-label="Search messages" title="Search messages (Ctrl+K)">
            <Search size={16} />
          </button>
          <button type="button" className="ui-icon-button md:hidden" onClick={onCloseMobile} aria-label="Close sidebar" title="Close">
            <X size={16} />
          </button>
        </div>
        <nav className="flex flex-col gap-0.5 px-2 pb-2 pt-1" aria-label="Sections">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.view}
              type="button"
              onClick={() => {
                onView(item.view);
                onCloseMobile();
              }}
              aria-current={view === item.view ? "page" : undefined}
              className={cn(
                "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-[13px] transition-colors",
                view === item.view ? "bg-ink/[0.08] font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
              )}
            >
              {item.icon}
              <span className="flex-1 truncate text-start">{item.label}</span>
              {item.view === "inbox" && inboxUnread > 0 ? (
                <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-white" aria-label={`${inboxUnread} unread needs you`}>
                  {inboxUnread > 99 ? "99+" : inboxUnread}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
        <div className="px-3 pb-2">
          <button type="button" className="ui-button w-full" onClick={onNewBot}>
            <Plus size={16} />
            New bot
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {pinnedThreads.length > 0 ? (
            <div className="mb-2">
              <div className="mb-1 flex items-center gap-1 px-2 pt-1 text-[13px] text-ink-secondary">
                <Pin size={12} /> Pinned
              </div>
              <div className="flex flex-col gap-0.5">
                {pinnedThreads.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      onSelectThread(t.id);
                      onCloseMobile();
                    }}
                    className={cn(
                      "flex h-8 w-full items-center gap-2 rounded-md px-2 text-start text-[13px] transition-colors",
                      t.id === threadId ? "bg-ink/[0.08] text-ink" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
                    )}
                    title={t.title}
                  >
                    <Pin size={12} className="shrink-0 text-ink-tertiary" />
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          <div className="mb-1 flex items-center justify-between px-2 pt-1">
            <span className="text-[13px] text-ink-secondary">Bots</span>
          </div>
          <div className="flex flex-col gap-0.5">
            {active.length === 0 ? (
              <p className="px-2 py-3 text-[13px] text-ink-tertiary">No bots yet. Create one to start.</p>
            ) : (
              active.map((b) => renderBotRow(b))
            )}
            {active.length > 0 && selectedBotId && !active.some((b) => b.id === selectedBotId) ? (
              // Keep the selected bot visible if it lives in another section.
              bots.filter((b) => b.id === selectedBotId).map((b) => renderBotRow(b))
            ) : null}
          </div>

          {archived.length > 0 ? (
            <div className="mt-3">
              <button type="button" className="flex w-full items-center gap-1 px-2 py-1 text-start text-[12px] text-ink-tertiary hover:text-ink" onClick={() => setShowArchived((v) => !v)} aria-expanded={showArchived}>
                Archived bots ({archived.length})
              </button>
              {showArchived ? <div className="flex flex-col gap-0.5">{archived.map((b) => renderBotRow(b, { muted: true }))}</div> : null}
            </div>
          ) : null}
          {hidden.length > 0 ? (
            <div className="mt-1">
              <button type="button" className="flex w-full items-center gap-1 px-2 py-1 text-start text-[12px] text-ink-tertiary hover:text-ink" onClick={() => setShowHidden((v) => !v)} aria-expanded={showHidden}>
                Hidden bots ({hidden.length})
              </button>
              {showHidden ? <div className="flex flex-col gap-0.5">{hidden.map((b) => renderBotRow(b, { muted: true }))}</div> : null}
            </div>
          ) : null}
          {trashed.length > 0 ? (
            <div className="mt-1">
              <button type="button" className="flex w-full items-center gap-1 px-2 py-1 text-start text-[12px] text-ink-tertiary hover:text-ink" onClick={() => setShowTrash((v) => !v)} aria-expanded={showTrash}>
                Trash ({trashed.length})
              </button>
              {showTrash ? <div className="flex flex-col gap-0.5">{trashed.map((b) => renderBotRow(b, { muted: true }))}</div> : null}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-1 border-t border-hairline px-2 py-2">
          <button type="button" className="ui-icon-button" onClick={onToggleSkin} aria-label={skin === "midnight" ? "Switch to light theme" : "Switch to dark theme"} title={skin === "midnight" ? "Light theme" : "Dark theme"}>
            {skin === "midnight" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button type="button" className="ui-icon-button" onClick={onOpenModelSettings} aria-label="Settings" title="Settings">
            <Settings2 size={16} />
          </button>
        </div>
      </aside>

      {menu ? (
        <div ref={menuRef} className="menu-surface fixed w-[200px]" style={{ left: menu.x, top: menu.y }} role="menu" aria-label={`Actions for ${menu.bot.name}`}>
          {menuItems.map((item) => (
            <button
              key={item.action}
              type="button"
              role="menuitem"
              className={cn("menu-row", item.danger ? "text-danger" : "")}
              onClick={() => {
                const bot = menu.bot;
                setMenu(null);
                onBotAction(bot, item.action);
              }}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}
