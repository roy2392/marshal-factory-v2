import type { Database } from "@factory/db";

const inferenceEndpoints = ["messages", "responses"];

interface Usage {
  harness: string;
  calls: number;
  holds: number;
  input: string;
  output: string;
  cache_read: string;
  cache_write: string;
  cost: string;
  reserved: string;
  tests: number;
  proposals: number;
  stages: number;
}

export async function azureUsage(pool: Database["pool"], from: Date, to: Date) {
  const { rows } = await pool.query<Usage>(`
    with calls as (
      select coalesce(s.harness,j.harness) as harness, count(*)::int calls, count(*) filter(where c.settled_at is null)::int holds,
        sum((c.usage->>'input')::bigint) as input, sum((c.usage->>'output')::bigint) as output,
        sum((c.usage->>'cacheRead')::bigint) as cache_read,
        sum(coalesce((c.usage->>'cacheWrite5m')::bigint,0) + coalesce((c.usage->>'cacheWrite1h')::bigint,0)) as cache_write,
        sum(c.cost_nano_usd) filter(where c.end_reason='complete') cost,
        sum(c.cost_nano_usd) filter(where c.settled_at is null) reserved
      from llm_calls c join turns t on t.id=c.turn_id join jobs j on t.job=j.id left join agent_steps s on s.turn=t.id
      where c.started_at >= $1 and c.started_at < $2 and c.endpoint = any($3::text[]) group by 1
    ), tools as (
      select coalesce(s.harness,j.harness) as harness,
        count(*) filter(where e.payload->>'title' in ('factory-run_tests','factory: run_tests','mcp__factory__run_tests','mcp.factory.run_tests'))::int tests,
        count(*) filter(where e.payload->>'title' in ('factory-request_pr','factory: request_pr','mcp__factory__request_pr','mcp.factory.request_pr'))::int proposals,
        count(*) filter(where e.payload->>'title' in ('factory-report_stage','factory: report_stage','mcp__factory__report_stage','mcp.factory.report_stage'))::int stages
      from events e join jobs j on e.job=j.id left join agent_steps s on e.stream='turn:'||s.turn where e.type='tool.started' and e.created_at >= $1 and e.created_at < $2 group by 1
    ) select * from calls full join tools using(harness)`, [from, to, inferenceEndpoints]);
  return rows;
}

export async function latestAzureCall(pool: Database["pool"]) {
  return (await pool.query<{ settled_at: Date; succeeded: boolean }>(
    "select settled_at, upstream_status = 200 and end_reason = 'complete' as succeeded from llm_calls where endpoint = any($1::text[]) and settled_at is not null order by settled_at desc limit 1",
    [inferenceEndpoints],
  )).rows[0];
}
