import { expect, test } from "bun:test";
import { budgetBlock, Catalog, INITIAL_CATALOG, resolvePlan, stepAccess, stepInstructions, HANDOFF } from "./agent-catalog";
import { INITIAL_AZURE_POLICY, AZURE_HARNESSES } from "./azure-policy";

const policy = structuredClone(INITIAL_AZURE_POLICY);
for (const id of AZURE_HARNESSES) policy[id].enabled = true;
test("impossible reservations are identified before starting a sandbox", () => {
  const plan = resolvePlan(INITIAL_CATALOG, policy, "workflow:delivery")!;
  expect(budgetBlock(plan)).toBeNull();
  expect(budgetBlock({ ...plan, calls: 2 })).toContain("one model call");
  expect(budgetBlock({ ...plan, cents: 8 })).toContain("Developer needs at least 10¢");
  plan.steps[0]!.agent = { ...plan.steps[0]!.agent, cents: 1 };
  expect(budgetBlock(plan)).toContain("Planner needs at least 4¢");
});
test("a flow cannot route around disabled dependencies or invent a remote binary", () => {
  expect(resolvePlan(INITIAL_CATALOG, INITIAL_AZURE_POLICY, "workflow:delivery")).toBeNull();
  const c = structuredClone(INITIAL_CATALOG);
  c.skills[0]!.enabled = false;
  expect(resolvePlan(c, policy, "workflow:delivery")).toBeNull();
  expect(Catalog.safeParse({ ...c, skills: [] }).success).toBeFalse();
  expect(Catalog.safeParse({ ...c, connectors: [{ ...c.connectors[0], command: "shell" }] }).success).toBeFalse();
  expect(Catalog.safeParse({ ...c, agents: [...c.agents, c.agents[0]] }).success).toBeFalse();
});
test("pinned instructions and tools narrow against live permissions; only the last agent can propose", () => {
  const c = structuredClone(INITIAL_CATALOG);
  c.connectors.forEach((x) => (x.requestPr = true));
  const plan = resolvePlan(c, { ...policy, jobCalls: 9 }, "workflow:delivery")!;
  expect(plan.calls).toBe(9);
  expect(stepAccess(plan, 0, policy, c)?.requestPr).toBeFalse();
  expect(stepAccess(plan, 1, policy, c)?.edit).toBeTrue();
  expect(stepAccess(plan, 2, policy, c)?.requestPr).toBeTrue();
  const live = structuredClone(c);
  live.agents[1]!.edit = false;
  live.connectors[1]!.runTests = false;
  expect(stepAccess(plan, 1, policy, live)).toMatchObject({ edit: false, runTests: false });
  expect(stepInstructions(plan, 1)).toContain(HANDOFF);
  expect(stepInstructions(plan, 2)).not.toContain(HANDOFF);
  live.skills[1]!.enabled = false;
  expect(stepAccess(plan, 1, policy, live)).toBeNull();
});

test("pins approved external reads and skill resources while respecting revocation",()=>{
  const c=structuredClone(INITIAL_CATALOG);
  const m=c.connectors[0]!;
  m.remote={server:"docs",tool:"lookup",version:"v1"};
  const skill=c.skills[0]!;
  skill.resources=[{path:"references/test.md",text:"Required example"}];
  const plan=resolvePlan(Catalog.parse(c),policy,"agent:planner")!;
  expect(stepAccess(plan,0,policy,c)?.external).toBe("lookup");
  expect(stepInstructions(plan,0)).toContain("Required example");
  m.remote.version="v2";
  expect(stepAccess(plan,0,policy,c)).toBeNull();
  skill.resources[0]!.path="../test.sh";
  expect(Catalog.safeParse(c).success).toBeFalse();
  skill.resources[0]!.path="references/test.md";
  skill.text="a".repeat(3999);
  skill.resources[0]!.text="b".repeat(1000);
  expect(Catalog.safeParse(c).success).toBeFalse();
});
