from copy import deepcopy
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from azure.containerapps.sandbox._egress_helpers import validate_egress_policy
from sandbox import policy, run, verify

ORIGIN = "https://private.region.azurecontainerapps.io"
ENV = dict(
    AZURE_LITELLM_URL=ORIGIN,
    AZURE_SANDBOX_IMAGE="image",
    AZURE_SANDBOX_VNET="link",
    AZURE_SANDBOX_REPOS="acme/demo",
)


class Boundary(unittest.TestCase):
    def test_accept_only_exact_legacy_http_mirrors_and_empty_host_lists(self):
        desired = policy(ORIGIN, "acme/demo")
        response = desired.as_dict()
        response.update(deepcopy(response["http"]))
        response["hostRules"] = []
        response["http"]["hostRules"] = []
        info = SimpleNamespace(customer_vnet_connection_name="link", ports=[], connections=[])
        box = MagicMock()
        actual = box.get_egress_policy.return_value.as_dict
        actual.return_value = deepcopy(response)
        verify(box, info, desired, "link")
        for section, key, value in (
            (None, "defaultAction", "Allow"),
            (None, "rules", []),
            (None, "hostRules", [{"host": "*"}]),
            ("http", "hostRules", [{"host": "*"}]),
            ("http", "trafficInspection", "Partial"),
            (None, "transportRules", {"defaultAction": "Allow", "rules": []}),
        ):
            with self.subTest(section=section, key=key):
                changed = deepcopy(response)
                (changed[section] if section else changed)[key] = value
                actual.return_value = changed
                with self.assertRaisesRegex(RuntimeError, "egress mismatch"):
                    verify(box, info, desired, "link")

    def test_only_existing_sandboxes_can_omit_the_private_mcp_route(self):
        desired = policy(ORIGIN, "acme/demo")
        info = SimpleNamespace(customer_vnet_connection_name="link", ports=[], connections=[])
        box = MagicMock()
        old = desired.as_dict()
        route = old["http"]["rules"].pop(2)
        self.assertEqual(route["match"]["methods"], ["POST"])
        self.assertEqual(route["match"]["host"], "private.region.azurecontainerapps.io")
        box.get_egress_policy.return_value.as_dict.return_value = old
        verify(box, info, desired, "link", existing=True)
        with self.assertRaisesRegex(RuntimeError, "egress mismatch"):
            verify(box, info, desired, "link")
        old["http"]["rules"].append({**route, "match": {**route["match"], "path": "/"}})
        with self.assertRaisesRegex(RuntimeError, "egress mismatch"):
            verify(box, info, desired, "link", existing=True)

    def test_sdk_accepts_deny_by_default(self):
        desired = policy(ORIGIN, "acme/demo")
        validate_egress_policy(desired)
        self.assertEqual(desired.http.default_action, "Deny")
        self.assertIsNone(desired.transport_rules)
        self.assertEqual(desired.http.enforcement_mode, "Enforced")
        self.assertEqual(
            [r.match.path for r in desired.http.rules],
            ["/v1/messages", "/v1/responses", "/mcp/tool", "/acme/demo.git/info/refs", "/acme/demo.git/git-upload-pack"],
        )
        self.assertEqual(desired.http.traffic_inspection, "Full")
        for repo in ["*", "acme/..", "acme/demo?x", ""]:
            with self.assertRaises(ValueError):
                policy(ORIGIN, repo)
        with self.assertRaises(ValueError):
            policy("https://other.example", "acme/demo")

    @patch.dict("os.environ", ENV)
    def test_fail_closed_and_remove_wrong_network_on_create(self):
        group = MagicMock()
        box = group.create_sandbox.return_value
        info = SimpleNamespace(customer_vnet_connection_name="other", ports=[], connections=[])
        box.get.return_value = info
        with self.assertRaises(RuntimeError):
            run(group, dict(op="create", id="id"))
        box.delete.assert_called_once()
        info.customer_vnet_connection_name = "link"
        box.get_egress_policy.return_value = policy(ORIGIN, "acme/other")
        with self.assertRaises(RuntimeError):
            verify(box, info, policy(ORIGIN, "acme/demo"), "link")

    @patch.dict("os.environ", ENV)
    def test_reject_other_attempt_before_exec(self):
        group = MagicMock()
        box = group.get_sandbox_client.return_value
        box.get.return_value.labels = {"marshal": "other"}
        with self.assertRaises(ValueError):
            run(group, dict(op="exec", remote="box", id="id", command="true"))
        box.start_exec_session.assert_not_called()
