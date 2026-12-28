# Azure execution and owner review

This is an opt-in runtime for one trusted team. The default deployment is unchanged. Keep the Azure deployment isolated from any existing factory database, workers and GitHub webhook deliveries. The two schedulers must never drive the same jobs.

## Request path

1. A user signs into the private dashboard through GitHub OAuth. The dashboard records intent in PostgreSQL and enqueues a task in the same database. The existing reactor and reconciliation loop recover dispatch gaps.
2. The worker publishes only a UUID to Service Bus. A receiver acquires a fenced PostgreSQL lease before completing the PeekLock delivery. The task runs in a bounded child process. The worker renews every three seconds, recovers expired 90-second leases and republishes unclaimed work after 60 seconds. Invalid notifications go to the dead-letter queue. Business effects still require idempotency across crashes.
3. The trusted worker starts a separate Azure Container Apps sandbox per attempt and separate check sandboxes. It can manage the sandbox group. No worker managed identity, Key Vault reference, Service Bus connection or database URL is passed into the sandbox. The host stages a short-lived GitHub clone token, removes the file and attempts revocation after checkout. The driver drops privileges for the harness.
4. Marshal drives Claude Code or GitHub Copilot CLI over ACP. Both send Anthropic Messages directly to private LiteLLM. The dashboard model route returns 404 in Azure mode. The existing internal credential label `proxy` selects the turn bearer format. It does not introduce a second inference service.
5. LiteLLM runs with a route guard in its own process. Only streaming Sonnet 5.5 requests on `POST /v1/messages` are admitted. The guard discards caller headers and metadata, checks a turn fingerprint and active lease in PostgreSQL, reserves estimated spend, blocks duplicate histories and settles complete SSE usage. The separate inference GitHub App authenticates to Copilot. Only this service mounts its PEM.
6. The worker's private Lens endpoint allows authenticated diff, tree and file requests against an active attempt's recorded workspace and base. The dashboard has no general sandbox execution endpoint through Lens.

## Harness policy and metering

Under **Settings → Harnesses**, the owner can enable each Azure route, set job limits and select instructions, file edits, Bun tests and PR proposals. Claude Code starts enabled. Enable the Copilot CLI pilot only after baking the pinned CLI into the private disk and updating the gateway, worker and dashboard. The new deployment requires migration 0071 and the updated security-barrier view. Keep the old disk available to existing attempts. Deploy the gateway before admitting new harnesses.

- The CLI uses the Anthropic custom provider and a turn token in x-api-key. The gateway checks the header against the job harness and accepts no mixed credentials. It caps the CLI request at 4,096 output tokens and removes CLI thinking extensions. Only LiteLLM can access the GitHub App key. Neither route needs a user login inside the sandbox.
- Job picks and labels take precedence over repository and workspace defaults. Both allowed routes use Sonnet 5.5. A model-only Sonnet label keeps its historic Claude Code meaning. Use agent:copilot to select Copilot CLI. Retries retain the original harness. The worker rechecks permissions before provisioning and before issuing the grant.
- The policy history records the editor and revision. Instruction presets apply to new turns. They do not install plugins. File reading, search and stage reporting are baseline capabilities. Custom MCP servers, third-party skills and arbitrary shell execution are outside this profile. Stop running jobs before changing permissions if immediate tool revocation is required. A policy change cannot retract instructions, edits, calls or proposals already made.
- **Spend** compares retained gateway calls, token usage, outstanding reservations and MCP starts by harness. The job limit is the lower of the deployment ceiling and the workspace setting, up to 100 US cents and 64 calls across attempts. The gateway serializes reservations and refuses new calls when an earlier call is unsettled. Prices estimate model usage. Use the installing organization's GitHub billing report for actual charges. A pooled credit budget is separate from Marshal's per-job controls.
- Codex needs Responses transport, compatible metering and a restricted tool profile. Cursor and Grok Build use direct vendor credentials in this repository. Azure refuses all three without falling back to another provider. Other deployment modes retain their existing adapters.

## Agent-run tests

The Azure driver launches Bun in the attempt checkout under reserved UID and GID 65532 with an empty supplementary group list, a temporary home and an explicit environment without the turn bearer. Keep the checkout readable and owner-writable only. The driver accepts no command string or flags. It disables automatic installs and dotenv loading and requires a Linux seccomp filter denying new sockets, io_uring setup and ptrace. Five calls per turn are allowed, one at a time, with a 45-second deadline and 8 KiB output limit per call. Only tests that work with the files and dependencies already present can run.

The driver records the test path, exit status, output digest and reported counts in the turn's root-only `azure-tests.jsonl`. Test code is untrusted and shares the attempt sandbox's disk and resource limits. A successful exit does not establish coverage or bind results to the final diff. Keep the independent checks and publication review.

## Review policy

In a job, inspect **Diff**, check test results, then open **Review publication**. A proposed push waits up to 24 hours. The owner confirms regression testing and approves the proposal. The worker reads the changes again and checks the digest over the job, turn, destination, base, PR text, file modes and bytes. A changed proposal needs fresh approval. Attachments and truncated changes are refused. Stop the job to decline. The attestation is a human check. It does not run regression tests.

Publishing a PR does not authorize a merge. Azure limits automatic decisions to trial, retains existing merge checks, and requires an owner intent matching the live PR head. Automatic revert creation and merge are disabled. Install branch protection and required CI independently. The factory may still post status comments and perform normal issue or PR housekeeping. Keep the repository App restricted to approved repositories.

## Private deployment sequence

These templates create chargeable resources, including a Premium Service Bus namespace and always-on replicas. Review cost, region support, quotas, DNS ownership and RBAC changes in a nonproduction subscription first. Nothing in the build starts a deployment.

1. Supply a dedicated resource group with a VNet and four distinct subnets for Container Apps infrastructure, sandbox VNet integration, private endpoints and PostgreSQL Flexible Server. Prepare their required delegations and a linked PostgreSQL private DNS zone. Provide an existing sandbox group, a private registry using classic AcrPull authorization and a Key Vault with RBAC. All referenced resources must be in the template resource group. Verify DNS, private endpoint access and routing from the new environment. Reconcile any existing Service Bus DNS zone or VNet link before applying the template.
2. Bake a clean Linux x64 private disk with Node 24, npm, Python 3, Git, coreutils, util-linux (including setpriv), libseccomp2 and trusted CA roots. On the disposable build machine only, run `bash azure/sandbox-image.sh --bake-private-disk`. It extracts the locked Claude ACP, SDK and Bun dependency closure from the repository's sandbox provisioner. It also verifies the pinned Copilot CLI package with SHA-512. Use Python 3.11 or newer for the bake. Remove build credentials and caches, scan the image, seal it and record the immutable private disk image ID. The worker represents this ID as a deterministic base snapshot in Marshal. A Render snapshot or an Azure sandbox checkpoint cannot substitute for it.
3. Build the images from the repository root, publish to the approved registry as `marshal` and `litellm`, scan and supply the full SHA-256 digests to [runtime.bicep](../azure/runtime.bicep). The LiteLLM base is pinned to the pilot image. Use a trusted package mirror where required.

   ```sh
   docker build --platform linux/amd64 -f azure/Dockerfile -t marshal:review .
   docker build --platform linux/amd64 -f azure/gateway.Dockerfile -t litellm:review .
   ```

4. Review [foundation.bicep](../azure/foundation.bicep) with a scoped ARM what-if. Supply the administrator password via a secure deployment parameter. The foundation defines a new internal Container Apps environment with wildcard private DNS, a sandbox VNet connection, private PostgreSQL 17 with 14 days of backups, a private Service Bus namespace with local authentication disabled, a queue and private DNS. The default PostgreSQL size is for a pilot and has no HA. The Bicep compiler lacks type definitions for the sandbox resources. Validate those API versions in the target subscription.
5. From an authorized private host run `bun run db:migrate` against the new database as its migration owner. Separately create unprivileged logins named `marshal_web`, `marshal_worker` and `marshal_gateway` with unique secrets. Apply [grants.sql](../azure/grants.sql) with error-stop enabled as the migration owner after every migration. The gateway reads a restricted view and writes ledger columns. Web and worker are trusted application roles with broad DML on the dedicated database. Neither should be the database owner.
6. Populate the vault using the table below. Use certificate-verified connection strings with `sslmode=verify-full`. Configure private DNS and operator access for the dashboard hostname. The OAuth callback is `https://<prefix>-web.<internalDomain>/api/auth/callback/github`. Keep the OAuth client, repository App and inference App separate.
7. Pass foundation outputs, registry and vault names, owner login, OAuth client ID, private disk ID, exact case-sensitive `allowedRepositories` entries in owner/repo format, inference App and installation IDs, PEM secret name and a reviewed integer `maxJobUsd` to the runtime. It refuses an external environment. Web and gateway accept VNet traffic through the internal load balancer. The worker accepts ingress only inside the environment. Restrict network reachability further with operator-managed firewall and subnet rules. Allow RBAC propagation before starting replicas.
8. Configure the repository App in the dashboard. Do not direct public webhooks at internal ingress. Use dashboard intake and reconciliation until an authenticated webhook relay is approved. Stored harness logins, warm snapshot builds, Slack and Linear setup are outside this runtime. When the owner allows tests, Claude Code and GitHub Copilot CLI can call factory MCP `run_tests` with one relative Bun test file path. General shell access stays disabled. Use pinned recipe checks in a separate sandbox and owner takeover for manual commands. Recipes must work with the baked dependencies and restricted network.

| Key Vault secret | Consumer and purpose |
| --- | --- |
| `<prefix>-sealing` | Web and worker, factory encryption key |
| `<prefix>-lens` | Web and worker, separate random value of at least 32 characters |
| `<prefix>-web-db`, `<prefix>-worker-db`, `<prefix>-ledger-db` | Separate PostgreSQL URLs for web, worker and gateway |
| `<prefix>-auth`, `<prefix>-login` | Web, Better Auth secret and GitHub OAuth client secret |
| `inferenceSecretName` parameter | Gateway only, GitHub App PEM mounted at `/run/secrets/copilot/app.pem` |

## Verification and operations

Choose a supported Burstable SKU in the target region with `postgresBurstableSku`. To stage only the backend during initial setup, omit `oauthClientId`. This skips the web deployment and does not disable an existing web app. Supply the client ID and the login secret for the subsequent dashboard deployment.

Before running an agent, verify outbound access from a fresh sandbox using the exact deployed disk and VNet connection. Use enforced full inspection with HTTP default deny. [Microsoft documents that full inspection blocks non-HTTP traffic](https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-egress-policies#traffic-inspection). A separate blanket TCP deny can also block approved HTTPS before the HTTP rules run. Verify all of the following after any policy or SDK change.

- Git can read the approved fork. A different repository and the push endpoint are blocked.
- An unauthenticated POST to the private Messages endpoint reaches the gateway and returns 401. Other gateway routes, direct Copilot, the GitHub API and Key Vault are blocked.
- The sandbox cannot connect to the PostgreSQL or Service Bus data ports or acquire a managed identity. Check the sandbox egress decisions and delete the probe sandbox.

Run the normal frozen install, typecheck, lint, Bun suite and production web build. Compile both Bicep entry points with outputs outside the checkout. Run the tests in [test_sandbox.py](../azure/test_sandbox.py) with the factory image SDK and [test_gateway.py](../azure/test_gateway.py) with the gateway dependencies. Setting `TEST_LEDGER_URL` to a disposable localhost PostgreSQL URL enables the concurrency and uncertain-settlement check. It creates and drops an isolated schema.

For a live staging check with approved inference spend, create a separate dashboard job for each enabled harness on the same fork revision. Ask each to run `packages/core/src/reactor-failure.test.ts` once via factory MCP, report the result for review and avoid edits and PR requests. Check that each timeline shows its selected harness, an isolated sandbox, the actual test counts and exit code. Compare Spend before and after, confirm that all calls settled and verify that neither job published a branch or PR. Record retries separately. This checks independent jobs. A retry stays on the same harness.

For a local dashboard replay, use the [verify procedure](../.claude/skills/verify/SKILL.md) with a disposable, migrated localhost database and the three test roles and grants above. Use a clean temporary home and a scratch root under `/tmp`. Configure `FACTORY_PLATFORM=azure`, `FACTORY_AZURE_REPLAY=1`, `RENDER_USE_LOCAL_DEV=true`, `FACTORY_LOCAL_SANDBOX_ROOT` and `AZURE_LITELLM_URL=http://127.0.0.1:4177` for the fixture only. Put the pinned Claude ACP binary on PATH. Run the following in separate processes using the same database and temporary verify directory.

- Start [replay.py](../azure/replay.py) with only the local ledger URL in `MARSHAL_LEDGER_URL`, replay flag and normal system paths. Omit `DATABASE_URL` from the gateway. This fixture replaces GitHub authentication and the upstream HTTP transport.
- Start the built dashboard and prepare the verify owner's local session. Run `bun apps/workflows/src/dev/azure-replay.ts` and then `bun .claude/skills/verify/checks/azure.ts`. The worker polls PostgreSQL directly and uses local scratch execution. The final approval is a separate synthetic proposal canceled immediately after read-back. No repository write is attempted.
- Inspect screenshots, browser log and event counts, then run `bun run db:rebuild --check`. Destroy the scratch environment and session. Never enable replay in the deployed environment.

Before admitting untrusted jobs, prove the following in a disposable Azure environment.

- Check private DNS, TLS interception trust and Git checkout. Test denial of metadata, public provider, vault, database, queue, arbitrary Internet and peer sandbox access from inside a sandbox. Verify drifted policy, extra ports and wrong ownership fail closed. Audit orphaned sandboxes against the group's labels after crashes during creation.
- Validate managed identity delivery through Service Bus, duplicates, dead letters, lease expiry, cancellation and worker loss during inference. Monitor overdue pending tasks, expired leases, incomplete ledger rows and PostgreSQL connection pressure. Operational deduplication rows persist and require a retention policy before scale-out.
- Exercise a real App-authenticated stream, tool calls, interrupted responses and token renewal under an approved budget. Incomplete responses retain their reservation and block further inference for the job. Investigate and reconcile with the billing owner before retrying. The application cap estimates token spend and limits each job to 64 calls. It cannot guarantee the organization's invoice.
- Prove owner rejection, altered workspaces, stale heads, required CI and restore from backup on a test repository. To roll back, stop intake, drain or cancel work and restore the previous compatible image digests. Keep the database and audit trail. Do not switch the same database between schedulers during recovery.

Relevant specifications include [sandbox egress policies](https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-egress-policies), [sandbox VNet connections](https://learn.microsoft.com/en-us/azure/templates/microsoft.app/2026-07-01/sandboxgroups/vnetconnections), [Container Apps ingress](https://learn.microsoft.com/en-us/azure/container-apps/ingress) and [LiteLLM GitHub App authentication](https://docs.litellm.ai/docs/providers/github_copilot#github-app-authentication).
