import { budgetBlock, resolvePlan, HARNESSES, AZURE_HARNESSES, can, repoHarness, resolveHarness, setupRemaining, workspaceHarness } from "@factory/core";
import { catalogOf, loadAzurePolicy, listConnections, listRepos, loadSettings } from "@factory/db";
import { GitBranchIcon } from "lucide-react";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { RenderCredit } from "@/components/brand/render-credit";
import { Greeting } from "@/components/home/greeting";
import { homeSetupStep } from "@/components/home/home-model";
import { NeedsYouLink } from "@/components/home/needs-you-link";
import { SetupNudgeLink } from "@/components/home/setup-nudge";
import { Page } from "@/components/shell/page";
import { EmptyPane } from "@/components/empty-pane";
import { requirePrincipal } from "../../principal";
import { db } from "../../services";
import { setupSteps } from "../../setup-steps";
import { NewJobForm } from "./new-job-form";
import { pageTitle } from "@/lib/page-title";

export const metadata = pageTitle("Home");

export const dynamic = "force-dynamic";

export default async function Home() {
  const me = await requirePrincipal();
  const azure = process.env.FACTORY_PLATFORM === "azure";
  const routes = azure ? (await loadAzurePolicy(db().db)).policy : null;
  const saved = azure ? await catalogOf(db().db) : null;
  const picks =
    saved?.revision && routes
      ? [...saved.catalog.workflows.map((w) => "workflow:" + w.id), ...saved.catalog.agents.map((a) => "agent:" + a.id)].flatMap((id) => {
          const plan = resolvePlan(saved.catalog, routes, id);
          return plan
            ? [
                {
                  id,
                  blocked: budgetBlock(plan),
                  label: plan.name + " · " + plan.steps.map((s) => HARNESSES[s.agent.harness].label).join(" → "),
                  limits: "Up to " + plan.calls + (plan.calls === 1 ? " call" : " calls") + " · $" + (plan.cents / 100).toFixed(2),
                },
              ]
            : [];
        })
      : [];
  const mayChangeSettings = can(me.role, "change_settings");
  const [connections, repos, settings, steps] = await Promise.all([
    listConnections(db().db),
    listRepos(db().db),
    loadSettings(db().db),
    mayChangeSettings ? setupSteps() : [],
  ]);
  const next = homeSetupStep(steps);
  const required = steps.filter((step) => !step.optional).length;
  const notice = next?.href ? <SetupNudgeLink step={{ ...next, href: next.href }} done={required - setupRemaining(steps)} total={required} /> : null;
  const connected = Object.fromEntries(connections.map((row) => [row.provider, row.method]));
  const enabled = repos
    .filter((repo) => repo.enabled)
    .map((repo) => ({
      fullName: repo.fullName,
      preset: resolveHarness([
        { from: "repo", value: repoHarness(repo.policy) },
        { from: "workspace", value: workspaceHarness(settings) },
      ]),
    }));
  return (
    <Page title="Home" width="2xl" center actions={<NeedsYouLink />}>
      <section aria-label="New job" className="flex flex-col">
        {enabled.length > 0 ? (
          <>
            <NewJobForm
              picks={picks}
              revision={saved?.revision ?? 0}
              azure={routes ? AZURE_HARNESSES.filter((id) => routes[id].enabled) : false}
              submissionId={randomUUID()}
              login={me.login}
              repos={enabled}
              connected={connected}
              preset={workspaceHarness(settings)}
              configure={mayChangeSettings}
              notice={notice}
            />
            {azure ? (
              <p className="mt-6 text-center text-xs text-muted-foreground">
                Azure ACA · GitHub Copilot via LiteLLM · Owner review required
                {mayChangeSettings && (
                  <>
                    {" "}
                    ·{" "}
                    <Link href="/settings/agents" className="underline">
                      Manage agents
                    </Link>
                  </>
                )}
              </p>
            ) : (
              <RenderCredit className="mt-8 self-center text-center text-[11px] text-muted-foreground">
                Agents run in Render sandboxes, orchestrated by Render Workflows.
              </RenderCredit>
            )}
          </>
        ) : (
          <>
            <Greeting login={me.login} />
            {notice}
            <EmptyPane
              icon={GitBranchIcon}
              title="No repository to work on"
              body={
                mayChangeSettings ? (
                  <>
                    Add one on the{" "}
                    <Link href="/repos" className="text-foreground underline underline-offset-4">
                      Repositories
                    </Link>{" "}
                    page.
                  </>
                ) : (
                  "Ask the owner to add one."
                )
              }
            />
          </>
        )}
      </section>
    </Page>
  );
}
