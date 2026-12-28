"""One SDK operation per invocation. No user-controlled shell on the worker."""

import base64
import codecs
import json
import os
import re
import sys
from urllib.parse import urlsplit

from azure.containerapps.sandbox import SandboxGroupClient, models as m
from azure.core.exceptions import HttpResponseError
from azure.identity import ManagedIdentityCredential


def emit(**fields):
    print(json.dumps(fields, separators=(",", ":")), flush=True)


def policy(url, repositories):
    parsed = urlsplit(url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.netloc != parsed.hostname
        or parsed.path
        or parsed.query
        or parsed.fragment
        or not parsed.hostname.endswith(".azurecontainerapps.io")
    ):
        raise ValueError("invalid gateway origin")

    def rule(name, host, path, method):
        return m.EgressRule(
            name=name,
            match=m.EgressRuleMatch(
                host=host, path=path, scheme="https", methods=[method], normalize_path=True
            ),
            action=m.EgressRuleAction(type="Allow"),
        )

    rules = [
        rule("inference", parsed.hostname, "/v1/messages", "POST"),
        rule("responses", parsed.hostname, "/v1/responses", "POST"),
        rule("external-mcp", parsed.hostname, "/mcp/tool", "POST"),
    ]
    repos = repositories.split(",")
    if len(repos) > 10:
        raise ValueError("too many repositories")
    for i, repo in enumerate(repos):
        if not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+", repo) or repo.split("/")[1] in (".", ".."):
            raise ValueError("invalid repository")
        rules.extend(
            [
                rule(f"refs-{i}", "github.com", f"/{repo}.git/info/refs", "GET"),
                rule(f"read-{i}", "github.com", f"/{repo}.git/git-upload-pack", "POST"),
            ]
        )
    # Full inspection blocks non-HTTP traffic. An additional raw TCP default
    # deny also blocks the TLS connections before the HTTP rules can run.
    return m.EgressPolicy(
        http=m.EgressHttpPolicy(
            default_action="Deny",
            enforcement_mode="Enforced",
            traffic_inspection="Full",
            rules=rules,
        ),
    )


def execute(client, command):
    decoders = {key: codecs.getincrementaldecoder("utf8")("replace") for key in ("stdout", "stderr")}
    with client.start_exec_session(
        "/bin/bash",
        arguments=["-c", command],
        user="root",
        allocate_terminal=False,
        enable_standard_input=False,
    ) as stream:
        for event in stream:
            if event.type in decoders:
                emit(type="output", stream=event.type, data=decoders[event.type].decode(event.data))
            elif event.type == "exit_code":
                for key, decoder in decoders.items():
                    tail = decoder.decode(b"", final=True)
                    if tail:
                        emit(type="output", stream=key, data=tail)
                emit(type="exit", exit_code=event.exit_code)
                return
            elif event.type == "error":
                break
    raise RuntimeError("no terminal event")


def verify(box, info, desired, link, *, existing=False):
    if info.customer_vnet_connection_name != link or info.ports or info.connections:
        raise RuntimeError("unexpected sandbox access")
    # Azure mirrors HTTP settings at the legacy top level and fills empty host lists.
    # Accept only those defaults and exact mirrors. Check all transport and HTTP rules.
    actual = box.get_egress_policy().as_dict()
    expected = desired.as_dict()
    # Pre-upgrade sandboxes must remain reviewable with their stricter policy.
    # Never add permissions to a running sandbox or accept a missing rule on create.
    if existing and actual.get("http", {}).get("rules") is not None:
        rules = expected["http"]["rules"]
        previous = [rule for rule in rules if rule["name"] != "external-mcp"]
        if actual["http"]["rules"] == previous:
            expected["http"]["rules"] = previous
    for section in (actual, actual.get("http", {})):
        if section.get("hostRules") == []:
            section.pop("hostRules")
    for key in ("defaultAction", "enforcementMode", "rules", "trafficInspection"):
        if key in actual and actual[key] == expected["http"][key]:
            actual.pop(key)
    if actual != expected:
        raise RuntimeError("egress mismatch")


def run(group, request):
    op = request["op"]
    env = os.environ
    desired = policy(env["AZURE_LITELLM_URL"], env["AZURE_SANDBOX_REPOS"])
    link = env["AZURE_SANDBOX_VNET"]
    if op == "create":
        if not link.strip() or not env["AZURE_SANDBOX_IMAGE"].strip():
            raise ValueError("missing sandbox configuration")
        box = group.create_sandbox(
            disk=None,
            disk_id=env["AZURE_SANDBOX_IMAGE"],
            customer_vnet_connection_name=link,
            auto_suspend_seconds=900,
            labels={"marshal": request["id"]},
            egress_policy=desired,
            environment={"FACTORY_AZURE_SANDBOX": "1"},
        )
        try:
            info = box.get()
            verify(box, info, desired, link)
        except Exception:
            box.delete()
            raise
        emit(remote=box.sandbox_id)
        return
    box = group.get_sandbox_client(request["remote"])
    info = box.get()
    if (info.labels or {}).get("marshal") != request["id"]:
        raise ValueError("sandbox ownership")
    if op == "get":
        return emit(state=info.state)
    if op == "delete":
        box.delete()
        return emit(deleted=True)
    verify(box, info, desired, link, existing=True)
    box.ensure_running()
    if op == "exec":
        return execute(box, request["command"])
    if op == "upload":
        box.write_file(request["path"], base64.b64decode(request["data"], validate=True), mode="0600")
        return emit(written=True)
    if op == "download":
        return emit(data=base64.b64encode(box.read_file(request["path"])).decode())
    raise ValueError("unknown operation")


if __name__ == "__main__":
    env = os.environ
    try:
        with ManagedIdentityCredential(client_id=env["AZURE_CLIENT_ID"]) as credential:
            with SandboxGroupClient(
                env["AZURE_SANDBOX_ENDPOINT"],
                credential,
                subscription_id=env["AZURE_SUBSCRIPTION_ID"],
                resource_group=env["AZURE_RESOURCE_GROUP"],
                sandbox_group=env["AZURE_SANDBOX_GROUP"],
            ) as group:
                run(group, json.load(sys.stdin))
    except Exception as error:
        emit(failed=error.status_code if isinstance(error, HttpResponseError) and error.status_code else 500)
        sys.exit(1)
