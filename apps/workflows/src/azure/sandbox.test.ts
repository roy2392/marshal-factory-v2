import { createDatabase } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { SandboxClient } from "@factory/sandbox";
import { describeDb, freshDatabase } from "@factory/testing";
import { expect, test } from "bun:test";
import { azureSandbox, GROUP, imageRef } from "./sandbox";

describeDb("Azure sandbox adapter", () => {
  test("pins the image, follows suspension, streams output and releases the owned mapping", async () => {
    const temp = await freshDatabase({ setup: migrate });
    const pg = createDatabase(temp.url);
    try {
      let deleted = false;
      const api = azureSandbox(pg.pool, "approved", "https://gateway.dev.azurecontainerapps.io", async function* (req) {
        if (req.op === "create") {
          yield { remote: "private-id" };
          return;
        }
        expect(req.remote).toBe("private-id");
        if (req.op === "get") yield { state: "Idle" };
        if (req.op === "exec") {
          yield { type: "output", stream: "stdout", data: "hello" };
          yield { type: "exit", exit_code: 0 };
        }
        if (req.op === "download") yield { data: "AP8=" };
        if (req.op === "delete") {
          deleted = true;
          yield { deleted: true };
        }
      });
      const client = new SandboxClient(api);
      const spec = {
        name: "test",
        groupId: GROUP,
        networkPolicy: { type: "allow-list" as const, hosts: ["github.com"] },
        source: { kind: "snapshot" as const, snapshotId: imageRef("approved").snapshot },
      };
      await expect(client.create({ ...spec, source: { ...spec.source, snapshotId: imageRef("other").snapshot } })).rejects.toThrow();
      const { id } = await client.create(spec);
      expect(await client.getSnapshot(GROUP, spec.source.snapshotId)).toMatchObject({ status: "available" });
      expect(await client.listFirstPage({ status: ["suspended"] })).toMatchObject([{ id, status: "suspended" }]);
      expect(await client.exec(id, "test")).toMatchObject({ exitCode: 0, stdout: "hello" });
      expect(Array.from(await client.readFile(id, "/tmp/output"))).toEqual([0, 255]);
      await client.terminate(id);
      expect(deleted).toBeTrue();
      expect(await client.listFirstPage()).toEqual([]);
    } finally {
      await pg.end();
      await temp.drop();
    }
  });
});
