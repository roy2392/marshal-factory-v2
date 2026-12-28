import { expect, test } from "bun:test";
import { finishTest, startTest } from "./test-runs";

test("Copilot CLI MCP successes and errors use the same Bun report as Claude", () => {
  const start = startTest("id", "factory-run_tests", '{"path":"a.test.ts"}')!;
  const output = "bun test ./a.test.ts — exit 0\n 1 pass\n 0 fail\nRan 1 test across 1 file. [3ms]";
  expect(finishTest(start, "completed", output)).toMatchObject({ status: "passed", counts: { passed: 1 } });
  const error = JSON.stringify({ code: "failure", message: "MCP server 'factory': " + output.replace("exit 0", "exit 1").replace("0 fail", "1 fail") });
  expect(finishTest(start, "failed", error)).toMatchObject({ status: "failed", exit: 1, counts: { failed: 1 } });
  expect(finishTest(start, "failed", output).status).toBe("failed");
  expect(finishTest(start, "completed", output.slice(0, 40)).status).toBe("unknown");
});

test("Codex MCP uses nested arguments and a structured result", () => {
  const run = startTest("a", "mcp.factory.run_tests", JSON.stringify({ arguments: { path: "a.test.ts" } }))!;
  const text = "bun test ./a.test.ts — exit 0\n 6 pass\n 0 fail\nRan 6 tests across 1 file. [5ms]\n";
  const output = JSON.stringify({ result: { content: [{ type: "text", text }] }, error: null });
  expect(finishTest(run, "completed", output)).toMatchObject({ status: "passed", counts: { passed: 6 } });
  expect(finishTest(run, "failed", output).status).toBe("failed");
  expect(finishTest(run, "completed", output.slice(0, 70)).status).toBe("unknown");
});
