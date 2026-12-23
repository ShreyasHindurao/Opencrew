import { useCallback, useEffect, useState } from "react";
import { Plus, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import type { AlwaysAllowRule, ApprovalLevel, ApprovalPolicyView, Bot, BotPermissionsView, BotToolsView, ProviderInfo } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { ConfirmDialog, Field, Modal } from "./base";
import { modelRef, useModels } from "./ModelPicker";

const RISKS = ["read", "write", "execute", "network", "destructive"] as const;

const LEVELS: { id: ApprovalLevel; label: string; hint: string }[] = [
  { id: "ask", label: "Ask", hint: "Every write, execute, network and destructive tool needs your approval. Read tools run freely." },
  { id: "auto_edits", label: "Auto edits", hint: "Read and file edit tools run without asking. Execute, network and destructive tools still ask." },
  { id: "full", label: "Full access", hint: "Every allowed tool runs without asking, including shell commands and deletes. Use only for trusted local tasks." },
  { id: "custom", label: "Custom", hint: "Pick auto, ask or deny for each risk type. Deny blocks the tool for this bot." },
];

function msg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function BotPermissionsDialog({
  bot,
  threadId,
  onClose,
  notify,
  onChanged,
}: {
  bot: Bot;
  threadId: string | null;
  onClose: () => void;
  notify: (m: string) => void;
  onChanged?: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<ApprovalPolicyView | null>(null);
  const [level, setLevel] = useState<ApprovalLevel>("ask");
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [confirmFull, setConfirmFull] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [perms, setPerms] = useState<BotPermissionsView | null>(null);
  const [toolGroups, setToolGroups] = useState<{ id: string; name: string; description: string }[]>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [modelAllow, setModelAllow] = useState<string[]>([]);
  const [providerAllow, setProviderAllow] = useState<string[]>([]);
  const [maxTurns, setMaxTurns] = useState("");
  const [maxToolCalls, setMaxToolCalls] = useState("");
  const [maxTurnSec, setMaxTurnSec] = useState("");
  const [savingPerms, setSavingPerms] = useState(false);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const { models } = useModels(true);

  const [rules, setRules] = useState<AlwaysAllowRule[]>([]);
  const [ruleSearch, setRuleSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [ruleBusy, setRuleBusy] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<AlwaysAllowRule | null>(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);
  const [ruleScope, setRuleScope] = useState<"bot" | "thread">("bot");
  const [ruleTool, setRuleTool] = useState("file_write");
  const [rulePattern, setRulePattern] = useState("");
  const [rulePathPrefix, setRulePathPrefix] = useState("");
  const [ruleExpires, setRuleExpires] = useState("");
  const [tools, setTools] = useState<BotToolsView | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.getBotPermissions(bot.id);
      setPolicy(res.policy);
      setLevel(res.policy.level);
      setCustom(res.policy.custom as Record<string, string>);
      setPerms(res.permissions);
      setToolGroups(res.toolGroups);
      setGroups(res.permissions.toolGroups);
      setModelAllow(res.permissions.modelAllowlist);
      setProviderAllow(res.permissions.providerAllowlist);
      setMaxTurns(res.permissions.maxTurns !== null ? String(res.permissions.maxTurns) : "");
      setMaxToolCalls(res.permissions.maxToolCalls !== null ? String(res.permissions.maxToolCalls) : "");
      setMaxTurnSec(res.permissions.maxTurnMs !== null ? String(Math.round(res.permissions.maxTurnMs / 1000)) : "");
      setError(null);
    } catch (err) {
      setError(msg(err, "Could not load permissions."));
    } finally {
      setLoading(false);
    }
  }, [bot.id]);

  const loadRules = useCallback(async () => {
    try {
      const res = await api.listAlwaysAllow({ botId: bot.id, q: ruleSearch.trim() || undefined, all: showAll });
      setRules(res.rules);
    } catch (err) {
      setError(msg(err, "Could not load always-allow rules."));
    }
  }, [bot.id, ruleSearch, showAll]);

  useEffect(() => {
    void load();
    api.listProviders().then((res) => setProviders(res.providers)).catch(() => undefined);
    api.getBotTools(bot.id).then(setTools).catch(() => undefined);
  }, [load, bot.id]);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const fullNeedsConfirm = level === "full" && policy?.level !== "full";

  async function savePolicy() {
    setSavingPolicy(true);
    setError(null);
    try {
      const res = await api.saveApprovalPolicy(bot.id, { level, custom, confirmFull: confirmFull || policy?.level === "full" });
      setPolicy(res.policy);
      setLevel(res.policy.level);
      setCustom(res.policy.custom as Record<string, string>);
      setConfirmFull(false);
      notify(`Approval level saved: ${res.policy.level}`);
      onChanged?.();
    } catch (err) {
      setError(msg(err, "Could not save the approval level."));
    } finally {
      setSavingPolicy(false);
    }
  }

  async function savePerms() {
    setSavingPerms(true);
    setError(null);
    try {
      const patch: Record<string, unknown> = {
        toolGroups: groups,
        modelAllowlist: modelAllow,
        providerAllowlist: providerAllow,
        maxTurns: maxTurns.trim() === "" ? null : Number(maxTurns),
        maxToolCalls: maxToolCalls.trim() === "" ? null : Number(maxToolCalls),
        maxTurnMs: maxTurnSec.trim() === "" ? null : Math.round(Number(maxTurnSec) * 1000),
      };
      const res = await api.saveBotPermissions(bot.id, patch);
      setPerms(res.permissions);
      notify("Bot permissions saved");
      onChanged?.();
    } catch (err) {
      setError(msg(err, "Could not save permissions."));
    } finally {
      setSavingPerms(false);
    }
  }

  async function addRule() {
    setRuleBusy(true);
    setError(null);
    try {
      const expiresAt = ruleExpires ? new Date(ruleExpires).getTime() : null;
      await api.createAlwaysAllow({
        botId: bot.id,
        threadId: ruleScope === "thread" && threadId ? threadId : null,
        toolName: ruleTool,
        pattern: rulePattern.trim(),
        pathPrefix: rulePathPrefix.trim(),
        expiresAt: expiresAt && Number.isFinite(expiresAt) ? expiresAt : null,
      });
      setRulePattern("");
      setRulePathPrefix("");
      setRuleExpires("");
      notify("Always-allow rule added");
      await loadRules();
    } catch (err) {
      setError(msg(err, "Could not add the rule."));
    } finally {
      setRuleBusy(false);
    }
  }

  async function toggleRule(rule: AlwaysAllowRule) {
    setError(null);
    try {
      if (rule.status === "active") await api.revokeAlwaysAllow(rule.id);
      else await api.createAlwaysAllow({ botId: rule.botId, threadId: rule.threadId, toolName: rule.toolName, pattern: rule.pattern, pathPrefix: rule.pathPrefix, expiresAt: rule.expiresAt });
      notify("Rules updated");
      await loadRules();
    } catch (err) {
      setError(msg(err, "Could not change the rule."));
    }
  }

  async function revokeRule() {
    const rule = revokeTarget;
    setRevokeTarget(null);
    if (!rule) return;
    try {
      await api.revokeAlwaysAllow(rule.id);
      notify("Rule revoked. It stops applying immediately.");
      await loadRules();
    } catch (err) {
      setError(msg(err, "Could not revoke the rule."));
    }
  }

  async function revokeAll() {
    setConfirmRevokeAll(false);
    try {
      const res = await api.revokeAllAlwaysAllow({ botId: bot.id });
      notify(`${res.revoked} rule${res.revoked === 1 ? "" : "s"} revoked`);
      await loadRules();
    } catch (err) {
      setError(msg(err, "Could not revoke the rules."));
    }
  }

  const riskOf = (name: string): string => tools?.tools.find((t) => t.name === name)?.risk ?? "write";

  return (
    <Modal title={`Permissions: ${bot.name}`} subtitle="Approval level, tool groups, model access, limits and always-allow rules. Changes are saved on the server and checked on every tool call." onClose={onClose} wide>
      <div className="flex flex-col gap-5">
        {error ? (
          <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {loading ? (
          <p className="text-[13px] text-ink-tertiary">Loading permissions…</p>
        ) : (
          <>
            <section>
              <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-medium text-ink">
                <ShieldCheck size={14} /> Approval level
              </h3>
              <div className="flex flex-col gap-1.5">
                {LEVELS.map((l) => (
                  <label key={l.id} className={cn("flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2", level === l.id ? "border-accent-border bg-accent/10" : "border-hairline bg-card")}>
                    <input type="radio" name="approval-level" className="mt-1" checked={level === l.id} onChange={() => setLevel(l.id)} />
                    <span>
                      <span className="block text-[13px] font-medium text-ink">{l.label}</span>
                      <span className="block text-[12px] text-ink-tertiary">{l.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
              {level === "custom" ? (
                <div className="mt-2 grid grid-cols-1 gap-2 rounded-xl border border-hairline bg-card p-3 sm:grid-cols-2">
                  {RISKS.map((r) => (
                    <Field key={r} label={`${r} tools`}>
                      <select className="ui-input h-9 py-1" value={custom[r] ?? (r === "read" ? "auto" : r === "write" ? "ask" : r === "destructive" ? "deny" : "ask")} onChange={(e) => setCustom({ ...custom, [r]: e.target.value })}>
                        <option value="auto">Run without asking</option>
                        <option value="ask">Ask first</option>
                        <option value="deny">Deny</option>
                      </select>
                    </Field>
                  ))}
                </div>
              ) : null}
              {fullNeedsConfirm ? (
                <label className="mt-2 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-warning">
                  <input type="checkbox" className="mt-0.5" checked={confirmFull} onChange={(e) => setConfirmFull(e.target.checked)} />
                  I understand Full access lets this bot run shell commands and delete files without asking.
                </label>
              ) : null}
              <div className="mt-2 flex justify-end">
                <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void savePolicy()} disabled={savingPolicy || (fullNeedsConfirm && !confirmFull)}>
                  {savingPolicy ? "Saving…" : "Save approval level"}
                </button>
              </div>
            </section>

            <section className="border-t border-hairline pt-4">
              <h3 className="mb-2 text-[13px] font-medium text-ink">Access and limits</h3>
              <div className="flex flex-col gap-3">
                <fieldset>
                  <legend className="mb-1.5 text-[12px] font-medium text-ink-secondary">Tool groups</legend>
                  <div className="flex flex-wrap gap-2">
                    {toolGroups.map((g) => {
                      const on = groups.includes(g.id);
                      return (
                        <label key={g.id} className={cn("flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px]", on ? "border-accent-border bg-accent/10 text-ink" : "border-hairline bg-card text-ink-secondary")} title={g.description}>
                          <input type="checkbox" checked={on} onChange={(e) => setGroups(e.target.checked ? [...groups, g.id] : groups.filter((x) => x !== g.id))} />
                          {g.name}
                        </label>
                      );
                    })}
                  </div>
                  <p className="mt-1 text-[11px] text-ink-tertiary">Empty means every tool group is available. Turning a group off hides and blocks its tools for this bot.</p>
                </fieldset>

                <details className="rounded-xl border border-hairline bg-card p-3">
                  <summary className="cursor-pointer text-[12px] font-medium text-ink-secondary">
                    Model allowlist ({modelAllow.length === 0 ? "all models allowed" : `${modelAllow.length} selected`})
                  </summary>
                  <div className="mt-2 max-h-[150px] overflow-y-auto">
                    {models.length === 0 ? <p className="text-[12px] text-ink-tertiary">No models in the catalog yet.</p> : null}
                    {models.map((m) => {
                      const ref = modelRef(m);
                      const on = modelAllow.includes(ref);
                      return (
                        <label key={m.id} className="flex items-center gap-2 py-0.5 text-[12px] text-ink-secondary">
                          <input type="checkbox" checked={on} onChange={(e) => setModelAllow(e.target.checked ? [...modelAllow, ref] : modelAllow.filter((x) => x !== ref))} />
                          <span className="truncate">
                            {m.providerName} / {m.displayName}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </details>

                <details className="rounded-xl border border-hairline bg-card p-3">
                  <summary className="cursor-pointer text-[12px] font-medium text-ink-secondary">
                    Provider allowlist ({providerAllow.length === 0 ? "all providers allowed" : `${providerAllow.length} selected`})
                  </summary>
                  <div className="mt-2">
                    {providers.length === 0 ? <p className="text-[12px] text-ink-tertiary">No providers configured.</p> : null}
                    {providers.map((p) => {
                      const on = providerAllow.includes(p.id);
                      return (
                        <label key={p.id} className="flex items-center gap-2 py-0.5 text-[12px] text-ink-secondary">
                          <input type="checkbox" checked={on} onChange={(e) => setProviderAllow(e.target.checked ? [...providerAllow, p.id] : providerAllow.filter((x) => x !== p.id))} />
                          {p.name}
                        </label>
                      );
                    })}
                  </div>
                </details>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="Max model rounds per turn" hint="Empty means the workspace default.">
                    <input className="ui-input" type="number" min={1} max={50} value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} placeholder="No limit" />
                  </Field>
                  <Field label="Max tool calls per turn" hint="1 to 500.">
                    <input className="ui-input" type="number" min={1} max={500} value={maxToolCalls} onChange={(e) => setMaxToolCalls(e.target.value)} placeholder="No limit" />
                  </Field>
                  <Field label="Max turn time (seconds)" hint="1 to 3600 seconds.">
                    <input className="ui-input" type="number" min={1} max={3600} value={maxTurnSec} onChange={(e) => setMaxTurnSec(e.target.value)} placeholder="No limit" />
                  </Field>
                </div>
                <div className="flex justify-end">
                  <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void savePerms()} disabled={savingPerms}>
                    {savingPerms ? "Saving…" : "Save access and limits"}
                  </button>
                </div>
              </div>
            </section>

            <section className="border-t border-hairline pt-4">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <h3 className="text-[13px] font-medium text-ink">Always-allow rules</h3>
                <input className="ui-input ms-auto h-8 w-[150px] py-1 text-[12px]" placeholder="Search rules" value={ruleSearch} onChange={(e) => setRuleSearch(e.target.value)} aria-label="Search always-allow rules" />
                <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                  <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show inactive
                </label>
                <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => setConfirmRevokeAll(true)}>
                  <RotateCcw size={12} /> Revoke all for bot
                </button>
              </div>
              <p className="mb-2 text-[12px] text-ink-tertiary">
                Rules skip the approval card for one tool and one exact pattern. Execute and destructive tools need a non-empty pattern without * or ?. Removing a rule stops it at once, also during a running turn.
              </p>
              <div className="mb-3 grid grid-cols-1 gap-2 rounded-xl border border-hairline bg-card p-3 sm:grid-cols-2">
                <Field label="Tool">
                  <select className="ui-input h-9 py-1" value={ruleTool} onChange={(e) => setRuleTool(e.target.value)}>
                    {(tools?.tools ?? []).filter((t) => !["search_tools", "execute_tool"].includes(t.name)).map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name} ({t.risk})
                      </option>
                    ))}
                    {!tools?.tools.some((t) => t.name === ruleTool) ? <option value={ruleTool}>{ruleTool}</option> : null}
                  </select>
                </Field>
                <Field label="Scope">
                  <select className="ui-input h-9 py-1" value={ruleScope} onChange={(e) => setRuleScope(e.target.value as "bot" | "thread")}>
                    <option value="bot">This bot</option>
                    <option value="thread" disabled={!threadId}>
                      This thread only{threadId ? "" : " (no thread open)"}
                    </option>
                  </select>
                </Field>
                <Field label="Pattern" hint={riskOf(ruleTool) === "write" || riskOf(ruleTool) === "execute" || riskOf(ruleTool) === "destructive" ? "Required for this tool. Example: notes.md or npm test." : "Optional. Empty matches every call of this read tool."}>
                  <input className="ui-input font-mono text-[12px]" value={rulePattern} onChange={(e) => setRulePattern(e.target.value)} placeholder="notes.md" maxLength={300} />
                </Field>
                <Field label="Path prefix (optional)" hint="Only paths inside this folder.">
                  <input className="ui-input font-mono text-[12px]" value={rulePathPrefix} onChange={(e) => setRulePathPrefix(e.target.value)} placeholder="drafts/" maxLength={300} />
                </Field>
                <Field label="Expires (optional)">
                  <input className="ui-input" type="datetime-local" value={ruleExpires} onChange={(e) => setRuleExpires(e.target.value)} />
                </Field>
                <div className="flex items-end justify-end">
                  <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void addRule()} disabled={ruleBusy}>
                    <Plus size={13} /> {ruleBusy ? "Adding…" : "Add rule"}
                  </button>
                </div>
              </div>
              {rules.length === 0 ? <p className="text-[12px] text-ink-tertiary">No always-allow rules for this bot. Tool calls use the approval level above.</p> : null}
              <ul className="flex flex-col gap-1.5">
                {rules.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-card px-3 py-2 text-[12px]">
                    <span className="font-mono text-ink">{r.toolName}</span>
                    <span className="font-mono text-ink-secondary">{r.pattern || "(any)"}</span>
                    {r.pathPrefix ? <span className="font-mono text-[11px] text-ink-tertiary">in {r.pathPrefix}</span> : null}
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{r.threadId ? "thread" : r.botId ? "bot" : "workspace"}</span>
                    <span className={cn("rounded-full px-2 py-0.5 text-[11px]", r.status === "active" ? "bg-success/15 text-success" : r.status === "expired" ? "bg-warning/15 text-warning" : "bg-ink/[0.07] text-ink-tertiary")}>{r.status}</span>
                    {r.expiresAt ? <span className="text-[11px] text-ink-tertiary">until {new Date(r.expiresAt).toLocaleString()}</span> : null}
                    <span className="ms-auto flex gap-1">
                      <button type="button" className="ui-button ui-button-sm" onClick={() => void toggleRule(r)}>
                        {r.status === "active" ? "Disable" : "Re-enable"}
                      </button>
                      {r.status === "active" ? (
                        <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => setRevokeTarget(r)} aria-label={`Revoke rule for ${r.toolName}`}>
                          <Trash2 size={12} />
                        </button>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      </div>
      {revokeTarget ? (
        <ConfirmDialog
          title="Revoke this rule?"
          message={`Calls to ${revokeTarget.toolName} with this pattern will need approval again starting with the next tool call, also in running turns.`}
          confirmLabel="Revoke rule"
          danger
          onConfirm={() => void revokeRule()}
          onCancel={() => setRevokeTarget(null)}
        />
      ) : null}
      {confirmRevokeAll ? (
        <ConfirmDialog
          title={`Revoke all always-allow rules for ${bot.name}?`}
          message="Every rule scoped to this bot stops applying immediately. Workspace-wide and other bots' rules are not changed."
          confirmLabel="Revoke all"
          danger
          onConfirm={() => void revokeAll()}
          onCancel={() => setConfirmRevokeAll(false)}
        />
      ) : null}
    </Modal>
  );
}
