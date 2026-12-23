import { useEffect, useState } from "react";
import { Crown, Plus, Trash2 } from "lucide-react";
import type { Bot, Department } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Avatar, ConfirmDialog, Field } from "./base";

const COLORS = ["blue", "green", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"];

export function OrgView({
  bots,
  refreshKey,
  notify,
  onBotsChanged,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
  onBotsChanged: () => Promise<unknown> | void;
}) {
  const [departments, setDepartments] = useState<Department[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const active = bots.filter((b) => !b.deletedAt);

  useEffect(() => {
    api
      .listDepartments()
      .then((res) => {
        setDepartments(res.departments);
        setSelectedId((cur) => (cur && res.departments.some((d) => d.id === cur) ? cur : res.departments[0]?.id ?? null));
      })
      .catch((err) => notify(err instanceof ApiError ? err.message : "Could not load departments."));
  }, [refreshKey, notify]);

  async function reload() {
    const res = await api.listDepartments();
    setDepartments(res.departments);
    return res.departments;
  }

  async function createDepartment() {
    try {
      const res = await api.createDepartment({ name: "New department" });
      await reload();
      setSelectedId(res.department.id);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not create the department.");
    }
  }

  return (
    <section className="flex min-w-0 flex-1 bg-app" aria-label="Organization">
      <div className="flex w-[240px] shrink-0 flex-col border-e border-hairline bg-panel max-md:w-[170px]">
        <div className="flex items-center justify-between px-3 py-3">
          <span className="text-[13px] font-medium text-ink-secondary">Departments</span>
          <button type="button" className="ui-icon-button" onClick={() => void createDepartment()} aria-label="New department" title="New department">
            <Plus size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {departments.length === 0 ? <p className="px-2 py-2 text-[12px] text-ink-tertiary">No departments yet.</p> : null}
          {departments.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => setSelectedId(d.id)}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-start",
                d.id === selectedId ? "bg-ink/[0.08]" : "hover:bg-ink/[0.06]",
              )}
            >
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: `var(--identity-${d.color}, var(--identity-blue))` }} />
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{d.name}</span>
              <span className="text-[11px] text-ink-tertiary">{d.memberIds.length}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <div className="mx-auto flex max-w-[760px] flex-col gap-6">
          {departments
            .filter((d) => d.id === selectedId)
            .map((d) => (
              <DepartmentEditor
                key={d.id}
                department={d}
                departments={departments}
                active={active}
                notify={notify}
                onChanged={reload}
                onDeleted={() => {
                  setSelectedId(null);
                  void reload();
                }}
              />
            ))}

          <section className="rounded-2xl border border-hairline bg-card p-4">
            <h2 className="text-[14px] font-semibold text-ink">Chief and reporting lines</h2>
            <p className="mt-1 text-[12px] text-ink-secondary">
              Mark one bot as Chief of Staff to plan goals and write the morning brief. Reporting lines must not form a cycle.
            </p>
            <div className="mt-3 flex flex-col gap-2">
              {active.length === 0 ? <p className="text-[12px] text-ink-tertiary">Create bots to set reporting lines.</p> : null}
              {active.map((b) => (
                <div key={b.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-3 py-2">
                  <Avatar name={b.name} color={b.avatarColor} size={26} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-ink">{b.name}</div>
                    <div className="truncate text-[11px] text-ink-tertiary">{b.role || "No role"}</div>
                  </div>
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary" title="Chief of Staff">
                    <input
                      type="checkbox"
                      checked={b.isChief}
                      onChange={async (e) => {
                        try {
                          await api.updateBot(b.id, { isChief: e.target.checked });
                          await onBotsChanged();
                          notify(e.target.checked ? `${b.name} is now Chief of Staff` : `${b.name} is no longer Chief`);
                        } catch (err) {
                          notify(err instanceof ApiError ? err.message : "Could not update the bot.");
                        }
                      }}
                    />
                    <Crown size={13} /> Chief
                  </label>
                  <select
                    className="ui-input h-8 w-[160px] py-1 text-[12px]"
                    value={b.managerBotId ?? ""}
                    aria-label={`Manager for ${b.name}`}
                    onChange={async (e) => {
                      try {
                        await api.updateBot(b.id, { managerBotId: e.target.value || null });
                        await onBotsChanged();
                        notify("Reporting line saved");
                      } catch (err) {
                        notify(err instanceof ApiError ? err.message : "Could not save the reporting line.");
                        await onBotsChanged();
                      }
                    }}
                  >
                    <option value="">No manager</option>
                    {active
                      .filter((m) => m.id !== b.id)
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          Reports to {m.name}
                        </option>
                      ))}
                  </select>
                </div>
              ))}
            </div>
            <OrgTree bots={active} />
          </section>
        </div>
      </div>
    </section>
  );
}

function DepartmentEditor({
  department: d,
  departments,
  active,
  notify,
  onChanged,
  onDeleted,
}: {
  department: Department;
  departments: Department[];
  active: Bot[];
  notify: (m: string) => void;
  onChanged: () => Promise<Department[]>;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(d.name);
  const [description, setDescription] = useState(d.description);
  const [instructions, setInstructions] = useState(d.instructions);
  const [leadBotId, setLeadBotId] = useState(d.leadBotId ?? "");
  const [parentId, setParentId] = useState(d.parentId ?? "");
  const [color, setColor] = useState(d.color);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setName(d.name);
    setDescription(d.description);
    setInstructions(d.instructions);
    setLeadBotId(d.leadBotId ?? "");
    setParentId(d.parentId ?? "");
    setColor(d.color);
  }, [d.id, d.name, d.description, d.instructions, d.leadBotId, d.parentId, d.color]);

  async function save() {
    try {
      await api.updateDepartment(d.id, {
        name: name.trim(),
        description: description.trim(),
        instructions,
        leadBotId: leadBotId || null,
        parentId: parentId || null,
        color,
      });
      await onChanged();
      notify("Department saved");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not save the department.");
    }
  }

  return (
    <section className="rounded-2xl border border-hairline bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold text-ink">Department</h2>
        <button type="button" className="ui-icon-button text-danger" onClick={() => setConfirmDelete(true)} aria-label="Delete department" title="Delete department">
          <Trash2 size={15} />
        </button>
      </div>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Name">
          <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} dir="auto" />
        </Field>
        <Field label="Lead bot">
          <select className="ui-input" value={leadBotId} onChange={(e) => setLeadBotId(e.target.value)}>
            <option value="">No lead</option>
            {active.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Description">
          <input className="ui-input" value={description} onChange={(e) => setDescription(e.target.value)} dir="auto" />
        </Field>
        <Field label="Parent department">
          <select className="ui-input" value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">No parent</option>
            {departments
              .filter((x) => x.id !== d.id)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
          </select>
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Shared instructions" hint="Added to task prompts and selection context in this department.">
          <textarea
            className="ui-input min-h-[70px] resize-y font-mono text-[12.5px] leading-[19px]"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            dir="auto"
          />
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Colour">
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Department colour">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={color === c}
                aria-label={c}
                onClick={() => setColor(c)}
                className={cn("h-6 w-6 rounded-full border-2", color === c ? "scale-110 border-ink" : "border-transparent")}
                style={{ background: `var(--identity-${c})` }}
              />
            ))}
          </div>
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Members">
          <div className="flex flex-wrap gap-1.5">
            {active.map((b) => {
              const isMember = d.memberIds.includes(b.id);
              return (
                <button
                  key={b.id}
                  type="button"
                  role="checkbox"
                  aria-checked={isMember}
                  className={cn("ui-chip h-8 px-2.5", isMember ? "border-accent-border bg-accent/10 text-ink" : "text-ink-secondary")}
                  onClick={async () => {
                    try {
                      if (isMember) await api.removeDepartmentMember(d.id, b.id);
                      else await api.addDepartmentMember(d.id, b.id);
                      await onChanged();
                    } catch (err) {
                      notify(err instanceof ApiError ? err.message : "Could not change membership.");
                    }
                  }}
                >
                  <Avatar name={b.name} color={b.avatarColor} size={18} />
                  {b.name}
                </button>
              );
            })}
          </div>
        </Field>
      </div>
      <div className="mt-4 flex justify-end">
        <button type="button" className="ui-button ui-button-primary" onClick={() => void save()}>
          Save department
        </button>
      </div>
      {confirmDelete ? (
        <ConfirmDialog
          title={`Delete “${d.name}”`}
          message="This removes the department. Bots and rooms stay and become unlinked."
          confirmLabel="Delete department"
          danger
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            void api
              .deleteDepartment(d.id)
              .then(() => {
                notify("Department deleted");
                onDeleted();
              })
              .catch((err) => notify(err instanceof ApiError ? err.message : "Could not delete the department."));
          }}
        />
      ) : null}
    </section>
  );
}

function OrgTree({ bots }: { bots: Bot[] }) {
  const roots = bots.filter((b) => !b.managerBotId || !bots.some((m) => m.id === b.managerBotId));
  const seen = new Set<string>();
  function renderTree(bot: Bot, depth: number) {
    if (seen.has(bot.id)) return null;
    seen.add(bot.id);
    const children = bots.filter((b) => b.managerBotId === bot.id);
    return (
      <div key={bot.id}>
        <div className="flex items-center gap-2 py-0.5" style={{ paddingInlineStart: depth * 18 }}>
          <Avatar name={bot.name} color={bot.avatarColor} size={20} />
          <span className="text-[12px] text-ink">{bot.name}</span>
          {bot.isChief ? <Crown size={12} className="text-ink-tertiary" aria-label="Chief" /> : null}
          {bot.role ? <span className="text-[11px] text-ink-tertiary">{bot.role}</span> : null}
        </div>
        {children.map((c) => renderTree(c, depth + 1))}
      </div>
    );
  }
  if (bots.length === 0) return null;
  return (
    <div className="mt-4 border-t border-hairline pt-3">
      <h3 className="mb-1.5 text-[12px] font-medium text-ink-secondary">Reporting tree</h3>
      {roots.map((b) => renderTree(b, 0))}
    </div>
  );
}
