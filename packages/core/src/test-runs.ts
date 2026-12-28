// Only factory MCP calls are test runs. Never infer counts from assistant prose or PR text.
export interface TestRun {
  call: string;
  path: string;
  status: "running" | "passed" | "failed" | "unknown";
  exit?: number;
  counts?: { passed: number; failed: number; skipped: number; todo: number };
}

export function startTest(call: string, title: string, input: string): TestRun | null {
  if (title !== "mcp.factory.run_tests" && title !== "factory-run_tests" && title !== "factory: run_tests" && title !== "mcp__factory__run_tests") return null;
  try {
    const args = JSON.parse(input);
    const { path } = title === "mcp.factory.run_tests" ? args.arguments : args;
    if (typeof path !== "string" || !path || path.length > 220) return null;
    return { call, path, status: "running" };
  } catch {
    return null;
  }
}

// ACP wraps failures in a Markdown fence. Require the driver's exact invocation
// and Bun's final summary. A clipped transcript must never turn into a green zero.
export function finishTest(run: TestRun, status: "completed" | "failed", output: string): TestRun {
  if (output.startsWith("{")) {
    try {
      const wrapper = JSON.parse(output);
      const parts = wrapper.result?.content;
      if (Array.isArray(parts) && parts.length === 1 && parts[0].type === "text" && typeof parts[0].text === "string") {
        if (wrapper.error || wrapper.result.isError) status = "failed";
        output = parts[0].text;
      }
    } catch { return { ...run, status: status === "failed" ? "failed" : "unknown" }; }
  }
  if (status === "failed" && output.startsWith("{")) {
    try {
      const failure = JSON.parse(output);
      const prefix = "MCP server 'factory': ";
      if (failure.code === "failure" && typeof failure.message === "string" && failure.message.startsWith(prefix)) output = failure.message.slice(prefix.length);
    } catch { return { ...run, status: "failed" }; }
  }
  const text = output.replaceAll("\r\n", "\n").trim().replace(/^`{3}\n/, "").replace(/\n`{3}$/, "");
  const first = text.split("\n", 1)[0] ?? "";
  const command = `bun test ./${run.path} — `;
  const fallback = status === "failed" ? "failed" : "unknown";
  if (!first.startsWith(command)) return { ...run, status: fallback };
  const code = /^exit (\d{1,3})$/.exec(first.slice(command.length));
  if (!code) return { ...run, status: fallback };
  const exit = Number(code[1]);
  const summary = /\n((?: *\d{1,8} (?:pass|skip|todo|fail)\n){2,4})(?: *\d+ (?:expect\(\) calls|snapshots?)\n)*Ran \d+ tests? across \d+ files?\.[^\n]*$/.exec(text);
  const result: TestRun = { ...run, exit, status: exit ? "failed" : fallback };
  if (!summary?.[1]) return result;
  const totals = new Map<string, number>();
  for (const [, n, key] of summary[1].matchAll(/(\d+) (pass|fail|skip|todo)/g)) {
    if (!key || totals.has(key)) return result;
    totals.set(key, Number(n));
  }
  const passed = totals.get("pass");
  const failed = totals.get("fail");
  if (passed === undefined || failed === undefined) return result;
  const counts = { passed, failed, skipped: totals.get("skip") ?? 0, todo: totals.get("todo") ?? 0 };
  return { ...result, counts, status: failed ? "failed" : result.status === "unknown" && passed > 0 ? "passed" : result.status };
}
