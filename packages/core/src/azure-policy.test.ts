import { expect, test } from "bun:test";
import { AZURE_MODEL, AzurePolicy, INITIAL_AZURE_POLICY, azureAllowed, azureInstructions } from "./azure-policy";
import { parseOverrides } from "./overrides";
import { resolveHarness } from "./harness";

test("only enabled routes can run, with no credential or model fallback", () => {
  const p = INITIAL_AZURE_POLICY;
  expect(azureAllowed(p, "claude", null)).toBe(true);
  expect(azureAllowed(p, "claude", "claude-opus-5-5")).toBe(false);
  for (const h of ["copilot", "codex", "cursor", "grok"] as const) expect(azureAllowed(p, h, AZURE_MODEL)).toBe(false);
  const policy = { ...p, copilot: { ...p.copilot, enabled: true } };
  expect(azureAllowed(policy, "copilot", AZURE_MODEL)).toBe(true);
  for (const change of [{ jobCents: 101 }, { jobCalls: 65 }, { jobCents: 0 }, { externalMcp: "foo" }]) expect(AzurePolicy.safeParse({ ...p, ...change }).success).toBe(false);
});

test("Copilot labels and picks keep the correct model and source", () => {
  const labels = parseOverrides(["agent:copilot", "model:" + AZURE_MODEL]);
  if (labels.kind !== "ok") throw new Error(labels.note);
  expect(resolveHarness([{ from: "label", value: labels.harness }, { from: "repo", value: { harness: "claude" } }])).toEqual({ harness: "copilot", model: AZURE_MODEL, from: "label" });
  expect(parseOverrides(["model:" + AZURE_MODEL])).toMatchObject({ harness: { harness: "claude" } });
  expect(parseOverrides(["agent:copilot", "model:gpt-5.5"]).kind).toBe("refused");
  expect(azureInstructions({ ...INITIAL_AZURE_POLICY.copilot, review: true, edit: false, requestPr: false })).toContain("Review changed files");
});

test("pre-Codex policies load with the new route closed until an owner opts in", () => {
  const p = INITIAL_AZURE_POLICY;
  const old = AzurePolicy.parse({ claude: p.claude, copilot: p.copilot, jobCalls: 4, jobCents: 25 });
  expect(azureAllowed(old, "codex", null)).toBe(false);
  const enabled = { ...old, codex: { ...old.codex, enabled: true } };
  expect(azureAllowed(enabled, "codex", "gpt-5.3-codex")).toBe(true);
  expect(azureAllowed(enabled, "codex", AZURE_MODEL)).toBe(false);
  expect(azureAllowed(enabled, "claude", "gpt-5.3-codex")).toBe(false);
  expect(parseOverrides(["model:gpt-5.3-codex"])).toMatchObject({ harness: { harness: "codex" } });
});
