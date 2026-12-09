# Install Company HQ

Clone this repository onto your Orca host. Node 20+ is required for the CLI. Run npm test. Copy config/runtime.example.json to config/runtime.local.json. Set statePath to an absolute path outside the checkout if desired and replace placeholder provider model IDs only after checking the installed CLI and current Orca orchestration skill. Keep the config and ledger operator-owned; enforce worker permissions with a separate user or sandbox if workers are untrusted.

## Existing Orca bot
Keep the current Soul and Memory intact. Add the content of skills/bot-brain/SKILL.md as a bot ability using the installed Orca bot abilities interface; use an absolute runtime path and the employee's own profile. Verify the ability is loaded in the existing bot before authorizing a dry-run. Orca's own root bot chat, look-around and memory upkeep still use its configured agent; this runtime routes delegated work and does not intercept built-in bot runs. Configure those built-in settings separately to manage their costs.

## Native panel
The root manifest uses Orca plugin format 2 (trusted-worker, 1.4.246+). It reads only the operator-selected configuration and ledger, does not launch workers or write config, and does not need a Jev key. Review full-access permissions before approving the local development plugin. Use the installed CLI help and Orca's official plugin authoring instructions to load and validate this folder as a development plugin. In Company HQ plugin settings enter the absolute configPath. Open Bot Brain in the sidebar and refresh. Validate on your installed Orca; this panel has had little testing on real hosts.

## Context broker
Use message JSON fields taskId, sender, recipient, objective, findings, decisions, blockers, evidence and responseRequired. No broadcast. Use `node src/cli.mjs context config/runtime.local.json context-request.json`, where the request contains taskId and recipient. Optional local compression: add a compression object with enabled:true, endpoint:"http://127.0.0.1:1234/v1/chat/completions", model (your installed model ID), costMicros, quota. Then use the compress command in place of context. Start the local server first. Only loopback HTTP is supported; verify that your local server is not a cloud proxy. The original ledger and critical fields remain authoritative, the compressed result is advisory. A failed compression returns the original packet, not a fabricated summary. Each attempted compression is reserved and needs usage reconciliation. The operator is responsible for recipient authorization; this CLI is not a multi-user access-control service.

## References
https://orca.dev/docs/bots
https://orca.dev/docs/cli/orchestration
https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md
https://docs.typesafe.ai/api/system-one

## Remaining acceptance gates
Run live Orca receipt smoke tests on the installed version and live Jev calls with your own API key; verify actual model availability, costs and quota reset semantics. Native sidebar reads settings and ledger; config changes remain explicit operator edits to JSON or commands such as `cash` (see [runtime guide](RUNTIME.md#prepaid-api-credit-cash)). On-demand provider usage reads and accepted worker-report collection exist; continuous background quota polling, multi-host quota coordination, automatic memory injection and native interception of all bot runs are outside this release. The ledger limits are estimates and reservations, not provider-enforced caps.

## Optional Corp-managed mode

See [Corp-managed admission](CORP_ADMISSION.md) before enabling the optional worker-launch guard. Corp is a separate tool that is not included in this repository; skip this section if you do not use it. Native jobs are not intercepted; existing standalone configurations are unchanged.
