import { Remote, type RunStatus, type TaskName, type TaskStarter, RETRY, type TurnId } from "@factory/core";
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "./pool";

type Pool = Database["pool"];
export interface Delivery {
  id: string;
  task: TaskName;
  args: unknown[];
  attempts: number;
  lease: string;
}

export function azureTasks(pool: Pool): TaskStarter {
  return {
    async start(task, args, key) {
      const digest = createHash("sha256")
        .update(JSON.stringify([task, key]))
        .digest("hex");
      const result = await pool.query<{ id: string }>(
        `insert into azure_runs(id,task,args,dedupe) values ($1,$2,$3,$4)
         on conflict (dedupe) do update set dedupe=excluded.dedupe returning id`,
        [randomUUID(), task, JSON.stringify(args), digest],
      );
      return { runId: result.rows[0]!.id };
    },
    async status(id) {
      const result = await pool.query<{ state: RunStatus }>("select state from azure_runs where id::text=$1", [id]);
      return result.rows[0]?.state ?? "unknown";
    },
    async cancel(id) {
      const result = await pool.query(
        "update azure_runs set state='canceled',args='[]'::jsonb,lease=null where id::text=$1 and state in ('pending','running')",
        [id],
      );
      if (result.rowCount) return "canceled";
      return (await this.status(id)) === "unknown" ? "not_found" : "over";
    },
  };
}

// The row is the outbox and the lease. A lost send or lost lock only delays the next notification.
export async function readyRuns(pool: Pool): Promise<string[]> {
  const rows = await pool.query<{ id: string }>(`
    with batch as (select id from azure_runs where state in ('pending','running') and available<=now()
      and publish_at<=now() order by publish_at limit 32 for update skip locked)
    update azure_runs r set publish_at=now()+interval '60 seconds'
    from batch where r.id=batch.id returning r.id`);
  return rows.rows.map((row) => row.id);
}

export async function acquireRun(pool: Pool, id: string): Promise<Delivery | null> {
  const result = await pool.query<Delivery>(
    `update azure_runs set state='running',lease=$2,attempts=attempts+1,available=now()+interval '90 seconds'
     where id=$1 and state in ('pending','running') and available<=now() returning id,task,args,lease,attempts`,
    [id, randomUUID()],
  );
  return result.rows[0] ?? null;
}

export async function renewRun(pool: Pool, run: Delivery) {
  return (
    (
      await pool.query("update azure_runs set available=now()+interval '90 seconds' where id=$1 and lease=$2 and state='running' and available>now()", [
        run.id,
        run.lease,
      ])
    ).rowCount === 1
  );
}

export async function finishRun(pool: Pool, run: Delivery, ok: boolean) {
  const policy = RETRY[run.task];
  const retry = !ok && run.attempts <= policy.maxRetries;
  const delay = retry ? policy.waitDurationMs * policy.backoffScaling ** (run.attempts - 1) : 0;
  const result = await pool.query(
    `update azure_runs set state=$3,args=case when $3='pending' then args else '[]'::jsonb end,lease=null,publish_at=now(),
    available=now()+$4::integer*interval '1 millisecond' where id=$1 and lease=$2 and state='running' and available>now()`,
    [run.id, run.lease, ok ? "succeeded" : retry ? "pending" : "failed", delay],
  );
  return result.rowCount === 1;
}

// Claim at most one external read per live turn, even across retries and worker replicas.
// The view intersects the immutable plan with the current grant and lease.
export async function claimMcp(pool: Pool, token: string) {
  const {rows}=await pool.query(`update agent_steps s set mcp_started_at=clock_timestamp()
    from marshal_mcp_turns a,agent_plans p
    where a.fingerprint=$1 and s.turn=a.id and s.mcp_started_at is null and p.job=s.job
    returning s.turn,p.plan->'steps'->s.position#>'{connector,remote}' as remote`,[createHash("sha256").update(token).digest("hex")]);
  return rows[0] ? { turn:rows[0].turn as string, remote:Remote.parse(rows[0].remote) } : null;
}

export async function completeMcp(pool:Pool,turn:string) {
  const done=await pool.query(`update agent_steps s set mcp_completed_at=clock_timestamp() from marshal_mcp_turns a
    where a.id=s.turn and s.turn=$1 and s.mcp_started_at is not null and s.mcp_completed_at is null`,[turn]);
  return done.rowCount===1;
}

export async function registerAzureTurn(pool: Pool, turn: TurnId, token: string) {
  const fingerprint = createHash("sha256").update(token).digest("hex");
  const grant = await pool.query(
    `insert into azure_turns(turn,fingerprint) values ($1,$2)
    on conflict(turn) do update set fingerprint=excluded.fingerprint
    where azure_turns.fingerprint=excluded.fingerprint returning turn`,
    [turn, fingerprint],
  );
  if (!grant.rowCount) throw new Error("turn credential changed during recovery");
}

type Proposal = {
  job: string;
  turn: string;
  repo: string;
  base: string;
  branch: string;
  title: string;
  body: string;
  files: readonly ({ path: string; deleted: true } | { path: string; mode: string; contentBase64: string })[];
};
type Summary = Omit<Proposal, "files"> & { digest: string; files: { path: string; hash: string }[] };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Park the same durable delivery. Clearing its lease fences the worker's subsequent finishRun.
// Re-read the workspace after approval. A changed byte, file mode, base, target or PR text invalidates approval.
export async function reviewPublication(pool: Pool, run: Delivery, proposal: Proposal): Promise<"approved" | "waiting" | "blocked"> {
  if (run.task !== "openPr") return "blocked";
  const { body, files, ...info } = proposal;
  const digest = hash(JSON.stringify([info, body, files]));
  const summary: Summary = {
    ...info,
    body,
    digest,
    files: files.map((f) => ({ path: f.path, hash: "deleted" in f ? "deleted" : hash(Buffer.from(f.contentBase64, "base64")) })),
  };
  const {
    rows: [active],
  } = await pool.query<{ digest: string | null; approved: boolean }>(
    `select review->>'digest' as digest, reviewed_by is not null and reviewed_at>now()-interval '24 hours' as approved
      from azure_runs where id=$1 and task='openPr' and lease=$2 and state='running' and available>now()`,
    [run.id, run.lease],
  );
  if (!active) return "blocked";
  if (active.digest === digest) return active.approved ? "approved" : "blocked";
  const held = await pool.query(
    `update azure_runs set review=$3,reviewed_at=null,reviewed_by=null,state='pending',
    available=now()+interval '24 hours',attempts=attempts-1,lease=null
    where id=$1 and lease=$2 and state='running' and available>now()`,
    [run.id, run.lease, JSON.stringify(summary)],
  );
  return held.rowCount ? "waiting" : "blocked";
}

export async function pendingPublications(pool: Pool, job: string) {
  return (
    await pool.query<{ id: string; review: Summary }>(
      `select id,review from azure_runs where task='openPr' and state='pending'
    and review->>'job'=$1 and reviewed_by is null and available>now() order by created`,
      [job],
    )
  ).rows;
}

export async function approvePublication(
  pool: Pool,
  owner: Pick<import("@factory/core").Principal, "role" | "actor">,
  id: string,
  job: string,
  digest: string,
) {
  if (owner.role !== "owner" || !owner.actor.startsWith("user:")) return false;
  const changed = await pool.query(
    `update azure_runs set reviewed_at=now(),reviewed_by=$4,available=now(),publish_at=now()
   where id=$1 and task='openPr' and state='pending' and review->>'job'=$2 and review->>'digest'=$3
    and reviewed_by is null and available>now()
    and not exists(select 1 from jobs where id=$2 and stop_requested_at is not null)`,
    [id, job, digest, owner.actor],
  );
  return changed.rowCount === 1;
}
