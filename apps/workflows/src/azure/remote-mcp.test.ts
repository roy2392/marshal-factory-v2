import { expect, test } from "bun:test";
import { listings, remoteMcp } from "./remote-mcp";

const binding = { server: "docs", version: "v1", tool: "lookup" };
const server = {
  id: "docs",
  version: "v1",
  url: "https://docs.example.org/mcp",
  label: "Documentation",
  oauth: { clientId: "marshal", secretEnv: "MCP_SECRET_TEST", scope: "docs.read", tokenUrl: "https://issuer.example.org/token" },
  tools: [{ name: "lookup", args: { path: "fixed" } }],
};
const env = { MARSHAL_MCP_SERVERS: JSON.stringify([server]), MCP_SECRET_TEST: "example-client-value" };
const token = "sample-oauth-response";
function fixture(value: string, destructive = false) {
  const calls: string[] = [];
  async function request(url: string, init: RequestInit) {
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    if (url === server.oauth.tokenUrl) {
      calls.push("oauth");
      expect(headers.get("authorization")).toStartWith("Basic ");
      expect(String(init.body)).toContain("grant_type=client_credentials");
      expect(String(init.body)).toContain(encodeURIComponent(server.url));
      return Response.json({ token_type: "Bearer", access_token: token, scope: "docs.read", expires_in: 60 });
    }
    expect(url).toBe(server.url);
    expect(headers.get("authorization")).toBe("Bearer " + token);
    if (init.method === "DELETE") {
      calls.push("delete");
      return new Response(null, { status: 204 });
    }
    const { id, method, params } = JSON.parse(String(init.body));
    calls.push(method);
    if (method === "initialize")
      return Response.json(
        { id, jsonrpc: "2.0", result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } },
        { headers: { "mcp-session-id": "demo-session" } },
      );
    expect(headers.get("mcp-session-id")).toBe("demo-session");
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list")
      return Response.json({
        id,
        jsonrpc: "2.0",
        result: { tools: [{ name: "lookup", inputSchema: { type: "object" }, annotations: { destructiveHint: destructive } }] },
      });
    expect(params).toEqual({ name: "lookup", arguments: { path: "fixed" } });
    return new Response(
      "event: message\r\ndata: " + JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: value }] } }) + "\r\n\r\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  return { calls, request };
}
test("approved OAuth endpoint and arguments only, SSE response and session cleanup", async () => {
  const f = fixture("file contents");
  expect(await remoteMcp(binding, "invoke", env, f.request)).toContain("file contents");
  expect(f.calls).toEqual(["oauth", "initialize", "notifications/initialized", "tools/list", "tools/call", "delete"]);
  expect(JSON.stringify(listings(env))).not.toContain("secretEnv");
  expect(JSON.stringify(listings(env))).not.toContain("issuer");
});
test("probing stops before tool execution; unapproved revisions and tools never reach the issuer", async () => {
  const f = fixture("test");
  await expect(remoteMcp({ ...binding, tool: "write" }, "invoke", env, f.request)).rejects.toThrow();
  await expect(remoteMcp({ ...binding, version: "v2" }, "invoke", env, f.request)).rejects.toThrow();
  expect(f.calls).toEqual([]);
  expect(await remoteMcp(binding, "probe", env, f.request)).toContain("OAuth 2.0");
  expect(f.calls).not.toContain("tools/call");
});
test("fail closed on dangerous hints, missing secrets, echo and invalid origins", async () => {
  const f = fixture("bad", true);
  await expect(remoteMcp(binding, "invoke", env, f.request)).rejects.toThrow();
  expect(f.calls).not.toContain("tools/call");
  await expect(remoteMcp(binding, "invoke", env, fixture(token).request)).rejects.toThrow();
  await expect(remoteMcp(binding, "invoke", { ...env, MCP_SECRET_TEST: "" }, fixture("safe").request)).rejects.toThrow();
  for (const url of [
    "http://localhost",
    "https://169.254.169.254/",
    "https://account:secret@example.org/mcp",
    "https://example.org/mcp?token=test",
  ]) {
    expect(() => listings({ ...env, MARSHAL_MCP_SERVERS: JSON.stringify([{ ...server, url }]) })).toThrow();
  }
});
