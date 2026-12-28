import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { existsSync } from "node:fs";

// Probe only the shipped stdio server. No socket, checkout, test execution, inherited secrets or user commands.
export function probeConnector(spec: { runTests: boolean; requestPr: boolean; reference: boolean }) {
  const bundle = ["packages/driver/dist/report-mcp.mjs", "../../packages/driver/dist/report-mcp.mjs"]
    .map((x) => resolve(x))
    .find((x) => existsSync(x));
  if (!bundle) return "MCP bundle missing.";
  const input =
    [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "marshal", version: "1" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
    ]
      .map((x) => JSON.stringify({ jsonrpc: "2.0", ...x }))
      .join("\n") + "\n";
  const result = spawnSync("node", [bundle], {
    input,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 128000,
    env: {
      NODE_ENV: "production",
      PATH: process.env.PATH,
      FACTORY_DISABLE_PR: spec.requestPr ? "0" : "1",
      FACTORY_AZURE_TESTS: spec.runTests ? "1" : "0",
      FACTORY_REFERENCE: spec.reference ? "test" : "",
    },
  });
  try {
    const frames = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const names = frames
      .find((f) => f.id === 2)
      ?.result.tools.map((tool: { name: string }) => tool.name)
      .sort();
    const want = [
      "report_stage",
      ...(spec.reference ? ["read_reference"] : []),
      ...(spec.runTests ? ["run_tests"] : []),
      ...(spec.requestPr ? ["request_pr"] : []),
    ].sort();
    if (result.status === 0 && frames[0]?.result?.serverInfo?.name === "factory" && names?.join() === want.join())
      return "Connected · " + names.join(", ");
  } catch {
    return "No valid MCP response.";
  }
  return "Tool check failed.";
}
