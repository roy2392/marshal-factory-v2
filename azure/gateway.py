"""Private LiteLLM ASGI entrypoint. Only the gateway can read the App key."""

import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile

import psycopg
import uvicorn
import yaml

MODEL = "claude-sonnet-5.5"
CODEX_MODEL = "gpt-5.3-codex"
CODEX_PRICES = dict(input_tokens=1750, output_tokens=14000, cache_read_input_tokens=175)
MAX_BODY = 256_000
PRICES = dict(
    input_tokens=2000, output_tokens=10000, cache_read_input_tokens=100, cache_creation_input_tokens=2500
)
FIELDS = set(
    "model system messages max_tokens tools tool_choice stream thinking temperature top_p top_k "
    "stop_sequences metadata output_config context_management cache_control".split()
)


class Denied(Exception):
    pass


def check(condition):
    if not condition:
        raise Denied()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def price(meter, rates=PRICES):
    check("input_tokens" in meter and "output_tokens" in meter)
    check(all(type(n) is int and 0 <= n <= 10000000 for n in meter.values()))
    check(meter.keys() <= rates.keys())
    return sum(rates[k] * v for k, v in meter.items())


def validate(body, harness="claude"):
    check(isinstance(body, dict) and body.keys() <= FIELDS)
    check(body.get("model") == MODEL and body.get("stream") is True)
    check(isinstance(body.get("messages"), list) and body["messages"])
    check(type(body.get("max_tokens")) is int and body["max_tokens"] > 0)
    if harness == "copilot":
        check(body["max_tokens"] <= 64000)
        body["max_tokens"] = min(body["max_tokens"], 4096)
        # CLI defaults include provider-specific adaptive thinking extensions.
        body.pop("thinking", None)
        body.pop("output_config", None)
    check(body["max_tokens"] <= 8192)
    check(isinstance(body.get("tools"), list))
    names = {tool.get("name") for tool in body["tools"] if isinstance(tool, dict)}
    check(len(names) == len(body["tools"]))
    prefix = "factory-" if harness == "copilot" else "mcp__factory__"
    files = {"view", "edit", "create", "grep", "glob"} if harness == "copilot" else {"Read", "Edit", "Write", "Glob", "Grep"}
    check(("view" if harness == "copilot" else "Read") in names and prefix + "report_stage" in names)
    check(names <= files | {prefix + n for n in ("report_stage", "run_tests", "request_pr", "read_reference", "external_mcp")})
    check(all(isinstance(t, dict) and not t.get("type") for t in body.get("tools", [])))
    check(body.get("tool_choice", {"type": "auto"}).get("type") == "auto")

    # Pass only protocol fields to LiteLLM. Nested content may not fetch remote assets.
    def scan(value):
        if isinstance(value, list):
            for item in value:
                scan(item)
        elif isinstance(value, dict):
            check(value.get("ttl") != "1h")
            check(
                value.get("type") not in ("url", "image", "document", "file", "web_search", "server_tool_use")
            )
            for item in value.values():
                scan(item)

    scan(body)
    body.pop("metadata", None)


# Keep the ACP factory namespace local. Copilot accepts flat Responses functions.
FACTORY = {"external_mcp", "read_reference", "list_files", "read_file", "write_file", "run_tests", "request_pr", "report_stage"}
LOCAL_ONLY = {"list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
              "request_user_input", "view_image", "get_goal", "create_goal", "update_goal"}


def codex_request(body):
    check(isinstance(body, dict) and body.keys() <= set(
        "model stream input tools tool_choice parallel_tool_calls reasoning store include "
        "prompt_cache_key client_metadata instructions".split()))
    check(body.get("model") == CODEX_MODEL and body.get("stream") is True and body.get("store") is False)
    check(body.get("tool_choice") == "auto" and isinstance(body.get("tools"), list))
    check(isinstance(body.get("input"), list) and body["input"])
    functions = []
    for group in body["tools"]:
        if group.get("type") == "function" and group.get("name") in LOCAL_ONLY:
            continue
        check(group.get("type") == "namespace" and group.get("name") == "mcp__factory")
        check(isinstance(group.get("tools"), list) and not functions)
        for tool in group["tools"]:
            check(tool.get("type") == "function" and tool.get("name") in FACTORY)
            check(isinstance(tool.get("parameters"), dict))
            functions.append(dict(type="function", name=tool["name"], parameters=tool["parameters"],
                                  description=tool.get("description", ""), strict=False))
    names = {f["name"] for f in functions}
    check("report_stage" in names and len(names) == len(functions))
    items = []
    for item in body["input"]:
        kind = item.get("type")
        if kind == "message":
            check(item.get("role") in ("user", "assistant", "developer", "system"))
            parts = item.get("content")
            check(isinstance(parts, list) and all(part.get("type") in ("input_text", "output_text")
                                                   and isinstance(part.get("text"), str) for part in parts))
            items.append(dict(role=item["role"], content="\n".join(p["text"] for p in parts)))
        elif kind == "function_call":
            check(item.get("namespace") == "mcp__factory" and item.get("name") in FACTORY)
            check(isinstance(item.get("arguments"), str) and isinstance(item.get("call_id"), str))
            items.append(dict(type=kind, call_id=item["call_id"], arguments=item["arguments"], name=item["name"]))
        elif kind == "function_call_output":
            output = item.get("output")
            if isinstance(output, list):
                check(all(part.get("type") == "input_text" for part in output))
                output = "\n".join(part.get("text") for part in output)
            check(isinstance(output, str) and isinstance(item.get("call_id"), str))
            items.append(dict(type=kind, call_id=item["call_id"], output=output))
        else:
            check(kind == "reasoning")
            # Stateless calls can carry encrypted reasoning, never stored response references.
            encrypted = item.get("encrypted_content")
            if encrypted:
                check(isinstance(encrypted, str))
                items.append(dict(type=kind, encrypted_content=encrypted, summary=[]))
    check(items)
    request = dict(model=CODEX_MODEL, input=items, tools=functions, stream=True, store=False,
                   max_output_tokens=4096, parallel_tool_calls=False, reasoning={"effort": "low"},
                   include=["reasoning.encrypted_content"])
    if "instructions" in body:
        check(isinstance(body["instructions"], str))
        request["instructions"] = body["instructions"]
    return request


class ResponsesMeter:
    def __init__(self, tools):
        self.names = {t["name"] for t in tools}
        self.buffer = b""
        self.done = False
        self.usage = {}

    def scope_item(self, item):
        check(item.get("type") in ("function_call", "message", "reasoning"))
        if item["type"] == "function_call":
            check(item.get("name") in self.names)
            item["namespace"] = "mcp__factory"

    def add(self, chunk):
        self.buffer += chunk
        check(len(self.buffer) <= 1_048_576)
        output = bytearray()
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            if line.startswith(b"data:") and line[5:].strip() not in (b"", b"[DONE]"):
                event = json.loads(line[5:])
                kind = event.get("type")
                check(not self.done and kind not in ("error", "response.failed", "response.incomplete"))
                if kind in ("response.output_item.added", "response.output_item.done"):
                    self.scope_item(event["item"])
                if kind == "response.completed":
                    response = event["response"]
                    check(response.get("status") == "completed")
                    for item in response.get("output", []):
                        self.scope_item(item)
                    usage = response["usage"]
                    total = usage["input_tokens"]
                    cached = (usage.get("input_tokens_details") or {}).get("cached_tokens", 0)
                    check(type(total) is int and type(cached) is int and 0 <= cached <= total)
                    self.usage = dict(input_tokens=total - cached, output_tokens=usage["output_tokens"],
                                      cache_read_input_tokens=cached)
                    price(self.usage, CODEX_PRICES)
                    self.done = True
                line = b"data: " + json.dumps(event, separators=(",", ":")).encode()
            output.extend(line + b"\n")
        return bytes(output)


ACTIVE = """
select id,job,harness,policy from marshal_active_turns where fingerprint=%s
"""


async def one(db, query, params):
    return await (await db.execute(query, params)).fetchone()


def limits(policy, harness, body, budget):
    if policy is None:
        check(harness == "claude")
        check(not any("external_mcp" in t.get("name","") for t in body.get("tools", [])))
        return min(budget, 1_000_000_000), 64
    access = policy.get(harness, {})
    check(access.get("enabled") is True)
    names = {t["name"] for t in body.get("tools", [])}
    if access.get("external") is not True:
        check(not names.intersection({"external_mcp", "factory-external_mcp", "mcp__factory__external_mcp"}))
    if access.get("reference") is not True:
        check(not names.intersection({"mcp__factory__read_reference", "factory-read_reference", "read_reference"}))
    if access.get("edit") is not True:
        check(not names.intersection({"Edit", "Write", "edit", "create", "write_file"}))
    for key, tool in (("requestPr", "request_pr"), ("runTests", "run_tests")):
        if access.get(key) is not True:
            check(not names.intersection({"mcp__factory__" + tool, "factory-" + tool, tool}))
    cents, calls = policy.get("jobCents"), policy.get("jobCalls")
    check(type(cents) is int and 1 <= cents <= 100 and type(calls) is int and 1 <= calls <= 64)
    return min(budget, cents * 10_000_000), calls


def check_caps(caps, reservation):
    check(isinstance(caps, list) and len(caps) >= 3)
    for cents, spent, calls, used in caps:
        check(all(type(x) is int and x >= 0 for x in (cents, spent, calls, used)))
        check(not cents or spent + reservation <= cents * 10_000_000)
        check(not calls or used < calls)


async def reserve(dsn, fingerprint, body, size, budget, harness="claude"):
    async with await psycopg.AsyncConnection.connect(dsn, connect_timeout=5) as db:
        active = await one(db, ACTIVE, (fingerprint,))
        check(active)
        turn, job, granted, policy = active
        check(granted == harness)
        budget, max_calls = limits(policy, harness, body, budget)
        for key in ("azure-monthly", "azure-job:" + job, "llm:" + turn):
            await db.execute("select pg_advisory_xact_lock(hashtextextended(%s,0))", (key,))
        check(await one(db, ACTIVE, (fingerprint,)) == active)
        count, held, pending = await one(
            db,
            """select count(*),coalesce(sum(cost_nano_usd),0),
            count(*) filter(where end_reason is distinct from 'complete')
            from llm_calls c join turns t on t.id=c.turn_id where t.job=%s""",
            (job,),
        )
        responses = harness == "codex"
        ceiling = body["max_output_tokens"] * 14000 if responses else body["max_tokens"] * 10000
        reserve_cost = (size + 8192) * 4000 + ceiling
        check(not pending and count < max_calls and held + reserve_cost <= budget)
        if policy and policy.get("agentMeter"):
            row = await one(db, "select caps from marshal_agent_meter where fingerprint=%s", (fingerprint,))
            check(row)
            check_caps(row[0], reserve_cost)
        history = json.dumps(body["input" if responses else "messages"], sort_keys=True, separators=(",", ":")).encode()
        request = sha(turn.encode() + b"\0" + history)
        check(
            await one(
                db,
                """insert into llm_calls(id,turn_id,endpoint,model,cost_nano_usd)
          values(%s,%s,%s,%s,%s) on conflict do nothing returning id""",
                (request, turn, "responses" if responses else "messages",
                 CODEX_MODEL if responses else "claude-sonnet-5-5", reserve_cost),
            )
        )
        return request


async def settle(dsn, request, usage, rates=PRICES):
    cost = price(usage, rates)
    usage = dict(
        input=usage["input_tokens"],
        output=usage["output_tokens"],
        cacheWrite5m=usage.get("cache_creation_input_tokens", 0),
        cacheRead=usage.get("cache_read_input_tokens", 0),
        cacheWrite1h=0,
        webSearches=0,
        fast=False,
        geoPinned=False,
    )
    async with await psycopg.AsyncConnection.connect(dsn, connect_timeout=5) as db:
        await db.execute(
            """update llm_calls set settled_at=clock_timestamp(), end_reason='complete',
          usage=%s::jsonb, cost_nano_usd=%s, upstream_status=200 where id=%s and settled_at is null""",
            (json.dumps(usage), cost, request),
        )


class Meter:
    def __init__(self):
        self.buffer = b""
        self.done = False
        self.usage = {}

    def add(self, chunk):
        self.buffer += chunk
        check(len(self.buffer) <= 1_048_576)
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            if not line.startswith(b"data:") or line[5:].strip() in (b"", b"[DONE]"):
                continue
            event = json.loads(line[5:])
            check(event["type"] != "error")
            if event["type"] == "message_stop":
                self.done = True
            for key, value in event.get("message", event).get("usage", {}).items():
                if key.endswith("_tokens") and value:
                    check(key in PRICES)
                if key in PRICES and value is not None:
                    self.usage[key] = value


def gated(proxy, dsn, master, budget):
    async def app(scope, receive, send):
        if scope["type"] == "lifespan":
            return await proxy(scope, receive, send)

        async def refuse(status):
            await send(dict(type="http.response.start", status=status, headers=[]))
            await send(dict(type="http.response.body", body=b""))

        if (
            scope.get("path") not in ("/v1/messages", "/v1/responses", "/mcp/tool")
            or scope.get("method") != "POST"
            or scope.get("query_string") not in (None, b"", b"beta=true")
        ):
            return await refuse(404)
        auth = [v for k, v in scope["headers"] if k.lower() == b"authorization"]
        keys = [v for k, v in scope["headers"] if k.lower() == b"x-api-key"]
        responses = scope["path"] == "/v1/responses"
        remote = scope["path"] == "/mcp/tool"
        if (responses or remote) and (keys or scope.get("query_string")):
            return await refuse(401)
        harness = "codex" if responses else "copilot" if keys else "claude"
        if keys:
            if auth or len(keys) != 1:
                return await refuse(401)
            auth = [b"Bearer " + keys[0]]
        if len(auth) != 1 or not re.fullmatch(
            rb"Bearer sft1\.[A-Za-z0-9_-]{1,270}\.[A-Za-z0-9_-]{43}", auth[0]
        ):
            return await refuse(401)
        if remote:
            import httpx
            worker = os.environ.get("MARSHAL_MCP_WORKER", "")
            if not re.fullmatch(r"https://[a-z0-9-]+[.]internal[.][a-z0-9.-]+[.]azurecontainerapps[.]io", worker):
                return await refuse(404)
            try:
                async with await psycopg.AsyncConnection.connect(dsn, connect_timeout=4) as db:
                    row = await one(db, ACTIVE, (sha(auth[0][7:]),))
                    if not row or not (row[3] or {}).get(row[2], {}).get("external"):
                        return await refuse(403)
                async with httpx.AsyncClient(trust_env=False, timeout=21) as client:
                    res = await client.post(worker + "/mcp-invoke", headers={"Authorization": auth[0].decode("ascii")})
                if res.status_code != 200 or len(res.content) > 24000:
                    return await refuse(403)
                await send(dict(type="http.response.start", status=200, headers=[(b"content-type", b"text/plain; charset=utf-8"), (b"cache-control", b"no-store")]))
                return await send(dict(type="http.response.body", body=res.content))
            except (psycopg.Error, httpx.HTTPError):
                return await refuse(503)
        data = bytearray()
        while True:
            event = await receive()
            if event["type"] != "http.request":
                return
            data.extend(event.get("body", b""))
            if len(data) > MAX_BODY:
                return await refuse(413)
            if not event.get("more_body"):
                break
        try:
            body = json.loads(data)
            if responses:
                body = codex_request(body)
            else:
                validate(body, harness)
            payload = json.dumps(body, allow_nan=False).encode()
            check(not re.search(rb"-----BEGIN|gh[sopru]_[a-zA-Z0-9]{20,}|sft1\.[\w-]+\.", payload))
            request = await reserve(dsn, sha(auth[0][7:]), body, max(len(data), len(payload)), budget, harness)
        except (ValueError, Denied, TypeError, AttributeError, RecursionError):
            return await refuse(403)
        except psycopg.Error:
            return await refuse(503)
        headers = [
            (b"authorization", b"Bearer " + master.encode()),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(payload)).encode()),
            (b"anthropic-version", b"2023-06-01"),
        ]
        if responses:
            headers.pop()  # Anthropic-Version belongs to Messages only.
        meter = ResponsesMeter(body["tools"]) if responses else Meter()
        first = True
        success = False

        async def read():
            nonlocal first
            if first:
                first = False
                return dict(type="http.request", body=payload, more_body=False)
            return await receive()

        async def write(event):
            nonlocal success
            if event["type"] == "http.response.start":
                success = event["status"] == 200
                event = dict(
                    event,
                    headers=[(b"content-type", b"text/event-stream" if success else b"application/json")],
                )
            elif event["type"] == "http.response.body":
                if success:
                    finished = meter.done
                    filtered = meter.add(event.get("body", b""))
                    if responses:
                        event = dict(event, body=filtered)
                    if meter.done and not finished:
                        await asyncio.shield(settle(dsn, request, meter.usage, CODEX_PRICES if responses else PRICES))
                else:
                    event = dict(
                        event,
                        body=b'{"error":"model request refused"}' if not event.get("more_body") else b"",
                    )
            await send(event)

        await proxy(dict(scope, headers=headers), read, write)

    return app


def serve(host="0.0.0.0", port=4000):
    os.environ["LITELLM_LOG"] = "ERROR"
    from litellm.proxy import proxy_server

    master = "sk-" + secrets.token_urlsafe(32)
    app_id = os.environ["GITHUB_INFERENCE_APP_ID"]
    installation = os.environ["GITHUB_INFERENCE_INSTALLATION_ID"]
    check(app_id.isdecimal() and installation.isdecimal())
    cred = dict(
        github_copilot_auth_type="github_app",
        github_copilot_app_id=app_id,
        github_copilot_app_installation_id=installation,
        github_copilot_app_private_key_ref="oidc/file//run/secrets/copilot/app.pem",
    )
    config = dict(
        credential_list=[
            dict(
                credential_name="inference",
                credential_values=cred,
                credential_info={"custom_llm_provider": "github_copilot"},
            )
        ],
        model_list=[
            dict(
                model_name=model,
                model_info={"mode": "responses"} if model == CODEX_MODEL else {},
                litellm_params=dict(
                    model="github_copilot/" + model,
                    litellm_credential_name="inference",
                    github_copilot_auth_type="github_app",
                ),
            ) for model in (MODEL, CODEX_MODEL)
        ],
        general_settings=dict(background_health_checks=False, master_key="os.environ/LITELLM_MASTER_KEY"),
        litellm_settings=dict(
            num_retries=0, telemetry=False, suppress_debug_info=True, turn_off_message_logging=True
        ),
        router_settings=dict(num_retries=0, fallbacks=[]),
    )
    budget = int(os.environ["JOB_CAP_NANO_USD"])
    check(0 < budget <= 100_000_000_000)
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "config.yaml"
        path.write_text(yaml.safe_dump(config))
        os.environ.update(
            CONFIG_FILE_PATH=str(path),
            LITELLM_MASTER_KEY=master,
            LITELLM_OIDC_ALLOWED_CREDENTIAL_DIRS="/run/secrets/copilot",
        )
        app = gated(proxy_server.app, os.environ["MARSHAL_LEDGER_URL"], master, budget)
        uvicorn.run(app, host=host, port=port, access_log=False, log_level="warning", ws="none")


if __name__ == "__main__":
    check(psycopg.conninfo.conninfo_to_dict(os.environ["MARSHAL_LEDGER_URL"]).get("sslmode") == "verify-full")
    check(Path("/run/secrets/copilot/app.pem").is_file())
    serve()
