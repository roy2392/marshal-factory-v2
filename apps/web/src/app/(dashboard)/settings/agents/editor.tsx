"use client";

import {
  AZURE_HARNESSES,
  azureModelLabel,
  budgetBlock,
  Catalog,
  skillBody,
  type Skill,
  type ServerListing,
  HARNESSES,
  type AzurePolicy,
  type AzureHarness,
  resolvePlan,
  stepAccess,
} from "@factory/core";
import Link from "next/link";
import { useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { HarnessLogo } from "@/components/brand/harness-logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsHeader } from "@/components/kit/settings";
import { SkillDetails, SkillLibrary, type History } from "./skill-library";
import { saveAgents, testConnector } from "./actions";

const tabs = { agents: "Profiles", skills: "Skills", connectors: "MCP registry", workflows: "Workflows", limits: "Budgets" };
type Tab = keyof typeof tabs;
type Group = Exclude<Tab, "limits">;
const control = "block w-full rounded-lg bg-background px-3 py-2 border text-sm text-foreground";
const pair = "grid gap-3 sm:grid-cols-2";
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-xs font-medium">
      {label}
      {children}
    </label>
  );
}
function NumberField({
  label,
  value,
  max = 1000000,
  min = 0,
  set,
}: {
  label: string;
  value: number;
  max?: number;
  min?: number;
  set: (v: number) => void;
}) {
  return (
    <Field label={label}>
      <Input type="number" min={min} max={max} value={value} onChange={(e) => set(Number(e.target.value))} />
    </Field>
  );
}
function Toggle({ label, checked, set }: { label: string; checked: boolean; set: (v: boolean) => void }) {
  return (
    <label className="inline-flex items-center gap-2 text-sm">
      <input type="checkbox" className="size-4 accent-primary" checked={checked} onChange={(e) => set(e.target.checked)} />
      {label}
    </label>
  );
}
type Usage = { agent: string | null; harness: string; repo: string; calls: number; nano: string };
const money = (n: number) => "$" + (n / 1e9).toFixed(4);

export function Editor({
  initial,
  revision,
  policy,
  usage,
  servers,
  history,
}: {
  servers: ServerListing | null;
  history: History;
  initial: Catalog;
  revision: number;
  policy: AzurePolicy;
  usage: Usage[];
}) {
  const router = useRouter();
  const [data, setData] = useState(initial);
  const [base, setBase] = useState(revision);
  const [tab, setTab] = useState<Tab>("agents");
  const [message, say] = useState("");
  const [dirty, mark] = useState(false);
  const [pending, start] = useTransition();
  const [search, find] = useState("");
  const [focus, setFocus] = useState("");
  const update = (fn: (next: Catalog) => void) => {
    const next = structuredClone(data);
    fn(next);
    setData(next);
    mark(true);
    say("");
  };
  const save = () => {
    const parsed = Catalog.safeParse(data);
    if (!parsed.success) {
      const err = parsed.error.issues[0]!;
      return say([err.path.join(" › "), err.message].filter(Boolean).join(" · "));
    }
    start(async () => {
      try {
        const status = await saveAgents(base, parsed.data);
        if (status === "stale") return say("Another owner saved changes. Reload before editing.");
        if (status === "invalid") return say("The catalog is invalid.");
        if (status === "saved") setBase(base + 1);
        setData(parsed.data);
        mark(false);
        say("Saved. New jobs use this revision.");
        router.refresh();
      } catch {
        say("Save failed. Check your connection before retrying.");
      }
    });
  };
  function restore(skill: Skill, copy: boolean) {
    const item = structuredClone(skill);
    if (copy) item.id = "skill-" + crypto.randomUUID().slice(0, 8);
    find("");
    update((c) => {
      const i = c.skills.findIndex((x) => x.id === item.id);
      if (i >= 0) c.skills[i] = item;
      else c.skills.unshift(item);
    });
    setFocus(item.id);
  }
  function add(group: Group) {
    if (group === "skills") find("");
    const id = group.slice(0, -1) + "-" + crypto.randomUUID().slice(0, 6);
    const row = { id, name: "", enabled: true };
    update((c) => {
      if (group === "agents")
        c.agents.unshift({
          ...row,
          harness: "claude",
          instructions: "",
          edit: false,
          skills: [],
          connector: c.connectors[0]?.id ?? "",
          cents: 100,
          calls: 12,
          monthly: 0,
        });
      if (group === "skills") c.skills.unshift({ ...row, text: "" });
      if (group === "connectors") c.connectors.unshift({ ...row, runTests: false, requestPr: false, reference: "" });
      if (group === "workflows") c.workflows.unshift({ ...row, agents: c.agents.slice(0, 2).map((a) => a.id), cents: 100, calls: 32 });
    });
    setFocus(id);
  }
  const remove = (group: Group, id: string) => {
    const inUse =
      group === "skills"
        ? data.agents.some((a) => a.skills.includes(id))
        : group === "agents"
          ? data.workflows.some((w) => w.agents.includes(id))
          : group === "connectors" && data.agents.some((a) => a.connector === id);
    if (inUse) return say("Remove this assignment from its profiles or workflows first.");
    update((c) =>
      c[group].splice(
        c[group].findIndex((x) => x.id === id),
        1,
      ),
    );
  };
  function card(group: Group, i: number, summary: string, body: ReactNode, icon?: ReactNode) {
    const row = data[group][i]!;
    return (
      <details key={row.id} open={focus === row.id} className="group rounded-xl border bg-card">
        <summary
          className="flex cursor-pointer list-none items-center gap-3 p-4"
          onClick={(e) => {
            e.preventDefault();
            setFocus(focus === row.id ? "" : row.id);
            say("");
          }}
        >
          {icon}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold">{row.name || "New entry"}</span>
            <span className="block text-xs text-muted-foreground break-words">{summary}</span>
          </span>
          <span className={"rounded-md px-2 py-1 text-xs " + (row.enabled ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-muted")}>
            {row.enabled ? "On" : "Off"}
          </span>
          <span className="text-muted-foreground group-open:rotate-180">⌄</span>
        </summary>
        <div className="grid gap-4 border-t p-4">
          <Field label="Name">
            <Input maxLength={64} value={row.name} onChange={(e) => update((c) => (c[group][i]!.name = e.target.value))} />
          </Field>
          {body}
          <div className="flex items-center justify-between border-t pt-3">
            <Toggle label="Enabled" checked={row.enabled} set={(v) => update((c) => (c[group][i]!.enabled = v))} />
            <Button variant="ghost" size="sm" onClick={() => remove(group, row.id)}>
              <Trash2Icon />
              Remove
            </Button>
          </div>
        </div>
      </details>
    );
  }
  function limits(group: "agents" | "workflows", i: number) {
    const r = data[group][i]!;
    const plan = resolvePlan(data, policy, (group === "agents" ? "agent:" : "workflow:") + r.id);
    const warning = plan && budgetBlock(plan);
    return (
      <div className={pair}>
        {warning && (
          <p className="col-span-full text-sm text-destructive-foreground" role="status">
            {warning} Launch is blocked.
          </p>
        )}
        <NumberField label="US cents per job" min={1} max={100} value={r.cents} set={(v) => update((c) => (c[group][i]!.cents = v))} />
        <NumberField label="Calls per job" min={1} max={64} value={r.calls} set={(v) => update((c) => (c[group][i]!.calls = v))} />
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <SettingsHeader
        title="Agents & workflows"
        description="Assign skills, tools and spending limits to each role. Chain roles in one Azure sandbox."
      />
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <span className="text-muted-foreground">
          {base ? "Revision " + base : "Starter library"}
          {dirty ? " · Unsaved" : ""}
        </span>
        <div className="flex items-center gap-3">
          <Link href="/" className="underline">
            New job
          </Link>
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !dirty}
            onClick={() => {
              setData(initial);
              setBase(revision);
              mark(false);
              say("");
            }}
          >
            Discard
          </Button>
          <Button size="sm" disabled={pending || (!dirty && base > 0)} onClick={save}>
            {pending ? "Working…" : base ? "Save changes" : "Activate library"}
          </Button>
        </div>
      </div>
      <nav aria-label="Agent controls" className="flex flex-wrap gap-1 border-b pb-2">
        {(Object.keys(tabs) as Tab[]).map((k) => (
          <button
            key={k}
            aria-current={tab === k ? "page" : undefined}
            className={
              "cursor-pointer rounded-md px-2 py-1.5 text-sm " +
              (tab === k ? "bg-foreground font-medium text-background" : "text-muted-foreground hover:bg-muted")
            }
            onClick={() => {
              setTab(k);
              setFocus("");
              say("");
            }}
          >
            {tabs[k]}
          </button>
        ))}
      </nav>
      {message && (
        <div role="status" className="rounded-lg border bg-muted p-3 text-sm">
          {message}
        </div>
      )}
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        {tab === "agents" && (
          <>
            <p className="text-sm text-muted-foreground">
              Profiles can only narrow the permissions in{" "}
              <Link className="underline" href="/settings/harnesses">
                Harnesses
              </Link>
              . Choose one at job creation.
            </p>
            {data.agents.map((a, i) => {
              const plan = resolvePlan(data, policy, "agent:" + a.id);
              const grant = plan && stepAccess(plan, 0, policy, data);
              return card(
                "agents",
                i,
                HARNESSES[a.harness].label + " · " + azureModelLabel(a.harness) + " · " + a.skills.length + " skills",
                <>
                  <div className={pair}>
                    <Field label="Harness">
                      <select
                        className={control}
                        value={a.harness}
                        onChange={(e) => update((c) => (c.agents[i]!.harness = e.target.value as AzureHarness))}
                      >
                        {AZURE_HARNESSES.map((h) => (
                          <option key={h} value={h}>
                            {HARNESSES[h].label}
                            {policy[h].enabled ? "" : " · disabled"}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="MCP connection">
                      <select className={control} value={a.connector} onChange={(e) => update((c) => (c.agents[i]!.connector = e.target.value))}>
                        <option value="" disabled>
                          Choose connection
                        </option>
                        {data.connectors.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  <Field label="Role instructions">
                    <textarea
                      className={control}
                      rows={3}
                      value={a.instructions}
                      maxLength={1400}
                      onChange={(e) => update((c) => (c.agents[i]!.instructions = e.target.value))}
                    />
                  </Field>
                  <Toggle label="Allow file edits" checked={a.edit} set={(v) => update((c) => (c.agents[i]!.edit = v))} />
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold">Assigned skills</h3>
                    <div className="flex flex-wrap gap-3">
                      {data.skills.map((s) => (
                        <Toggle
                          key={s.id}
                          label={s.name}
                          checked={a.skills.includes(s.id)}
                          set={(v) => update((c) => (c.agents[i]!.skills = v ? [...a.skills, s.id] : a.skills.filter((id) => id !== s.id)))}
                        />
                      ))}
                    </div>
                  </div>
                  <div className="rounded-md bg-muted p-3 text-xs">
                    {grant
                      ? [
                          "Read files",
                          "Report stage",
                          grant.edit && "Edit",
                          grant.runTests && "Run tests",
                          grant.requestPr && "Propose PR",
                          grant.reference && "Read reference",
                          grant.external && "External · " + grant.external,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : "Unavailable. Check the profile, harness, skills and MCP connection."}
                  </div>
                  {limits("agents", i)}
                  <NumberField
                    label="Monthly cents across jobs · 0 disables this cap"
                    value={a.monthly}
                    set={(v) => update((c) => (c.agents[i]!.monthly = v))}
                  />
                </>,
                <HarnessLogo harness={a.harness} className="size-6 shrink-0" />,
              );
            })}
          </>
        )}
        {tab === "skills" && (
          <>
            <p className="text-sm text-muted-foreground">
              Review each SKILL.md before saving. Only its text enters the prompt. Scripts and links are never executed by the importer.
            </p>
            <SkillLibrary history={history} search={search} find={find} restore={restore} />
            {data.skills.map(
              (s, i) =>
                [s.name, s.description, ...(s.tags ?? [])].join(" ").toLowerCase().includes(search.trim().toLowerCase()) &&
                card(
                  "skills",
                  i,
                  [
                    skillBody(s).length + " characters",
                    data.agents.filter((a) => a.skills.includes(s.id)).length + " assigned",
                    s.tags?.join(" · "),
                    s.description,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  <>
                    <Field label="Import SKILL.md">
                      <input
                        type="file"
                        accept=".md,text/markdown"
                        className={control}
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          if (f.size > 16000) return say("Skill is too large.");
                          const text = await f.text();
                          if (text.length > 4000 || text.includes("\0")) return say("Use a Markdown file with up to 4,000 characters.");
                          setData((c) => ({ ...c, skills: c.skills.map((x) => (x.id === s.id ? { ...x, text } : x)) }));
                          mark(true);
                        }}
                      />
                    </Field>
                    <Field label="Instructions · 4,000 characters maximum">
                      <textarea
                        className={control}
                        rows={7}
                        maxLength={4000}
                        value={s.text}
                        onChange={(e) => update((c) => (c.skills[i]!.text = e.target.value))}
                      />
                    </Field>
                    <SkillDetails
                      skill={s}
                      data={data}
                      update={update}
                      copy={() => restore({ ...s, enabled: false, name: s.name.slice(0, 56) + " copy" }, true)}
                    />
                  </>,
                ),
            )}
          </>
        )}
        {tab === "connectors" && (
          <>
            <p className="text-sm text-muted-foreground">
              Choose an approved HTTPS server and a read-only operation, or use Factory tools alone. The worker handles OAuth. Each turn can request
              one external read with fixed arguments. No credentials enter the sandbox.
            </p>
            {data.connectors.map((m, i) =>
              card(
                "connectors",
                i,
                [
                  m.remote && m.remote.server + " / " + m.remote.tool,
                  "report_stage",
                  m.runTests && "run_tests",
                  m.requestPr && "request_pr",
                  m.reference && "read_reference",
                ]
                  .filter(Boolean)
                  .join(" · "),
                <>
                  <Field label="External server">
                    <select
                      className={control}
                      disabled={servers === null}
                      value={m.remote?.server ?? ""}
                      onChange={(e) =>
                        update((c) => {
                          const s = servers?.find((x) => x.id === e.target.value);
                          if (!s) delete c.connectors[i]!.remote;
                          else c.connectors[i]!.remote = { server: s.id, version: s.version, tool: s.tools[0]! };
                        })
                      }
                    >
                      <option value="">Factory only</option>
                      {servers?.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.label} · {s.auth}
                        </option>
                      ))}
                      {m.remote && !servers?.some((s) => s.id === m.remote!.server) && (
                        <option disabled value={m.remote.server}>
                          Unavailable · {m.remote.server}
                        </option>
                      )}
                    </select>
                  </Field>
                  {servers === null && <p role="status">Worker server registry unavailable.</p>}
                  {m.remote &&
                    servers
                      ?.filter((s) => s.id === m.remote!.server)
                      .map((s) => (
                        <div key={s.id} className="grid gap-2 rounded-lg bg-muted p-3">
                          <div className="text-xs break-all">
                            {s.url} · {s.auth === "Public" ? "Public" : "OAuth 2.0 client credentials"} · {s.version}
                          </div>
                          <Field label="Approved tool">
                            <select
                              className={control}
                              value={m.remote?.version === s.version ? m.remote.tool : ""}
                              onChange={(e) => update((c) => (c.connectors[i]!.remote = { server: s.id, tool: e.target.value, version: s.version }))}
                            >
                              <option disabled value="">
                                Select a tool
                              </option>
                              {s.tools.map((name) => (
                                <option key={name} value={name}>
                                  {name}
                                </option>
                              ))}
                            </select>
                          </Field>
                        </div>
                      ))}
                  <Toggle label="Run isolated Bun tests" checked={m.runTests} set={(v) => update((c) => (c.connectors[i]!.runTests = v))} />
                  <Toggle
                    label="Request owner review on the final step"
                    checked={m.requestPr}
                    set={(v) => update((c) => (c.connectors[i]!.requestPr = v))}
                  />
                  <Field label="Optional project reference · exposes read_reference">
                    <textarea
                      rows={4}
                      className={control}
                      maxLength={4000}
                      value={m.reference}
                      onChange={(e) => update((c) => (c.connectors[i]!.reference = e.target.value))}
                    />
                  </Field>
                  <Button
                    variant="outline"
                    onClick={() =>
                      start(async () => {
                        try {
                          say(await testConnector(m));
                        } catch {
                          say("Connection test failed.");
                        }
                      })
                    }
                  >
                    Test MCP connection
                  </Button>
                </>,
              ),
            )}
          </>
        )}
        {tab === "workflows" && (
          <>
            <p className="text-sm text-muted-foreground">
              Each successful handoff starts a fresh agent session in the same checkout. Blockers pause for you. Only the final step can propose a PR.
            </p>
            {data.workflows.map((w, i) =>
              card(
                "workflows",
                i,
                w.agents.map((id) => data.agents.find((a) => a.id === id)?.name).join(" → "),
                <>
                  {w.agents.map((id, j) => {
                    const swap = (offset: number) =>
                      update((c) => {
                        const list = c.workflows[i]!.agents;
                        list.splice(j, 1);
                        list.splice(j + offset, 0, id);
                      });
                    return (
                      <div key={j} className="flex items-center gap-2">
                        <span className="text-muted-foreground text-xs">{j + 1}</span>
                        <select
                          aria-label={"Agent for step " + (j + 1)}
                          value={id}
                          className={control}
                          onChange={(e) => update((c) => (c.workflows[i]!.agents[j] = e.target.value))}
                        >
                          {data.agents.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name} · {HARNESSES[a.harness].label}
                            </option>
                          ))}
                        </select>
                        <Button variant="ghost" size="icon-sm" aria-label="Move up" disabled={!j} onClick={() => swap(-1)}>
                          <ArrowUpIcon />
                        </Button>
                        <Button variant="ghost" size="icon-sm" aria-label="Move down" disabled={j === w.agents.length - 1} onClick={() => swap(1)}>
                          <ArrowDownIcon />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="Remove step"
                          disabled={w.agents.length <= 2}
                          onClick={() => update((c) => c.workflows[i]!.agents.splice(j, 1))}
                        >
                          <Trash2Icon />
                        </Button>
                      </div>
                    );
                  })}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={w.agents.length >= 6 || !data.agents.length}
                    onClick={() => update((c) => c.workflows[i]!.agents.push(c.agents[0]!.id))}
                  >
                    Add step
                  </Button>
                  {!resolvePlan(data, policy, "workflow:" + w.id) && (
                    <p className="text-xs">Unavailable. Check all step assignments and enabled harnesses.</p>
                  )}
                  {limits("workflows", i)}
                </>,
              ),
            )}
          </>
        )}
        {tab === "limits" ? (
          <>
            <h2 className="text-sm font-semibold">Monthly model budgets · UTC</h2>
            <p className="text-xs text-muted-foreground">
              Amounts are US cents. Zero disables a monthly cap. All applicable limits apply together, including outstanding reservations. Workspace
              job ceiling is {policy.jobCents}¢ and {policy.jobCalls} calls.
            </p>
            <div className={pair}>
              <NumberField label="Whole workspace" value={data.monthly} set={(v) => update((c) => (c.monthly = v))} />
              <NumberField label="Each repository" value={data.repoMonthly} set={(v) => update((c) => (c.repoMonthly = v))} />
              {AZURE_HARNESSES.map((h) => (
                <NumberField
                  key={h}
                  label={HARNESSES[h].label}
                  value={data.harnessMonthly[h]}
                  set={(v) => update((c) => (c.harnessMonthly[h] = v))}
                />
              ))}
            </div>
            <div className="mt-5 rounded-xl border p-4 text-sm">
              <h3 className="font-semibold">Month to date · {money(usage.reduce((n, r) => n + Number(r.nano), 0))}</h3>
              {usage.map((r) => (
                <div className="flex flex-wrap justify-between gap-2 border-b py-3 text-xs" key={JSON.stringify([r.agent, r.repo, r.harness])}>
                  <span>
                    {r.repo} · {r.agent ? (data.agents.find((a) => a.id === r.agent)?.name ?? r.agent) : "Single harness"} · {r.harness}
                  </span>
                  <span>
                    {r.calls} calls · {money(Number(r.nano))}
                  </span>
                </div>
              ))}
              <p className="mt-2 text-xs text-muted-foreground">
                Estimates include holds and exclude compute. GitHub reports actual charges.{" "}
                <Link href="/spend" className="underline">
                  Spend details
                </Link>
              </p>
            </div>
          </>
        ) : (
          <Button
            variant="outline"
            disabled={(tab === "agents" && !data.connectors.length) || (tab === "workflows" && !data.agents.length)}
            onClick={() => add(tab)}
          >
            <PlusIcon />
            Add {{ agents: "profile", connectors: "connection", skills: "skill", workflows: "workflow" }[tab]}
          </Button>
        )}
      </fieldset>
      <p className="text-xs text-muted-foreground">
        Each save creates a revision. Jobs pin instructions when submitted. Stop running work to revoke active tools immediately.
      </p>
    </div>
  );
}
