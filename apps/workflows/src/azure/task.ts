import { createDatabase, type Delivery } from "@factory/db";
import { dispatch, productionDeps, required } from "./dispatch";

const database = createDatabase(required("DATABASE_URL"), 4);
try {
  const run = (await Bun.stdin.json()) as Delivery;
  await dispatch(run, await productionDeps(database), database.pool);
} catch (error) {
  console.error("Azure task failed", error instanceof Error ? error.name : "unknown");
  process.exitCode = 1;
} finally {
  await database.end();
}
