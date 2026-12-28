import { afterAll, beforeAll, expect, test } from "bun:test";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { azureInferenceComplete, loadAzurePolicy, saveAzurePolicy } from "./azure-policy";
import { actorOf, TurnId } from "@factory/core";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import {
  approvePublication,
  pendingPublications,
  reviewPublication,
  acquireRun,
  azureTasks,
  finishRun,
  readyRuns,
  registerAzureTurn,
  renewRun,
} from "./azure";

describeDb("Azure durable dispatch", () => {
  let temp: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    temp = await freshDatabase({ setup: migrate });
    pg = createDatabase(temp.url);
  });
  afterAll(async () => {
    await pg?.end();
    await temp?.drop();
  });
  test("workspace limits are versioned, repeated saves converge and stale tabs cannot override", async () => {
    const { policy, revision } = await loadAzurePolicy(pg.db);
    const by = actorOf("roy2392");
    const next = { ...policy, jobCalls: 12 };
    expect(await saveAzurePolicy(pg.db, by, revision, next)).toBe("saved");
    expect(await saveAzurePolicy(pg.db, by, revision, next)).toBe("unchanged");
    expect(await saveAzurePolicy(pg.db, by, revision, policy)).toBe("stale");
    expect((await loadAzurePolicy(pg.db)).policy).toEqual(next);
  });
  test("concurrent starts deduplicate, one receiver wins, a lost worker cannot commit", async () => {
    const pool = pg.pool;
    const tasks = azureTasks(pool);
    const runs = await Promise.all(Array.from({ length: 8 }, () => tasks.start("runTurn", ["turn"], "same")));
    const id = runs[0]!.runId;
    expect(new Set(runs.map((r) => r.runId)).size).toBe(1);
    expect(await readyRuns(pool)).toEqual([id]);
    expect(await readyRuns(pool)).toEqual([]);
    await pool.query("update azure_runs set publish_at=now() where id=$1", [id]);
    expect(await readyRuns(pool)).toEqual([id]);
    const claims = (await Promise.all([acquireRun(pool, id), acquireRun(pool, id)])).filter((r) => r !== null);
    expect(claims).toHaveLength(1);
    const old = claims[0]!;
    expect(await renewRun(pool, old)).toBeTrue();
    await pool.query("update azure_runs set available=now(),publish_at=now() where id=$1", [id]);
    expect(await renewRun(pool, old)).toBeFalse();
    expect(await readyRuns(pool)).toEqual([id]);
    const current = (await acquireRun(pool, id))!;
    expect(current.attempts).toBe(2);
    expect(await finishRun(pool, old, true)).toBeFalse();
    expect(await finishRun(pool, current, true)).toBeTrue();
    expect(await acquireRun(pool, id)).toBeNull();
    expect(await tasks.status(id)).toBe("succeeded");
    expect(await tasks.cancel(id)).toBe("over");
  });
  test("backoff and cancellation fence late deliveries", async () => {
    const tasks = azureTasks(pg.pool);
    const { runId } = await tasks.start("advanceJob", [], "retry");
    const claim = (await acquireRun(pg.pool, runId))!;
    expect(await finishRun(pg.pool, claim, false)).toBeTrue();
    expect(await tasks.status(runId)).toBe("pending");
    expect(await acquireRun(pg.pool, runId)).toBeNull();
    expect(await tasks.cancel(runId)).toBe("canceled");
    expect(await tasks.status(runId)).toBe("canceled");
    const next = await tasks.start("runTurn", [], "stop");
    const running = (await acquireRun(pg.pool, next.runId))!;
    expect(await tasks.cancel(next.runId)).toBe("canceled");
    expect(await renewRun(pg.pool, running)).toBeFalse();
    expect(await finishRun(pg.pool, running, true)).toBeFalse();
    expect(await tasks.cancel("trn-other")).toBe("not_found");
  });
  test("publishing is fenced by an owner's approval of the exact proposal", async () => {
    const pool = pg.pool;
    const { runId } = await azureTasks(pool).start("openPr", [], "review");
    const proposal = {
      job: "job",
      turn: "turn",
      repo: "acme/web",
      base: "base",
      branch: "branch",
      title: "title",
      body: "description",
      files: [{ path: "file", mode: "100644", contentBase64: "aGk=" }],
    };
    const first = (await acquireRun(pool, runId))!;
    expect(await reviewPublication(pool, first, proposal)).toBe("waiting");
    expect(await finishRun(pool, first, true)).toBeFalse();
    expect(await acquireRun(pool, runId)).toBeNull();
    const { review } = (await pendingPublications(pool, "job"))[0]!;
    expect(review).toMatchObject({ body: "description" });
    const owner = { role: "owner" as const, actor: actorOf("owner") };
    expect(await approvePublication(pool, { ...owner, role: "member" }, runId, "job", review.digest)).toBeFalse();
    expect(await approvePublication(pool, owner, runId, "job", "different")).toBeFalse();
    expect(await approvePublication(pool, owner, runId, "job", review.digest)).toBeTrue();
    const next = (await acquireRun(pool, runId))!;
    expect(await reviewPublication(pool, next, { ...proposal, body: "altered" })).toBe("waiting");
    const current = (await pendingPublications(pool, "job"))[0]!;
    expect(await approvePublication(pool, owner, runId, "job", current.review.digest)).toBeTrue();
    const last = (await acquireRun(pool, runId))!;
    expect(await reviewPublication(pool, last, { ...proposal, body: "altered" })).toBe("approved");
    expect(await finishRun(pool, last, true)).toBeTrue();
  });

  test("a gateway refusal or unsettled request cannot finish a successful Azure turn", async () => {
    const id = "turn_gateway_test";
    expect(await azureInferenceComplete(pg.db, id)).toBe(false);
    await pg.pool.query("insert into llm_calls(id,turn_id,endpoint,model,cost_nano_usd) values('test-codex',$1,'responses','gpt-5.3-codex',100)", [id]);
    expect(await azureInferenceComplete(pg.db, id)).toBe(false);
    await pg.pool.query("update llm_calls set settled_at=now(),end_reason='complete',upstream_status=200,usage='{}' where turn_id=$1", [id]);
    expect(await azureInferenceComplete(pg.db, id)).toBe(true);
    await pg.pool.query("update llm_calls set upstream_status=403 where turn_id=$1", [id]);
    expect(await azureInferenceComplete(pg.db, id)).toBe(false);
  });

  test("grant registration is repeatable without storing the bearer or rotating it on retry", async () => {
    const turn = TurnId.parse("turn_aaaaaaaaaaaaaaaaaaaaaaaa");
    await registerAzureTurn(pg.pool, turn, "fixture");
    await registerAzureTurn(pg.pool, turn, "fixture");
    await expect(registerAzureTurn(pg.pool, turn, "other")).rejects.toThrow();
    const { rows } = await pg.pool.query("select fingerprint from azure_turns");
    expect(rows[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
});
