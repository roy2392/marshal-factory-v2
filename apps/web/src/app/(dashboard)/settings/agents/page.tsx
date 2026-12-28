import { serverListings } from "../../../../jobs/probe-connector";
import { skillRevisions, agentUsage, catalogOf, loadAzurePolicy } from "@factory/db";
import { notFound } from "next/navigation";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";
import { Editor } from "./editor";

export const metadata = { title: "Agents & workflows" };
export default async function AgentSettings() {
  await requireCan("change_settings");
  if (process.env.FACTORY_PLATFORM !== "azure") notFound();
  const [{ catalog, revision }, { policy }, usage, servers, history] = await Promise.all([
    catalogOf(db().db),
    loadAzurePolicy(db().db),
    agentUsage(db().db),
    serverListings(),
    skillRevisions(db().db),
  ]);
  return <Editor servers={servers} history={history} initial={catalog} revision={revision} policy={policy} usage={usage} />;
}
