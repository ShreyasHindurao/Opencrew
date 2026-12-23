import { useCallback, useEffect, useState } from "react";
import { Database, RefreshCw } from "lucide-react";
import type { ContextInfo } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";

export function ContextDialog({
  threadId,
  refreshKey,
  onClose,
  notify,
}: {
  threadId: string;
  refreshKey: number;
  onClose: () => void;
  notify: (msg: string) => void;
}) {
  const [info, setInfo] = useState<ContextInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.getContext(threadId);
      setInfo(res.context);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load the context meter.");
    }
  }, [threadId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function compact() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.compactThread(threadId);
      setInfo(res.context);
      notify("Older messages were summarized. Pinned and recent messages stay in the prompt.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not compact the conversation.");
    } finally {
      setBusy(false);
    }
  }

  const used = info?.estimatedHistoryTokens ?? 0;
  const budget = info?.budgetTokens ?? 0;
  const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0;

  return (
    <Modal
      title="Context and compaction"
      subtitle="How much of the model window this conversation uses, and what older detail was summarized."
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="ui-button" onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={() => void compact()} disabled={busy || !info}>
            {busy ? "Compacting…" : "Compact now"}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {error ? (
          <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {!info ? (
          <p className="text-[13px] text-ink-tertiary">Loading context…</p>
        ) : (
          <>
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[12px] text-ink-secondary">
                <span className="flex items-center gap-1.5">
                  <Database size={13} /> {info.modelLabel || "No model selected"}
                </span>
                <span className="tabular-nums">
                  about {used.toLocaleString()} / {budget.toLocaleString()} tokens ({pct}%)
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-ink/[0.08]" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Context use">
                <div className={`h-full rounded-full ${pct > 85 ? "bg-danger" : pct > 65 ? "bg-warning" : "bg-ink"}`} style={{ width: `${Math.max(3, pct)}%` }} />
              </div>
              <p className="mt-2 text-[12px] text-ink-tertiary">
                Output reserve: about {info.reserveTokens.toLocaleString()} tokens. History messages stored: {info.messageCount}. Old messages are
                summarized with the helper model when the prompt is over budget. Pinned messages and the {info.protectedCount} most recent messages stay
                as raw text.
              </p>
            </div>

            <div>
              <h3 className="mb-1.5 text-[13px] font-medium text-ink">Protected items</h3>
              <p className="text-[12px] text-ink-secondary">
                Pinned messages, the current task message and the last {info.protectedCount} messages never enter a compaction summary. They stay in
                the prompt until you unpin them or they fall out of the recent window.
              </p>
            </div>

            <div>
              <h3 className="mb-1.5 text-[13px] font-medium text-ink">Stored summary</h3>
              {info.summary ? (
                <div className="rounded-xl border border-hairline bg-card p-3">
                  <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-tertiary">
                    <span className="font-mono">{info.summary.id}</span>
                    <span>{info.summary.messageCount} older messages</span>
                    <span>{info.summary.tokens} tokens</span>
                    <span>{new Date(info.summary.createdAt).toLocaleString()}</span>
                    <span>{info.summary.model === "trim-fallback" ? "local trim fallback" : `model ${info.summary.model}`}</span>
                  </div>
                  <p className="mb-2 text-[11px] text-ink-tertiary">
                    Source messages: <span className="font-mono">{info.summary.sourceStartMessageId ?? "?"}</span> to{" "}
                    <span className="font-mono">{info.summary.sourceEndMessageId ?? "?"}</span>. This summary is a compressed record, not raw user facts.
                    Older detail left the prompt.
                  </p>
                  <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset p-2.5 font-sans text-[12px] leading-[18px] text-ink-secondary">
                    {info.summary.summary}
                  </pre>
                </div>
              ) : (
                <p className="text-[12px] text-ink-tertiary">No compaction summary yet. Older messages leave the prompt only after compaction.</p>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
