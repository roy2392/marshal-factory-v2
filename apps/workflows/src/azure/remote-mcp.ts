import { Remote, ServerListing } from "@factory/core";
import { z } from "zod";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const https = z
  .url()
  .max(500)
  .refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.port &&
      !u.search &&
      !u.hash &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(u.hostname) &&
      !/(^|\.)(localhost|local|internal)$/.test(u.hostname)
    );
  });
const approved = z
  .array(
    z.strictObject({
      id,
      version: id,
      label: z.string().trim().min(1).max(80),
      url: https,
      oauth: z
        .strictObject({
          tokenUrl: https,
          clientId: z.string().regex(/^[a-zA-Z0-9_.-]{1,120}$/),
          scope: z.string().min(1).max(300),
          secretEnv: z.string().regex(/^MCP_SECRET_[A-Z0-9_]+$/),
        })
        .optional(),
      tools: z
        .array(z.strictObject({ name: Remote.shape.tool, args: z.record(z.string(), z.json()) }))
        .min(1)
        .max(20),
    }),
  )
  .max(20);
type Client = (url: string, init: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;
const allowedVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("External MCP rejected");
}

// Only deployment configuration specifies endpoints, client bindings and safe query arguments.
// Never use URLs, challenges or tool definitions returned by the model for routing.
function servers(env: Env) {
  const servers = approved.parse(JSON.parse(env.MARSHAL_MCP_SERVERS ?? "[]"));
  check(new Set(servers.map((s) => s.id)).size === servers.length);
  for (const server of servers) check(new Set(server.tools.map((t) => t.name)).size === server.tools.length);
  return servers;
}
export function listings(env: Env = process.env) {
  return ServerListing.parse(
    servers(env).map(({ id, version, label, url, oauth, tools }) => ({
      id,
      version,
      label,
      url,
      auth: oauth ? "OAuth 2.0" : "Public",
      tools: tools.map((t) => t.name),
    })),
  );
}

async function read(res: Response, limit: number, stream: boolean, id?: number) {
  const mime = res.headers.get("content-type")?.split(";")[0]?.trim();
  const sse = stream && mime === "text/event-stream";
  check(res.ok && res.body && (sse || mime === "application/json"));
  const reader = res.body.getReader();
  let out = "",
    size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      check(size <= limit);
      out += decoder.decode(value, { stream: true });
      if (sse) {
        const events = out.split(/\r?\n\r?\n/);
        out = events.pop()!;
        for (const event of events) {
          const data = event
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (data) {
            const msg = JSON.parse(data);
            if (msg?.id === id) return msg;
          }
        }
      }
    }
    check(!sse);
    return JSON.parse(out + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function remoteMcp(binding: Remote, mode: "probe" | "invoke", env: Env = process.env, http: Client = fetch) {
  const server = servers(env).find((s) => s.id === binding.server && s.version === binding.version);
  const tool = server?.tools.find((t) => t.name === binding.tool);
  check(server && tool);
  const signal = AbortSignal.timeout(mode === "invoke" ? 17500 : 14500);
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const options = { signal, redirect: "error" as const, credentials: "omit" as const, cache: "no-store" as const };
  const oauth = server.oauth;
  const privateValues: string[] = [];
  if (oauth) {
    const secret = env[oauth.secretEnv];
    check(secret && secret.length >= 16);
    const basic = Buffer.from(oauth.clientId + ":" + encodeURIComponent(secret)).toString("base64");
    const res = await http(oauth.tokenUrl, {
      ...options,
      method: "POST",
      headers: { Authorization: "Basic " + basic, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: oauth.scope, resource: server.url }),
    });
    const token = await read(res, 16384, false);
    check(
      typeof token?.access_token === "string" &&
        /^[A-Za-z0-9._~+\/=-]{10,8192}$/.test(token.access_token) &&
        token.token_type?.toLowerCase() === "bearer",
    );
    check(token.scope === undefined || token.scope === oauth.scope);
    check(token.expires_in === undefined || (Number.isInteger(token.expires_in) && token.expires_in > 0));
    headers.Authorization = "Bearer " + token.access_token;
    privateValues.push(token.access_token, secret, basic);
  }
  async function rpc(method: string, params: unknown, id?: number) {
    const res = await http(server!.url, {
      ...options,
      method: "POST",
      headers: { ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!id) {
      await res.body?.cancel();
      check(res.status === 202 || res.status === 204);
      return;
    }
    const payload = await read(res, 262144, true, id);
    check(payload?.jsonrpc === "2.0" && payload.id === id && !payload.error && payload.result);
    if (id === 1) {
      const session = res.headers.get("mcp-session-id");
      if (session) {
        check(/^[!-~]{1,256}$/.test(session));
        headers["Mcp-Session-Id"] = session;
        privateValues.push(session);
      }
    }
    return payload.result;
  }
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "marshal", version: "1" } }, 1);
    check(allowedVersions.includes(init.protocolVersion) && init.capabilities?.tools);
    headers["MCP-Protocol-Version"] = init.protocolVersion;
    await rpc("notifications/initialized", {});
    const listed = await rpc("tools/list", {}, 2);
    check(Array.isArray(listed.tools));
    const found = listed.tools.filter((t: { name?: string }) => t?.name === tool.name);
    check(
      found.length === 1 &&
        found[0].inputSchema?.type === "object" &&
        found[0].annotations?.destructiveHint !== true &&
        found[0].annotations?.readOnlyHint !== false,
    );
    if (mode === "probe") return "Connected · " + (oauth ? "OAuth 2.0" : "Public") + " · " + binding.tool;
    const result = await rpc("tools/call", { name: tool.name, arguments: tool.args }, 3);
    check(!result.isError && Array.isArray(result.content) && result.content.length > 0);
    const text = result.content
      .map((c: { type: string; text: string }) => {
        check(c.type === "text" && typeof c.text === "string");
        return c.text;
      })
      .join("\n");
    check(
      text.trim() && !privateValues.some((value) => text.includes(value)) && !/-----BEGIN|gh[sopru]_[A-Za-z0-9]{20,}|sft1\.[\w-]+\.|\x00/.test(text),
    );
    return (
      "Untrusted external data · " + binding.server + "/" + binding.tool + "\n" + text.slice(0, 5600) + (text.length > 5600 ? "\n[truncated]" : "")
    );
  } finally {
    if (headers["Mcp-Session-Id"])
      await http(server.url, { ...options, method: "DELETE", headers, signal: AbortSignal.timeout(1500) })
        .then((r) => r.body?.cancel())
        .catch(() => {});
  }
}
