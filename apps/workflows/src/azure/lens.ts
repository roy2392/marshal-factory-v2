import { SandboxId, Remote } from "@factory/core";
import { claimMcp, completeMcp, type Database } from "@factory/db";
import { createLens, loadLensScript, Sha, WorkspacePath } from "@factory/driver/lens";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { azureSandbox } from "./sandbox";
import { probeConnector } from "./probe-connector";
import { listings, remoteMcp } from "./remote-mcp";
import { required } from "./dispatch";

const request = z.strictObject({
  id: SandboxId,
  base: Sha,
  workspace: z.string().regex(/^\/workspace\/[\w-]+$/),
  action: z.enum(["diff", "tree", "file"]),
  rev: z.enum(["base", "work"]).optional(),
  path: WorkspacePath.optional(),
});

export function serveLens(database: Database) {
  const key = required("AZURE_LENS_SECRET");
  if (key.length < 32) throw new Error("weak Lens secret");
  const expected = Buffer.from("Bearer " + key);
  const lens = createLens(azureSandbox(database.pool, required("AZURE_SANDBOX_IMAGE"), required("AZURE_LITELLM_URL")), {
    clock: () => new Date(),
    script: () => loadLensScript("packages/driver/dist"),
  });
  return Bun.serve({
    port: 8080,
    maxRequestBodySize: 4096,
    async fetch(req) {
      const auth = Buffer.from(req.headers.get("authorization") ?? "");
      const route = new URL(req.url).pathname;
      if (route === "/mcp-invoke" && req.method === "POST") {
        const m = /^Bearer (sft1\.[A-Za-z0-9_-]{1,270}\.[A-Za-z0-9_-]{43})$/.exec(auth.toString());
        const grant = m?.[1] ? await claimMcp(database.pool, m[1]) : null;
        if (!grant) return new Response(null, { status: 403 });
        const text = await remoteMcp(grant.remote, "invoke");
        if (!(await completeMcp(database.pool, grant.turn))) return new Response(null, { status: 403 });
        return new Response(text, { headers: { "cache-control": "no-store" } });
      }
      if (
        req.method !== "POST" ||
        !["/lens", "/mcp-check", "/mcp-servers"].includes(route) ||
        auth.length !== expected.length ||
        !timingSafeEqual(auth, expected)
      )
        return new Response(null, { status: 404 });
      if (route === "/mcp-servers") return Response.json(listings());
      if (route === "/mcp-check") {
        const check = z
          .strictObject({ runTests: z.boolean(), requestPr: z.boolean(), reference: z.boolean(), remote: Remote.optional() })
          .safeParse(await req.json().catch(() => null));
        if (!check.success) return new Response(null, { status: 400 });
        const local = probeConnector(check.data);
        if (!check.data.remote || !local.startsWith("Connected")) return new Response(local);
        return new Response(await remoteMcp(check.data.remote, "probe"));
      }
      const input = request.safeParse(await req.json().catch(() => null));
      if (!input.success) return new Response(null, { status: 400 });
      const { id, workspace, base, action, rev, path } = input.data;
      const check = await database.pool.query(
        "select 1 from attempts where sandbox_id=$1 and workspace_path=$2 and base_sha=$3 and not sandbox_released",
        [id, workspace, base],
      );
      if (!check.rowCount) return new Response(null, { status: 410 });
      const slot = { sandboxId: id, workspace, base };
      if (action === "diff") return Response.json(await lens.diff(slot));
      if (action === "tree" && rev) return Response.json(await lens.tree(slot, rev));
      if (action === "file" && path && rev) return Response.json(await lens.file(slot, path, rev));
      return new Response(null, { status: 400 });
    },
    error: () => new Response(null, { status: 503 }),
  });
}
