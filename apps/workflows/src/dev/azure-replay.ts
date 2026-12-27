/** Isolated developer replay. Only a scratch workspace and loopback services are permitted. */
import { SandboxGroupId } from "@factory/core";
import {
  acquireRun,
  azureTasks,
  baseSnapshotStore,
  createDatabase,
  finishRun,
  llmTurnToken,
  readyRuns,
  registerAzureTurn,
  sealingKeysFrom,
} from "@factory/db";
import { loadDriverBundle } from "@factory/driver/host";
import { baseProvision, SandboxClient, type SandboxApi } from "@factory/sandbox";
import { LocalSandboxApi } from "@factory/testing";
import { mkdirSync } from "node:fs";
import { dispatch, required } from "../azure/dispatch";
import { noCrash } from "../turn/crash";
import { TURN_TIMINGS, type TurnDeps } from "../turn/deps";
import { seedReadyBaseSnapshot } from "./seed-base-snapshot";

const url = required("DATABASE_URL");
const root = required("FACTORY_LOCAL_SANDBOX_ROOT");
const baseUrl = required("AZURE_LITELLM_URL");
if (
  process.env.FACTORY_AZURE_REPLAY !== "1" ||
  !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl) ||
  new URL(url).hostname !== "localhost" ||
  !root.startsWith("/tmp/")
)
  throw new Error("local replay only");
const database = createDatabase(url);
const api = new LocalSandboxApi({}, { root });
mkdirSync(root + "/workspace", { recursive: true });
mkdirSync(root + "/home", { recursive: true });
const groupId = SandboxGroupId.parse("sbg-local000000000000000");
const provisionHash = baseProvision().hash;
const keys = sealingKeysFrom(process.env);
if (!(await baseSnapshotStore(database).findReady(provisionHash, groupId))) await seedReadyBaseSnapshot(database, provisionHash, groupId, "snp-local");
const deps: TurnDeps = {
  db: database.db,
  tasks: azureTasks(database.pool),
  sandboxes: new SandboxClient(api as unknown as SandboxApi),
  groupId,
  provisionHash,
  maxRunning: 3,
  networkPolicy: { type: "allow-list", hosts: ["127.0.0.1"] },
  sandboxEnv: { FACTORY_AGENT_USER: "", FACTORY_WORKSPACE_ROOT: root + "/workspace", HOME: root + "/home", FACTORY_CREDS_ROOT: root + "/factory/creds" },
  llm: { baseUrl, tokenFor: (t) => llmTurnToken(keys, t), azureGrant: (t, v) => registerAzureTurn(database.pool, t, v), openCallWaitMs: 1000 },
  connections: { method: async () => null, open: async () => null, writeBack: async () => "stale" },
  repoSecrets: async () => [],
  driver: { bundle: loadDriverBundle(), root: root + "/factory", credsRoot: root + "/factory/creds" },
  workspace: { rootInSandbox: root + "/workspace", user: null },
  source: { mode: "scratch" },
  crash: noCrash,
  clock: () => new Date(),
  timings: TURN_TIMINGS,
  log: (msg) => console.info(msg),
};
try {
  let worked = false;
  for (let i = 0; i < 180; i++) {
    const batch = await readyRuns(database.pool);
    for (const id of batch) {
      const run = await acquireRun(database.pool, id);
      if (!run) continue;
      worked = true;
      console.log(run.task);
      try {
        await dispatch(run, deps, database.pool);
        await finishRun(database.pool, run, true);
      } catch (error) {
        await finishRun(database.pool, run, false);
        throw error;
      }
    }
    if (!batch.length && worked) break;
    await Bun.sleep(500);
  }
  if (!worked) throw new Error("No work received");
} finally {
  api.dispose();
  await database.end();
}
