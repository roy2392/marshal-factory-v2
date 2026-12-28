import type { Connector } from "@factory/core";
import type { z } from "zod";

export async function probeConnector(spec: z.infer<typeof Connector>) {
  const origin = process.env.AZURE_LENS_URL;
  const key = process.env.AZURE_LENS_SECRET;
  if (!origin || !/^https:\/\/[a-z0-9.-]+\.internal\.[a-z0-9.-]+\.azurecontainerapps\.io$/.test(origin) || !key)
    return "Worker connection unavailable.";
  const result = await fetch(origin + "/mcp-check", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ runTests: spec.runTests, requestPr: spec.requestPr, reference: !!spec.reference }),
  });
  return result.ok ? (await result.text()).slice(0, 200) : "Worker test failed.";
}
