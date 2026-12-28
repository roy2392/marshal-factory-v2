import { expect, test } from "bun:test";
import { createDatabase } from "@factory/db";
import { describeDb, freshDatabase } from "@factory/testing";
import { azureUsage, latestAzureCall } from "./azure-readings";

describeDb("Azure dashboard", () => {
  test("Spend and Health include Codex Responses, exclude token counts and distinguish holds", async () => {
    const temp = await freshDatabase();
    const pg = createDatabase(temp.url, 1);
    try {
      await pg.pool.query(`
        create temp table jobs as select * from (values ('a','codex'), ('b','claude')) as j(id,harness);
        create temp table turns as select id, id as job from jobs;
        create temp table agent_steps(turn text,harness text);
        create temp table events(stream text default '',job text, type text, payload jsonb, created_at timestamp);
        insert into events(job,type,payload,created_at) values ('a','tool.started','{"title":"mcp.factory.run_tests"}', '2026-02-01');
        create temp table llm_calls(turn_id text, endpoint text, cost_nano_usd bigint, started_at date default '2026-02-01',
          settled_at date, end_reason text default 'complete', upstream_status int default 200, usage jsonb);
        insert into llm_calls(turn_id,endpoint,cost_nano_usd,settled_at,usage) values
          ('b','messages',50,'2026-02-01','{}'),
          ('a','responses',200,'2026-02-02','{"cacheRead":5}'),
          ('a','count_tokens',900,'2026-02-03','{}');
        insert into llm_calls(turn_id,endpoint,cost_nano_usd,end_reason) values ('a','responses',300,null)
      `);
      const rows = await azureUsage(pg.pool, new Date("2026-01-01"), new Date("2026-03-01"));
      expect(rows.find(r => r.harness === "codex")).toMatchObject({ calls: 2, holds: 1, cost: "200", reserved: "300", tests: 1, cache_read: "5" });
      expect(rows.find(r => r.harness === "claude")).toMatchObject({ calls: 1, cost: "50" });
      expect((await latestAzureCall(pg.pool))?.succeeded).toBe(true);
      await pg.pool.query("update llm_calls set upstream_status=403 where endpoint='responses'");
      expect((await latestAzureCall(pg.pool))?.succeeded).toBe(false);
    } finally {
      await pg.end();
      await temp.drop();
    }
  });
});
