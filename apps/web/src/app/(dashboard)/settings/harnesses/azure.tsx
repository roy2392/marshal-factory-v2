import { AZURE_HARNESSES, azureModelLabel, AZURE_SKILLS, AzurePolicy, HARNESSES, type AzureHarness } from "@factory/core";
import { loadAzurePolicy, saveAzurePolicy } from "@factory/db";
import { revalidatePath } from "next/cache";
import Link from "next/link";
import { redirect } from "next/navigation";
import { HarnessLogo } from "@/components/brand/harness-logo";
import { SettingsHeader } from "@/components/kit/settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";

const path = "/settings/harnesses";
const results = {
  saved: "Policy saved. New turns use these permissions.",
  unchanged: "No settings changed.",
  stale: "Another owner session saved changes. Review the current settings before saving again.",
  invalid: "Invalid policy. Check the limits and try again.",
};

async function save(form: FormData) {
  "use server";
  const owner = await requireCan("change_settings");
  if (process.env.FACTORY_PLATFORM !== "azure") throw new Error("Azure only");
  const revision = Number(form.get("revision") ?? -1);
  const read = (h: AzureHarness) => {
    const checked = (name: string) => form.get(h + "." + name) === "on";
    return { enabled: checked("enabled"), edit: checked("edit"), runTests: checked("runTests"), requestPr: checked("requestPr"),
      ...Object.fromEntries(Object.keys(AZURE_SKILLS).map(key => [key, checked(key)])) };
  };
  const next = AzurePolicy.safeParse({ claude: read("claude"), copilot: read("copilot"), codex: read("codex"), jobCents: Number(form.get("jobCents")), jobCalls: Number(form.get("jobCalls")) });
  if (!next.success || !Number.isSafeInteger(revision) || revision < 0 || !form.has("complete")) redirect(path + "?result=invalid");
  const result = await saveAzurePolicy(db().db, owner.actor, revision, next.data);
  revalidatePath("/", "layout");
  redirect(path + "?result=" + result);
}

const blocked = {
  cursor: "The current adapter requires a Cursor account and direct vendor access.",
  grok: "Custom Responses routing works in isolation. Grok ACP still exposes shell and subagent tools outside the sandbox policy.",
} as const;

export async function AzureHarnesses({ result }: { result: string | string[] | undefined }) {
  const { policy, revision } = await loadAzurePolicy(db().db);
  const notice = typeof result === "string" && Object.hasOwn(results, result) ? results[result as keyof typeof results] : null;
  return <>
    <SettingsHeader title="Harnesses" description="Control which agents run in Azure ACA and what each can do." />
    <div className="mb-5 rounded-xl border bg-card p-4 text-sm">
      <h2 className="font-medium">GitHub Copilot via private LiteLLM</h2>
      <p className="mt-1 text-muted-foreground">Sonnet 5.5 and GPT-5.3-Codex · GitHub App authentication · No direct provider fallback</p>
      <p className="mt-2">Marshal uses ACP to drive each agent. Only model requests go through LiteLLM. The sandbox enforces tool permissions. PR publication and merging require separate human approval.</p>
    </div>
    <Link href="/settings/agents" className="mb-5 inline-flex font-medium text-sm underline">Manage agent profiles, skills, MCP and workflows →</Link>
    <form action={save} key={revision} className="space-y-5">
      <input type="hidden" name="revision" value={revision} />
      {notice && <p role="status" className="rounded-lg border bg-muted p-3 text-sm">{notice}</p>}
      <section className="space-y-3 rounded-xl border p-4 text-sm">
        <div className="flex items-center justify-between"><h2 className="font-medium">Cost and usage per job</h2><Link href="/spend" className="underline">View usage</Link></div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-2"><span>Model budget (US cents)</span><Input name="jobCents" type="number" min={1} max={100} step={1} defaultValue={policy.jobCents} required /></label>
          <label className="space-y-2"><span>Maximum model calls</span><Input name="jobCalls" type="number" min={1} max={64} step={1} defaultValue={policy.jobCalls} required /></label>
        </div>
        <p className="text-muted-foreground">Each call reserves an estimated maximum before it starts. A low budget can block the first call. Limits cover all attempts, including outstanding reservations. GitHub bills the organization separately.</p>
      </section>
      {AZURE_HARNESSES.map(id => {
        const access = policy[id];
        const toggle = (key: keyof typeof access, label: string, help?: string) => (
          <label key={key} className="flex items-center gap-2 py-1"><input type="checkbox" className="size-4 accent-primary" name={id + "." + key} defaultChecked={access[key] === true} /><span>{label}{help && <span className="mt-0.5 block text-xs text-muted-foreground">{help}</span>}</span></label>
        );
        return <fieldset key={id} aria-label={HARNESSES[id].label} className="rounded-xl border bg-card p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
            <h2 className="flex items-center gap-2 font-medium"><HarnessLogo harness={id} className="size-5" />{HARNESSES[id].label}<span className="text-sm text-muted-foreground">{azureModelLabel(id)}</span>{id !== "claude" && <span className="rounded-md bg-muted px-2 py-1 text-xs">Pilot</span>}</h2>
            {toggle("enabled", "Enabled")}
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div><h3 className="mb-1 font-medium">Tools and factory MCP</h3>
              {toggle("edit", "Edit and create files")}{toggle("runTests", "Run isolated Bun tests")}{toggle("requestPr", "Request PR review")}
            </div>
            <div><h3 className="mb-1 font-medium">Skill instructions</h3>
              {(Object.keys(AZURE_SKILLS) as (keyof typeof AZURE_SKILLS)[]).map(k => toggle(k, AZURE_SKILLS[k].label, AZURE_SKILLS[k].text))}
            </div>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">Always available when enabled · {id === "codex" ? "List and read checkout files" : "Read and search"} and MCP stage reporting</p>
        </fieldset>;
      })}
      <p className="text-sm text-muted-foreground">Skills add reviewed instructions to new turns. The agent library supports managed Factory MCP connections. External MCP binaries and the pstack bundle are disabled. Unrestricted shell access is blocked. Stop active jobs to revoke running tools. Disabling a harness blocks its next model call.</p>
      <div className="flex items-center justify-between gap-3"><Button type="submit" name="complete" value="1">Save policy</Button><Link href="/settings" className="text-sm underline">Choose workspace default</Link></div>
    </form>
    <section className="mt-6 space-y-3 text-sm"><h2 className="font-medium">Unavailable through this gateway</h2>
      {(Object.keys(blocked) as (keyof typeof blocked)[]).map(id => <div className="flex items-start gap-3 rounded-xl border p-4" key={id}>
        <HarnessLogo harness={id} className="mt-0.5 size-4 shrink-0" /><div><h3 className="font-medium">{HARNESSES[id].label}</h3><p className="text-muted-foreground">{blocked[id]}</p></div>
      </div>)}
    </section>
  </>;
}
