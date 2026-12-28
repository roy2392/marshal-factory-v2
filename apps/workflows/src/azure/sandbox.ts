import { ProvisionHash, SandboxGroupId, SnapshotId } from "@factory/core";
import type { Database } from "@factory/db";
import type { SandboxApi, SandboxStatus } from "@factory/sandbox";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const GROUP = SandboxGroupId.parse("sbg-azure");
export function imageRef(image: string) {
  if (!image.trim()) throw new Error("missing sandbox disk image ID");
  const hash = ProvisionHash.parse(createHash("sha256").update(image).digest("hex"));
  return { hash, snapshot: SnapshotId.parse("snp-" + hash.slice(0, 24)) };
}

type Request = { op: string; id: string; remote?: string; command?: string; path?: string; data?: string };
type Row = { id: string; name: string; remote: string; created: Date };
const sdkPath = fileURLToPath(new URL("../../../../azure/sandbox.py", import.meta.url));

async function* sdk(request: Request, signal?: AbortSignal) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(PATH|HOME|IDENTITY_ENDPOINT|IDENTITY_HEADER|AZURE_(CLIENT_ID|SUBSCRIPTION_ID|RESOURCE_GROUP|LITELLM_URL|SANDBOX_[A-Z_]+))$/.test(k),
    ),
  );
  const child = spawn("python3", ["-I", "-B", sdkPath], { env, stdio: ["pipe", "pipe", "ignore"], signal, timeout: 900_000 });
  const done = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => child.kill());
  child.stdin.end(JSON.stringify(request));
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const item = z.record(z.string(), z.unknown()).parse(JSON.parse(line));
      if (item.failed) throw Object.assign(new Error("Azure sandbox SDK request failed"), { statusCode: item.failed });
      yield item;
    }
    if (!(await done)) throw new Error("Azure sandbox SDK exited abnormally");
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

export function azureSandbox(pool: Database["pool"], image: string, gateway: string, invoke = sdk): SandboxApi {
  const ref = imageRef(image);
  const policy = { type: "allow-list", rules: [{ domain: new URL(gateway).hostname }, { domain: "github.com" }] };
  const record = (row: Row, status: SandboxStatus) => ({
    id: row.id,
    name: row.name,
    status,
    sandboxGroupId: GROUP,
    networkPolicy: policy,
    createdAt: row.created.toISOString(),
  });
  const missing = () => Object.assign(new Error("sandbox unavailable"), { statusCode: 404 });
  async function lookup(id: string) {
    const {
      rows: [row],
    } = await pool.query<Row>("select * from azure_sandboxes where id=$1 and ended is null", [id]);
    if (!row) throw missing();
    return { id, remote: row.remote };
  }
  async function one(req: Request) {
    const result = [];
    for await (const item of invoke(req)) result.push(item);
    if (result.length !== 1) throw new Error("incomplete sandbox response");
    return result[0]!;
  }
  async function current(row: Row) {
    const { state } = await one({ op: "get", id: row.id, remote: row.remote });
    const statuses: Record<string, SandboxStatus> = {
      Running: "running",
      Idle: "suspended",
      Creating: "creating",
      Stopping: "suspending",
      Stopped: "suspended",
    };
    return record(row, statuses[String(state)] ?? "errored");
  }
  const unsupported = async (): Promise<never> => {
    throw new Error("Azure uses immutable disk images");
  };
  return {
    async create(input) {
      if (input.snapshotId !== ref.snapshot || input.sandboxGroupId !== GROUP || !input.name || input.networkPolicy?.type !== "allow-list")
        throw new Error("unapproved sandbox configuration");
      const id = "sbx-" + randomUUID().replaceAll("-", "");
      const remote = z
        .string()
        .min(1)
        .parse((await one({ op: "create", id })).remote);
      try {
        const {
          rows: [row],
        } = await pool.query<Row>("insert into azure_sandboxes(id,name,remote) values($1,$2,$3) returning *", [id, input.name, remote]);
        return record(row!, "running");
      } catch (err) {
        await one({ op: "delete", id, remote });
        throw err;
      }
    },
    async get(id) {
      const {
        rows: [row],
      } = await pool.query<Row>("select * from azure_sandboxes where id=$1 and ended is null", [id]);
      if (!row) throw missing();
      return current(row);
    },
    async list({ name, cursor, status, limit = 100 }) {
      const page = [];
      let after = cursor ?? "";
      while (page.length < limit) {
        const rows = (
          await pool.query<Row>(
            `select * from azure_sandboxes where ended is null and id>$1
          and ($2::text is null or name=$2) order by id limit 4`,
            [after, name ?? null],
          )
        ).rows;
        if (!rows.length) break;
        const records = await Promise.all(
          rows.map(async (row) => {
            try {
              return await current(row);
            } catch (error) {
              if ((error as { statusCode?: number }).statusCode !== 404) throw error;
              await pool.query("update azure_sandboxes set ended=now() where id=$1", [row.id]);
              return null;
            }
          }),
        );
        for (const sandbox of records) {
          if (sandbox && (!status || status.includes(sandbox.status))) page.push({ sandbox, cursor: sandbox.id });
          if (page.length === limit) break;
        }
        after = rows.at(-1)!.id;
      }
      return page;
    },
    async exec(id, command, _owner, signal) {
      return invoke({ op: "exec", ...(await lookup(id)), command }, signal);
    },
    async upload(id, path, data) {
      await one({ op: "upload", ...(await lookup(id)), path, data: Buffer.from(data).toString("base64") });
    },
    async download(id, path) {
      const result = await one({ op: "download", ...(await lookup(id)), path });
      return { data: Buffer.from(z.string().parse(result.data), "base64") };
    },
    async terminate(id) {
      try {
        await one({ op: "delete", ...(await lookup(id)) });
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      }
      await pool.query("update azure_sandboxes set ended=now() where id=$1 and ended is null", [id]);
    },
    async listGroups() {
      return [{ sandboxGroup: { id: GROUP, isDefault: true } }];
    },
    snapshots: {
      create: unsupported,
      delete: unsupported,
      async get(input) {
        if (input.snapshotId !== ref.snapshot) throw missing();
        return { id: ref.snapshot, sandboxGroupId: GROUP, status: "available" };
      },
    },
  };
}
