import { budgetBlock, JobId } from "@factory/core";
import { workflowStatus, jobTitle, loadPrunedJob, resolveActors } from "@factory/db";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { jobTabOf } from "@/components/job/job-tab";
import { PrunedJobSummary } from "@/components/job/pruned-job";
import { NOT_FOUND_TITLE } from "@/components/not-found-copy";
import { Page } from "@/components/shell/page";
import { pageTitle } from "@/lib/page-title";
import { loadJobView } from "../../../../live/job-view";
import { requirePrincipal } from "../../../../principal";
import { db } from "../../../../services";
import { JobLive } from "./job-live";

export const dynamic = "force-dynamic";

const JOBS = { href: "/jobs", label: "Jobs" };

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  await requirePrincipal();
  const job = JobId.safeParse(decodeURIComponent((await params).id));
  const title = job.success ? ((await jobTitle(db().db, job.data)) ?? (await loadPrunedJob(db().db, job.data))?.title) : null;
  return title ? pageTitle(title, "Jobs") : pageTitle(NOT_FOUND_TITLE);
}

export default async function JobPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string | string[] }> }) {
  const me = await requirePrincipal();
  const job = JobId.safeParse(decodeURIComponent((await params).id));
  if (!job.success) notFound();
  const readAt = new Date();
  const view = await loadJobView(db().db, job.data);
  if (!view) {
    const pruned = await loadPrunedJob(db().db, job.data);
    if (!pruned) notFound();
    return (
      <Page parent={JOBS} crumb={pruned.title}>
        <PrunedJobSummary job={pruned} />
      </Page>
    );
  }
  const flow = process.env.FACTORY_PLATFORM === "azure" ? await workflowStatus(db().db, job.data) : null;
  const steps = flow?.plan.steps.map(({ agent }, i) => ({ name: agent.name, harness: agent.harness, model: flow.models[i]! }));
  const names = await resolveActors(db().db, [...new Set(view.activity.map((a) => a.actor))]);
  return (
    <Page
      parent={JOBS}
      crumb={view.title ?? "Job"}
      actions={
        process.env.FACTORY_PLATFORM === "azure" && me.role === "owner" ? (
          <Link className="text-sm underline" href={`/jobs/${encodeURIComponent(job.data)}/publication`}>
            Review publication
          </Link>
        ) : undefined
      }
      bleed
    >
      <ActorNamesProvider names={names}>
        <JobLive
          {...(flow && steps
            ? {
                flow: { name: flow.plan.name, blocked: budgetBlock(flow.plan), steps, revision: flow.revision, cents: flow.plan.cents, calls: flow.plan.calls },
              }
            : {})}
          job={job.data}
          initial={view}
          initialTab={jobTabOf((await searchParams).tab)}
          readAt={readAt.getTime()}
        />
      </ActorNamesProvider>
    </Page>
  );
}
