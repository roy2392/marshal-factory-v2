"use client";

import { type Catalog, Skill, skillBody } from "@factory/core";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { loadSkills } from "./actions";

const box = "block w-full rounded-lg border bg-background px-3 py-2 text-sm";
type Mutate = (fn: (c: Catalog) => void) => void;
export type History = { revision: number; by: string; at: string }[];

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export function SkillLibrary({
  history,
  search,
  find,
  restore,
}: {
  history: History;
  search: string;
  find: (s: string) => void;
  restore: (s: Skill, copy: boolean) => void;
}) {
  const [rows, setRows] = useState<Skill[]>([]);
  const [message, say] = useState("");
  const [loading, setLoading] = useState(false);
  const [rev, setRev] = useState("");
  const [bundle, setBundle] = useState("");
  return (
    <div className="space-y-3">
      <Input
        type="search"
        aria-label="Find skills"
        placeholder="Find by name, tag or description"
        value={search}
        onChange={(e) => find(e.target.value)}
      />
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer font-medium">Import package or restore a revision</summary>
        <p className="my-2 text-xs text-muted-foreground">
          Use a Marshal JSON package with text resources. Imported packages start disabled and unassigned. For one SKILL.md, choose Add skill.
        </p>
        <textarea
          className={box}
          rows={3}
          aria-label="Skill package JSON"
          maxLength={100000}
          placeholder="Paste exported JSON"
          value={bundle}
          onChange={(e) => setBundle(e.target.value)}
        />
        <Button
          size="sm"
          variant="outline"
          className="my-2"
          disabled={!bundle.trim()}
          onClick={() => {
            try {
              const skill = Skill.parse(JSON.parse(bundle));
              restore({ ...skill, enabled: false }, true);
              setBundle("");
              say("Imported as a draft. Review before enabling.");
            } catch {
              say("Invalid package. Only Markdown instructions and bounded text resources are supported.");
            }
          }}
        >
          Import package
        </Button>
        <label className="block border-t pt-3">
          Saved library
          <select
            className={box}
            disabled={loading}
            value={rev}
            onChange={async (e) => {
              const next = e.target.value;
              setRev(next);
              setRows([]);
              say("");
              if (!next) return;
              setLoading(true);
              try {
                setRows(await loadSkills(Number(next)));
              } catch {
                say("Could not read this revision.");
              } finally {
                setLoading(false);
              }
            }}
          >
            <option value="">Choose a revision</option>
            {history.map((h) => (
              <option key={h.revision} value={h.revision}>
                Revision {h.revision} · {h.at.slice(0, 16).replace("T", " ")} UTC · {h.by}
              </option>
            ))}
          </select>
        </label>
        {loading && <p>Loading…</p>}
        {rev && (
          <p className="my-2 text-xs text-muted-foreground">
            Restore brings one version into the draft and preserves profile assignments. Save changes to activate.
          </p>
        )}
        {rows.map((row) => (
          <details className="my-2 rounded-md bg-muted p-2" key={row.id}>
            <summary className="cursor-pointer">
              {row.name} · {skillBody(row).length} characters
            </summary>
            <pre className="my-2 max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">{skillBody(row)}</pre>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                restore(row, false);
                say(row.name + " restored to the draft.");
              }}
            >
              Restore {row.name}
            </Button>
          </details>
        ))}
        {message && (
          <p role="status" className="mt-2">
            {message}
          </p>
        )}
      </details>
    </div>
  );
}

export function SkillDetails({ skill: s, data, update, copy }: { skill: Skill; data: Catalog; update: Mutate; copy: () => void }) {
  const edit = (f: (s: Skill) => void) => update((c) => f(c.skills.find((x) => x.id === s.id)!));
  const parsed = Skill.safeParse(s);
  return (
    <>
      <label className="text-sm">
        Description
        <Input
          value={s.description ?? ""}
          maxLength={240}
          onChange={(e) =>
            edit((x) => {
              const value = e.target.value;
              if (value) x.description = value;
              else delete x.description;
            })
          }
        />
      </label>
      <label className="text-sm">
        Tags · comma separated
        <Input
          value={s.tags?.join(",") ?? ""}
          onChange={(e) =>
            edit((x) => {
              x.tags = e.target.value
                .toLowerCase()
                .split(",")
                .map((t) => t.trim());
              if (!e.target.value) delete x.tags;
            })
          }
        />
      </label>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <b className="text-sm">Text resources · {skillBody(s).length} characters in prompt</b>
          <Button
            variant="outline"
            size="sm"
            disabled={(s.resources?.length ?? 0) >= 6}
            onClick={() => edit((x) => (x.resources ??= []).push({ path: "references/notes.md", text: "" }))}
          >
            Add resource
          </Button>
        </div>
        {s.resources?.map((r, i) => (
          <div className="grid gap-2 rounded-lg border p-3" key={i}>
            <Input aria-label={"Resource path " + (i + 1)} value={r.path} onChange={(e) => edit((x) => (x.resources![i]!.path = e.target.value))} />
            <textarea
              className={box}
              rows={3}
              aria-label={"Resource text " + (i + 1)}
              maxLength={2400}
              value={r.text}
              onChange={(e) => edit((x) => (x.resources![i]!.text = e.target.value))}
            />
            <Button variant="ghost" size="sm" onClick={() => edit((x) => x.resources!.splice(i, 1))}>
              Remove resource
            </Button>
          </div>
        ))}
        <p className="text-xs text-muted-foreground">
          Use references/ or assets/ with a .md, .txt, .csv or .json file. Text is included in the prompt. Keep all skills for a profile under 4,801
          characters. Never add secrets.
        </p>
      </div>
      <fieldset className="flex flex-wrap gap-4 text-sm">
        <legend className="mb-2 font-medium">Assign to profiles</legend>
        {data.agents.map((a, i) => (
          <label key={a.id} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={a.skills.includes(s.id)}
              onChange={(e) => update((c) => (c.agents[i]!.skills = e.target.checked ? [...a.skills, s.id] : a.skills.filter((id) => id !== s.id)))}
            />
            {a.name}
          </label>
        ))}
      </fieldset>
      <details className="text-sm">
        <summary className="cursor-pointer">Preview agent instructions</summary>
        <pre className="my-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-xs">{skillBody(s)}</pre>
      </details>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={copy}>
          Duplicate
        </Button>
        <Button size="sm" variant="outline" disabled={!parsed.success} onClick={() => download("SKILL.md", s.text)}>
          Export SKILL.md
        </Button>
        <Button size="sm" variant="outline" disabled={!parsed.success} onClick={() => download(s.id + ".json", JSON.stringify(parsed.data, null, 2))}>
          Export package
        </Button>
      </div>
    </>
  );
}
