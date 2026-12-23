import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import type { InspectorThreadView, InspectorTurnDetail, InspectorTurnSummary } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Modal } from "./base";

type Tab = "overview" | "tools" | "files" | "approvals" | "context" | "artifacts" | "errors";

const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "tools", label: "Tool calls" },
  { id: "files", label: "Files / diffs" },
  { id: "approvals", label: "Approvals" },
  { id: "context", label: "Context" },
  { id: "artifacts", label: "Artifacts" },
  { id: "errors", label: "Errors" },
];

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function Pretty({ value }: { value: unknown }) {
  return (
    <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-app p-2 font-mono text-[11.5px] leading-[17px] text-ink-secondary">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function InspectorDialog({
  threadId,
  refreshKey,
  onClose,
  notify,
}: {
  threadId: string;
  refreshKey: number;
  onClose: () => void;
  notify: (m: string) => void;
}) {
  const [view, setView] = useState<InspectorThreadView | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<InspectorTurnDetail | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [loading, setLoading] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadThread = useCallback(
    async (before?: number) => {
      try {
        const res = await api.getThreadInspector(threadId, { limit: 10, before });
        const next = res.inspector;
        setView((cur) => {
          if (before && cur) {
            const seen = new Set(cur.turns.map((t) => t.messageId));
            return { ...next, turns: [...cur.turns, ...next.turns.filter((t) => !seen.has(t.messageId))] };
          }
          return next;
        });
        setSelectedId((cur) => {
          const all = before && view ? [...view.turns, ...next.turns] : next.turns;
          if (cur && all.some((t) => t.messageId === cur)) return cur;
          return next.turns[0]?.messageId ?? null;
        });
        setError(null);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not load the inspector.");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [threadId, view],
  );

  useEffect(() => {
    setLoading(true);
    void loadThread();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, refreshKey]);

  const loadDetail = useCallback(async (messageId: string) => {
    setLoadingDetail(true);
    try {
      const res = await api.getTurnInspector(messageId);
      setDetail(res.inspector);
      setError(null);
    } catch (err) {
      setDetail(null);
      setError(err instanceof ApiError ? err.message : "Could not load this turn.");
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail, refreshKey]);

  const turns: InspectorTurnSummary[] = view?.turns ?? [];

  async function loadOlder() {
    if (!view?.nextBefore) return;
    setLoadingMore(true);
    const before = view.nextBefore;
    try {
      const res = await api.getThreadInspector(threadId, { limit: 10, before });
      const next = res.inspector;
      setView((cur) => {
        if (!cur) return next;
        const seen = new Set(cur.turns.map((t) => t.messageId));
        return { ...cur, turns: [...cur.turns, ...next.turns.filter((t) => !seen.has(t.messageId))], hasMore: next.hasMore, nextBefore: next.nextBefore };
      });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not load older turns.");
    } finally {
      setLoadingMore(false);
    }
  }

  const counts: Record<Tab, number | null> = {
    overview: null,
    tools: detail ? detail.tools.length : null,
    files: detail ? detail.fileChanges.length : null,
    approvals: detail ? detail.approvals.length : null,
    context: null,
    artifacts: detail ? detail.artifacts.length : null,
    errors: detail ? detail.errors.length : null,
  };

  return (
    <Modal
      title="Inspector"
      subtitle="Real data for this thread: turn route and model, tool inputs and outputs, approvals, file diffs, context, artifacts and errors. Secrets are redacted."
      onClose={onClose}
      wide
    >
      <div className="flex flex-col gap-3">
        {error ? (
          <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {view ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-hairline bg-card px-3 py-2 text-[12px] text-ink-secondary">
            <span className="font-medium text-ink">{view.botName}</span>
            <span>{view.modelLabel || "No model"}</span>
            <span>{view.totals.tokens.toLocaleString()} tokens</span>
            <span>
              {view.totals.costUsd < 0.0001 ? `$${view.totals.costUsd.toFixed(6)}` : `$${view.totals.costUsd.toFixed(4)}`} est.
              {view.totals.unknownPricingCalls > 0 ? ` · ${view.totals.unknownPricingCalls} unpriced` : ""}
            </span>
            <span>{view.totals.toolCalls} tool calls</span>
            <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void loadThread()}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>
        ) : null}

        {loading ? (
          <p className="text-[13px] text-ink-tertiary">Loading inspector…</p>
        ) : turns.length === 0 ? (
          <div className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">
            No model turns yet. Send a message, then open the inspector again to see the tool calls, file diffs and approvals of each turn.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[200px_1fr]">
            <div className="flex max-h-[420px] flex-col gap-1.5 overflow-y-auto pe-1">
              {turns.map((t) => (
                <button
                  key={t.messageId}
                  type="button"
                  onClick={() => setSelectedId(t.messageId)}
                  className={cn(
                    "rounded-xl border px-2.5 py-2 text-start",
                    selectedId === t.messageId ? "border-accent-border bg-accent/10" : "border-hairline bg-card hover:bg-ink/[0.04]",
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        t.errorCount > 0 || t.status === "failed" ? "bg-danger" : t.approvalCount > 0 ? "bg-warning" : "bg-success",
                      )}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate text-[11px] text-ink-tertiary">{fmtTime(t.createdAt)}</span>
                  </div>
                  <div className="mt-1 line-clamp-2 text-[12px] text-ink">{t.preview || "(no text)"}</div>
                  <div className="mt-1 flex flex-wrap gap-x-2 text-[10.5px] text-ink-tertiary">
                    {t.model ? <span className="truncate">{t.model}</span> : null}
                    <span>{t.tokens} tok</span>
                    {t.toolCount > 0 ? <span>{t.toolCount} tools</span> : null}
                    {t.approvalCount > 0 ? <span>{t.approvalCount} approvals</span> : null}
                    {t.errorCount > 0 ? <span className="text-danger">{t.errorCount} errors</span> : null}
                  </div>
                </button>
              ))}
              {view?.hasMore ? (
                <button type="button" className="ui-button ui-button-sm" onClick={() => void loadOlder()} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Load older turns"}
                </button>
              ) : null}
            </div>

            <div className="min-w-0 rounded-xl border border-hairline bg-card p-3">
              {loadingDetail && !detail ? <p className="text-[12px] text-ink-tertiary">Loading turn…</p> : null}
              {detail ? (
                <>
                  <div className="mb-2 flex flex-wrap gap-1" role="tablist" aria-label="Inspector sections">
                    {TABS.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={tab === t.id}
                        className={cn(
                          "rounded-md px-2 py-1 text-[12px]",
                          tab === t.id ? "bg-ink text-app" : "text-ink-secondary hover:bg-ink/[0.06]",
                        )}
                        onClick={() => setTab(t.id)}
                      >
                        {t.label}
                        {counts[t.id] !== null ? ` (${counts[t.id]})` : ""}
                      </button>
                    ))}
                  </div>
                  {detail.redacted ? (
                    <p className="mb-2 flex items-center gap-1.5 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[11.5px] text-ink-tertiary">
                      <AlertTriangle size={12} /> Some values were redacted because they looked like secrets.
                    </p>
                  ) : null}

                  {tab === "overview" ? (
                    <div className="flex flex-col gap-2.5 text-[12px]">
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-ink-secondary">
                        <span>
                          Status: <span className={cn("font-medium", detail.turn.status === "failed" ? "text-danger" : "text-ink")}>{detail.turn.status}</span>
                        </span>
                        <span>Started: {fmtTime(detail.turn.createdAt)}</span>
                        {detail.turn.finishedAt ? <span>Finished: {fmtTime(detail.turn.finishedAt)}</span> : null}
                        <span>
                          Tokens: {detail.turn.promptTokens.toLocaleString()} in / {detail.turn.completionTokens.toLocaleString()} out
                        </span>
                      </div>
                      {detail.usage.length > 0 ? (
                        <div>
                          <div className="mb-1 text-[11.5px] font-medium text-ink-secondary">Model calls</div>
                          <ul className="flex flex-col gap-1">
                            {detail.usage.map((u, i) => (
                              <li key={i} className="flex flex-wrap gap-x-3 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[11.5px] text-ink-secondary">
                                <span className="font-mono text-ink">{u.model ?? "unknown model"}</span>
                                <span>{u.providerName ?? "provider"}</span>
                                <span>
                                  {u.promptTokens} in · {u.completionTokens} out{u.cachedTokens ? ` · ${u.cachedTokens} cached` : ""}
                                </span>
                                <span>
                                  {u.costKnown ? `$${u.costUsd.toFixed(6)} est.` : "price unknown"}
                                </span>
                                <span className="text-ink-tertiary">{u.purpose}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      <div>
                        <div className="mb-1 text-[11.5px] font-medium text-ink-secondary">Reply text</div>
                        <Pretty value={detail.turn.content || "(no text)"} />
                      </div>
                    </div>
                  ) : null}

                  {tab === "tools" ? (
                    detail.tools.length === 0 ? (
                      <p className="text-[12px] text-ink-tertiary">No tool calls in this turn.</p>
                    ) : (
                      <ul className="flex flex-col gap-2">
                        {detail.tools.map((t) => (
                          <li key={t.messageId} className="rounded-xl border border-hairline bg-app p-2.5">
                            <div className="flex flex-wrap items-center gap-2 text-[12px]">
                              <span className="font-mono font-medium text-ink">{t.toolName || "tool"}</span>
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[11px]",
                                  t.state === "error" ? "bg-danger/10 text-danger" : t.state === "done" ? "bg-success/15 text-success" : "bg-warning/15 text-warning",
                                )}
                              >
                                {t.state}
                              </span>
                              {t.durationMs !== null ? <span className="text-[11px] text-ink-tertiary">{t.durationMs} ms</span> : null}
                              <span className="ms-auto text-[11px] text-ink-tertiary">{fmtTime(t.createdAt)}</span>
                            </div>
                            {t.summary ? <p className="mt-1 text-[12px] text-ink-secondary">{t.summary}</p> : null}
                            {t.input ? (
                              <div className="mt-2">
                                <div className="mb-1 text-[11px] font-medium text-ink-tertiary">Input</div>
                                <Pretty value={t.input} />
                              </div>
                            ) : null}
                            {t.output ? (
                              <div className="mt-2">
                                <div className="mb-1 text-[11px] font-medium text-ink-tertiary">Output</div>
                                <Pretty value={t.output} />
                              </div>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}

                  {tab === "files" ? (
                    detail.fileChanges.length === 0 ? (
                      <p className="text-[12px] text-ink-tertiary">No file changes recorded in this turn.</p>
                    ) : (
                      <ul className="flex flex-col gap-2">
                        {detail.fileChanges.map((c) => (
                          <li key={c.id} className="rounded-xl border border-hairline bg-app p-2.5">
                            <div className="flex flex-wrap items-center gap-2 text-[12px]">
                              <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{c.action}</span>
                              <span className="break-all font-mono text-ink">{c.path}</span>
                              <span className="ms-auto text-[11px] text-ink-tertiary">{fmtTime(c.createdAt)}</span>
                            </div>
                            <div className="mt-1 flex flex-wrap gap-x-4 font-mono text-[10.5px] text-ink-tertiary">
                              <span>before: {c.beforeHash ? c.beforeHash.slice(0, 12) : "none"}</span>
                              <span>after: {c.afterHash ? c.afterHash.slice(0, 12) : "none"}</span>
                            </div>
                            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <div>
                                <div className="mb-1 text-[11px] font-medium text-ink-tertiary">Before</div>
                                <Pretty value={c.beforeContent ?? "(file did not exist)"} />
                              </div>
                              <div>
                                <div className="mb-1 text-[11px] font-medium text-ink-tertiary">After</div>
                                <Pretty value={c.afterContent ?? "(file removed)"} />
                              </div>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}

                  {tab === "approvals" ? (
                    detail.approvals.length === 0 ? (
                      <p className="text-[12px] text-ink-tertiary">No approval cards in this turn. Tools ran by policy or with an always-allow rule.</p>
                    ) : (
                      <ul className="flex flex-col gap-1.5">
                        {detail.approvals.map((a) => (
                          <li key={a.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-2.5 py-2 text-[12px]">
                            <span className="font-mono text-ink">{a.toolName}</span>
                            <span
                              className={cn(
                                "rounded-full px-2 py-0.5 text-[11px]",
                                a.decision === "allowed" ? "bg-success/15 text-success" : a.decision === "denied" ? "bg-danger/10 text-danger" : "bg-warning/15 text-warning",
                              )}
                            >
                              {a.decision}
                            </span>
                            <span className="text-ink-secondary">{a.note || "No note"}</span>
                            <span className="ms-auto text-[11px] text-ink-tertiary">
                              {fmtTime(a.createdAt)}
                              {a.decidedAt ? ` → ${fmtTime(a.decidedAt)}` : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}

                  {tab === "context" ? (
                    detail.context ? (
                      <div className="flex flex-col gap-2 text-[12px] text-ink-secondary">
                        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                          <div className="rounded-lg border border-hairline bg-app px-2.5 py-2">
                            <dt className="text-[11px] text-ink-tertiary">Model</dt>
                            <dd className="truncate text-ink">{detail.context.modelLabel}</dd>
                          </div>
                          <div className="rounded-lg border border-hairline bg-app px-2.5 py-2">
                            <dt className="text-[11px] text-ink-tertiary">Budget tokens</dt>
                            <dd className="text-ink">{detail.context.budgetTokens.toLocaleString()}</dd>
                          </div>
                          <div className="rounded-lg border border-hairline bg-app px-2.5 py-2">
                            <dt className="text-[11px] text-ink-tertiary">Reserve tokens</dt>
                            <dd className="text-ink">{detail.context.reserveTokens.toLocaleString()}</dd>
                          </div>
                          <div className="rounded-lg border border-hairline bg-app px-2.5 py-2">
                            <dt className="text-[11px] text-ink-tertiary">History tokens (est.)</dt>
                            <dd className="text-ink">{detail.context.estimatedHistoryTokens.toLocaleString()}</dd>
                          </div>
                          <div className="rounded-lg border border-hairline bg-app px-2.5 py-2">
                            <dt className="text-[11px] text-ink-tertiary">Messages</dt>
                            <dd className="text-ink">
                              {detail.context.messageCount} ({detail.context.protectedCount} protected)
                            </dd>
                          </div>
                        </dl>
                        {detail.context.summary ? (
                          <div>
                            <div className="mb-1 text-[11.5px] font-medium text-ink-secondary">
                              Latest compaction summary · {detail.context.summary.messageCount} messages · {detail.context.summary.tokens.toLocaleString()} tokens
                            </div>
                            <Pretty value={detail.context.summary.summary} />
                          </div>
                        ) : (
                          <p className="text-[12px] text-ink-tertiary">No compaction summary yet. Older history is sent in full until the budget is reached.</p>
                        )}
                      </div>
                    ) : (
                      <p className="text-[12px] text-ink-tertiary">No context data available for this thread.</p>
                    )
                  ) : null}

                  {tab === "artifacts" ? (
                    detail.artifacts.length === 0 ? (
                      <p className="text-[12px] text-ink-tertiary">No artifacts were produced in this turn.</p>
                    ) : (
                      <ul className="flex flex-col gap-1.5">
                        {detail.artifacts.map((a) => (
                          <li key={a.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-2.5 py-2 text-[12px]">
                            <span className="text-ink">{a.name}</span>
                            <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{a.kind}</span>
                            <span className="text-[11px] text-ink-tertiary">{fmtBytes(a.size)}</span>
                            <span className="ms-auto text-[11px] text-ink-tertiary">{fmtTime(a.createdAt)}</span>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}

                  {tab === "errors" ? (
                    detail.errors.length === 0 ? (
                      <p className="text-[12px] text-ink-tertiary">No errors in this turn.</p>
                    ) : (
                      <ul className="flex flex-col gap-1.5">
                        {detail.errors.map((e, i) => (
                          <li key={i} className="whitespace-pre-wrap break-words rounded-xl border border-danger/30 bg-danger/5 px-2.5 py-2 text-[12px] text-danger">
                            {e}
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                </>
              ) : !loadingDetail ? (
                <p className="text-[12px] text-ink-tertiary">Select a turn on the left.</p>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
