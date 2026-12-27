import { retentionPolicy, TurnId } from "@factory/core";
import {
  azureTasks,
  baseSnapshotStore,
  beginTaskAttempt,
  type Database,
  type Delivery,
  gitHubAppCredentials,
  llmTurnToken,
  loadSettings,
  registerAzureTurn,
  reviewPublication,
  sealingKeysFrom,
} from "@factory/db";
import { gitHubApp, pullRequests } from "@factory/github";
import { SandboxClient } from "@factory/sandbox";
import { noJobCrash } from "../job/crash";
import { noCommandCrash } from "../command/crash";
import { RunCommandInput, runCommand } from "../command/run-command";
import { RunChecksInput, runChecks } from "../checks/run-checks";
import { AdvanceInput, advanceJob } from "../job/advance-job";
import { RetentionInput, retention } from "../ops/retention";
import { openPr, OpenPrInput } from "../pr/open-pr";
import { reconcile, ReconcileInput } from "../reconcile/reconcile";
import { syncRepo, SyncRepoInput } from "../repo/sync-repo";
import { noCrash } from "../turn/crash";
import { TURN_TIMINGS, type TurnDeps } from "../turn/deps";
import { runTurn } from "../turn/run-turn";
import { cloneSource, commandDepsOf, jobDepsOf, jobPrSecrets, readerOf, REACTOR_READ_RETRY } from "../services";
import { azureSandbox, GROUP, imageRef } from "./sandbox";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { ingestSource, IngestSourceInput } from "../sources/ingest-source";
import { pollSources, PollSourcesInput } from "../sources/poll-sources";
import { sourceLinks } from "../sources/links";
import { configureWebhook, ConfigureWebhookInput } from "../ops/configure-webhook";

export function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error("Missing " + key);
  return value;
}

export function gatewayOrigin(url: string) {
  const parsed = new URL(url);
  if (parsed.origin !== url || parsed.protocol !== "https:" || parsed.port || !parsed.hostname.endsWith(".azurecontainerapps.io"))
    throw new Error("Expected a private Container Apps HTTPS origin");
  return url;
}

export async function prepareImage(database: Database) {
  const ref = imageRef(required("AZURE_SANDBOX_IMAGE"));
  const snapshots = baseSnapshotStore(database);
  if (!(await snapshots.findReady(ref.hash, GROUP))) {
    try {
      await seedReadyBaseSnapshot(database, ref.hash, GROUP, ref.snapshot);
    } catch (err) {
      if (!(await snapshots.findReady(ref.hash, GROUP))) throw err;
    }
  }
}

export async function productionDeps(database: Database): Promise<TurnDeps> {
  const { db, pool } = database;
  const image = required("AZURE_SANDBOX_IMAGE");
  const baseUrl = gatewayOrigin(required("AZURE_LITELLM_URL"));
  const keys = sealingKeysFrom(process.env);
  return {
    db,
    groupId: GROUP,
    provisionHash: imageRef(image).hash,
    sandboxes: new SandboxClient(azureSandbox(pool, image, baseUrl), { callTimeoutMs: 180000 }),
    tasks: azureTasks(pool),
    maxRunning: (await loadSettings(db)).maxRunning,
    networkPolicy: { type: "allow-list", hosts: [new URL(baseUrl).hostname, "github.com"] },
    sandboxEnv: {},
    llm: { baseUrl, tokenFor: (t) => llmTurnToken(keys, t), azureGrant: (t, v) => registerAzureTurn(pool, t, v), openCallWaitMs: 15000 },
    connections: { method: async () => null, open: async () => null, writeBack: async () => "stale" },
    repoSecrets: async () => [],
    driver: {},
    workspace: { rootInSandbox: "/workspace", user: "runner" },
    source: cloneSource(db, process.env),
    crash: noCrash,
    clock: () => new Date(),
    timings: TURN_TIMINGS,
    log: (msg) => console.info(JSON.stringify({ component: "azure", msg })),
  };
}

export async function dispatch(run: Delivery, deps: TurnDeps, pool: Database["pool"]) {
  const { db, tasks, sandboxes, driver, clock, log } = deps;
  const {
    id,
    task,
    args: [input],
  } = run;
  const scratch = deps.source.mode === "scratch";
  const prReader = () => (scratch ? Promise.resolve(null) : readerOf(db, process.env, REACTOR_READ_RETRY));
  const wiring = { db, tasks, sandboxes, driver, prReader, turnDeps: async () => deps };
  const attempt = () => beginTaskAttempt(db, task, id);
  const baseTarget = async () => ({ provisionHash: deps.provisionHash, groupId: deps.groupId });
  const keys = sealingKeysFrom(process.env);
  switch (task) {
    case "runTurn":
      return runTurn(deps, TurnId.parse(input), await attempt());
    case "advanceJob": {
      const job = await jobDepsOf(wiring, id, noJobCrash, process.env);
      return advanceJob({ ...job, requireHumanReview: true }, AdvanceInput.parse(input));
    }
    case "openPr":
      return openPr(
        {
          ...wiring,
          log,
          crash: () => {},
          reviewPublication: (h, changes) =>
            reviewPublication(pool, run, {
              job: h.job,
              turn: h.turn,
              repo: h.repo,
              base: h.base.sha,
              branch: h.head.branch,
              title: h.text.title,
              body: h.text.body,
              files: changes.files,
            }),
          async pullRequests(turn, handed) {
            if (scratch) return null;
            const app = await gitHubAppCredentials(db, keys);
            return app ? pullRequests(gitHubApp(app), fetch, { secrets: await jobPrSecrets(db, keys, turn, handed) }) : null;
          },
        },
        OpenPrInput.parse(input),
        await attempt(),
      );
    case "syncRepo":
      return syncRepo({ db, tasks, clock, prReader, baseTarget }, SyncRepoInput.parse(input));
    case "runCommand":
      return runCommand(commandDepsOf(wiring, noCommandCrash), RunCommandInput.parse(input));
    case "runChecks":
      return runChecks({ ...deps, crash: () => {} }, RunChecksInput.parse(input), await attempt());
    case "reconcile":
      return reconcile({ db, tasks, sandboxes, baseTarget, unparsedGroupId: deps.groupId, clock, log }, ReconcileInput.parse(input));
    case "retention":
      return retention({ db, log, policy: retentionPolicy(process.env) }, RetentionInput.parse(input));
    case "configureWebhook":
      return configureWebhook({ db, keys, publicUrl: required("FACTORY_PUBLIC_URL") }, ConfigureWebhookInput.parse(input ?? {}));
    case "ingestSource":
    case "pollSources": {
      const intake = {
        db,
        tasks: async () => tasks,
        settings: await loadSettings(db),
        links: sourceLinks(db, { github: prReader, linear: async () => null }),
        log,
      };
      return task === "ingestSource" ? ingestSource(intake, IngestSourceInput.parse(input)) : pollSources(intake, PollSourcesInput.parse(input));
    }
    default:
      throw new Error("Task is disabled on Azure: " + task);
  }
}
