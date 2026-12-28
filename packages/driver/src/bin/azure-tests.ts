import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chownSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { TestReply } from "../protocol";
import { killUidProcesses } from "./processes";

// Reserved on the private disk. Each ACA sandbox has exactly one active turn.
const UID = 65532;
const MAX_BYTES = 8192;
const DEADLINE_MS = 45_000;
const MARKER = "azure-tests.enabled";

// Run only after dropping privileges. Python isolated mode ignores checkout modules.
// Deny new sockets (including Unix sockets) and async I/O rings, even in descendants.
// Any unsupported filter or missing dependency fails closed before Bun starts.
const LAUNCH = String.raw`
import ctypes as c, os, pathlib, sys
if os.getuid() != 65532 or os.getgid() != 65532 or os.getgroups():
    sys.exit("Unexpected test identity")
s = c.CDLL("libseccomp.so.2")
s.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(s.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
if not ctx:
    sys.exit("Cannot initialize test isolation")
for name in (b"socket", b"io_uring_setup", b"ptrace"):
    nr = s.seccomp_syscall_resolve_name(name)
    if nr < 0 or s.seccomp_rule_add(ctx, 0x50001, nr, 0):  # SCMP_ACT_ERRNO(EPERM)
        sys.exit("Cannot configure test isolation")
if s.seccomp_load(ctx):
    sys.exit("Cannot enforce test isolation")
path = pathlib.Path(sys.argv[1])
if not path.is_file() or path.resolve() != pathlib.Path.cwd() / path:
    sys.exit("Expected a regular test file without symlinks")
os.execv("/usr/local/bin/bun", ["bun", "test", "--no-install", "--no-env-file", "./" + str(path)])
`;

export function reapTests(dir: string) {
  if (process.getuid?.() === 0 && existsSync(`${dir}/${MARKER}`)) killUidProcesses(UID);
}

export function azureTests(cwd: string, dir: string, agent: { uid: number; gid: number }) {
  if (agent.uid === UID || agent.gid === UID) throw new Error("Test identity must be separate from the harness");
  writeFileSync(`${dir}/${MARKER}`, "", { mode: 0o600 });
  let closed = false;
  let remaining = 5;
  let active: Promise<TestReply> | undefined;
  let stop: (() => void) | undefined;

  async function execute(path: string): Promise<TestReply> {
    const home = mkdtempSync("/tmp/marshal-tests-");
    try {
      chownSync(home, UID, UID);
      const child = spawn("/usr/bin/setpriv", [
        `--reuid=${UID}`, `--regid=${UID}`, "--clear-groups", "--no-new-privs",
        "/usr/bin/prlimit", "--cpu=30:30", "--nproc=96:96", "--nofile=256:256", "--fsize=16777216:16777216", "--core=0:0",
        "--", "/usr/bin/python3", "-I", "-c", LAUNCH, path,
      ], {
        cwd,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", NODE_PATH: "/opt/factory/node_modules", HOME: home, TMPDIR: home, CI: "1", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = Buffer.alloc(0);
      let reason = "";
      function abort(message: string) {
        reason ||= message;
        child.kill("SIGKILL");
      }
      stop = () => abort("Turn ended");
      const capture = (chunk: Buffer) => {
        const space = MAX_BYTES - output.length;
        if (space) output = Buffer.concat([output, chunk.subarray(0, space)]);
        if (chunk.length > space) abort("Test output limit reached");
      };
      child.stdout.on("data", capture);
      child.stderr.on("data", capture);
      const timer = setTimeout(() => abort("Test timeout"), DEADLINE_MS);
      const exitCode = await new Promise<number | null>((resolve) => {
        child.on("error", () => { reason ||= "Cannot start tests"; });
        // A detached descendant can hold stdout open after Bun exits.
        child.once("exit", () => killUidProcesses(UID));
        child.once("close", resolve);
      });
      clearTimeout(timer);
      const summary = output.toString().match(/^\s*\d+ (?:pass|fail|skip|todo)\s*$/gm)?.map((line) => line.trim()).slice(-5);
      const receipt = { at: new Date().toISOString(), path, uid: UID, exitCode, reason, summary, sha256: createHash("sha256").update(output).digest("hex") };
      appendFileSync(`${dir}/azure-tests.jsonl`, JSON.stringify(receipt) + "\n", { mode: 0o600 });
      return { ok: exitCode === 0 && !reason, output: `bun test ./${path} — ${reason || "exit " + exitCode}\n${output.toString()}` };
    } finally {
      stop = undefined;
      killUidProcesses(UID);
      rmSync(home, { recursive: true, force: true });
    }
  }

  return {
    async run(path: string): Promise<TestReply> {
      if (closed || active || !remaining) return { ok: false, output: "Test runner unavailable. One run at a time, five per turn." };
      remaining--;
      active = execute(path);
      try {
        return await active;
      } finally {
        active = undefined;
      }
    },
    async close() {
      closed = true;
      stop?.();
      await active;
    },
  };
}
