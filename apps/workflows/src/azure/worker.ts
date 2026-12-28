import { ManagedIdentityCredential } from "@azure/identity";
import { ServiceBusClient } from "@azure/service-bus";
import { RETRY, TASK_TIMEOUT_SECONDS } from "@factory/core";
import { acquireRun, awaitSchema, azureTasks, createDatabase, type Delivery, finishRun, readyRuns, renewRun } from "@factory/db";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { prepareImage, required } from "./dispatch";
import { serveLens } from "./lens";

if (process.env.FACTORY_PLATFORM !== "azure") throw new Error("expected Azure platform");
const namespace = required("AZURE_SERVICE_BUS_NAMESPACE");
if (!/^[a-z0-9-]+\.servicebus\.windows\.net$/.test(namespace)) throw new Error("invalid Service Bus namespace");
const database = createDatabase(required("DATABASE_URL"), 12);
await awaitSchema(database.pool, { waitMs: 90000 });
await prepareImage(database);
const tasks = azureTasks(database.pool);
const bus = new ServiceBusClient(namespace, new ManagedIdentityCredential(required("AZURE_CLIENT_ID")));
const queue = required("AZURE_SERVICE_BUS_QUEUE");
const sender = bus.createSender(queue);
const receiver = bus.createReceiver(queue, { receiveMode: "peekLock", maxAutoLockRenewalDurationInMs: 0 });
const lens = serveLens(database);
const workers = new Set<Promise<void>>();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    stopping = true;
  });

async function handle(run: Delivery) {
  if (run.attempts > RETRY[run.task].maxRetries + 1) {
    await finishRun(database.pool, run, false);
    return;
  }
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./task.ts", import.meta.url))], {
    stdin: new Blob([JSON.stringify(run)]),
    stdout: "inherit",
    stderr: "inherit",
  });
  const deadline = Date.now() + TASK_TIMEOUT_SECONDS[run.task] * 1000;
  try {
    while (child.exitCode === null && !stopping && Date.now() < deadline) {
      if (await Promise.race([child.exited.then(() => true), sleep(3000, false)])) break;
      if (!(await renewRun(database.pool, run))) return;
    }
    if (!stopping) await finishRun(database.pool, run, child.exitCode === 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

const warn = () => console.error("Azure dispatch failed. Unfinished work remains in PostgreSQL.");
let previous = "";
try {
  while (!stopping) {
    try {
      const at = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
      if (previous !== at) {
        await tasks.start("reconcile", [{ at }], "tick:" + at);
        previous = at;
      }
      for (const id of await readyRuns(database.pool)) await sender.sendMessages({ body: { id }, messageId: crypto.randomUUID() });
      if (workers.size >= 8) {
        await sleep(500);
        continue;
      }
      for (const msg of await receiver.receiveMessages(8 - workers.size, { maxWaitTimeInMs: 1500 })) {
        const notice = z.strictObject({ id: z.uuid() }).safeParse(msg.body);
        if (!notice.success) {
          await receiver.deadLetterMessage(msg, { deadLetterReason: "invalid notification", deadLetterErrorDescription: "expected run identifier" });
          continue;
        }
        const run = await acquireRun(database.pool, notice.data.id);
        if (run) {
          const work = handle(run)
            .catch(warn)
            .finally(() => workers.delete(work));
          workers.add(work);
        }
        // Acknowledge only after the durable lease or a known duplicate. PostgreSQL owns recovery.
        await receiver.completeMessage(msg);
      }
    } catch {
      warn();
      await sleep(2500);
    }
  }
} finally {
  stopping = true;
  await Promise.allSettled(workers);
  await lens.stop(true);
  await bus.close();
  await database.end();
}
