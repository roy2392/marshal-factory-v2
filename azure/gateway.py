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


def price(meter):
    check("input_tokens" in meter and "output_tokens" in meter)
    check(all(type(n) is int and 0 <= n <= 10000000 for n in meter.values()))
    return sum(PRICES[k] * v for k, v in meter.items())


def validate(body):
    check(isinstance(body, dict) and body.keys() <= FIELDS)
    check(body.get("model") == MODEL and body.get("stream") is True)
    check(isinstance(body.get("messages"), list) and body["messages"])
    check(type(body.get("max_tokens")) is int and 0 < body["max_tokens"] <= 8192)
    names = {tool.get("name") for tool in body.get("tools", []) if isinstance(tool, dict)}
    check({"Read", "Edit", "Write", "mcp__factory__report_stage"} <= names)
    check(
        names
        <= {
            "Read",
            "Edit",
            "Write",
            "Glob",
            "Grep",
            "mcp__factory__report_stage",
            "mcp__factory__request_pr",
            "mcp__factory__run_tests",
        }
    )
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


ACTIVE = """
select id,job from marshal_active_turns where fingerprint=%s
"""


async def one(db, query, params):
    return await (await db.execute(query, params)).fetchone()


async def reserve(dsn, fingerprint, body, size, budget):
    async with await psycopg.AsyncConnection.connect(dsn, connect_timeout=5) as db:
        active = await one(db, ACTIVE, (fingerprint,))
        check(active)
        turn, job = active
        for key in ("azure-job:" + job, "llm:" + turn):
            await db.execute("select pg_advisory_xact_lock(hashtextextended(%s,0))", (key,))
        check(await one(db, ACTIVE, (fingerprint,)) == active)
        count, held, pending = await one(
            db,
            """select count(*),coalesce(sum(cost_nano_usd),0),
            count(*) filter(where end_reason is distinct from 'complete')
            from llm_calls c join turns t on t.id=c.turn_id where t.job=%s""",
            (job,),
        )
        reserve_cost = (size + 8192) * 4000 + body["max_tokens"] * 10000
        check(not pending and count < 64 and held + reserve_cost <= budget)
        history = json.dumps(body["messages"], sort_keys=True, separators=(",", ":")).encode()
        request = sha(turn.encode() + b"\0" + history)
        check(
            await one(
                db,
                """insert into llm_calls(id,turn_id,endpoint,model,cost_nano_usd)
          values(%s,%s,'messages','claude-sonnet-5-5',%s) on conflict do nothing returning id""",
                (request, turn, reserve_cost),
            )
        )
        return request


async def settle(dsn, request, usage):
    cost = price(usage)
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
            scope.get("path") != "/v1/messages"
            or scope.get("method") != "POST"
            or scope.get("query_string") not in (None, b"", b"beta=true")
        ):
            return await refuse(404)
        auth = [v for k, v in scope["headers"] if k.lower() == b"authorization"]
        if len(auth) != 1 or not re.fullmatch(
            rb"Bearer sft1\.[A-Za-z0-9_-]{1,270}\.[A-Za-z0-9_-]{43}", auth[0]
        ):
            return await refuse(401)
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
            validate(body)
            payload = json.dumps(body, allow_nan=False).encode()
            check(not re.search(rb"-----BEGIN|gh[sopru]_[a-zA-Z0-9]{20,}|sft1\.[\w-]+\.", payload))
            request = await reserve(dsn, sha(auth[0][7:]), body, max(len(data), len(payload)), budget)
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
        meter = Meter()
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
                    meter.add(event.get("body", b""))
                    if meter.done and not finished:
                        await asyncio.shield(settle(dsn, request, meter.usage))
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
                model_name=MODEL,
                litellm_params=dict(
                    model="github_copilot/" + MODEL,
                    litellm_credential_name="inference",
                    github_copilot_auth_type="github_app",
                ),
            )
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
