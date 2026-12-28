import type { TestRun } from "../../live/test-runs";
import { cn } from "@/lib/utils";

function Outcome({ run }: { run: TestRun }) {
  const counts = run.counts;
  const label = run.status === "running" ? "Running" : run.status === "failed" ? "Failed" : run.status === "passed" ? "Passed" : "Result unavailable";
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-x-2 tabular-nums", run.status === "failed" && "text-destructive-foreground", run.status === "passed" && "text-success-foreground")}>
      {(!counts || run.status === "unknown" || (run.status === "failed" && !counts.failed)) && <span className="font-medium">{label}</span>}
      {counts && <span>{counts.passed} passed · {counts.failed} failed{counts.skipped ? ` · ${counts.skipped} skipped` : ""}{counts.todo ? ` · ${counts.todo} todo` : ""}</span>}
    </span>
  );
}

export function TestResults({ runs = [], compact = false }: { runs?: readonly TestRun[]; compact?: boolean }) {
  const latest = runs.at(-1);
  const prior = runs.at(-2);
  if (compact) return latest ? (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs" title={latest.path}>
      <span className="text-muted-foreground">Bun tests</span>
      {prior && prior.path === latest.path && <><Outcome run={prior} /><span aria-label="then">→</span></>}
      <Outcome run={latest} />
      <span className="truncate font-mono text-muted-foreground">{latest.path.split("/").at(-1)}</span>
    </div>
  ) : null;
  return (
    <section aria-label="Sandbox test results" className="space-y-2 rounded-lg border bg-muted/25 p-4">
      <h3 className="font-medium">Sandbox test results</h3>
      {runs.map((run, i) => (
        <div key={run.call} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
          <span className="break-all"><span className="text-muted-foreground">Run {i + 1} · </span><code>{run.path}</code></span>
          <span className="inline-flex gap-3"><Outcome run={run} />{run.exit !== undefined && <span className="text-muted-foreground">Exit {run.exit}</span>}</span>
        </div>
      ))}
      <p className="text-xs text-muted-foreground">{latest ? "From this turn’s Bun output. Review the final diff and verify coverage before approving." : "No factory test runs recorded for this turn."}</p>
    </section>
  );
}
