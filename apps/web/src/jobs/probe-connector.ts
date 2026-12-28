import { ServerListing, type Connector } from "@factory/core";
import type { z } from "zod";

async function queryWorker(path: string, body: unknown) {
  const origin = process.env.AZURE_LENS_URL;
  const key = process.env.AZURE_LENS_SECRET;
  if (!origin || !/^https:\/\/[a-z0-9.-]+\.internal\.[a-z0-9.-]+\.azurecontainerapps\.io$/.test(origin) || !key) throw Error("Worker unavailable");
  const result = await fetch(origin + path, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(19000),
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return result;
}
export async function serverListings() {
  try {
    const res = await queryWorker("/mcp-servers", {});
    if (res.ok) return ServerListing.parse(await res.json());
  } catch {
    return null;
  }
  return null;
}
export async function probeConnector(spec: z.infer<typeof Connector>) {
  const result = await queryWorker("/mcp-check", {
    runTests: spec.runTests,
    requestPr: spec.requestPr,
    reference: !!spec.reference,
    remote: spec.remote,
  });
  return result.ok ? (await result.text()).slice(0, 200) : "Worker test failed.";
}
