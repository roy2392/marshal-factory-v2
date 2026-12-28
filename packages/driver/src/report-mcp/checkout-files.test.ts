import { expect, test } from "bun:test";
import { linkSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutFiles } from "./checkout-files";

test("Codex file operations stay inside the checkout and honor the edit grant", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-files-"));
  try {
    const { call } = checkoutFiles(root, "edit");
    const args = { path: "test.ts", text: "full text" };
    expect(checkoutFiles(root, undefined).tools).toEqual([]);
    expect(() => checkoutFiles(root, "read").call("write_file", args)).toThrow();
    call("write_file", args);
    call("write_file", { ...args, text: "new" });
    expect(call("read_file", { path: args.path })).toBe("new");
    symlinkSync(root, join(root, "link"));
    linkSync(join(root, args.path), join(root, "hard"));
    for (const path of ["/etc/hosts", "../out", ".git/config", ".codex/config.toml", "link/test.ts", "link", "hard"]) {
      expect(() => call("write_file", { path, text: "blocked" })).toThrow();
      expect(() => call("read_file", { path })).toThrow();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
