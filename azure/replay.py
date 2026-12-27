"""Real LiteLLM proxy, synthetic GitHub App resolution and provider. Never uses a real key."""

import json
import os
from unittest.mock import AsyncMock, patch

os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
import httpx
from litellm.llms.github_copilot import app_auth
from litellm.llms.github_copilot.per_user_auth import GithubCopilotUserSession
from gateway import serve


class Replay(httpx.AsyncByteStream):
    def __init__(self, n):
        self.n = n

    async def __aiter__(self):
        def event(kind, **fields):
            return ("event: " + kind + "\ndata: " + json.dumps(dict(type=kind, **fields)) + "\n\n").encode()

        n = self.n
        yield event(
            "message_start",
            message=dict(
                id=f"msg_{n}",
                model="claude-sonnet-5-5",
                type="message",
                role="assistant",
                content=[],
                stop_reason=None,
                stop_sequence=None,
                usage={"input_tokens": 200, "output_tokens": 1},
            ),
        )
        if n < 3:
            name, args = (
                ("Write", dict(file_path="review.ts", content="export const ready = true;\n"))
                if n == 1
                else (
                    "mcp__factory__report_stage",
                    dict(
                        stage="waiting",
                        summary="Review requested",
                        question=dict(text="Keep this change?", options=["Keep", "Revise"]),
                    ),
                )
            )
            yield event(
                "content_block_start",
                index=0,
                content_block=dict(type="tool_use", name=name, id=f"toolu_{n}", input={}),
            )
            yield event(
                "content_block_delta",
                index=0,
                delta=dict(type="input_json_delta", partial_json=json.dumps(args)),
            )
        else:
            yield event("content_block_start", index=0, content_block=dict(type="text", text=""))
            yield event(
                "content_block_delta", index=0, delta=dict(type="text_delta", text="Ready for human review.")
            )
        yield event("content_block_stop", index=0)
        yield event(
            "message_delta",
            delta=dict(stop_reason="tool_use" if n < 3 else "end_turn", stop_sequence=None),
            usage={"output_tokens": 24},
        )
        yield event("message_stop")


async def upstream(client, request):
    if request.method != "POST" or str(request.url) != "https://api.githubcopilot.com/v1/messages":
        raise RuntimeError("Unexpected upstream")
    messages = json.loads(request.content)["messages"]
    n = 1 + sum(
        1
        for m in messages
        if isinstance(m["content"], list)
        for item in m["content"]
        if item.get("type") == "tool_result"
    )
    print("synthetic response", n, flush=True)
    return httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=Replay(n), request=request
    )


if __name__ == "__main__":
    if os.environ["FACTORY_AZURE_REPLAY"] != "1" or not os.environ["MARSHAL_LEDGER_URL"].startswith(
        "postgres://localhost:"
    ):
        raise SystemExit("disposable local database required")
    os.environ.update(
        GITHUB_INFERENCE_APP_ID="1", GITHUB_INFERENCE_INSTALLATION_ID="2", JOB_CAP_NANO_USD="5000000000"
    )
    manager = AsyncMock()
    session = GithubCopilotUserSession(token="fixture", api_base="https://api.githubcopilot.com", is_app=True)
    manager.aresolve.return_value = session
    manager.resolve = lambda config: session
    with (
        patch.object(app_auth, "APP_TOKEN_MANAGER", manager),
        patch.object(httpx.AsyncClient, "_send_single_request", upstream),
    ):
        serve("127.0.0.1", 4177)
