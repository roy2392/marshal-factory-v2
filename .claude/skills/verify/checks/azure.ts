import { openDashboard } from "../scripts/drive";
import { acquireRun, azureTasks, createDatabase, reviewPublication } from "@factory/db";
if (process.env.FACTORY_AZURE_REPLAY !== "1" || new URL(process.env.DATABASE_URL!).hostname !== "localhost") throw new Error("local only");
const dashboard = await openDashboard("azure");
const { page, capture, note } = dashboard;
const db = createDatabase(process.env.DATABASE_URL!, 1);
try {
  const task = "Prepare a small change for human review";
  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(task, { timeout: 12000 });
  await capture("01-job", "main");
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/, { timeout: 15000 });
  const job = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1)!);
  note({ job });
  const activity = page.getByRole("list", { name: "Activity log" });
  await activity.getByText("Turn 1 started").waitFor({ timeout: 30000 });
  await capture("02-turn", "main");
  await activity.getByText(/Turn 1 ended/).waitFor({ timeout: 90000 });
  await page.getByText("Keep this change?", { exact: false }).first().waitFor({ timeout: 15000 });
  await capture("03-question", "main");
  await page.getByRole("tab", { name: "Diff" }).click();
  await page
    .getByRole("tabpanel", { name: "Diff" })
    .getByText(/review.ts/)
    .first()
    .waitFor({ timeout: 20000 });
  await capture("04-diff", "main");
  const {
    rows: [events],
  } = await db.pool.query(
    `select count(*)::int as events,
    count(*)-count(distinct(stream,stream_version)) as duplicates,
    count(*) filter(where type='stage.reported' and payload->>'stage'='waiting') as questions from events where job=$1`,
    [job],
  );
  const {
    rows: [usage],
  } = await db.pool.query(`select count(*)::int as settled from llm_calls l join turns t on t.id=l.turn_id where t.job=$1 and l.end_reason='complete'`, [
    job,
  ]);
  note({ events, usage });
  // A scratch job never publishes. Supply a separate local proposal to exercise the owner-only server action.
  const tasks = azureTasks(db.pool);
  const { runId } = await tasks.start("openPr", [], "review-fixture:" + job);
  const run = (await acquireRun(db.pool, runId))!;
  const turn = (await db.pool.query("select id from turns where job=$1", [job])).rows[0].id;
  const proposed = await reviewPublication(db.pool, run, {
    job,
    turn,
    repo: "acme/demo",
    base: "1".repeat(40),
    branch: "factory/proposal",
    title: "Review fixture",
    body: "Local only",
    files: [{ path: "review.ts", mode: "100644", contentBase64: Buffer.from("export const ready = true;\n").toString("base64") }],
  });
  if (proposed !== "waiting") throw new Error("Publication did not pause");
  await page.getByRole("link", { name: "Review publication" }).first().click();
  await page.getByRole("checkbox", { name: /reviewed the changes/ }).check({ timeout: 10000 });
  await capture("05-approval", "main");
  await page.getByRole("button", { name: "Approve PR publication" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/, { timeout: 15000 });
  const published = (await db.pool.query("select reviewed_by is not null as approved from azure_runs where id=$1", [runId])).rows[0];
  await tasks.cancel(runId);
  note({ localApprovalFixture: published.approved });
  if (!published.approved) throw new Error("Missing owner decision");
  if (Number(events.duplicates) !== 0 || Number(events.questions) !== 1 || usage.settled !== 3) throw new Error("incomplete proof");
} catch (err) {
  await capture("failure");
  throw err;
} finally {
  await dashboard.close();
  await db.end();
}
