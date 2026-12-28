import { harnessLabel, JobId } from "@factory/core";
import { approvePublication, pendingPublications } from "@factory/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { TestResults } from "@/components/job/test-results";
import { loadJobView } from "@/live/job-view";
import { Page } from "@/components/shell/page";
import { Button } from "@/components/ui/button";
import { requirePrincipal } from "../../../../../principal";
import { db } from "../../../../../services";

async function owner() {
  const me = await requirePrincipal();
  if (process.env.FACTORY_PLATFORM !== "azure" || me.role !== "owner") notFound();
  return me;
}

async function approve(job: string, id: string, digest: string, form: FormData) {
  "use server";
  const me = await owner();
  if (form.get("verified") !== "yes" || !(await approvePublication(db().pool, me, id, job, digest))) {
    throw new Error("This request is no longer available. Refresh and review the current change.");
  }
  redirect("/jobs/" + encodeURIComponent(job));
}

export default async function Publication({ params }: { params: Promise<{ id: string }> }) {
  await owner();
  const job = JobId.parse(decodeURIComponent((await params).id));
  const href = "/jobs/" + encodeURIComponent(job);
  const pending = await pendingPublications(db().pool, job);
  const view = pending.length ? await loadJobView(db().db, job) : null;
  return (
    <Page title="Review publication" parent={{ href, label: "Job" }}>
      <div className="space-y-5 text-sm">
        <p>
          Review the{" "}
          <Link className="underline" href={href + "?tab=diff"}>
            workspace diff
          </Link>{" "}
          and verify tests before allowing a branch push and pull request. Merging requires separate approval.
        </p>
        {!pending.length && <p>No publication is waiting for approval. Refresh after the agent requests a pull request.</p>}
        {pending.map(({ id, review }) => (
          <form key={id} action={approve.bind(null, job, id, review.digest)} className="space-y-4 rounded-lg border p-4">
            <h2 className="font-medium">{review.title}</h2>
            <p className="text-xs text-muted-foreground">Azure ACA sandbox · {view ? harnessLabel(view.harness.harness) : "Agent"} · GitHub Copilot via LiteLLM</p>
            <TestResults runs={view?.turns.find((turn) => turn.id === review.turn)?.tests} />
            <h3 className="font-medium">Agent proposal</h3>
            <p className="whitespace-pre-wrap break-words">{review.body}</p>
            <p className="break-all">
              {review.repo} · {review.branch} · Base {review.base}
            </p>
            <ul className="space-y-2">
              {review.files.map((file, i) => (
                <li key={i} className="break-all font-mono text-xs">
                  {file.path} <span className="text-muted-foreground">{file.hash}</span>
                </li>
              ))}
            </ul>
            <p className="break-all text-muted-foreground text-xs">Proposal SHA-256 {review.digest}</p>
            <label className="flex items-center gap-2">
              <input type="checkbox" name="verified" required value="yes" />I reviewed the changes and verified the regression tests.
            </label>
            <Button type="submit">Approve PR publication</Button>
            <p>To decline, stop the job. This request expires in 24 hours.</p>
          </form>
        ))}
      </div>
    </Page>
  );
}
