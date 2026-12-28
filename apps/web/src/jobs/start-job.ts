import {
  jobId,
  budgetBlock,
  resolvePlan,
  azureModel,
  azureAllowed,
  HARNESS_IDS,
  HARNESSES,
  type HarnessId,
  offersModel,
  type Principal,
  RepoFullName,
  turnCredentialSource,
} from "@factory/core";
import { bindPlan, ClaimSuperseded, catalogOf, loadAzurePolicy, connectionMethod, type Db } from "@factory/db";
import { TASK_MAX } from "@factory/events";
import { intake, type IntakeDeps, type IntakeRefusal, type IntakeResult, uuidOf } from "@factory/sources";
import { z } from "zod";

export const NewJobForm = z
  .object({
    submissionId: z.uuid(),
    route: z
      .string()
      .regex(/^(agent|workflow):[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    revision: z.coerce.number().int().positive().optional(),
    repo: z.string("Pick a repository.").pipe(RepoFullName),
    task: z
      .string()
      .trim()
      .min(1, "Describe the task first.")
      .max(TASK_MAX, `Keep the task to ${TASK_MAX.toLocaleString("en-US")} characters or fewer.`),
    harness: z.enum(HARNESS_IDS, "Pick a harness.").optional(),
    model: z
      .string()
      .nullish()
      .transform((model) => model || null),
  })
  .refine((form) => (form.harness === undefined ? form.model === null : offersModel(form.harness, form.model)), {
    message: "That harness does not offer this model. Pick one from the list.",
    path: ["model"],
  });
export type NewJobForm = z.infer<typeof NewJobForm>;

/** A turn on a harness with no credential ends `failed_not_connected`, so nothing may start on one or make it a default. */
export async function harnessConnected(db: Db, harness: HarnessId, model: string | null = null): Promise<boolean> {
  if (process.env.FACTORY_PLATFORM === "azure") return azureAllowed((await loadAzurePolicy(db)).policy, harness, model);
  return harness !== "copilot" && turnCredentialSource(harness, await connectionMethod(db, harness), null) !== null;
}

export async function notConnected(db: Db, form: NewJobForm): Promise<string | null> {
  if (form.route || form.harness === undefined || (await harnessConnected(db, form.harness, form.model))) return null;
  if (process.env.FACTORY_PLATFORM === "azure") return "This route is unavailable. Choose an enabled harness and its assigned model.";
  return `${HARNESSES[form.harness].label} is not connected. Connect it on the Connect page first.`;
}

/** The refusal for a default harness with no credential, which every job from an issue would fail on. */
export const unconnectedDefault = (harness: HarnessId) =>
  `${HARNESSES[harness].label} is not connected, so jobs from issues would fail on it. Connect it under Harnesses, or pick another harness.`;

export const START_REFUSALS: Readonly<Record<IntakeRefusal, (form: NewJobForm) => string>> = {
  repo_unavailable: (form) => `${form.repo} is not a registered, enabled repository. Pick one from the list.`,
  route_unavailable: () => "This harness or model is unavailable. Ask the owner to check Settings → Harnesses.",
  job_pruned: () => "This form already started a job, and that job's history has since been deleted. Reload the page to file a new job.",
};

export async function startJob(deps: IntakeDeps, me: Principal, form: NewJobForm): Promise<IntakeResult> {
  if (form.route) {
    const deny = { kind: "refused", reason: "route_unavailable" } as const;
    if (process.env.FACTORY_PLATFORM !== "azure" || form.task.length > 4500) return deny;
    const { catalog, revision } = await catalogOf(deps.db);
    if (!revision || revision !== form.revision) return deny;
    const plan = resolvePlan(catalog, (await loadAzurePolicy(deps.db)).policy, form.route);
    if (!plan || budgetBlock(plan)) return deny;
    const externalId = uuidOf(form.submissionId, form.task, form.route, revision);
    const harness = plan.steps[0]!.agent.harness;
    return intake(deps, {
      source: "dashboard",
      externalId,
      task: form.task,
      repo: form.repo,
      by: me.actor,
      harness,
      model: azureModel(harness),
      holds: (tx) => bindPlan(tx, jobId("dashboard", externalId), revision, plan),
    }).catch((error: unknown) => {
      if (error instanceof ClaimSuperseded) return deny;
      throw error;
    });
  }
  return intake(deps, {
    source: "dashboard",
    externalId: uuidOf(form.submissionId, form.task),
    task: form.task,
    repo: form.repo,
    by: me.actor,
    harness: form.harness,
    model: form.model,
  });
}
