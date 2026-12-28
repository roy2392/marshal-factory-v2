import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { type ReportServer, serveReports } from "./report-socket";

const dir = mkdtempSync(`${tmpdir()}/rs-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

async function serve(limits: { readMs: number; maxBytes: number; maxConnections?: number }): Promise<{ path: string; server: ReportServer }> {
  const path = `${dir}/${n++}.sock`;
  return { path, server: await serveReports(path, (_, reply) => reply({ ok: true, seq: 1 }), { maxConnections: 16, ...limits }) };
}

function connect(path: string): Promise<{ socket: Socket; received: () => string; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    let out = "";
    const socket = createConnection({ path }, () => {
      const opened = Date.now();
      resolve({ socket, received: () => out, closed: new Promise((done) => socket.on("close", () => done(Date.now() - opened))) });
    });
    socket.setEncoding("utf8");
    socket.on("data", (d: string) => (out += d));
    socket.on("error", reject);
  });
}

test("a connection that opens and sends nothing is closed after the read deadline", async () => {
  const { path, server } = await serve({ readMs: 200, maxBytes: 1_024 });
  const silent = await connect(path);
  const after = await silent.closed;
  expect(after).toBeGreaterThanOrEqual(150);
  expect(after).toBeLessThan(1_000);
  await server.close();
});

test.each([
  ["without a newline", `{"tool":"${"x".repeat(200)}`],
  ["with its newline in the same chunk", `{"tool":"${"x".repeat(200)}"}\n`],
])("a request over the size cap %s is refused and closed", async (_, request) => {
  const { path, server } = await serve({ readMs: 5_000, maxBytes: 100 });
  const client = await connect(path);
  client.socket.write(request);
  await client.closed;
  expect(JSON.parse(client.received())).toEqual({ ok: false, error: "request is larger than 100 bytes" });
  await server.close();
});

test("close returns promptly and drops a silent connection instead of waiting for it", async () => {
  const { path, server } = await serve({ readMs: 60_000, maxBytes: 1_024 });
  const silent = await connect(path);
  const start = Date.now();
  await server.close();
  expect(Date.now() - start).toBeLessThan(500);
  expect(await silent.closed).toBeLessThan(1_000);
});

test("past the connection cap a new connection is refused at once while the open ones still get their answer", async () => {
  const { path, server } = await serve({ readMs: 5_000, maxBytes: 1_024, maxConnections: 2 });
  const held = [await connect(path), await connect(path)];
  const refused = await connect(path);
  await refused.closed;
  expect(JSON.parse(refused.received())).toEqual({ ok: false, error: "more than 2 reports are open at once" });
  held[0]?.socket.write(`${JSON.stringify({ tool: "report_stage", args: { stage: "implementing", summary: "s" } })}\n`);
  await held[0]?.closed;
  expect(JSON.parse(held[0]?.received() ?? "")).toEqual({ ok: true, seq: 1 });
  await server.close();
});

test("close returns promptly while refused connections are held open by a client that never reads", async () => {
  const { path, server } = await serve({ readMs: 60_000, maxBytes: 1_024, maxConnections: 1 });
  const held = await connect(path);
  const refused = await Promise.all(Array.from({ length: 20 }, () => connect(path)));
  for (const r of refused) r.socket.pause();
  const start = Date.now();
  await server.close();
  expect(Date.now() - start).toBeLessThan(500);
  expect(await held.closed).toBeLessThan(1_000);
  for (const r of refused) r.socket.resume();
  for (const r of refused) expect(await r.closed).toBeLessThan(1_000);
  expect(refused.map((r) => r.received())).toEqual(refused.map(() => `${JSON.stringify({ ok: false, error: "more than 1 reports are open at once" })}\n`));
});

test("only an enabled driver dispatches a single relative test path, never a command or a report", async () => {
  const path = `${dir}/${n++}.sock`;
  const calls: string[] = [];
  const server = await serveReports(path, () => { throw new Error("unexpected event"); }, undefined, async (file) => {
    calls.push(file);
    return { ok: true, output: "1 pass" };
  });
  async function request(socketPath: string, file: string, extra = {}) {
    const client = await connect(socketPath);
    client.socket.write(JSON.stringify({ tool: "run_tests", args: { path: file, ...extra } }) + "\n");
    await client.closed;
    return JSON.parse(client.received());
  }
  const valid = "packages/core/src/reactor-failure.test.ts";
  try {
    for (const invalid of ["../x.test.ts", "x/../a.test.ts", "/x.test.ts", "-a.test.ts", "a;sh.test.js", "x.ts", "x.test.ts\n", "a".repeat(222) + ".test.ts"]) {
      expect(await request(path, invalid)).toMatchObject({ ok: false });
    }
    expect(await request(path, valid, { command: "sh" })).toMatchObject({ ok: false });
    expect(await request(path, valid)).toEqual({ ok: true, output: "1 pass" });
    expect(calls).toEqual([valid]);
  } finally {
    await server.close();
  }
  const disabled = await serve({ readMs: 1000, maxBytes: 1024 });
  try {
    expect(await request(disabled.path, valid)).toMatchObject({ ok: false });
  } finally {
    await disabled.server.close();
  }
});

test("only an empty argument object can reach the approved external tool",async()=>{
 const path=dir+"/ext.sock";
 let calls=0;
 const server=await serveReports(path,()=>{throw Error("unexpected")},undefined,undefined,async()=>{calls++;return {ok:true,output:"remote"};});
 try{
   for(const args of [{url:"https://example.org"},{}]){
     const c=await connect(path);
     c.socket.write(JSON.stringify({tool:"external_mcp",args})+"\n");
     await c.closed;
     expect(JSON.parse(c.received()).ok).toBe(!("url" in args));
   }
   expect(calls).toBe(1);
 }finally{await server.close();}
});
