import { type SetupStep, setupChecklist } from "@factory/core";
import { loadSetupFacts } from "@factory/db";
import { requirePrincipal } from "./principal";
import { db, sealingKey } from "./services";

export async function setupSteps(): Promise<SetupStep[]> {
  const me = await requirePrincipal();
  const steps = setupChecklist(await loadSetupFacts(db().db, sealingKey(), process.env.FACTORY_PLATFORM === "azure" || Boolean(process.env.ANTHROPIC_API_KEY), me.id));
  if (process.env.FACTORY_PLATFORM !== "azure") return steps;
  return steps.map((step) => {
    switch (step.id) {
      case "backup_key":
        return { ...step, detail: step.state === "done" ? "Backup confirmed." : "Verify the Azure Key Vault recovery plan for sealed credentials." };
      case "provider":
        return { ...step, title: "GitHub Copilot via LiteLLM", action: "View harnesses", detail: "Azure ACA · private model gateway" };
      case "base_snapshot":
        return { ...step, title: "Prepare the Azure ACA sandbox image", detail: step.state === "done" ? "Private disk image registered." : "Check the private disk image and worker configuration." };
      default:
        return step;
    }
  });
}
