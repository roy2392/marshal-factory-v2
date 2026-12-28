"use server";

import { Catalog, Connector } from "@factory/core";
import { saveCatalog, skillsAt } from "@factory/db";
import { revalidatePath } from "next/cache";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";
import { probeConnector } from "../../../../jobs/probe-connector";

export async function loadSkills(revision: number) {
  await requireCan("change_settings");
  if (process.env.FACTORY_PLATFORM !== "azure" || !Number.isSafeInteger(revision) || revision < 1) return [];
  return skillsAt(db().db, revision);
}

export async function saveAgents(revision: number, input: unknown) {
  const me = await requireCan("change_settings");
  const result = Catalog.safeParse(input);
  if (process.env.FACTORY_PLATFORM !== "azure" || !result.success || !Number.isSafeInteger(revision) || revision < 0) return "invalid";
  const status = await saveCatalog(db().db, me.actor, revision, result.data);
  revalidatePath("/", "layout");
  return status;
}

export async function testConnector(input: unknown) {
  await requireCan("change_settings");
  const spec = Connector.safeParse(input);
  if (process.env.FACTORY_PLATFORM !== "azure" || !spec.success) return "Invalid connection.";
  return probeConnector(spec.data);
}
