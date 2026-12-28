import { expect, test } from "bun:test";
import {
  attemptBranch,
  actorOf,
  AZURE_HARNESSES,
  freshRunMemory,
  HANDOFF,
  INITIAL_AZURE_POLICY,
  INITIAL_CATALOG,
  jobId,
  nextJobStep,
  RepoFullName,
  reportMoveId,
  resolvePlan,
  SandboxId,
  SnapshotId,
} from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT } from "@factory/testing";
import { seedRepo } from "./repos";
import { migrate } from "./migrate";
import { createDatabase } from "./pool";
import { loadAzurePolicy, saveAzurePolicy } from "./azure-policy";
import { agentUsage, bindPlan, saveCatalog, handoff, workflowStatus } from "./agent-catalog";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";
import { appendTurnLines } from "./turn-log";
import { requestTurn } from "./requests";
import { azureTasks } from "./azure";
import { dispatchFirstPr } from "./dispatch";
import { moveStage } from "./stage";
import { claimJob } from "./jobs";
import { loadJobProgress } from "./job-progress";

describeDb("agent handoffs", () => {
  test("one checkout and three distinct harnesses, no shared session, no implicit publication", async () => {
    const temp = await freshDatabase({ setup: migrate });
    const pg = createDatabase(temp.url);
    const old = process.env.FACTORY_PLATFORM;
    process.env.FACTORY_PLATFORM = "azure";
    try {
      const repo = RepoFullName.parse("acme/web");
      await seedRepo(pg.db, repo);
      const policy = structuredClone(INITIAL_AZURE_POLICY);
      for (const id of AZURE_HARNESSES) policy[id].enabled = true;
      const actor = actorOf("owner");
      expect(await saveCatalog(pg.db, actor, 0, INITIAL_CATALOG)).toBe("saved");
      expect(await loadAzurePolicy(pg.db)).toEqual({ revision: 1, policy: INITIAL_AZURE_POLICY });
      expect(await saveAzurePolicy(pg.db, actor, 1, policy)).toBe("saved");
      expect(await saveCatalog(pg.db, actor, 0, { ...INITIAL_CATALOG, monthly: 500 })).toBe("stale");
      const plan = resolvePlan(INITIAL_CATALOG, policy, "workflow:delivery")!;
      const job = jobId("dashboard", "agent-run");
      const claimed = await claimJob(
        pg.db,
        {
          source: "dashboard",
          externalId: "agent-run",
          task: "Review",
          repo,
          claimedBy: "owner",
          harness: "claude",
          model: "claude-sonnet-5-5",
        },
        NO_LIMIT,
        (tx) => bindPlan(tx, job, 1, plan),
      );
      let turn = claimed.turn!;
      const sandboxId = SandboxId.parse("sbx-test1");
      const fact = async (f: TurnFact) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), f);
      await fact({ kind: "sandbox_reserved", name: "fx-x", recipeHash: null });
      await fact({ kind: "sandbox_attached", name: "fx-x", sandboxId, snapshotId: SnapshotId.parse("snp-test1"), credential: "proxy" });
      await fact({ kind: "workspace_prepared", path: "/workspace/x", baseSha: "a".repeat(40), mode: "scratch" });
      for (const [i, h] of (["claude", "codex", "copilot"] as const).entries()) {
        const progress = await loadTurnProgress(pg.db, turn);
        expect(progress.job.harness).toBe(h);
        expect(progress.turn.resume).toBeNull();
        expect(progress.workspace?.path).toBe("/workspace/x");
        await fact({ kind: "turn_started", runId: "trn-" + i, sandboxId, deadline: new Date(Date.now() + 90000), credential: "proxy" });
        await pg.pool.query(
          "insert into llm_calls(id,turn_id,endpoint,model,cost_nano_usd,upstream_status,end_reason,usage,settled_at) values($1,$1,$2,$3,500,200,'complete','{}',now())",
          [turn, h === "codex" ? "responses" : "messages", progress.turn.model],
        );
        await pg.db.transaction(async (tx) => {
          const [line] = await appendTurnLines(tx, { job, turn }, [
            {
              kind: "event",
              seq: 1,
              event: {
                type: "stage.reported",
                payload: { stage: "waiting", summary: "Evidence " + i, question: { text: HANDOFF, options: ["Continue", "Stop"] } },
              },
            },
          ]);
          await moveStage(tx, job, {
            stage: "waiting",
            at: line!.createdAt,
            eventId: reportMoveId(turn, 1),
            branch: attemptBranch(progress.job.key, progress.attempt),
          });
        });
        await fact({ kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd: 0.0000005 });
        const p = await loadJobProgress(pg.db, job, NO_LIMIT);
        expect(await dispatchFirstPr(pg.db, azureTasks(pg.pool), turn)).toBe("not_wanted");
        const wait = nextJobStep(p, { ...freshRunMemory(), checkedPrDispatch: new Set([turn]) }, new Date());
        expect(wait).toMatchObject({ kind: "wait", on: "answer" });
        const next = await handoff(pg.db, p, wait);
        if (i === 2) {
          expect(next).toEqual(wait);
          break;
        }
        expect(next.kind).toBe("request_turn");
        if (next.kind !== "request_turn") throw Error("handoff missing");
        expect(next.prompt).toContain("Evidence " + i);
        const request = () =>
          pg.db.transaction((tx) =>
            requestTurn(
              tx,
              p,
              { kind: next.kindOf, cause: next.cause, prompt: next.prompt, move: next.move, model: null, resume: "previous" },
              NO_LIMIT,
            ),
          );
        const r = await request();
        if (r.kind !== "requested") throw Error(r.kind);
        expect((await request()).kind).toBe("already");
        turn = r.turn;
      }
      expect((await workflowStatus(pg.db, job))?.rows.map((r) => r.position)).toEqual([0, 1, 2]);
      expect((await agentUsage(pg.db)).length).toBe(3);
    } finally {
      if (old === undefined) delete process.env.FACTORY_PLATFORM;
      else process.env.FACTORY_PLATFORM = old;
      await pg.end();
      await temp.drop();
    }
  });
});
