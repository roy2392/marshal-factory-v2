import copy
import unittest
from unittest.mock import AsyncMock

from gateway import Denied, MAX_BODY, MODEL, Meter, gated, price, validate


class Gateway(unittest.IsolatedAsyncioTestCase):
    def test_model_and_tool_admission(self):
        base = dict(
            model=MODEL,
            stream=True,
            max_tokens=1024,
            messages=[{"role": "user", "content": "hi"}],
            tools=[dict(name=name) for name in ("Read", "Edit", "Write", "mcp__factory__report_stage")],
        )
        validate(copy.deepcopy(base))
        validate({**base, "tools": base["tools"] + [dict(name="mcp__factory__run_tests")]})
        for update in (
            dict(model="other"),
            dict(stream=False),
            dict(api_base="https://invalid"),
            dict(max_tokens=100000),
            dict(tools=base["tools"] + [dict(name="Bash")]),
            dict(tools=base["tools"] + [dict(name="mcp__factory__run_shell")]),
            dict(messages=[dict(type="image")]),
            dict(cache_control=dict(ttl="1h")),
        ):
            with self.subTest(fields=list(update)), self.assertRaises(Denied):
                validate({**base, **update})

    def test_fragmented_usage_requires_terminal_event(self):
        meter = Meter()
        for chunk in [
            b'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\r\n',
            b'data: {"type":"message_delta","usa',
            b'ge":{"output_tokens":4}}\n',
        ]:
            meter.add(chunk)
        self.assertFalse(meter.done)
        meter.add(b'data: {"type":"message_stop"}\n')
        self.assertTrue(meter.done)
        self.assertEqual(price(meter.usage), 64000)
        with self.assertRaises(Denied):
            Meter().add(b'data: {"type":"error"}\n')
        with self.assertRaises(Denied):
            price(dict(input_tokens=-1, output_tokens=0))

    async def test_private_routes_and_malformed_auth_never_reach_litellm(self):
        proxy = AsyncMock()
        app = gated(proxy, "invalid", "fixture", 1)
        header = (b"authorization", b"Bearer sft1.test." + b"a" * 43)
        for path, headers, data, status in [
            ("/health", [], b"", 404),
            ("/v1/messages", [], b"", 401),
            ("/v1/messages", [header, header], b"", 401),
            ("/v1/messages", [header], b"x" * (MAX_BODY + 1), 413),
            ("/v1/messages", [header], b"{}", 403),
        ]:
            send = AsyncMock()
            await app(
                dict(type="http", method="POST", path=path, headers=headers),
                AsyncMock(return_value=dict(type="http.request", body=data)),
                send,
            )
            self.assertEqual(send.await_args_list[0].args[0]["status"], status)
        proxy.assert_not_awaited()


class Ledger(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_gate_and_unsettled_call(self):
        import os
        import asyncio
        import uuid
        import psycopg
        from gateway import reserve, settle

        url = os.environ.get("TEST_LEDGER_URL", "")
        if not url.startswith("postgres://localhost:"):
            self.skipTest("set TEST_LEDGER_URL for a disposable localhost database")
        name = "gate_" + uuid.uuid4().hex
        dsn = psycopg.conninfo.make_conninfo(url, options="-csearch_path=" + name)
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute("create schema " + name)
            try:
                conn.execute("set search_path to " + name)
                conn.execute("""create table turns(id text,job text);
                  create table marshal_active_turns(id text,job text,fingerprint text,harness text default 'claude',policy jsonb);
                  create table llm_calls(id text primary key,turn_id text,endpoint text,model text,
                   cost_nano_usd bigint,end_reason text,usage jsonb,settled_at timestamptz, upstream_status int);
                  insert into turns values ('turn','job');
                  insert into marshal_active_turns values ('turn','job','active')""")

                async def admit(text, budget=100000000):
                    return await reserve(dsn, "active", dict(messages=[text], max_tokens=8), 100, budget)

                with self.assertRaises(Denied):
                    await admit("budget", 1)
                results = await asyncio.gather(admit("a"), admit("a"), return_exceptions=True)
                self.assertEqual(sum(isinstance(r, Denied) for r in results), 1)
                winner = next(r for r in results if isinstance(r, str))
                with self.assertRaises(Denied):
                    await admit("changed")
                await settle(dsn, winner, dict(input_tokens=12, output_tokens=4))
                self.assertEqual(
                    conn.execute("select usage->>'input',cost_nano_usd from llm_calls").fetchone(),
                    ("12", 64000),
                )
                with self.assertRaises(Denied):
                    await admit("a")
                conn.execute("delete from marshal_active_turns")
                with self.assertRaises(Denied):
                    await admit("revoked")
            finally:
                conn.execute("drop schema " + name + " cascade")


class MultiHarness(unittest.TestCase):
    def test_copilot_cli_contract(self):
        names = ("view", "grep", "glob", "create", "edit", "factory-report_stage", "factory-run_tests", "factory-request_pr")
        payload = dict(model=MODEL, stream=True, max_tokens=64000, thinking={"type": "adaptive"},
                       messages=[{"role": "user", "content": "test"}], tools=[dict(name=n) for n in names])
        validate(payload, "copilot")
        self.assertEqual(payload["max_tokens"], 4096)
        self.assertNotIn("thinking", payload)
        with self.assertRaises(Denied):
            validate(payload, "claude")
        for name in ("shell", "github-write", "mcp__factory__run_tests", "factory-run_tests"):
            with self.assertRaises(Denied):
                validate(dict(payload, tools=payload["tools"] + [dict(name=name)]), "copilot")

    def test_budget_and_revocation(self):
        from gateway import limits
        access = dict(enabled=True, edit=True, runTests=True, requestPr=True)
        policy = dict(copilot=access, jobCents=50, jobCalls=7)
        self.assertEqual(limits(policy, "copilot", {}, 900000000), (500000000, 7))
        self.assertEqual(limits(policy, "copilot", {}, 1000), (1000, 7))
        for field, tool in (("enabled", "view"), ("edit", "create"), ("runTests", "factory-run_tests"), ("requestPr", "factory-request_pr")):
            with self.assertRaises(Denied):
                limits(dict(policy, copilot={**access, field: False}), "copilot", {"tools": [{"name": tool}]}, 500)
        with self.assertRaises(Denied):
            limits(None, "copilot", {}, 500)


class Codex(unittest.TestCase):
    def request(self):
        from gateway import CODEX_MODEL
        return dict(
            model=CODEX_MODEL, stream=True, tool_choice="auto", store=False,
            input=[dict(type="message", role="user", content=[dict(type="input_text", text="check")])],
            tools=[dict(type="function", name="view_image"), dict(
                type="namespace", name="mcp__factory", tools=[
                    dict(type="function", name=n, parameters={"type": "object"})
                    for n in ("run_tests", "report_stage", "write_file")])],
            client_metadata=dict(trace="private"),
        )

    def test_fixed_provider_and_factory_functions(self):
        from gateway import codex_request, limits
        original = self.request()
        safe = codex_request(original)
        self.assertEqual([t["name"] for t in safe["tools"]], ["run_tests", "report_stage", "write_file"])
        self.assertNotIn("client_metadata", safe)
        self.assertEqual(safe["max_output_tokens"], 4096)
        for update in (dict(model=MODEL), dict(store=True), dict(stream=False),
                       dict(tools=original["tools"] + [dict(type="web_search")]),
                       dict(input=[dict(type="item_reference", id="past")]),
                       dict(api_base="https://invalid")):
            with self.assertRaises(Denied):
                codex_request({**original, **update})
        policy = dict(jobCents=10, jobCalls=5, codex=dict(enabled=True, edit=True, runTests=True))
        self.assertEqual(limits(policy, "codex", safe, 10**9), (100_000_000, 5))
        for flag in ("enabled", "edit", "runTests"):
            with self.assertRaises(Denied):
                limits(dict(policy, codex={**policy["codex"], flag: False}), "codex", safe, 10**9)

    def test_responses_meter_and_tool_scope(self):
        from gateway import ResponsesMeter, CODEX_PRICES
        meter = ResponsesMeter([{"name": "run_tests"}])
        self.assertEqual(meter.add(b'data: {"type":"response.output_'), b'')
        parsed = meter.add(b'item.done","item":{"type":"function_call","name":"run_tests"}}\n\n')
        self.assertIn(b'"namespace":"mcp__factory"', parsed)
        self.assertFalse(meter.done)
        meter.add(b'data: {"type":"response.completed","response":{"status":"completed","usage":'
                  b'{"input_tokens":100,"input_tokens_details":{"cached_tokens":30},"output_tokens":2}}}\n\n')
        self.assertTrue(meter.done)
        self.assertEqual(price(meter.usage, CODEX_PRICES), 155750)
        with self.assertRaises(Denied):
            ResponsesMeter([]).add(b'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"exec_command"}}\n')
        with self.assertRaises(Denied):
            ResponsesMeter([]).add(b'data: {"type":"response.failed"}\n')


class ManagedLimits(unittest.TestCase):
    def test_multiple_limits(self):
        from gateway import check_caps, limits
        caps = [[0, 0, 0, 0], [20, 100000000, 2, 1], [100, 1, 20, 4]]
        check_caps(caps, 100000000)
        with self.assertRaises(Denied):
            check_caps(caps, 100000001)
        caps[1][3] = 2
        with self.assertRaises(Denied):
            check_caps(caps, 1)
        policy = dict(jobCents=100, jobCalls=10, codex=dict(enabled=True))
        body = dict(tools=[dict(name="read_reference")])
        with self.assertRaises(Denied):
            limits(policy, "codex", body, 1)
        policy["codex"]["reference"] = True
        self.assertEqual(limits(policy, "codex", body, 1), (1, 10))

    def test_external_tool_requires_explicit_live_grant(self):
        from gateway import limits
        for harness, prefix in (("codex",""), ("claude","mcp__factory__"), ("copilot","factory-")):
            policy = dict(jobCents=60, jobCalls=12)
            policy[harness] = {"enabled":True}
            body = {"tools":[{"name":prefix+"external_mcp"}]}
            with self.assertRaises(Denied):
                limits(policy,harness,body,1)
            policy[harness]["external"] = True
            self.assertEqual(limits(policy,harness,body,1),(1,12))
