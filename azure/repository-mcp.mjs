// Standalone staging resource server. This service has no GitHub token, database or checkout.
import { randomBytes, timingSafeEqual } from "node:crypto";
const { MCP_CLIENT_SECRET, MCP_ORIGIN, PUBLIC_FORK } = process.env;
if (
  !/^https:\/\/[a-z0-9.-]+\.internal\.[a-z0-9.-]+\.azurecontainerapps\.io$/.test(MCP_ORIGIN ?? "") ||
  !/^[\w-]+\/[\w.-]+$/.test(PUBLIC_FORK ?? "") ||
  !MCP_CLIENT_SECRET ||
  MCP_CLIENT_SECRET.length < 40
)
  throw Error("Missing service configuration");
const resource = MCP_ORIGIN + "/mcp";
const auth = Buffer.from("Basic " + Buffer.from("marshal:" + MCP_CLIENT_SECRET).toString("base64"));
const scope = "repository.read";
const sessions = new Map();
const paths = new Map([
  ["get_reactor_source", "packages/core/src/reactor-failure.ts"],
  ["get_reactor_tests", "packages/core/src/reactor-failure.test.ts"],
]);
const headers = { "Cache-Control": "no-store" };
const json = (data, status = 200) => Response.json(data, { status, headers });
const reject = () => json({ error: "invalid_request" }, 400);
Bun.serve({
  port: 8080,
  maxRequestBodySize: 16384,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource/mcp")
      return json({ resource, authorization_servers: [MCP_ORIGIN], scopes_supported: [scope] });
    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server")
      return json({
        issuer: MCP_ORIGIN,
        token_endpoint: MCP_ORIGIN + "/oauth/token",
        grant_types_supported: ["client_credentials"],
        response_types_supported: [],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        scopes_supported: [scope],
      });
    if (req.method !== "POST" || req.headers.has("origin")) return reject();
    const authorization = req.headers.get("authorization") ?? "";
    for (const [id, until] of sessions) if (until <= Date.now()) sessions.delete(id);
    if (path === "/oauth/token") {
      const supplied = Buffer.from(authorization);
      if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) return json({ error: "invalid_client" }, 401);
      const form = new URLSearchParams(await req.text());
      if (form.get("grant_type") !== "client_credentials" || form.get("resource") !== resource || form.get("scope") !== scope || sessions.size >= 128)
        return reject();
      const token = randomBytes(32).toString("base64url");
      sessions.set("Bearer " + token, Date.now() + 60000);
      return json({ access_token: token, expires_in: 60, token_type: "Bearer", scope });
    }
    if (path !== "/mcp") return new Response(null, { status: 404 });
    if (!sessions.has(authorization))
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer resource_metadata="' + MCP_ORIGIN + '/.well-known/oauth-protected-resource/mcp"' },
      });
    const message = await req.json().catch(() => null);
    if (message?.jsonrpc !== "2.0") return reject();
    const { method, id, params } = message;
    const reply = (result) => json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({ protocolVersion: "2025-06-18", serverInfo: { name: "public-fork", version: "1.0.0" }, capabilities: { tools: {} } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list")
      return reply({
        tools: Array.from(paths, ([name, path]) => ({
          name,
          description: "Read " + path + " from the configured public fork",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        })),
      });
    if (method !== "tools/call" || !paths.has(params?.name) || Object.keys(params.arguments ?? {}).length)
      return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unavailable tool" } });
    const file = paths.get(params.name);
    const url = "https://raw.githubusercontent.com/" + PUBLIC_FORK + "/main/" + file;
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6500) });
    if (!res.ok) return json({ jsonrpc: "2.0", id, error: { code: -32000, message: "Public source unavailable" } });
    const text = await res.text();
    if (text.length > 5400) return reply({ isError: true, content: [{ type: "text", text: "File exceeds the configured bound." }] });
    console.info("MCP repository.read", params.name, res.status);
    return reply({ content: [{ type: "text", text: url + "\n" + text }] });
  },
  error: () => new Response(null, { status: 503 }),
});
