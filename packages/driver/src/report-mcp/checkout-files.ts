import { closeSync, constants, ftruncateSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const path = z.string().min(1).max(512);
const file = z.strictObject({ path });
const write = file.extend({ text: z.string().max(64_000) });
const blocked = new Set(["", ".", "..", ".git", ".codex", ".factory", "node_modules"]);

// This MCP runs as runner. The harness has no shell and tests use a separate uid.
export function checkoutFiles(root: string | undefined, mode: string | undefined) {
  const enabled = root && (mode === "read" || mode === "edit");
  const tools = enabled ? [
    { name: "list_files", description: "List one checkout directory. Use . for the root.", inputSchema: z.toJSONSchema(file) },
    { name: "read_file", description: "Read one UTF-8 file by checkout-relative path.", inputSchema: z.toJSONSchema(file) },
    ...(mode === "edit" ? [{ name: "write_file", description: "Create or replace a text file in an existing checkout directory.", inputSchema: z.toJSONSchema(write) }] : []),
  ] : [];
  function call(name: unknown, args: unknown) {
    if (!root || !tools.some(t => t.name === name)) throw new Error("disabled");
    const editing = name === "write_file";
    const input = editing ? write.parse(args) : file.parse(args);
    const parts = input.path === "." && name === "list_files" ? [] : input.path.split("/");
    let target = root;
    for (const part of parts) {
      if (blocked.has(part) || /[\\\p{Cc}]/u.test(part) || !lstatSync(target).isDirectory()) throw new Error("invalid path");
      target = join(target, part);
    }
    if (name === "list_files") {
      if (!lstatSync(target).isDirectory()) throw new Error("invalid directory");
      return readdirSync(target, { withFileTypes: true }).filter(e => !blocked.has(e.name) && (e.isFile() || e.isDirectory()))
        .slice(0, 500).map(e => e.name + (e.isDirectory() ? "/" : "")).join("\n").slice(0, 32_000);
    }
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 64_000)) throw new Error("invalid file");
    const fd = openSync(target, constants.O_NOFOLLOW | (editing ? constants.O_WRONLY | (stat ? 0 : constants.O_CREAT | constants.O_EXCL) : constants.O_RDONLY), 0o644);
    try {
      const actual = fstatSync(fd);
      if (!actual.isFile() || actual.nlink !== 1 || actual.size > 64_000) throw new Error("invalid file");
      if (!editing) return readFileSync(fd, "utf8");
      const { text } = write.parse(args);
      if (Buffer.byteLength(text) > 64_000) throw new Error("too large");
      writeFileSync(fd, text);
      ftruncateSync(fd, Buffer.byteLength(text));
      return "File written.";
    } finally { closeSync(fd); }
  }
  return { tools, call };
}
