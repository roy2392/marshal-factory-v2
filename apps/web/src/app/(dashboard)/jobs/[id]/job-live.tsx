"use client";

import { type AzureHarness, HARNESSES } from "@factory/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TestResults } from "@/components/job/test-results";
import { JobDetail } from "@/components/job/job-detail";
import type { JobTab } from "@/components/job/job-tab";
import type { JobView } from "../../../../live/timeline";
import { useJobFeed } from "../../../../live/use-job-feed";

/** How close to the end of the page still counts as reading the tail. */
const TAIL_PX = 120;

/**
 * Keeps the window on the newest row, but only for a reader who scrolled down to the tail. The page opens at the top,
 * where the header and the next action are, and a page that does not scroll yet has nothing to follow.
 */
function useFollowTail(newest: string, following: boolean) {
  const atTail = useRef(false);
  const place = useRef(0);
  const follow = useRef(following);
  useLayoutEffect(() => {
    follow.current = following;
    if (following) window.scrollTo({ top: atTail.current ? document.documentElement.scrollHeight : place.current });
  }, [following]);
  useEffect(() => {
    const onScroll = () => {
      if (!follow.current) return;
      atTail.current = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - TAIL_PX;
      place.current = window.scrollY;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    // A reader at the tail stays there through any layout change, not only new rows: the working loader, an expanding row or a resized window.
    const pin = () => {
      if (follow.current && atTail.current) window.scrollTo({ top: document.documentElement.scrollHeight });
    };
    const resized = new ResizeObserver(pin);
    resized.observe(document.body);
    window.addEventListener("resize", pin);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", pin);
      resized.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    if (follow.current && atTail.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [newest]);
}

function useTab(initial: JobTab): [JobTab, (tab: JobTab) => void] {
  const [tab, setTab] = useState(initial);
  const choose = useCallback((next: JobTab) => {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "timeline") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  }, []);
  return [tab, choose];
}

/** Every tab spans the page. The review sticks its toolbar and tree under the page header (h-11) and above the footer (h-10). */
const FRAME = "flex w-full flex-col [--review-bottom:2.5rem] [--review-top:2.75rem]";

export function JobLive({
  job,
  initial,
  initialTab,
  readAt,
  flow,
}: {
  flow?: {
    name: string;
    blocked: string | null;
    steps: { name: string; harness: AzureHarness; model: string }[];
    revision: number;
    cents: number;
    calls: number;
  };
  job: string;
  initial: JobView;
  initialTab: JobTab;
  readAt: number;
}) {
  const { view, status, lastInitialKey, loadOlder } = useJobFeed(job, initial);
  const [tab, setTab] = useTab(initialTab);
  useFollowTail(view.items.at(-1)?.key ?? "", tab === "timeline");
  const position = view.turns.filter((t) => t.handoff).length;
  const agent = flow?.steps[position];
  const current = agent ? { ...view, harnessFrom: null, harness: { harness: agent.harness, model: agent.model } } : view;
  return (
    <div className={FRAME}>
      {flow && (
        <section aria-label="Agent workflow" className="border-b bg-muted/30 px-5 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <b>{flow.name}</b>
            <span className="text-muted-foreground">
              Revision {flow.revision} · {flow.calls} {flow.calls === 1 ? "call" : "calls"} max · ${(flow.cents / 100).toFixed(2)} limit
            </span>
          </div>
          <ol className="mt-2 flex flex-wrap gap-2">
            {flow.steps.map((s, i) => (
              <li
                key={i}
                aria-current={position === i ? "step" : undefined}
                className={"rounded-md border px-2 py-1 " + (position === i ? "bg-foreground text-background" : "bg-card")}
              >
                {i < position ? "✓" : i + 1} {s.name} · {HARNESSES[s.harness].label}
              </li>
            ))}
          </ol>
          {flow.blocked && (
            <p role="status" className="mt-2 font-medium text-destructive-foreground">
              Budget too low. {flow.blocked} Update the limits in Settings and submit a new job.
            </p>
          )}
          {view.turns.slice(0, -1).map((turn) =>
            turn.tests?.length ? (
              <div key={turn.id} className="mt-2 flex flex-wrap items-baseline gap-x-3">
                <span className="text-muted-foreground">Earlier evidence · Turn {turn.n}</span>
                <TestResults compact runs={turn.tests} />
              </div>
            ) : null,
          )}
        </section>
      )}
      <JobDetail job={job} view={current} status={status} lastInitialKey={lastInitialKey} loadOlder={loadOlder} tab={tab} onTab={setTab} readAt={readAt} />
    </div>
  );
}
