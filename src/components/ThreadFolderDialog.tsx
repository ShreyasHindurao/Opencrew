import { useState } from "react";
import { FolderOpen } from "lucide-react";
import type { ThreadFolderView } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";

export function ThreadFolderDialog({
  threadId,
  folder,
  hasProject,
  onClose,
  onChanged,
  notify,
}: {
  threadId: string;
  folder: ThreadFolderView | null;
  hasProject: boolean;
  onClose: () => void;
  onChanged: (folder: ThreadFolderView) => void;
  notify: (m: string) => void;
}) {
  const [kind, setKind] = useState<"project_task" | "bot_task" | "custom">("bot_task");
  const [customPath, setCustomPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function apply() {
    setBusy(true);
    setError("");
    try {
      const res = await api.setThreadFolder(threadId, { kind, path: kind === "custom" ? customPath.trim() : undefined });
      onChanged(res.folder);
      notify("Task folder bound to this thread");
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not bind the folder.");
    } finally {
      setBusy(false);
    }
  }

  async function clearBinding() {
    setBusy(true);
    setError("");
    try {
      const res = await api.clearThreadFolder(threadId);
      onChanged(res.folder);
      notify("Using the bot folder again");
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not clear the folder.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Task folder for this thread"
      subtitle="Tools in this thread work inside the bound folder first. The indicator above the composer shows the effective folder."
      onClose={onClose}
      footer={
        <>
          {folder?.bound ? (
            <button type="button" className="ui-button me-auto" onClick={() => void clearBinding()} disabled={busy}>
              Unbind
            </button>
          ) : null}
          <button type="button" className="ui-button" onClick={onClose}>
            Close
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={() => void apply()} disabled={busy || (kind === "project_task" && !hasProject)}>
            {busy ? "Saving…" : "Bind folder"}
          </button>
        </>
      }
    >
      {folder ? (
        <div className="mb-4 rounded-xl border border-hairline bg-card p-3 text-[12px]">
          <div className="flex items-center gap-2">
            <FolderOpen size={14} className="text-ink-tertiary" />
            <span className="font-medium text-ink">{folder.bound ? "Bound" : "Not bound"}</span>
          </div>
          <p className="mt-1 break-all font-mono text-[11.5px] text-ink-secondary" title={folder.effectivePath}>
            {folder.effectivePath}
          </p>
          <p className="mt-1 text-[11px] text-ink-tertiary">{folder.effectiveLabel}</p>
        </div>
      ) : null}
      {error ? <p className="mb-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p> : null}
      <div className="flex flex-col gap-2 text-[12px]">
        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-hairline p-2.5 hover:bg-ink/[0.03]">
          <input type="radio" name="thread-folder-kind" className="mt-0.5" checked={kind === "bot_task"} onChange={() => setKind("bot_task")} />
          <span>
            <span className="block font-medium text-ink">Bot task folder</span>
            <span className="block text-ink-tertiary">tasks/&lt;threadId&gt; inside the bot working folder. Best when the thread is not in a project.</span>
          </span>
        </label>
        <label className={`flex items-start gap-2 rounded-lg border border-hairline p-2.5 ${hasProject ? "cursor-pointer hover:bg-ink/[0.03]" : "opacity-60"}`}>
          <input type="radio" name="thread-folder-kind" className="mt-0.5" checked={kind === "project_task"} disabled={!hasProject} onChange={() => setKind("project_task")} />
          <span>
            <span className="block font-medium text-ink">Project task folder</span>
            <span className="block text-ink-tertiary">
              {hasProject ? "tasks/<threadId> inside the project folder. Bound files count as project work." : "This thread is not in a project yet. Add it from the Projects page first."}
            </span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-hairline p-2.5 hover:bg-ink/[0.03]">
          <input type="radio" name="thread-folder-kind" className="mt-0.5" checked={kind === "custom"} onChange={() => setKind("custom")} />
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-ink">Custom subfolder</span>
            <span className="block text-ink-tertiary">A relative folder inside the project folder (or the bot folder if the thread is not in a project).</span>
            {kind === "custom" ? (
              <input
                className="ui-input mt-2 h-8 py-1 text-[12px]"
                value={customPath}
                onChange={(e) => setCustomPath(e.target.value)}
                placeholder="reports/launch"
              />
            ) : null}
          </span>
        </label>
      </div>
      <p className="mt-3 text-[11px] text-ink-tertiary">
        Two threads cannot bind the same folder. Release a binding if another thread already uses the folder.
      </p>
    </Modal>
  );
}
