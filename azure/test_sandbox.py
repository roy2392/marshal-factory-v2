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
    def test_sdk_accepts_deny_by_default(self):
        desired = policy(ORIGIN, "acme/demo")
        validate_egress_policy(desired)
        self.assertEqual(desired.http.default_action, "Deny")
        self.assertEqual(desired.transport_rules.default_action, "Deny")
        self.assertEqual(
            [r.match.path for r in desired.http.rules],
            ["/v1/messages", "/acme/demo.git/info/refs", "/acme/demo.git/git-upload-pack"],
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
