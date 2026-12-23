import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { Bot as BotType } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

type Tab = "runs" | "proactive" | "proposals" | "hiring" | "lifecycle" | "evals" | "analytics" | "audit";

const TABS: { id: Tab; label: string }[] = [
  { id: "runs", label: "Run receipts" },
  { id: "proactive", label: "Proactive & follow-ups" },
  { id: "proposals", label: "Improvement proposals" },
  { id: "hiring", label: "Hiring" },
  { id: "lifecycle", label: "Lifecycle" },
  { id: "evals", label: "Evaluation lab" },
  { id: "analytics", label: "Analytics" },
  { id: "audit", label: "Audit log" },
];

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function fmt(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

function usd(n: number | null | undefined): string {
  const v = Number(n) || 0;
  return `$${v.toFixed(4)}`;
}

function Card({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-hairline bg-card p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-medium text-ink">{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

function JsonBox({ value }: { value: unknown }) {
  if (value === null || value === undefined || value === "") return <span className="text-ink-tertiary">—</span>;
  return <pre className="max-h-48 overflow-auto rounded-lg border border-hairline bg-app p-2 text-[11px] text-ink-secondary">{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre>;
}

function downloadExport(exp: any) {
  try {
    const blob = new Blob([exp.content], { type: exp.mime || "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = exp.filename || "export.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

export function AutonomyView({ bots, refreshKey, notify, onBotsChanged }: { bots: BotType[]; refreshKey: number; notify: (message: string) => void; onBotsChanged?: () => unknown }) {
  const [tab, setTab] = useState<Tab>("runs");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const run = useCallback(
    async (key: string, fn: () => Promise<void>, ok?: string) => {
      setBusy(key);
      setError("");
      try {
        await fn();
        if (ok) notify(ok);
      } catch (err) {
        const message = errMsg(err, "The action failed.");
        setError(message);
        notify(message);
      } finally {
        setBusy(null);
      }
    },
    [notify],
  );
  const activeBots = bots.filter((b) => !b.deletedAt && !b.archived);

  // ── Run receipts ─────────────────────────────────────────
  const [runs, setRuns] = useState<any[]>([]);
  const [runTotal, setRunTotal] = useState(0);
  const [runFilter, setRunFilter] = useState({ status: "", triggerType: "", q: "" });
  const [runDetail, setRunDetail] = useState<any>(null);
  const loadRuns = useCallback(async () => {
    const res = await api.listRuns({ status: runFilter.status || undefined, triggerType: runFilter.triggerType || undefined, q: runFilter.q || undefined });
    setRuns(res.runs);
    setRunTotal(res.total);
  }, [runFilter]);

  // ── Proactive & follow-ups ───────────────────────────────
  const [rules, setRules] = useState<any[]>([]);
  const [followUps, setFollowUps] = useState<any[]>([]);
  const [ruleForm, setRuleForm] = useState({ botId: "", name: "", prompt: "", intervalMinutes: 60, timezone: "UTC", quietStart: "", quietEnd: "", maxActionsPerDay: 6, budgetUsdPerDay: "" });
  const [followForm, setFollowForm] = useState({ botId: "", title: "", note: "", dueAt: "" });
  const loadProactive = useCallback(async () => {
    const [r, f] = await Promise.all([api.listProactiveRules(), api.listFollowUps({})]);
    setRules(r.rules);
    setFollowUps(f.followUps);
  }, []);

  // ── Proposals ────────────────────────────────────────────
  const [proposals, setProposals] = useState<any[]>([]);
  const [proposalDetail, setProposalDetail] = useState<any>(null);
  const [proposalForm, setProposalForm] = useState({ kind: "soul", botId: "", title: "", rationale: "", afterText: "", expectedBenefit: "", risk: "" });
  const loadProposals = useCallback(async () => {
    const res = await api.listProposals({});
    setProposals(res.proposals);
  }, []);

  // ── Hiring ───────────────────────────────────────────────
  const [hiring, setHiring] = useState<any[]>([]);
  const [hiringForm, setHiringForm] = useState({ name: "", role: "", reason: "", soulDraft: "", suggestedModel: "", tools: "", monthlyBudgetUsd: 0, needsEnvironment: false, needsBrowser: false });
  const [hiringDetail, setHiringDetail] = useState<any>(null);
  const loadHiring = useCallback(async () => {
    const res = await api.listHiring({});
    setHiring(res.proposals);
  }, []);

  // ── Lifecycle ────────────────────────────────────────────
  const [lifeBotId, setLifeBotId] = useState("");
  const [lifecycle, setLifecycle] = useState<any>(null);
  const [offboard, setOffboard] = useState<any>(null);
  const [transferForm, setTransferForm] = useState({ toBotId: "", managerBotId: "" });
  const [lifeConfirm, setLifeConfirm] = useState("");
  const loadLifecycle = useCallback(async (botId: string) => {
    if (!botId) {
      setLifecycle(null);
      setOffboard(null);
      return;
    }
    const [lc, off] = await Promise.all([api.botLifecycle(botId), api.botOffboardPreview(botId)]);
    setLifecycle(lc);
    setOffboard(off);
  }, []);

  // ── Evaluations ──────────────────────────────────────────
  const [suites, setSuites] = useState<any[]>([]);
  const [evalSuiteId, setEvalSuiteId] = useState("");
  const [suiteDetail, setSuiteDetail] = useState<any>(null);
  const [evalRuns, setEvalRuns] = useState<any[]>([]);
  const [evalRunDetail, setEvalRunDetail] = useState<any>(null);
  const [suiteForm, setSuiteForm] = useState({ name: "", description: "" });
  const [caseForm, setCaseForm] = useState({ name: "", prompt: "", checks: "[]", rubric: "", allowedTools: "read_file, write_file, list_files" });
  const [evalForm, setEvalForm] = useState({ botId: "", model: "", judgeModel: "", maxTurns: 4, budgetTokens: 20000 });
  const [ratings, setRatings] = useState<Record<string, { rating: number; note: string }>>({});
  const [compareSelection, setCompareSelection] = useState<string[]>([]);
  const [compareResult, setCompareResult] = useState<any>(null);
  const loadEvals = useCallback(async () => {
    const [s, r] = await Promise.all([api.listEvalSuites(), api.listEvalRuns({})]);
    setSuites(s.suites);
    setEvalRuns(r.runs);
  }, []);
  const loadSuite = useCallback(async (id: string) => {
    if (!id) {
      setSuiteDetail(null);
      return;
    }
    const res = await api.getEvalSuite(id);
    setSuiteDetail(res.suite);
  }, []);

  // ── Analytics ────────────────────────────────────────────
  const [windowHours, setWindowHours] = useState(168);
  const [overview, setOverview] = useState<any>(null);
  const [series, setSeries] = useState<any>(null);
  const loadAnalytics = useCallback(async () => {
    const to = Date.now();
    const from = to - windowHours * 3_600_000;
    const [o, t] = await Promise.all([api.analyticsOverview({ from, to }), api.analyticsTimeseries({ from, to, bucket: windowHours <= 48 ? "hour" : "day" })]);
    setOverview(o);
    setSeries(t);
  }, [windowHours]);

  // ── Audit ────────────────────────────────────────────────
  const [auditEntries, setAuditEntries] = useState<any[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditIntegrity, setAuditIntegrity] = useState<any>(null);
  const [auditFilter, setAuditFilter] = useState({ q: "", actor: "", action: "" });
  const [auditDetail, setAuditDetail] = useState<any>(null);
  const loadAudit = useCallback(async () => {
    const [list, integ] = await Promise.all([api.listAudit({ q: auditFilter.q || undefined, actor: auditFilter.actor || undefined, action: auditFilter.action || undefined }), api.auditIntegrity()]);
    setAuditEntries(list.entries);
    setAuditTotal(list.total);
    setAuditIntegrity(integ);
  }, [auditFilter]);

  const loadAll = useCallback(async () => {
    await Promise.all([
      loadRuns().catch(() => undefined),
      loadProactive().catch(() => undefined),
      loadProposals().catch(() => undefined),
      loadHiring().catch(() => undefined),
      loadEvals().catch(() => undefined),
      loadAnalytics().catch(() => undefined),
      loadAudit().catch(() => undefined),
    ]);
  }, [loadRuns, loadProactive, loadProposals, loadHiring, loadEvals, loadAnalytics, loadAudit]);

  useEffect(() => {
    void loadAll();
  }, [refreshKey, loadAll]);
  useEffect(() => {
    void loadSuite(evalSuiteId).catch(() => undefined);
  }, [evalSuiteId, loadSuite, refreshKey]);
  useEffect(() => {
    void loadLifecycle(lifeBotId).catch(() => undefined);
  }, [lifeBotId, loadLifecycle, refreshKey]);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-[18px] font-semibold text-ink">Autonomy</h1>
          <p className="text-[12px] text-ink-tertiary">Run receipts, proactive work, proposals, hiring, lifecycle, evaluations, analytics and the audit log.</p>
        </div>
        <button type="button" className="ui-button" onClick={() => run("refresh", loadAll)}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {TABS.map((t) => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} className={`rounded-lg px-3 py-1.5 text-[12px] ${tab === t.id ? "bg-ink text-app" : "border border-hairline bg-card text-ink-secondary hover:bg-app"}`}>
            {t.label}
          </button>
        ))}
      </div>
      {error ? <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">{error}</p> : null}

      {tab === "runs" ? (
        <>
          <Card title={`Run receipts (${runTotal})`} actions={<button type="button" className="ui-button ui-button-sm" onClick={() => run("prune", async () => { const res = await api.pruneRuns(); notify(`Removed ${res.removed} old receipt(s).`); await loadRuns(); })}>Prune expired</button>}>
            <p className="mb-2 text-[11px] text-ink-tertiary">Each automated or chat run has an immutable receipt and an append-only log file. Cost is an estimate from the price table, labelled on each run.</p>
            <div className="mb-3 grid gap-2 sm:grid-cols-4">
              <input className="ui-input" placeholder="Search trigger or error" value={runFilter.q} onChange={(e) => setRunFilter({ ...runFilter, q: e.target.value })} />
              <select className="ui-input" value={runFilter.status} onChange={(e) => setRunFilter({ ...runFilter, status: e.target.value })}>
                <option value="">All statuses</option>
                <option value="running">running</option>
                <option value="done">done</option>
                <option value="failed">failed</option>
                <option value="cancelled">cancelled</option>
              </select>
              <select className="ui-input" value={runFilter.triggerType} onChange={(e) => setRunFilter({ ...runFilter, triggerType: e.target.value })}>
                <option value="">All triggers</option>
                <option value="chat">chat</option>
                <option value="routine">routine</option>
                <option value="webhook">webhook</option>
                <option value="proactive">proactive</option>
                <option value="follow_up">follow_up</option>
              </select>
              <button type="button" className="ui-button" onClick={() => run("runs", loadRuns)}>Apply filters</button>
            </div>
            <div className="overflow-auto">
              <table className="w-full text-left text-[12px]">
                <thead className="text-ink-tertiary">
                  <tr><th className="py-1">Started</th><th>Trigger</th><th>Status</th><th>Model</th><th>Duration</th><th>Tokens</th><th>Cost (est.)</th><th>Tools</th></tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} className="cursor-pointer border-t border-hairline hover:bg-app" onClick={() => run("run-detail", async () => setRunDetail(await api.getRun(r.id)))}>
                      <td className="py-1.5">{fmt(r.startedAt)}</td>
                      <td>{r.triggerType} · {r.triggerName}</td>
                      <td>{r.status}</td>
                      <td className="font-mono text-[11px]">{r.model || "—"}</td>
                      <td>{r.durationMs ?? "—"} ms</td>
                      <td>{r.tokens}</td>
                      <td>{usd(r.costUsd)} {r.costKnown ? "" : "(incomplete)"}</td>
                      <td>{r.toolCalls}{r.failedTools ? ` (${r.failedTools} failed)` : ""}</td>
                    </tr>
                  ))}
                  {runs.length === 0 ? <tr><td colSpan={8} className="py-3 text-ink-tertiary">No runs recorded yet.</td></tr> : null}
                </tbody>
              </table>
            </div>
          </Card>
          {runDetail ? (
            <Card title={`Run detail · ${runDetail.receipt.id.slice(0, 8)}`} actions={<button type="button" className="ui-button ui-button-sm" onClick={() => run("export-run", async () => { const res = await api.exportRun(runDetail.receipt.id); downloadExport({ filename: `opencrew-run-${runDetail.receipt.id.slice(0, 8)}.json`, mime: "application/json", content: JSON.stringify(res.export, null, 2) }); notify("Receipt exported."); })}>Export</button>}>
              <div className="mb-3 grid gap-2 text-[12px] sm:grid-cols-3">
                <div><span className="text-ink-tertiary">Status: </span>{runDetail.receipt.status}</div>
                <div><span className="text-ink-tertiary">Trigger: </span>{runDetail.receipt.triggerType} · {runDetail.receipt.triggerName}</div>
                <div><span className="text-ink-tertiary">Lane: </span>{runDetail.receipt.lane}</div>
                <div><span className="text-ink-tertiary">Model: </span><span className="font-mono text-[11px]">{runDetail.receipt.model || "—"}</span></div>
                <div><span className="text-ink-tertiary">Bot version: </span>{runDetail.receipt.botVersion}</div>
                <div><span className="text-ink-tertiary">Duration: </span>{runDetail.receipt.durationMs ?? "—"} ms</div>
                <div><span className="text-ink-tertiary">Tokens: </span>{runDetail.receipt.promptTokens} in / {runDetail.receipt.completionTokens} out</div>
                <div><span className="text-ink-tertiary">Cost: </span>{usd(runDetail.receipt.costUsd)} <span className="text-ink-tertiary">(estimate; {runDetail.receipt.costKnown ? "from the price table" : "some prices unknown"})</span></div>
                <div><span className="text-ink-tertiary">Retries / tools / approvals: </span>{runDetail.receipt.retries} / {runDetail.receipt.toolCalls} / {runDetail.receipt.approvalCount}</div>
              </div>
              {runDetail.receipt.errorSummary ? <p className="mb-2 rounded-lg border border-danger/40 px-2 py-1 text-[12px] text-danger">{runDetail.receipt.errorSummary}</p> : null}
              <div className="mb-2 flex flex-wrap gap-2">
                {runDetail.receipt.artifacts?.length ? <span className="text-[12px] text-ink-secondary">Artifacts: {runDetail.receipt.artifactIds?.length ?? runDetail.receipt.artifacts?.length}</span> : null}
                {runDetail.receipt.status === "running" && runDetail.receipt.threadId ? (
                  <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run("stop-run", async () => { await api.stopTurn(runDetail.receipt.threadId); await loadRuns(); notify("Run stop requested."); })}>Stop run</button>
                ) : null}
                {runDetail.receipt.triggerType === "routine" && runDetail.receipt.triggerId ? (
                  <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run("retry-run", async () => { await api.routineAction(runDetail.receipt.triggerId, "run-now"); await loadRuns(); }, "Routine run requested.")}>Run routine again</button>
                ) : null}
              </div>
              <p className="mb-1 text-[12px] font-medium text-ink">Log</p>
              <pre className="max-h-72 overflow-auto rounded-lg border border-hairline bg-app p-2 text-[11px] text-ink-secondary">{runDetail.log || "(no log lines)"}</pre>
            </Card>
          ) : null}
        </>
      ) : null}

      {tab === "proactive" ? (
        <>
          <Card title="Proactive rules (opt-in)">
            <p className="mb-2 text-[11px] text-ink-tertiary">Proactive checks run on their own schedule only while the server is on. They obey pause, quiet hours, daily action caps and an optional daily budget cap. External actions still need approval.</p>
            <div className="grid gap-2 sm:grid-cols-3">
              <select className="ui-input" value={ruleForm.botId} onChange={(e) => setRuleForm({ ...ruleForm, botId: e.target.value })}>
                <option value="">Choose bot…</option>
                {activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <input className="ui-input" placeholder="Rule name" value={ruleForm.name} onChange={(e) => setRuleForm({ ...ruleForm, name: e.target.value })} />
              <input className="ui-input" type="number" min={5} placeholder="Interval minutes" value={ruleForm.intervalMinutes} onChange={(e) => setRuleForm({ ...ruleForm, intervalMinutes: Number(e.target.value) })} />
              <input className="ui-input" placeholder="Timezone (IANA)" value={ruleForm.timezone} onChange={(e) => setRuleForm({ ...ruleForm, timezone: e.target.value })} />
              <input className="ui-input" type="time" title="Quiet start" value={ruleForm.quietStart} onChange={(e) => setRuleForm({ ...ruleForm, quietStart: e.target.value })} />
              <input className="ui-input" type="time" title="Quiet end" value={ruleForm.quietEnd} onChange={(e) => setRuleForm({ ...ruleForm, quietEnd: e.target.value })} />
              <input className="ui-input" type="number" min={1} max={100} title="Max actions per day" value={ruleForm.maxActionsPerDay} onChange={(e) => setRuleForm({ ...ruleForm, maxActionsPerDay: Number(e.target.value) })} />
              <input className="ui-input" type="number" min={0} step="0.01" placeholder="Daily budget cap USD (optional)" value={ruleForm.budgetUsdPerDay} onChange={(e) => setRuleForm({ ...ruleForm, budgetUsdPerDay: e.target.value })} />
            </div>
            <textarea className="ui-input mt-2 min-h-[70px] w-full" placeholder="What should the bot check or do?" value={ruleForm.prompt} onChange={(e) => setRuleForm({ ...ruleForm, prompt: e.target.value })} />
            <button
              type="button"
              className="ui-button ui-button-primary mt-2"
              disabled={busy !== null || !ruleForm.botId || !ruleForm.name.trim() || !ruleForm.prompt.trim()}
              onClick={() =>
                run("rule-create", async () => {
                  await api.createProactiveRule({ ...ruleForm, budgetUsdPerDay: ruleForm.budgetUsdPerDay === "" ? null : Number(ruleForm.budgetUsdPerDay) });
                  setRuleForm({ ...ruleForm, name: "", prompt: "" });
                  await loadProactive();
                }, "Proactive rule created.")
              }
            >
              Add proactive rule
            </button>
            <div className="mt-3 flex flex-col gap-2">
              {rules.map((r) => (
                <div key={r.id} className="rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">{r.name} <span className="text-ink-tertiary">· {activeBots.find((b) => b.id === r.botId)?.name ?? r.botId}</span></span>
                    <span className="flex flex-wrap gap-1.5">
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run(`rule-toggle-${r.id}`, async () => { await api.updateProactiveRule(r.id, { enabled: !r.enabled }); await loadProactive(); })}>{r.enabled ? "Disable" : "Enable"}</button>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run(`rule-del-${r.id}`, async () => { await api.deleteProactiveRule(r.id); await loadProactive(); }, "Proactive rule deleted.")}>Delete</button>
                    </span>
                  </div>
                  <p className="mt-1 text-ink-secondary">Every {r.intervalMinutes} min · {r.timezone}{r.quietHours ? ` · quiet ${r.quietStart}–${r.quietEnd}` : ""} · {r.actionsToday}/{r.maxActionsPerDay} today{r.budgetUsdPerDay !== null ? ` · budget $${r.budgetUsdPerDay}/day` : ""}</p>
                  <p className="mt-1 text-ink-tertiary">Next: {fmt(r.nextRunAt)} · Last: {fmt(r.lastRunAt)} · {r.enabled ? "On" : "Off"}</p>
                </div>
              ))}
              {rules.length === 0 ? <p className="text-[12px] text-ink-tertiary">No proactive rules yet. Proactive work is off until you add one.</p> : null}
            </div>
          </Card>
          <Card title="Follow-ups">
            <p className="mb-2 text-[11px] text-ink-tertiary">Agents can create follow-ups with the schedule_follow_up tool. Due follow-ups start a check-in turn only when the bot is active, outside quiet hours and under its daily cap; otherwise they wait. Overdue follow-ups are flagged.</p>
            <div className="grid gap-2 sm:grid-cols-4">
              <select className="ui-input" value={followForm.botId} onChange={(e) => setFollowForm({ ...followForm, botId: e.target.value })}>
                <option value="">Choose bot…</option>
                {activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <input className="ui-input" placeholder="Follow-up title" value={followForm.title} onChange={(e) => setFollowForm({ ...followForm, title: e.target.value })} />
              <input className="ui-input" type="datetime-local" value={followForm.dueAt} onChange={(e) => setFollowForm({ ...followForm, dueAt: e.target.value })} />
              <input className="ui-input" placeholder="Note (optional)" value={followForm.note} onChange={(e) => setFollowForm({ ...followForm, note: e.target.value })} />
            </div>
            <button
              type="button"
              className="ui-button ui-button-primary mt-2"
              disabled={busy !== null || !followForm.botId || !followForm.title.trim() || !followForm.dueAt}
              onClick={() =>
                run("follow-create", async () => {
                  await api.createFollowUp({ botId: followForm.botId, title: followForm.title, note: followForm.note, dueAt: new Date(followForm.dueAt).getTime() });
                  setFollowForm({ ...followForm, title: "", note: "", dueAt: "" });
                  await loadProactive();
                }, "Follow-up scheduled.")
              }
            >
              Add follow-up
            </button>
            <div className="mt-3 overflow-auto">
              <table className="w-full text-left text-[12px]">
                <thead className="text-ink-tertiary"><tr><th className="py-1">Title</th><th>Bot</th><th>Due</th><th>Status</th><th>Created by</th><th></th></tr></thead>
                <tbody>
                  {followUps.map((f) => (
                    <tr key={f.id} className="border-t border-hairline">
                      <td className="py-1.5">{f.title}{f.overdue ? <span className="ms-2 rounded bg-danger/15 px-1.5 py-0.5 text-[10px] text-danger">Due now</span> : null}</td>
                      <td>{activeBots.find((b) => b.id === f.botId)?.name ?? f.botId}</td>
                      <td>{fmt(f.dueAt)}</td>
                      <td>{f.status}{f.result ? ` · ${f.result}` : ""}</td>
                      <td>{f.createdBy}</td>
                      <td>
                        {f.status === "pending" ? (
                          <span className="flex gap-1">
                            <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run(`fu-done-${f.id}`, async () => { await api.followUpAction(f.id, "complete", { result: "Completed by the owner." }); await loadProactive(); }, "Follow-up completed.")}>Complete</button>
                            <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run(`fu-cancel-${f.id}`, async () => { await api.followUpAction(f.id, "cancel"); await loadProactive(); }, "Follow-up cancelled.")}>Cancel</button>
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                  {followUps.length === 0 ? <tr><td colSpan={6} className="py-3 text-ink-tertiary">No follow-ups yet.</td></tr> : null}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      ) : null}

      {tab === "proposals" ? (
        <>
          <Card title="Improvement proposals">
            <p className="mb-2 text-[11px] text-ink-tertiary">Proposals never auto-apply. Approval and apply are separate steps by the owner, every apply records a rollback snapshot, and proposals cannot change permissions, approvals or safety controls.</p>
            <div className="mb-3 flex flex-wrap items-end gap-2">
              <select className="ui-input max-w-[200px]" value={proposalForm.botId} onChange={(e) => setProposalForm({ ...proposalForm, botId: e.target.value })}>
                <option value="">Choose bot…</option>
                {activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <button type="button" className="ui-button" disabled={busy !== null || !proposalForm.botId} onClick={() => run("proposal-suggest", async () => { const res = await api.suggestProposal(proposalForm.botId); setProposalDetail(res.proposal); await loadProposals(); }, "Draft proposal created from recent evidence.")}>
                Suggest from evidence
              </button>
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              <select className="ui-input" value={proposalForm.kind} onChange={(e) => setProposalForm({ ...proposalForm, kind: e.target.value })}>
                <option value="soul">Bot soul</option>
                <option value="instructions">Bot instructions (description)</option>
                <option value="personality">Bot personality</option>
                <option value="routine_prompt">Routine prompt (select routine as bot target)</option>
                <option value="tool_selection">Tool selection (recommendation only)</option>
              </select>
              <input className="ui-input" placeholder="Proposal title" value={proposalForm.title} onChange={(e) => setProposalForm({ ...proposalForm, title: e.target.value })} />
              <input className="ui-input" placeholder="Expected benefit" value={proposalForm.expectedBenefit} onChange={(e) => setProposalForm({ ...proposalForm, expectedBenefit: e.target.value })} />
            </div>
            <input className="ui-input mt-2 w-full" placeholder="Risk and affected scope" value={proposalForm.risk} onChange={(e) => setProposalForm({ ...proposalForm, risk: e.target.value })} />
            <textarea className="ui-input mt-2 min-h-[50px] w-full" placeholder="Rationale / evidence summary" value={proposalForm.rationale} onChange={(e) => setProposalForm({ ...proposalForm, rationale: e.target.value })} />
            <textarea className="ui-input mt-2 min-h-[90px] w-full font-mono text-[12px]" placeholder="Proposed new text (after)" value={proposalForm.afterText} onChange={(e) => setProposalForm({ ...proposalForm, afterText: e.target.value })} />
            <button
              type="button"
              className="ui-button ui-button-primary mt-2"
              disabled={busy !== null || !proposalForm.botId || !proposalForm.title.trim() || !proposalForm.afterText.trim()}
              onClick={() =>
                run("proposal-create", async () => {
                  const res = await api.createProposal({ ...proposalForm, botId: proposalForm.botId });
                  setProposalDetail(res.proposal);
                  setProposalForm({ ...proposalForm, title: "", rationale: "", afterText: "", expectedBenefit: "", risk: "" });
                  await loadProposals();
                }, "Proposal created. It needs your approval.")
              }
            >
              Create proposal
            </button>
            <div className="mt-3 flex flex-col gap-2">
              {proposals.map((p) => (
                <button key={p.id} type="button" className="rounded-xl border border-hairline bg-app p-3 text-left text-[12px] hover:border-ink/30" onClick={() => setProposalDetail(p)}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">{p.title}</span>
                    <span className="rounded-full border border-hairline px-2 py-0.5 text-[11px] text-ink-secondary">{p.status}</span>
                  </div>
                  <p className="mt-1 text-ink-tertiary">{p.kind} · {p.affectedScope} · evidence {p.evidenceCount} · updated {fmt(p.updatedAt)}</p>
                </button>
              ))}
              {proposals.length === 0 ? <p className="text-[12px] text-ink-tertiary">No proposals yet.</p> : null}
            </div>
          </Card>
          {proposalDetail ? (
            <Card title={`Proposal · ${proposalDetail.title}`}>
              <p className="text-[12px] text-ink-secondary">{proposalDetail.rationale || "No rationale."}</p>
              <div className="mt-2 grid gap-2 text-[12px] sm:grid-cols-2">
                <div><span className="text-ink-tertiary">Status: </span>{proposalDetail.status}{proposalDetail.approvedBy ? ` (by ${proposalDetail.approvedBy})` : ""}</div>
                <div><span className="text-ink-tertiary">Affected scope: </span>{proposalDetail.affectedScope}</div>
                <div><span className="text-ink-tertiary">Expected benefit: </span>{proposalDetail.expectedBenefit || "—"}</div>
                <div><span className="text-ink-tertiary">Risk: </span>{proposalDetail.risk || "—"}</div>
              </div>
              <p className="mt-3 mb-1 text-[12px] font-medium text-ink">Exact change (diff preview)</p>
              <JsonBox value={proposalDetail.diffPreview} />
              {proposalDetail.kind === "tool_selection" ? <p className="mt-2 text-[11px] text-ink-tertiary">Tool selection is a permission change. Apply it in the Permissions page; proposals cannot change permissions.</p> : null}
              {proposalDetail.evidence?.length ? (
                <>
                  <p className="mt-3 mb-1 text-[12px] font-medium text-ink">Evidence</p>
                  <ul className="list-disc ps-5 text-[12px] text-ink-secondary">
                    {proposalDetail.evidence.map((e: any) => <li key={e.id}>{e.sourceType}: {e.summary}</li>)}
                  </ul>
                </>
              ) : null}
              {proposalDetail.error ? <p className="mt-2 text-[12px] text-danger">{proposalDetail.error}</p> : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {proposalDetail.status === "pending_approval" ? (
                  <button type="button" className="ui-button ui-button-primary" disabled={busy !== null} onClick={() => run("prop-approve", async () => { const res = await api.proposalAction(proposalDetail.id, "approve"); setProposalDetail(res.proposal); await loadProposals(); }, "Proposal approved. It is not applied yet.")}>Approve</button>
                ) : null}
                {["pending_approval", "draft", "approved"].includes(proposalDetail.status) ? (
                  <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("prop-reject", async () => { const res = await api.proposalAction(proposalDetail.id, "reject", { reason: "Rejected by the owner." }); setProposalDetail(res.proposal); await loadProposals(); }, "Proposal rejected.")}>Reject</button>
                ) : null}
                {proposalDetail.status === "draft" ? (
                  <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("prop-submit", async () => { const res = await api.proposalAction(proposalDetail.id, "submit"); setProposalDetail(res.proposal); await loadProposals(); }, "Proposal submitted for approval.")}>Submit for approval</button>
                ) : null}
                {proposalDetail.status === "approved" ? (
                  <button type="button" className="ui-button ui-button-primary" disabled={busy !== null} onClick={() => run("prop-apply", async () => { const res = await api.proposalAction(proposalDetail.id, "apply"); setProposalDetail(res.proposal); await loadProposals(); if (onBotsChanged) await onBotsChanged(); }, "Proposal applied. A rollback snapshot was saved.")}>Apply</button>
                ) : null}
                {proposalDetail.status === "applied" ? (
                  <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("prop-rollback", async () => { const res = await api.proposalAction(proposalDetail.id, "rollback"); setProposalDetail(res.proposal); await loadProposals(); if (onBotsChanged) await onBotsChanged(); }, "Proposal rolled back to the prior version.")}>Roll back</button>
                ) : null}
              </div>
              {proposalDetail.applications?.length ? (
                <>
                  <p className="mt-3 mb-1 text-[12px] font-medium text-ink">Application and rollback history</p>
                  <ul className="text-[12px] text-ink-secondary">
                    {proposalDetail.applications.map((a: any) => <li key={a.id}>Applied {fmt(a.appliedAt)}{a.rolledBackAt ? ` · rolled back ${fmt(a.rolledBackAt)}` : " · active"}</li>)}
                  </ul>
                </>
              ) : null}
            </Card>
          ) : null}
        </>
      ) : null}

      {tab === "hiring" ? (
        <>
          <Card title="Hiring proposals">
            <p className="mb-2 text-[11px] text-ink-tertiary">No bot, key or paid resource is created before the owner approves. On approval the provisioning pipeline runs once with the proposal id; total agent and monthly budget caps are enforced.</p>
            <div className="grid gap-2 sm:grid-cols-3">
              <input className="ui-input" placeholder="Name" value={hiringForm.name} onChange={(e) => setHiringForm({ ...hiringForm, name: e.target.value })} />
              <input className="ui-input" placeholder="Role" value={hiringForm.role} onChange={(e) => setHiringForm({ ...hiringForm, role: e.target.value })} />
              <input className="ui-input" placeholder="Suggested model (optional)" value={hiringForm.suggestedModel} onChange={(e) => setHiringForm({ ...hiringForm, suggestedModel: e.target.value })} />
              <input className="ui-input" placeholder="Tools (comma separated)" value={hiringForm.tools} onChange={(e) => setHiringForm({ ...hiringForm, tools: e.target.value })} />
              <input className="ui-input" type="number" min={0} step="0.01" placeholder="Monthly budget USD" value={hiringForm.monthlyBudgetUsd} onChange={(e) => setHiringForm({ ...hiringForm, monthlyBudgetUsd: Number(e.target.value) })} />
              <div className="flex items-center gap-3 text-[12px] text-ink-secondary">
                <label className="flex items-center gap-1"><input type="checkbox" checked={hiringForm.needsEnvironment} onChange={(e) => setHiringForm({ ...hiringForm, needsEnvironment: e.target.checked })} /> Computer</label>
                <label className="flex items-center gap-1"><input type="checkbox" checked={hiringForm.needsBrowser} onChange={(e) => setHiringForm({ ...hiringForm, needsBrowser: e.target.checked })} /> Browser</label>
              </div>
            </div>
            <textarea className="ui-input mt-2 min-h-[50px] w-full" placeholder="Why is the current team not sufficient?" value={hiringForm.reason} onChange={(e) => setHiringForm({ ...hiringForm, reason: e.target.value })} />
            <textarea className="ui-input mt-2 min-h-[70px] w-full font-mono text-[12px]" placeholder="Soul draft (optional)" value={hiringForm.soulDraft} onChange={(e) => setHiringForm({ ...hiringForm, soulDraft: e.target.value })} />
            <button
              type="button"
              className="ui-button ui-button-primary mt-2"
              disabled={busy !== null || !hiringForm.name.trim() || !hiringForm.role.trim() || !hiringForm.reason.trim()}
              onClick={() =>
                run("hiring-create", async () => {
                  const res = await api.createHiring({ ...hiringForm, tools: hiringForm.tools.split(",").map((t) => t.trim()).filter(Boolean) });
                  setHiringDetail(res.proposal);
                  setHiringForm({ ...hiringForm, name: "", role: "", reason: "", soulDraft: "", tools: "" });
                  await loadHiring();
                }, "Hiring proposal created. Nothing is provisioned until you approve.")
              }
            >
              Draft hiring proposal
            </button>
            <div className="mt-3 flex flex-col gap-2">
              {hiring.map((h) => (
                <button key={h.id} type="button" className="rounded-xl border border-hairline bg-app p-3 text-left text-[12px] hover:border-ink/30" onClick={() => setHiringDetail(h)}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">{h.name} · {h.role}</span>
                    <span className="rounded-full border border-hairline px-2 py-0.5 text-[11px] text-ink-secondary">{h.status}</span>
                  </div>
                  <p className="mt-1 text-ink-tertiary">≈ ${h.monthlyBudgetUsd.toFixed(2)}/month · agents {h.caps.projectedAgents}/{h.caps.maxAgents} · budget ${h.caps.projectedMonthlyUsd.toFixed(2)}/${h.caps.maxMonthlyUsd.toFixed(2)}{h.caps.withinCaps ? "" : " · over cap"}</p>
                </button>
              ))}
              {hiring.length === 0 ? <p className="text-[12px] text-ink-tertiary">No hiring proposals yet.</p> : null}
            </div>
          </Card>
          {hiringDetail ? (
            <Card title={`Hiring proposal · ${hiringDetail.name}`}>
              <p className="text-[12px] text-ink-secondary">{hiringDetail.reason}</p>
              <div className="mt-2 grid gap-2 text-[12px] sm:grid-cols-2">
                <div><span className="text-ink-tertiary">Status: </span>{hiringDetail.status}{hiringDetail.botId ? ` · bot ${hiringDetail.botId}` : ""}</div>
                <div><span className="text-ink-tertiary">Recurring cost estimate: </span>{hiringDetail.recurringCostEstimate}</div>
                <div><span className="text-ink-tertiary">Tools: </span>{hiringDetail.tools?.join(", ") || "Default permissions"}</div>
                <div><span className="text-ink-tertiary">Needs: </span>{hiringDetail.needsEnvironment ? "Computer" : "No computer"}{hiringDetail.needsBrowser ? " + browser" : ""}</div>
                <div><span className="text-ink-tertiary">Caps: </span>agents {hiringDetail.caps.projectedAgents}/{hiringDetail.caps.maxAgents}, budget ${hiringDetail.caps.projectedMonthlyUsd.toFixed(2)}/${hiringDetail.caps.maxMonthlyUsd.toFixed(2)}</div>
              </div>
              {hiringDetail.error ? <p className="mt-2 text-[12px] text-danger">{hiringDetail.error}</p> : null}
              <p className="mt-2 mb-1 text-[12px] font-medium text-ink">Soul draft</p>
              <JsonBox value={hiringDetail.soulDraft} />
              <div className="mt-3 flex flex-wrap gap-2">
                {hiringDetail.status === "pending_approval" ? (
                  <>
                    <button type="button" className="ui-button ui-button-primary" disabled={busy !== null} onClick={() => run("hiring-approve", async () => { const res = await api.hiringAction(hiringDetail.id, "approve"); setHiringDetail(res.proposal); await loadHiring(); if (onBotsChanged) await onBotsChanged(); }, "Hiring approved and provisioning ran.")}>Approve and provision</button>
                    <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("hiring-reject", async () => { const res = await api.hiringAction(hiringDetail.id, "reject", { reason: "Rejected by the owner." }); setHiringDetail(res.proposal); await loadHiring(); }, "Hiring proposal rejected.")}>Reject</button>
                  </>
                ) : null}
              </div>
            </Card>
          ) : null}
        </>
      ) : null}

      {tab === "lifecycle" ? (
        <>
          <Card title="Agent lifecycle">
            <p className="mb-2 text-[11px] text-ink-tertiary">States: draft → onboarding → active ↔ paused; active → suspended; active/paused/suspended → offboarding → retired → archived. Paused, suspended, offboarding, retired and archived agents stop accepting chat, triggers and tool use. Every transition is audited.</p>
            <div className="flex flex-wrap items-center gap-2">
              <select className="ui-input max-w-[220px]" value={lifeBotId} onChange={(e) => setLifeBotId(e.target.value)}>
                <option value="">Choose bot…</option>
                {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <input className="ui-input max-w-[220px]" placeholder="Reason (optional)" value={lifeConfirm} onChange={(e) => setLifeConfirm(e.target.value)} />
            </div>
            {lifecycle ? (
              <div className="mt-3">
                <div className="flex flex-wrap items-center gap-2 text-[12px]">
                  <span className="rounded-full bg-ink px-2.5 py-1 text-app">{lifecycle.state}</span>
                  {lifecycle.allowedTransitions.map((t: string) => (
                    <button
                      key={t}
                      type="button"
                      className="ui-button ui-button-sm"
                      disabled={busy !== null}
                      onClick={() =>
                        run(`life-${t}`, async () => {
                          const confirmValue = t === "retired" ? (window.confirm(`Retire ${lifecycle.botName}? This needs confirmation.`) ? true : undefined) : undefined;
                          if (t === "retired" && confirmValue !== true) return;
                          await api.botLifecycleAction(lifeBotId, t, { reason: lifeConfirm, confirm: confirmValue });
                          await loadLifecycle(lifeBotId);
                          if (onBotsChanged) await onBotsChanged();
                        }, `Agent moved to ${t}.`)
                      }
                    >
                      Move to {t}
                    </button>
                  ))}
                </div>
                <div className="mt-3 grid gap-3 lg:grid-cols-2">
                  <div>
                    <p className="mb-1 text-[12px] font-medium text-ink">Transfer</p>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <select className="ui-input" value={transferForm.toBotId} onChange={(e) => setTransferForm({ ...transferForm, toBotId: e.target.value })}>
                        <option value="">Transfer threads/tasks/projects to…</option>
                        {activeBots.filter((b) => b.id !== lifeBotId).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                      </select>
                      <select className="ui-input" value={transferForm.managerBotId} onChange={(e) => setTransferForm({ ...transferForm, managerBotId: e.target.value })}>
                        <option value="">New manager: unchanged</option>
                        <option value="">(keep)</option>
                        {activeBots.filter((b) => b.id !== lifeBotId).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                      </select>
                    </div>
                    <button
                      type="button"
                      className="ui-button mt-2"
                      disabled={busy !== null || (!transferForm.toBotId && !transferForm.managerBotId)}
                      onClick={() =>
                        run("transfer", async () => {
                          const body: Record<string, unknown> = {};
                          if (transferForm.toBotId) body.toBotId = transferForm.toBotId;
                          if (transferForm.managerBotId) body.managerBotId = transferForm.managerBotId;
                          const res = await api.botTransfer(lifeBotId, body);
                          notify(`Transfer complete: ${JSON.stringify(res.changed)}`);
                          await loadLifecycle(lifeBotId);
                        }, "Transfer completed.")
                      }
                    >
                      Transfer
                    </button>
                  </div>
                  <div>
                    <p className="mb-1 text-[12px] font-medium text-ink">Offboarding preview</p>
                    <p className="text-[12px] text-ink-secondary">{offboard?.preview?.summary}</p>
                    <button
                      type="button"
                      className="ui-button mt-2"
                      disabled={busy !== null || !["active", "paused", "suspended", "offboarding"].includes(lifecycle.state)}
                      onClick={() =>
                        run("offboard", async () => {
                          if (!window.confirm("Run offboarding now? This revokes keys, webhook secrets, connected account grants and vault grants, stops runs and computers, and pauses routines.")) return;
                          const res = await api.botOffboard(lifeBotId, { reason: lifeConfirm || "Offboarding started from the lifecycle panel." });
                          setOffboard({ preview: res.preview, tasks: res.tasks });
                          await loadLifecycle(lifeBotId);
                          if (onBotsChanged) await onBotsChanged();
                        }, "Offboarding executed. Review the checklist, then retire the agent.")
                      }
                    >
                      {lifecycle.state === "offboarding" ? "Run offboarding steps again" : "Start offboarding"}
                    </button>
                    {offboard?.tasks?.length ? (
                      <ul className="mt-2 text-[12px] text-ink-secondary">
                        {offboard.tasks.map((t: any) => <li key={t.id ?? t.key}>✓ <span className="font-medium text-ink">{t.title}:</span> {t.detail}</li>)}
                      </ul>
                    ) : null}
                  </div>
                </div>
                <p className="mt-3 mb-1 text-[12px] font-medium text-ink">History</p>
                <ul className="text-[12px] text-ink-secondary">
                  {lifecycle.history.map((h: any) => <li key={h.id}>{fmt(h.createdAt)} · {h.fromState} → {h.toState} by {h.actor}{h.reason ? ` · ${h.reason}` : ""}</li>)}
                  {lifecycle.history.length === 0 ? <li className="text-ink-tertiary">No transitions yet (default state: active).</li> : null}
                </ul>
              </div>
            ) : (
              <p className="mt-2 text-[12px] text-ink-tertiary">Choose a bot to see its state, allowed transitions, transfer options and offboarding preview.</p>
            )}
          </Card>
        </>
      ) : null}

      {tab === "evals" ? (
        <>
          <Card title="Evaluation suites">
            <p className="mb-2 text-[11px] text-ink-tertiary">Eval cases run in an isolated folder with only read_file, write_file and list_files. External tools are blocked. Objective checks and model-judge scores are stored separately; scores are benchmark-specific, not universal quality.</p>
            <div className="grid gap-2 sm:grid-cols-3">
              <input className="ui-input" placeholder="Suite name" value={suiteForm.name} onChange={(e) => setSuiteForm({ ...suiteForm, name: e.target.value })} />
              <input className="ui-input sm:col-span-2" placeholder="Description" value={suiteForm.description} onChange={(e) => setSuiteForm({ ...suiteForm, description: e.target.value })} />
            </div>
            <button type="button" className="ui-button ui-button-primary mt-2" disabled={busy !== null || !suiteForm.name.trim()} onClick={() => run("suite-create", async () => { const res = await api.createEvalSuite(suiteForm); setEvalSuiteId(res.suite.id); setSuiteForm({ name: "", description: "" }); await loadEvals(); }, "Evaluation suite created.")}>Create suite</button>
            <div className="mt-3 flex flex-wrap gap-2">
              {suites.map((s) => (
                <button key={s.id} type="button" className={`rounded-lg border px-3 py-1.5 text-[12px] ${evalSuiteId === s.id ? "border-ink text-ink" : "border-hairline text-ink-secondary hover:bg-app"}`} onClick={() => setEvalSuiteId(s.id)}>
                  {s.name} <span className="text-ink-tertiary">· {s.caseCount} case(s)</span>
                </button>
              ))}
            </div>
          </Card>
          {suiteDetail ? (
            <Card title={`Suite · ${suiteDetail.name}`} actions={<button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run("suite-del", async () => { await api.deleteEvalSuite(suiteDetail.id); setEvalSuiteId(""); await loadEvals(); }, "Suite deleted.")}>Delete suite</button>}>
              <div className="flex flex-col gap-2">
                {suiteDetail.cases.map((c: any) => (
                  <div key={c.id} className="rounded-xl border border-hairline bg-app p-3 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-ink">{c.name}</span>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => run(`case-del-${c.id}`, async () => { await api.deleteEvalCase(c.id); await loadSuite(evalSuiteId); await loadEvals(); })}>Delete</button>
                    </div>
                    <p className="mt-1 text-ink-secondary">{c.prompt}</p>
                    <p className="mt-1 text-ink-tertiary">Checks: {c.checks.map((k: any) => k.type).join(", ") || "none (judge only)"} · Allowed tools: {c.allowedTools.join(", ")} · Rubric: {c.rubric ? "yes" : "no"}</p>
                  </div>
                ))}
                {suiteDetail.cases.length === 0 ? <p className="text-[12px] text-ink-tertiary">No cases yet.</p> : null}
              </div>
              <p className="mt-3 mb-1 text-[12px] font-medium text-ink">Add case</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <input className="ui-input" placeholder="Case name" value={caseForm.name} onChange={(e) => setCaseForm({ ...caseForm, name: e.target.value })} />
                <input className="ui-input" placeholder="Allowed tools (comma separated)" value={caseForm.allowedTools} onChange={(e) => setCaseForm({ ...caseForm, allowedTools: e.target.value })} />
              </div>
              <textarea className="ui-input mt-2 min-h-[60px] w-full" placeholder="Task prompt for the bot" value={caseForm.prompt} onChange={(e) => setCaseForm({ ...caseForm, prompt: e.target.value })} />
              <textarea className="ui-input mt-2 min-h-[60px] w-full font-mono text-[12px]" placeholder='Objective checks JSON, e.g. [{"type":"file_contains","path":"report.md","text":"Summary"}]' value={caseForm.checks} onChange={(e) => setCaseForm({ ...caseForm, checks: e.target.value })} />
              <textarea className="ui-input mt-2 min-h-[50px] w-full" placeholder="Rubric for an optional judge model (set the judge model when you run)" value={caseForm.rubric} onChange={(e) => setCaseForm({ ...caseForm, rubric: e.target.value })} />
              <button
                type="button"
                className="ui-button mt-2"
                disabled={busy !== null || !caseForm.name.trim() || !caseForm.prompt.trim()}
                onClick={() =>
                  run("case-add", async () => {
                    let checks: unknown = [];
                    try {
                      checks = caseForm.checks.trim() ? JSON.parse(caseForm.checks) : [];
                    } catch {
                      throw new ApiError(400, "Checks must be valid JSON.");
                    }
                    await api.addEvalCase(suiteDetail.id, { name: caseForm.name, prompt: caseForm.prompt, checks, rubric: caseForm.rubric, allowedTools: caseForm.allowedTools.split(",").map((t) => t.trim()).filter(Boolean) });
                    setCaseForm({ ...caseForm, name: "", prompt: "", checks: "[]", rubric: "" });
                    await loadSuite(evalSuiteId);
                    await loadEvals();
                  }, "Case added.")
                }
              >
                Add case
              </button>
              <p className="mt-4 mb-1 text-[12px] font-medium text-ink">Run this suite</p>
              <div className="grid gap-2 sm:grid-cols-5">
                <select className="ui-input" value={evalForm.botId} onChange={(e) => setEvalForm({ ...evalForm, botId: e.target.value })}>
                  <option value="">Choose bot…</option>
                  {activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <input className="ui-input" placeholder="Test model (optional)" value={evalForm.model} onChange={(e) => setEvalForm({ ...evalForm, model: e.target.value })} />
                <input className="ui-input" placeholder="Judge model (optional)" value={evalForm.judgeModel} onChange={(e) => setEvalForm({ ...evalForm, judgeModel: e.target.value })} />
                <input className="ui-input" type="number" min={1} max={12} title="Max turns per case" value={evalForm.maxTurns} onChange={(e) => setEvalForm({ ...evalForm, maxTurns: Number(e.target.value) })} />
                <input className="ui-input" type="number" min={1} title="Token budget for the run" value={evalForm.budgetTokens} onChange={(e) => setEvalForm({ ...evalForm, budgetTokens: Number(e.target.value) })} />
              </div>
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !evalForm.botId || suiteDetail.cases.length === 0}
                onClick={() =>
                  run("eval-run", async () => {
                    const res = await api.runEval({ suiteId: suiteDetail.id, ...evalForm });
                    setEvalRunDetail(res.run);
                    await loadEvals();
                  }, "Evaluation run finished.")
                }
              >
                Run evaluation
              </button>
            </Card>
          ) : null}
          <Card title="Evaluation runs">
            <div className="overflow-auto">
              <table className="w-full text-left text-[12px]">
                <thead className="text-ink-tertiary"><tr><th className="py-1">Compare</th><th>Started</th><th>Suite</th><th>Model</th><th>Status</th><th>Objective</th><th>Judge avg</th><th>Tokens</th><th></th></tr></thead>
                <tbody>
                  {evalRuns.map((r) => (
                    <tr key={r.id} className="border-t border-hairline">
                      <td className="py-1.5"><input type="checkbox" checked={compareSelection.includes(r.id)} onChange={(e) => setCompareSelection(e.target.checked ? [...compareSelection, r.id] : compareSelection.filter((x) => x !== r.id))} /></td>
                      <td>{fmt(r.startedAt)}</td>
                      <td>{suites.find((s) => s.id === r.suiteId)?.name ?? r.suiteId.slice(0, 8)}</td>
                      <td className="font-mono text-[11px]">{r.model}</td>
                      <td>{r.status}</td>
                      <td>{r.summary?.objectivePassRate === null || r.summary?.objectivePassRate === undefined ? "—" : `${Math.round(r.summary.objectivePassRate * 100)}% (${r.summary.objectivePasses}/${r.summary.objectiveScored})`}</td>
                      <td>{r.summary?.judgeAverage === null || r.summary?.judgeAverage === undefined ? "—" : Number(r.summary.judgeAverage).toFixed(2)}</td>
                      <td>{r.tokensUsed}</td>
                      <td>
                        <span className="flex gap-1">
                          <button type="button" className="ui-button ui-button-sm" onClick={() => run("eval-detail", async () => setEvalRunDetail(await api.getEvalRun(r.id)))}>Open</button>
                          <button type="button" className="ui-button ui-button-sm" onClick={() => run("eval-export", async () => { const res = await api.exportEvalRun(r.id, "csv"); downloadExport(res.export); notify("Evaluation CSV exported."); })}>CSV</button>
                        </span>
                      </td>
                    </tr>
                  ))}
                  {evalRuns.length === 0 ? <tr><td colSpan={9} className="py-3 text-ink-tertiary">No evaluation runs yet.</td></tr> : null}
                </tbody>
              </table>
            </div>
            <button
              type="button"
              className="ui-button mt-2"
              disabled={busy !== null || compareSelection.length < 1}
              onClick={() =>
                run("eval-compare", async () => {
                  const res = await api.compareEvals(compareSelection);
                  setCompareResult(res);
                })
              }
            >
              Compare selected runs ({compareSelection.length})
            </button>
            {compareResult ? (
              <div className="mt-3 overflow-auto">
                <p className="mb-1 text-[11px] text-ink-tertiary">{compareResult.note}</p>
                <table className="w-full text-left text-[12px]">
                  <thead className="text-ink-tertiary"><tr><th className="py-1">Case</th>{compareResult.runs.map((r: any) => <th key={r.id}>{r.model} <span className="text-ink-tertiary">({fmt(r.startedAt)})</span></th>)}</tr></thead>
                  <tbody>
                    {compareResult.cases.map((c: any) => (
                      <tr key={c.caseId} className="border-t border-hairline">
                        <td className="py-1.5">{c.name}</td>
                        {compareResult.runs.map((r: any) => {
                          const cell = c.cells[r.id];
                          return (
                            <td key={r.id}>
                              {cell ? (
                                <span>
                                  Objective: {cell.objectivePass === null ? "—" : cell.objectivePass ? "PASS" : "FAIL"} · Judge: {cell.judgeScore ?? "—"}{cell.judgeModel ? ` (${cell.judgeModel}${cell.judgeSeparate ? "" : ", same model"})` : ""} · Human: {cell.humanRating ?? "—"}
                                </span>
                              ) : "—"}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </Card>
          {evalRunDetail ? (
            <Card title={`Run results · ${evalRunDetail.model} (${evalRunDetail.status})`} actions={<button type="button" className="ui-button ui-button-sm" onClick={() => run("eval-export-json", async () => { const res = await api.exportEvalRun(evalRunDetail.id, "json"); downloadExport(res.export); notify("Evaluation JSON exported."); })}>Export JSON</button>}>
              <p className="mb-2 text-[11px] text-ink-tertiary">{evalRunDetail.note} Tokens used: {evalRunDetail.tokensUsed} of budget {evalRunDetail.budgetTokens}. Max turns per case: {evalRunDetail.maxTurns}.</p>
              {evalRunDetail.results.map((r: any) => (
                <div key={r.id} className="mb-2 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">{suiteDetail?.cases?.find((c: any) => c.id === r.caseId)?.name ?? r.caseId.slice(0, 8)}</span>
                    <span>{r.status} · Objective: {r.objectivePass === null ? "not scored" : r.objectivePass ? "PASS" : "FAIL"} · Judge: {r.judgeScore ?? "—"}{r.judgeModel ? ` (${r.judgeModel}${r.judgeSeparate ? "" : " · same model as tested"})` : ""} · Human: {r.humanRating ?? "—"}</span>
                  </div>
                  {r.error ? <p className="mt-1 text-danger">{r.error}</p> : null}
                  {r.checks?.length ? (
                    <ul className="mt-1 text-ink-secondary">
                      {r.checks.map((k: any, i: number) => <li key={i}>{k.pass ? "✓" : "✗"} {k.type}{k.path ? ` (${k.path})` : ""}{k.pass ? "" : ` — ${k.detail}`}</li>)}
                    </ul>
                  ) : null}
                  {r.judgeRationale ? <p className="mt-1 text-ink-tertiary">Judge: {r.judgeRationale}</p> : null}
                  <details className="mt-1"><summary className="cursor-pointer text-ink-tertiary">Output</summary><JsonBox value={r.output} /></details>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <select className="ui-input max-w-[90px]" value={ratings[r.id]?.rating ?? 0} onChange={(e) => setRatings({ ...ratings, [r.id]: { rating: Number(e.target.value), note: ratings[r.id]?.note ?? "" } })}>
                      <option value={0}>Rate…</option>
                      {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} / 5</option>)}
                    </select>
                    <input className="ui-input max-w-[220px]" placeholder="Rating note (optional)" value={ratings[r.id]?.note ?? ""} onChange={(e) => setRatings({ ...ratings, [r.id]: { rating: ratings[r.id]?.rating ?? 0, note: e.target.value } })} />
                    <button
                      type="button"
                      className="ui-button ui-button-sm"
                      disabled={busy !== null || !ratings[r.id]?.rating}
                      onClick={() =>
                        run(`rate-${r.id}`, async () => {
                          await api.rateEvalResult(r.id, { rating: ratings[r.id].rating, note: ratings[r.id].note });
                          setEvalRunDetail(await api.getEvalRun(evalRunDetail.id));
                        }, "Human rating saved.")
                      }
                    >
                      Save rating
                    </button>
                  </div>
                </div>
              ))}
            </Card>
          ) : null}
        </>
      ) : null}

      {tab === "analytics" ? (
        <>
          <Card title="Observability and analytics" actions={<span className="flex gap-1.5">
            <select className="ui-input ui-button-sm" value={windowHours} onChange={(e) => setWindowHours(Number(e.target.value))}>
              <option value={24}>Last 24 hours</option>
              <option value={168}>Last 7 days</option>
              <option value={720}>Last 30 days</option>
            </select>
            <button type="button" className="ui-button ui-button-sm" onClick={() => run("an-csv", async () => { const to = Date.now(); const res = await api.analyticsExport({ from: to - windowHours * 3_600_000, to }, "csv"); downloadExport(res.export); notify("Analytics CSV exported."); })}>Export CSV</button>
            <button type="button" className="ui-button ui-button-sm" onClick={() => run("an-json", async () => { const to = Date.now(); const res = await api.analyticsExport({ from: to - windowHours * 3_600_000, to }, "json"); downloadExport(res.export); notify("Analytics JSON exported."); })}>Export JSON</button>
          </span>}>
            {overview ? (
              <>
                <p className="mb-2 text-[11px] text-ink-tertiary">{overview.privacy.note} Cost is an estimate from the price table, not a provider invoice.</p>
                <div className="grid gap-2 sm:grid-cols-4">
                  {[
                    ["Runs", overview.runs.total, `${overview.runs.done} done · ${overview.runs.failed} failed · ${overview.runs.cancelled} cancelled`],
                    ["Success rate", overview.runs.successRate === null ? "—" : `${Math.round(overview.runs.successRate * 100)}%`, "Of finished runs"],
                    ["Latency p50 / p95", `${overview.runs.latencyMs.p50 ?? "—"} / ${overview.runs.latencyMs.p95 ?? "—"} ms`, "Run duration"],
                    ["Cost (estimate)", usd(overview.runs.costUsd), `${overview.runs.unknownCostRuns} run(s) with unknown prices`],
                    ["Tokens", overview.runs.tokens, `${overview.runs.promptTokens} in / ${overview.runs.completionTokens} out`],
                    ["Tool failures", overview.tools.failureRate === null ? "—" : `${Math.round(overview.tools.failureRate * 100)}%`, `${overview.tools.failed} of ${overview.tools.calls} calls`],
                    ["Approvals", overview.approvals.total, `avg wait ${overview.approvals.avgWaitMs ?? "—"} ms · ${overview.approvals.pending} pending`],
                    ["Live", `${overview.live.totalAgents} agents`, `${overview.live.busyJobs} busy · ${overview.live.queuedJobs} queued · ${overview.live.activeRoutines} active routines`],
                    ["Evaluations", overview.evaluations.runs, `objective pass ${overview.evaluations.objectivePassRate === null ? "—" : `${Math.round(overview.evaluations.objectivePassRate * 100)}%`} · judge avg ${overview.evaluations.averageJudgeScore ?? "—"}`],
                    ["Memory", overview.memory.recalls, "Recall count (no content)"],
                    ["Proposals", overview.live.pendingProposals, `pending · ${overview.live.pendingHiring} hiring pending`],
                    ["Computers", overview.environments.running ?? 0, `${overview.environments.stopped ?? 0} stopped · ${overview.environments.error ?? 0} error`],
                  ].map(([label, value, sub]) => (
                    <div key={String(label)} className="rounded-xl border border-hairline bg-app p-3">
                      <p className="text-[11px] text-ink-tertiary">{label}</p>
                      <p className="mt-0.5 text-[16px] font-semibold text-ink">{value}</p>
                      <p className="mt-0.5 text-[11px] text-ink-tertiary">{sub}</p>
                    </div>
                  ))}
                </div>
                <div className="mt-3 grid gap-3 lg:grid-cols-2">
                  <div>
                    <p className="mb-1 text-[12px] font-medium text-ink">Usage by model</p>
                    <table className="w-full text-left text-[12px]">
                      <thead className="text-ink-tertiary"><tr><th className="py-1">Model</th><th>Calls</th><th>Tokens</th><th>Cost (est.)</th></tr></thead>
                      <tbody>
                        {overview.usage.byModel.map((u: any) => <tr key={u.model} className="border-t border-hairline"><td className="py-1 font-mono text-[11px]">{u.model}</td><td>{u.calls}</td><td>{u.promptTokens + u.completionTokens}</td><td>{usd(u.costUsd)}</td></tr>)}
                        {overview.usage.byModel.length === 0 ? <tr><td colSpan={4} className="py-2 text-ink-tertiary">No model usage in this window.</td></tr> : null}
                      </tbody>
                    </table>
                  </div>
                  <div>
                    <p className="mb-1 text-[12px] font-medium text-ink">Agents by runs</p>
                    <table className="w-full text-left text-[12px]">
                      <thead className="text-ink-tertiary"><tr><th className="py-1">Bot</th><th>Runs</th><th>Failed</th><th>Tokens</th><th>Cost (est.)</th></tr></thead>
                      <tbody>
                        {overview.agents.map((a: any) => <tr key={a.botId} className="border-t border-hairline"><td className="py-1">{a.name}</td><td>{a.runs}</td><td>{a.failed}</td><td>{a.tokens}</td><td>{usd(a.costUsd)}</td></tr>)}
                        {overview.agents.length === 0 ? <tr><td colSpan={5} className="py-2 text-ink-tertiary">No agent runs in this window.</td></tr> : null}
                      </tbody>
                    </table>
                  </div>
                </div>
                {series ? (
                  <div className="mt-3">
                    <p className="mb-1 text-[12px] font-medium text-ink">Throughput and cost ({series.bucket})</p>
                    <div className="overflow-auto">
                      <table className="w-full text-left text-[12px]">
                        <thead className="text-ink-tertiary"><tr><th className="py-1">Bucket start</th><th>Runs</th><th>Done</th><th>Failed</th><th>Tokens</th><th>Cost (est.)</th></tr></thead>
                        <tbody>
                          {series.points.filter((p: any) => p.runs > 0 || p.tokens > 0).map((p: any) => <tr key={p.start} className="border-t border-hairline"><td className="py-1">{fmt(p.start)}</td><td>{p.runs}</td><td>{p.done}</td><td>{p.failed}</td><td>{p.tokens}</td><td>{usd(p.costUsd)}</td></tr>)}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="text-[12px] text-ink-tertiary">Loading analytics…</p>
            )}
          </Card>
        </>
      ) : null}

      {tab === "audit" ? (
        <>
          <Card title={`Audit log (${auditTotal})`} actions={<span className="flex gap-1.5">
            <button type="button" className="ui-button ui-button-sm" onClick={() => run("audit-csv", async () => { const res = await api.auditExport({ q: auditFilter.q || undefined, actor: auditFilter.actor || undefined, action: auditFilter.action || undefined }, "csv"); downloadExport(res.export); notify("Audit CSV exported."); })}>Export CSV</button>
            <button type="button" className="ui-button ui-button-sm" onClick={() => run("audit-json", async () => { const res = await api.auditExport({ q: auditFilter.q || undefined, actor: auditFilter.actor || undefined, action: auditFilter.action || undefined }, "json"); downloadExport(res.export); notify("Audit JSON exported."); })}>Export JSON</button>
          </span>}>
            <p className="mb-2 text-[11px] text-ink-tertiary">The audit log is append-only and hash-chained, so edits or gaps break the chain. Secret values and sensitive payloads are redacted before they are stored. Only the owner can read or export it.</p>
            {auditIntegrity ? (
              <p className={`mb-2 rounded-lg border px-3 py-2 text-[12px] ${auditIntegrity.ok ? "border-hairline text-ink-secondary" : "border-danger/40 text-danger"}`}>
                {auditIntegrity.ok ? "✓ Chain intact" : `✗ Chain broken at #${auditIntegrity.brokenAt}: ${auditIntegrity.reason}`} · {auditIntegrity.count} record(s) · checked {fmt(auditIntegrity.checkedAt)}
              </p>
            ) : null}
            <div className="mb-3 grid gap-2 sm:grid-cols-4">
              <input className="ui-input" placeholder="Search action, target, summary" value={auditFilter.q} onChange={(e) => setAuditFilter({ ...auditFilter, q: e.target.value })} />
              <input className="ui-input" placeholder="Actor" value={auditFilter.actor} onChange={(e) => setAuditFilter({ ...auditFilter, actor: e.target.value })} />
              <input className="ui-input" placeholder="Action contains" value={auditFilter.action} onChange={(e) => setAuditFilter({ ...auditFilter, action: e.target.value })} />
              <button type="button" className="ui-button" onClick={() => run("audit", loadAudit)}>Apply filters</button>
            </div>
            <div className="overflow-auto">
              <table className="w-full text-left text-[12px]">
                <thead className="text-ink-tertiary"><tr><th className="py-1">#</th><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Summary</th></tr></thead>
                <tbody>
                  {auditEntries.map((e) => (
                    <tr key={e.id} className="cursor-pointer border-t border-hairline hover:bg-app" onClick={() => setAuditDetail(e)}>
                      <td className="py-1.5">{e.seq}</td>
                      <td>{fmt(e.ts)}</td>
                      <td>{e.actor}</td>
                      <td className="font-mono text-[11px]">{e.action}</td>
                      <td>{e.targetType}{e.targetId ? `:${e.targetId.slice(0, 8)}` : ""}</td>
                      <td>{e.summary}</td>
                    </tr>
                  ))}
                  {auditEntries.length === 0 ? <tr><td colSpan={6} className="py-3 text-ink-tertiary">No audit records match.</td></tr> : null}
                </tbody>
              </table>
            </div>
            {auditDetail ? (
              <div className="mt-3 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                <p className="font-medium text-ink">#{auditDetail.seq} · {auditDetail.action} · {fmt(auditDetail.ts)}</p>
                <p className="mt-1 text-ink-secondary">{auditDetail.summary}</p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <div><p className="mb-1 text-ink-tertiary">Before (redacted)</p><JsonBox value={auditDetail.before} /></div>
                  <div><p className="mb-1 text-ink-tertiary">After (redacted)</p><JsonBox value={auditDetail.after} /></div>
                </div>
                <p className="mt-2 font-mono text-[10px] text-ink-tertiary">prev {auditDetail.prevHash.slice(0, 16)}… · hash {auditDetail.hash.slice(0, 16)}…</p>
              </div>
            ) : null}
          </Card>
        </>
      ) : null}
    </div>
  );
}
