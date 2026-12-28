import { type ActorId, AzurePolicy, INITIAL_AZURE_POLICY } from "@factory/core";
import { desc, sql } from "drizzle-orm";
import type { Db, Queryable } from "./pool";
import { azurePolicies } from "./schema";

export async function loadAzurePolicy(db: Queryable) {
  const [row] = await db.select().from(azurePolicies).orderBy(desc(azurePolicies.revision)).limit(1);
  return { revision: row?.revision ?? 0, policy: row ? AzurePolicy.parse(row.policy) : INITIAL_AZURE_POLICY };
}

export function saveAzurePolicy(db: Db, by: ActorId, revision: number, change: AzurePolicy) {
  const policy = AzurePolicy.parse(change);
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('azure-policy',0))`);
    const current = await loadAzurePolicy(tx);
    if (JSON.stringify(policy) === JSON.stringify(current.policy)) return "unchanged";
    if (current.revision !== revision) return "stale";
    await tx.insert(azurePolicies).values({ policy, revision: revision + 1, changedBy: by });
    return "saved";
  });
}

// ACP can return end_turn even after a transport error. Check after the turn grant closes.
export async function azureInferenceComplete(db: Queryable, turn: string) {
  const { rows } = await db.execute<{ ok: boolean }>(sql`
    select count(*) > 0 and count(*) filter (
      where end_reason is distinct from 'complete' or upstream_status is distinct from 200
        or settled_at is null or usage is null
    ) = 0 as ok from llm_calls where turn_id = ${turn}
  `);
  return rows[0]?.ok === true;
}
