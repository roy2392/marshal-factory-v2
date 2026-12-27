import type { Lens, LensResult, LensSlot } from "@factory/driver/lens";

export function azureLens(): Lens {
  const origin = process.env.AZURE_LENS_URL;
  const key = process.env.AZURE_LENS_SECRET;
  if (!origin || !/^https:\/\/[a-z0-9.-]+\.internal\.[a-z0-9.-]+\.azurecontainerapps\.io$/.test(origin) || !key)
    throw new Error("Missing private Azure Lens configuration");
  async function read<T>(slot: LensSlot, action: string, rev?: string, path?: string): Promise<LensResult<T>> {
    try {
      const response = await fetch(origin + "/lens", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ action, id: slot.sandboxId, base: slot.base, workspace: slot.workspace, rev, path }),
      });
      if (response.status === 410) return { ok: false, refusal: "expired", detail: "Sandbox expired" };
      if (!response.ok) throw new Error();
      const result = (await response.json()) as LensResult<T>;
      return result.ok ? { ...result, takenAt: new Date(result.takenAt) } : result;
    } catch {
      return { ok: false, refusal: "unreachable", detail: "Private workspace inspector unavailable" };
    }
  }
  return { diff: (slot) => read(slot, "diff"), tree: (slot, rev) => read(slot, "tree", rev), file: (slot, path, rev) => read(slot, "file", rev, path) };
}
