import { azureUsage } from "../../../azure-readings";
import { AZURE_HARNESSES, AZURE_SKILLS, HARNESSES } from "@factory/core";
import { loadAzurePolicy } from "@factory/db";
import Link from "next/link";
import { db } from "../../../services";

export async function AzureUsage({ from, to, owner }: { from: Date; to: Date; owner: boolean }) {
  const { policy } = await loadAzurePolicy(db().db);
  const rows = await azureUsage(db().pool, from, to);
  const dollars = (nano?: string) => "$" + (Number(nano ?? 0) / 1e9).toFixed(4);
  const count = (n?: string | number) => Number(n ?? 0).toLocaleString("en-US");
  return <section aria-label="LiteLLM usage" className="space-y-3 rounded-xl border bg-card p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-medium">GitHub Copilot · LiteLLM usage</h2>
      {owner && <Link href="/settings/harnesses" className="underline">Manage budgets, skills and MCP</Link>}
    </div>
    <p>Current limits per job · ${(policy.jobCents / 100).toFixed(2)} · {policy.jobCalls} calls</p>
    <div className="grid gap-3 sm:grid-cols-2">
      {AZURE_HARNESSES.map(id => {
        const r = rows.find(row => row.harness === id);
        const skills = (Object.keys(AZURE_SKILLS) as (keyof typeof AZURE_SKILLS)[]).filter(k => policy[id][k]).map(k => AZURE_SKILLS[k].label);
        return <article key={id} className="space-y-1 rounded-lg bg-muted/50 p-3 tabular-nums">
          <h3 className="flex flex-wrap justify-between gap-1 font-medium">{HARNESSES[id].label}<span>{dollars(r?.cost)} estimated</span></h3>
          <p>{policy[id].enabled ? "Enabled" : "Disabled"} · {count(r?.calls)} calls · {count(r?.holds)} unsettled ({dollars(r?.reserved)} held)</p>
          <p>{count(r?.input)} uncached input tokens · {count(r?.output)} output tokens</p>
          <p>{count(r?.cache_read)} cache read tokens · {count(r?.cache_write)} cache write tokens</p>
          <p className="text-muted-foreground">MCP · {count(r?.stages)} stage calls · {count(r?.tests)} test runs · {count(r?.proposals)} PR requests</p>
          <p className="text-muted-foreground">Current skills · {skills.join(", ") || "No optional instructions"}</p>
        </article>;
      })}
    </div>
    <p className="text-xs text-muted-foreground">Retained calls and tool starts in the selected interval. Token estimates exclude Azure compute. Organization credits and actual charges are reported by GitHub. The totals below group turns by completion time.</p>
  </section>;
}
