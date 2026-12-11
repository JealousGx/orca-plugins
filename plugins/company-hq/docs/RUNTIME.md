# Runtime MVP (Node 20+)

Run npm test. Copy config/runtime.example.json to config/runtime.local.json; replace aliases with host-verified IDs, effort, capability, context, quota and cost estimates. The supplied registry is only a disabled-for-live example. Add each installed account/model/effort separately. The Orca CLI must be registered and running; run orca skills get orchestration --full and review its version-specific contracts. Task IDs must already exist in an Orca run, and launch must be invoked from the intended worktree. A trusted operator must configure each employee profile and authorize cloud summaries. Do not allow workers to edit configuration or ledger.

Commands:
- node src/cli.mjs route config/runtime.local.json config/task.example.json
- node src/cli.mjs doctor config/runtime.local.json
- node src/cli.mjs launch config/runtime.local.json config/task.example.json --live
- node src/cli.mjs collect config/runtime.local.json --owner bot-name
- node src/cli.mjs collect config/runtime.local.json --all
- node src/cli.mjs pick config/runtime.local.json routine coding --repo /absolute/path/to/repo --owner bot-name
- node src/cli.mjs attach config/runtime.local.json reservation-id dispatch-id
- node src/cli.mjs attach config/runtime.local.json reservation-id --receipt start.json
- node src/cli.mjs release config/runtime.local.json reservation-id
- node src/cli.mjs benchmark config/runtime.local.json --tasks benchmarks/tasks.local.json
- node src/cli.mjs unlock config/runtime.local.json --confirmed
- node src/cli.mjs exhausted config/runtime.local.json antigravity 2026-12-04T12:34:43Z
- node src/cli.mjs status config/runtime.local.json
- node src/cli.mjs message config/runtime.local.json message.json
- node src/cli.mjs reconcile config/runtime.local.json reservation-id --confirmed
- node src/cli.mjs settle config/runtime.local.json settlement.json --confirmed
- node src/cli.mjs verify config/runtime.local.json verification.json --confirmed
- node src/cli.mjs cash config/runtime.local.json opencode 25 5
- node src/cli.mjs failover config/runtime.local.json failure.json

Settlement input: {"id":"reservation-id","actualMicros":5000}. First verify Orca task and dispatch IDs and actual usage in the provider. Unknown or reserved records must be reconciled by an operator before retrying. Use Orca worker-show, dispatch-show, worker-read and worker-release according to the installed orchestration skill. Never remove a ledger lock until certain no writer is running. Ledger quotas are cumulative for the configured accounting period; use the confirmed rollover command after reconciling every outstanding reservation and verifying quota reset; it retains verified outcome history. Shared local filesystem only; no cross-host locking guarantees. No guarantee against provider cost overruns; actual settlement can exceed the configured estimate and then blocks later routing.

Jev opt-in: set TYPESAFE_API_KEY in environment, enable config.jev, set the actual cost ceiling estimate and quota, and provide a separately approved publicSummary with cloudDecisionAllowed true. Local-only tasks bypass Jev. API is https://api.typesafe.ai/v1/systemone (official docs https://docs.typesafe.ai/api/system-one). Only eligible model aliases and the approved summary are sent. A failed or abstaining decision falls back to deterministic routing; decision calls remain charged to ledger estimates. No retries. The example costs are not current price claims.

Broker is a persistent, bounded structured-message inbox; it does not wake workers or send mail. Exact messages and evidence references are retained. Agents should pull only their task's messages; production access controls and safe optional Luna/local summarization remain to be integrated. Status is JSON and the native read-only Orca panel displays routing and ledger information. Local model detection, on-demand provider usage reads and accepted-report collection are implemented. General multi-host discovery, automatic recovery of ambiguous launches, full identity injection and an enforced sandbox are not implemented. Receipt fields are conservative and must be confirmed on the installed host. Live Jev/Orca integration requires credentials and host testing; tests mock external calls. This is a runnable operator-driven MVP, not a complete autonomous employee system. Coordinating separate cognitive session contexts per employee is not implemented. The current CLI routes and dispatches individual authorized tasks; it does not independently plan or run a cognitive task graph. There is no runtime context-size guard or cross-harness telemetry contract yet.

## Automatic settlement (`collect`)

`collect` settles every `dispatched` worker that Orca has finished with, within the scope below. It reads no mail and starts, stops or retries nothing, and is safe to repeat: settled reports are returned again.

- A worker whose `worker_done` Orca accepted is settled from that report. Collect checks `worker-show` (same dispatch and task, completed or failed) and the Run's `task-list` result (`worker_report` provenance, sent by that dispatch's own agent).
- A worker that stopped without `worker_done` (for example a coordinator's `worker-stop`) is settled once Orca has failed its dispatch and observed its agent exit. Its report comes from Orca (`report.source: "orca"`). It gets no outcome: a missing report is not evidence that the work failed, since reports get lost while the work is fine. The record keeps an `evidenceNote` saying why, and it is listed under `unverified` for a coordinator to check. A dispatch Orca still shows open, or whose agent may still be running, stays pending.
- Checked outcomes from GitHub: for a settled coding pick whose report cites a PR in the GitHub repository its pick recorded (a PR URL, `PR #12` or `PR 12`), collect reads the PR with `gh pr view`. Only PRs opened after the pick, on the worker's own branch, count: the branch its workspace was on when the pick was attached (stored as `branch`). A PR another worker on the same repo opened is never credited, even when this report cites it. Workers whose runs overlapped on one branch (a shared workspace) cannot be told apart, so neither gets a PR outcome. A record with no recorded branch (a detached workspace, or a pick attached before this rule) gets no PR outcome, and a coordinator must verify it by hand. Bots merge their own PRs, so a merge alone says little; it counts only once it has held up for a settle window (default 3 days after the last merge or close, set with `collect.prSettleDays` in the runtime config). Until then the outcome stays pending and collect checks again when the window ends (`prRecheckAt`); an open or unreadable PR is checked again at most every 15 minutes. When the window has passed, collect lists the repository's recent PRs (`gh pr list --state all --limit 100`) and its default-branch commits since the merge (`gh api repos/<owner>/<repo>/commits`):
  - Merged, with no revert and no follow-up fix: a verified success.
  - Merged, then reverted (a commit saying `This reverts commit <merge commit>`, or a merged PR titled `Revert ...` that cites the PR): a verified failure.
  - Merged, then fixed: a verified failure. A follow-up fix is another PR (open or merged, not one the worker itself reported) opened within the window that cites the PR (`#12`, `owner/repo#12` or a `/pull/12` link) or its branch name, and either has a fix word in its title (fix, hotfix, bug, regression, broke, repair, follow-up) or says `Fixes #12` / `Follow-up to #12` in its body. A PR that only mentions the merge (for example "builds on #12") does not count. Fixed-after counts as failure rather than no outcome so that partly broken work is not dropped from the success rate.
  - Closed without merge: a verified failure, unless a merged PR cites it or reuses its branch. Then it was superseded: no outcome, `prCheck: "superseded"`, and an `evidenceNote` naming the successor.

  The outcome has `verifiedBy: "collect"` and an `evidenceRef` naming the PR, merge commit and what followed. The result lists these under `checked`. Workers without such a PR (research, verification, ops) still need a coordinator's `verify`.
- Unverified jobs: the result's `unverified` list has every settled job in scope that could feed learning but has no outcome yet, oldest first, with `dispatchId`, `bot` (the pick owner, else the employee), `modelId`, `settledAt` and `ageHours`. A job whose PR is still being checked has `waitingFor` (for example `PR check until <time>`) and needs no verdict yet; the rest are waiting for a coordinator's `verify`.

- Scope: `collect <config> --owner <bot-name>` settles the picks that bot made (their `pickOwner`) and launch records, which have no owner (for example, Orca Corp's `launch --live` workers). Without `--owner`, the caller is the configured `profile.employeeId`. Picks owned by other bots are skipped, and their dispatches are not read. A pick with no owner stays pending until `collect <config> --all` settles it. `--all` is the explicit sweep over every pick and cannot be combined with `--owner`.
- Orca reports no billed usage, so the reserved estimate becomes the actual cost, marked `costBasis: "estimate"`.
- The report is the worker's own claim. It is stored on the record but is not a verified outcome and does not feed learning. Only the GitHub check above or a trusted coordinator's `verify` records an outcome; the worker's own report never trains the router.
- `reserved` and `unknown` launches stay pending until an operator reconciles them.

Set `task.runId` (`run_...`) to start the worker in a specific Run. Orca Corp drives `launch --live` and `collect` for owner-signed orders; Brain stays the only worker starter.

## Workload and provider selection
Set optional `task.workload` to a key under `profile.workloads[task.function]`; absent workload uses `profile.defaultWorkloads` if set. Existing profiles without these fields retain their original ordered function lists. Workloads only narrow the function allowlist; unknown workloads fail closed. `profile.providerPreference` may be `auto` (live plan headroom decides between peers), `codex`, `claude`, or `antigravity` (preferred provider first within the eligible tier, preserving local-first behavior). Operator updates this setting using observed provider capacity; model availability and quota gates still apply. Jev may advise among eligible candidates only in legacy static mode; adaptive mode uses deterministic learned ranking. The example registry uses synthetic estimates, strengths and quotas and is not live verified. On-demand Orca account usage and the separate Antigravity quota reader inform routing; there is no independent always-running quota synchronizer or cross-host coordination. Maintain conservative allocations.

Premium models (`premium: true`) need an operator-enabled registry entry and either a task `escalationReason` (a non-empty string of up to 500 characters) or a workload listed in `profile.premiumWorkloads`. An explicit reason prefers eligible premium candidates; a workload grant merely makes them eligible for ordinary ranking and records `premium workload: <function>/<workload>` when selected. Benchmarks need `--premium-reason` for premium entries. Example quotas and costs are synthetic; verify the entries and set actual operator budgets before live usage.

### Effort caps (`profile.effortCaps`)

`profile.effortCaps` is an optional map from a model name to the highest effort automatic picks may use for it:

```json
"effortCaps": {"opus": "low"}
```

A cap applies to every registry entry whose `id` or host `modelId` contains the name (case-insensitive). Such an entry is picked automatically only at the capped effort or lower. The order is low, medium, high, xhigh, max. An entry that states no effort counts as above the cap. A capped entry above its cap is skipped even when it is enabled and listed in a tier. The cap is enforced in `route`, `launch` and `pick`, not by the tier lists, so keep entries you want used at or below the cap. The owner's own choice for a kind of work (`routing <config> set ...`, stored in `profile.choices`) outranks a cap. Bot pins do not: a pinned entry above its cap is refused. Benchmarks respect `effortCaps` too.

### Starting scores (`prior`)

A registry row may carry `prior`, a map from function name to a starting success score strictly between 0 and 1:

```json
"prior": {"coding": 0.78, "planning": 0.85}
```

With no verified results, models would otherwise all start at `learning.priorSuccess` (default 0.70). A row with a prior for the task's function uses that number instead, so the models can start in different places. `learning.priorSamples` is unchanged: the prior counts as that many samples, so a few verified results outweigh it. A model with no prior for the function behaves as before. The numbers are the operator's own, for example taken from public benchmarks; this runtime does not supply or check them against anything. A bad `prior` (not an object, a function the config does not know, or a number outside 0 to 1) is refused with the row's `id` whenever `cli.mjs` loads the config, which includes `doctor`. When a pick rests only on the picked model's own prior its recorded reason is `starting score` rather than `cold-start preference`. Provider groups (local first, preferred provider, opencode last) still sort before score, so a prior reorders models only within a group.

Gemini 4 Hydrogen and Neon are registered through the documented Antigravity agent harness with all four effort aliases. They are disabled in the example until the operator verifies the installed host IDs/efforts and enables selected entries. Orca's own quota display supports Antigravity model-group pools; this runtime does not yet read them.

Live routing filters out unverified entries and placeholder host IDs before selecting a model, so verified cross-provider fallbacks are considered. Dry runs can still show hypothetical configured aliases. Employee call caps are checked during planning as well as reservation. `agy models` lists Antigravity model slugs; check the installed Orca orchestration skill for supported effort values. `route` and `launch` read live plan usage from `orca account list --json` and include the headroom used in their output (`capacity`).

See [adaptive routing](ADAPTIVE_ROUTING.md) for task dimensions, verified outcome settlement, learning, manual provider capacity, shared provider call allocations and rollover.

## Prepaid API credit (`cash`)

For a provider with prepaid credits, enter the provider-reported amount remaining in USD and the amount to keep in reserve:

```sh
node src/cli.mjs cash config/runtime.local.json opencode 25 5
```

This example records $25 remaining and a $5 reserve (the default reserve is $5 if omitted). It updates the operator's local runtime config, not the provider account, with `limits.cash.<provider>.balanceMicros`, `asOf` and `reserveMicros`. The provider key must match the registry entry's `agent`. The shipped example has no OpenCode registry entry; add only host-verified, operator-approved entries before using it.

During normal route/launch/pick planning, Brain subtracts costs of that provider's worker records created since `asOf` (settled actual cost when present, otherwise reserved estimate), then excludes models whose estimate exceeds the remaining usable credit. The panel displays this estimate. Subscription headroom and the global ledger budget are still separate gates.

Limitations: Brain does not query or top up the provider balance, account for external calls or enforce a provider-side cap. The prepaid affordability check is in planning, not an atomic cash-pool reservation guard; concurrent dispatches and alternative paths may exceed it. Rollover clears current records used in this calculation, so reconcile and refresh the provider-reported balance around rollover and before trusting the estimate again. Keep config writes single-writer and restrict them to the operator.

## Antigravity quota

Orca reports no Antigravity usage, so Brain tracks it in the ledger (`quota.antigravity`):

- When the registry has an available Antigravity entry, `route`, `launch`, `pick`, `collect` and live `benchmark` runs read `agy -p /usage` (a quota read, no model call) at most every 15 minutes, and not at all while blocked. Only the Gemini rows are used.
- A reported window at or below `capacityReserve` for `antigravity` blocks the provider until that window resets. This applies to every reported window, even one `capacityWindows` leaves out.
- A quota error (HTTP 429, `RESOURCE_EXHAUSTED`) seen in a launch failure, a failed worker's report, Orca's dispatch error or a benchmark run blocks it until the stated reset. Without a stated reset it uses the latest known window reset, or 24 hours.
- Block it by hand: `node src/cli.mjs exhausted <config> antigravity <ISO reset time | 429 message>`.
- Blocked models are skipped, tasks with `waitUntil` can be deferred to the reset, and reservations are refused after a recorded 429. `rollover` keeps unexpired blocks.
- `status` shows the block, the last usage figures and the Antigravity worker calls Brain recorded. Calls made outside Brain (Orca chats, `agy` in a terminal) are not counted; they show only in the usage figures. If usage cannot be read and nothing blocks the provider, routing warns and treats it as unknown (`unknownCapacity`).

## Host model IDs

Host model IDs and efforts differ between installs, accounts and CLI versions. Registry rows in `config/runtime.example.json` that need a host ID carry the placeholder `REPLACE_WITH_HOST_ID`, and the examples in these docs use it too. `discover` (below) fills them from what Orca reports for your install. Otherwise check by hand: `agy models`, the Codex model cache and `orca agent installed` list what is available. Set `hostVerified` only for entries you have confirmed. Some providers put the effort in the model ID itself; for those, omit `effort` on the row. The live brain reaches Orca through `$ORCA_CLI_COMMAND` when set, falling back to `orca`.

### Discovery (`discover`)

`node src/cli.mjs discover <config>` asks Orca which agents are installed (`orca agent installed`) and which model IDs and efforts each takes at launch (`orca agent models --agent <id>`), then shows what it would change. Add `--write` to save; the previous config is kept as `<config>.bak-routing`.

- A placeholder row (`REPLACE_WITH_HOST_ID`) is filled when a catalog model names its family, and the exact version when the row ID gives one (`opus-5.5-low` → `claude-opus-5-5`). Orca lists newest first, so `sonnet-high` gets the newest Sonnet. Aliases such as `opus` are never written. A family the host does not offer (Sol or Terra on a free Codex plan) stays a placeholder and is listed as unmatched.
- An existing row the catalog lists is marked `hostVerified`; one it does not list is reported as missing and left unchanged.
- An agent with no rows yet is a new provider: each of its models (and each effort it takes) becomes a row that is host-verified, switched off and in no routing list. For providers already configured, extra models are only listed; `--all` adds them too.
- OpenCode takes no effort at launch, so its rows have none even where the catalog lists efforts. Agents that cannot take a model at launch (Devin, Gemini CLI) are listed with Orca's reason.
- Discovery never switches a model on or off and never edits routing lists.

Any agent a registry row names is a provider: it can be excluded, kept owner-only, reserved and given a call allocation without a code change. Plan usage counts for it when Orca reports usage under the same ID.

To route a discovered model, make it a peer of a model already in the lists, then switch it on:

```sh
node src/cli.mjs routing config/runtime.local.json peer grok-4.7-high sonnet-high
node src/cli.mjs routing config/runtime.local.json model grok-4.7-high on
```

`peer` adds the new model next to its partner in every function list and peer group, and copies the partner's capabilities, strength and context size if the new row has none. Orca may list an Antigravity model with separate efforts where `agy models` prints effort-suffixed IDs. Discovery writes Orca's form, so confirm the first live launch of such a model.

### Agents that choose their own model

Some agents cannot take a model at launch: `orca agent models --agent <id>` answers `capability_unsupported`, and `worker-start` says they launch with the model from their own config. Give such an agent a row with `launchModel: false`:

```json
{"id":"ownmodel-default","agent":"ownmodel","modelId":"the-model-set-in-the-agent","launchModel":false,"hostVerified":true,"available":true,"quota":50,"costMicros":0,"capabilities":["coding"],"strength":1,"contextTokens":8000}
```

- Set the model in the agent itself first. `modelId` only records which one you set; Bot Brain trusts it and cannot verify it, because Orca cannot report it.
- If you change the model in the agent, update the row's `modelId` (and cost and strength) to match, or routing and learning will credit the wrong model.
- `pick`, `launch` and failover pass only `--agent`, never `--model` or `--effort`. A row with `launchModel: false` must not set an `effort`; a non-boolean `launchModel` is an error.
- Launch, `attach` and `reconcile` still check the dispatch, the task and the pick time, and refuse a worker Orca shows under a different agent. They skip the model and effort check, and their result carries `modelUnconfirmed: true`.
- `discover` leaves these rows unchanged and does not report them missing.

## Local model detection

With `profile.localDetection: true`, `route` and `launch` ask the Ollama already running at `http://127.0.0.1:11434` for its models (`GET /api/tags`, 2 second timeout). Registry entries with `local: true` are available only when Ollama answers and the entry's `modelId` exactly matches a listed name, such as `gemma4-32k:12b`; otherwise they are unavailable. This overrides the entry's configured `available` value in both directions, so turn detection off to disable a listed model by hand. `hostVerified` is not changed: live dispatch still requires it. `doctor` always reports the result under `local`. Nothing is started or pulled, and only loopback endpoints are accepted.

A provider-prefixed `modelId` such as `ollama/gemma4-32k:12b` does not match a listed name, so that entry stays unavailable.

## Worker placement

By default a worker starts in the coordinator's workspace (`--worktree current`). To isolate it, add `placement` to the task:

```json
{"placement": {"worktree": "new-top-level", "repo": "id:<orca-repo-id>", "name": "short-name"}}
```

`new-child` (with `name` only) nests the worktree under the coordinator's workspace. The repo must be registered in Orca (`orca repo add --path …`; `orca repo list --json` gives the id). Names are lowercase letters, digits and dashes, up to 40 characters. Anything else is rejected before Orca is called. Every start passes `--environment local`.

When live usage cannot be read, routing uses `unknownCapacity` (default 0.25) for each provider, conservatively merged with configured provider capacity. The capacity output includes the values used and an error.

Use `reconcile <config> <reservation-id> --confirmed` after verifying the launch outcome in Orca. The confirmation is required before reconciliation.

## Verified outcomes (`verify`)

`collect` settles a worker from its own `worker_done`, but a worker's claim never trains the router. To feed learning, the trusted coordinator checks the work itself (for example: PR merged, its own test run on the merged code) and records the result. `collect` lists the jobs still waiting for this under `unverified`. The short form takes the dispatch ID (or the reservation ID), `pass` or `fail`, and an optional note that becomes the `evidenceRef`:

```sh
node src/cli.mjs verify config/runtime.local.json ctx_e1952d94c0e4 pass PR #25 merged, npm test 68/68
node src/cli.mjs verify config/runtime.local.json ctx_f086ef188f3a fail no PR, branch left at main
```

Without a note the evidence is `coordinator verdict: pass` (or `fail`). The verdict word is the confirmation, so the short form needs no `--confirmed`. The JSON form still works and takes every field below:

```sh
node src/cli.mjs verify config/runtime.local.json verification.json --confirmed
```

```json
{"id":"<reservation-id>","success":true,"evidenceRef":"PR #25 merged as 1b51e9e; coordinator npm test 68/68"}
```

- `durationMs` is optional. By default it is the dispatch's wall time from Orca (`dispatchedAt` → `completedAt`; Orca's zone-less times are read as UTC).
- `humanIntervention` and `quotaFraction` are optional, as in `settle`.
- It only works on a settled worker whose dispatch was confirmed (not an `unknown` launch settled by hand), and only once per record.
- `success` is the coordinator's verdict and may differ from the worker's own report.

A ledger lock reports its owner and is never stolen automatically. After confirming no writer is running, use `unlock <config> --confirmed` to remove a lock whose recorded local PID is dead. Live PIDs and other hosts are refused; an old lock without an owner file also requires `--force`.

Tasks may specify `employeeId` (1–100 ASCII letters, digits, `_`, `.` or `-`; `__proto__`, `constructor` and `prototype` are forbidden). The ID must appear in `profile.employees`; an absent allowlist refuses task IDs. Without it, accounting uses `profile.employeeId` or `default`. The effective ID appears in routing, launch results and reservations. Optional `limits.employeeCallsById` maps IDs to nonnegative integer caps that override `limits.employeeCalls` for those employees; reservations enforce the cap atomically.

## `pick`: model flags for a normal worker start

For a bot that starts workers itself: `node src/cli.mjs pick <config> <workload> [function]` prints the flags to add to `orca orchestration worker-start`, for example `--agent claude --model claude-haiku-5-5 --effort high`. The function defaults to `coding`. It uses the same live-usage routing as `route`, but only host-verified models. A function the config does not know, or a workload its function does not define, is refused before any capacity is read or reserved, and the error lists the valid names.

### Bot pins

`profile.botPins` maps a bot's name or Orca ID to the one registry entry its picks may use:

```json
"botPins": {"AI Research": "luna-xhigh", "33333333-3333-4333-8333-333333333333": "luna-xhigh"}
```

A pick is pinned when the calling bot (according to Orca) or `--owner` names a pinned bot. Names match however they are written (`AI Research`, `ai-research`, `bot:AI Research`). `route`, `launch` and `failover` follow the same pin; `failover` also reads the bot from the failure's `owner` field and from the ledger record of the failed dispatch. The pin replaces the function and workload lists and the entry's `capabilities`, so it applies to every allowed function. Availability, host verification, quota, cash, budget, provider reserves and task limits still apply. When they rule the pinned entry out, the command fails and says why: no other model is substituted. While pins are configured, a command that names no bot is refused if Orca cannot say who is calling.

To keep a pinned entry for its bot only, set it `available: true` and leave it out of `profile.workloads`.

### Parallel code workers on one repository

For every code handoff, pass the target Git checkout before starting the worker. Use the same absolute ledger `statePath` for all coordinators on the host that hand off work on that repo.

```sh
node src/cli.mjs pick "$config" routine coding --repo "$repo_path" --owner "$bot_name"
```

`--repo` accepts a local checkout or linked worktree path. Each recorded coding pick stores its repository: the Git common directory and, when set, the normalized hosted Git `origin`. An attach matches a repository by its Git common directory or its origin, so linked worktrees and clones of one origin match. A reported PR is checked only against the recorded GitHub origin, and only PRs on the worker's own recorded branch count. Several code picks for one repository can be reserved and attached at once. Give each code worker its own git worktree (Orca's `new-top-level` or `new-child` placement). Brain does not check this, and two workers in one checkout would edit the same files. `--owner` supplies the coordinating bot's name and defaults to the configured employee ID when omitted. `collect` takes the same name. Wait for a successful pick before calling `worker-start`. A refused pick prints no worker flags and reserves no call or spend. `--no-record` previews a model without reserving anything or recording a repository.

Read-only functions such as `research` or `verification` can run alongside code workers. Keep those workers read-only.

An existing `pick` call without `--repo` can still reserve a model. It records no repository until attach. At `attach`, Brain records the repository of a recorded coding pick from the local Git workspace confirmed by Orca's `worker-show`. This also works with a dispatch ID alone if Orca supplies the workspace. Attach can proceed without inferring a repo when the workspace cannot be resolved or the old record lacks its function. An explicit pick keeps its original repository in that case. If Brain can identify a different repo from the one reserved, attach fails. Confirm the worker's state in Orca, then reconcile its pick.

The repository record is for attach checks and PR checks. Brain does not keep code workers apart: direct Orca starts, `launch --live`, and separate hosts or ledgers are not recorded at all.

### Recorded pick starts

`pick` reserves a ledger entry (`source: "pick"`, status `reserved`) before printing the flags. Standard output holds only the flags; the reservation ID is printed on standard error. Then:

1. If the worker takes a handoff note, save it first (see [worker handoffs](#worker-handoffs)). Then start the worker with the flags and `--json`. Save the JSON output to a file specific to that start.
2. Right after the start, run `node src/cli.mjs attach <config> <reservation-id> --receipt <start.json>` so Brain reads the dispatch ID from the receipt. Brain reads `worker-show` and attaches only when Orca shows the picked model, at the picked effort or at a lower effort that the registry lists for that same model, the dispatch started no earlier than a minute before the pick, and no other record holds that dispatch. A lower effort is recorded as the model that ran: `modelId` becomes that entry, `pickedModelId` keeps the pick, `effortNote` explains the difference, and the estimate, quota and learning identity follow the model that ran. A higher effort is refused, and the pick stays reserved for a hand reconciliation. The record takes the dispatch's Orca task ID and becomes `dispatched`. If the start or attach fails, follow Orca's recovery guidance. Once you have confirmed which worker started, you can also use `attach <config> <reservation-id> <dispatch-id>`.
3. After the worker's `worker_done`, run `node src/cli.mjs collect "$config" --owner "$bot_name"` to settle the pick.
4. `verify` records the checked outcome.

Until step 4 the start is unverified and teaches the router nothing; an unfinished start is never counted as a success. If no worker was started, `release <config> <reservation-id>` removes the reservation and returns its call and estimate. Never release a pick whose worker did start. `collect` lists the caller's unattached picks as pending, and `rollover` refuses while any reservation is unsettled.

A recorded pick counts against `limits` (calls, spend, employee and provider caps) and the model's `quota`, so `pick` is refused or chooses another model when they run out, including picks that were never attached. Use `pick … --no-record` to see the choice without reserving anything.

### Recovering an unfinished pick

Find the reservation ID on the `pick` command's standard error or in `node src/cli.mjs status "$config"`. If no worker ever started, run `node src/cli.mjs release "$config" "$pick_id"` to return the call and estimate. If Orca accepted a `worker_done`, run `collect "$config" --owner "$bot_name"`.

If the worker ended without an accepted report, `collect` settles it once Orca records the failed dispatch and its agent has exited. If it is still unsettled and you have confirmed in Orca that the worker has stopped and cannot resume, settle it by hand once actual usage and outcome are confirmed:

```sh
node src/cli.mjs settle "$config" settlement.json --confirmed
```

Nothing expires an unfinished pick automatically, because a slow worker may still be working. Until it settles, the pick counts against the budget and quota. Ledger entries written before repository locks were removed may still carry `repoLock.clearedAt`. Attach refuses those picks, so reconcile them by hand. The `unlock` command is only for the ledger's short-lived writer lock.

## Worker handoffs

The handoff commands use Node 22.13+ with built-in SQLite. Save the note after `pick` and before `worker-start`, and give the worker that same note as its initial brief (aim for under 2,000 words). Use the reservation ID from `pick`. `attach` links the saved note to the worker's dispatch. Save the worker's structured report under the same ID when it returns.

```sh
node src/cli.mjs handoff-save "$config" "$pick_id" note.json
node src/cli.mjs handoff-read "$config" "$pick_id"
node src/cli.mjs report-save "$config" "$pick_id" report.json
node src/cli.mjs report-read "$config" "$pick_id"
```

A note can be saved while its pick is only reserved. Its `taskId` and `dispatchId` are `null` until `attach` links the worker, and every later read shows that link. A report needs an attached pick. An earlier `brain.db` is upgraded on its next write. Each command returns JSON with `pickId`, `taskId`, `dispatchId`, `modelId`, and either `note` or `report`. Both documents go into `brain.db` next to the configured ledger `statePath`. SQLite serializes writes and waits up to five seconds for a busy writer. A pick has one note and one report. Identical retries succeed and a save with different content for an occupied slot fails. Once either document is saved, that pick's link and documents remain available across ledger rollover.

All fields below are required. Where a field is a list, use `[]` if there are no entries. Note fields use the existing context keys `objective` for Goal and `decisions` for Decided.

```json
{
  "objective": "Fix duplicate exports.",
  "doneCheck": "Run npm test and confirm the exporter regression passes.",
  "decisions": ["Keep the existing export helper."],
  "files": ["src/export.mjs:12", "test/export.test.mjs"],
  "limits": ["Keep the public API."],
  "nextStep": "Reproduce the failure in the exporter test.",
  "askIf": "Ask if the fixture fails without the duplicate."
}
```

Use one sentence for the goal. List exact paths, commits, or links in `files`. Include any scope, model, effort, time, and cost limits in `limits`.

The report uses `findings` for Found, `evidence` for Proof, and `blockers` for Blocked by. `result` takes a single line starting with `Done`, `Partly done`, or `Blocked`, optionally followed by a colon and a short summary. Give each finding a source. `remember` accepts up to three suggested facts.

```json
{
  "result": "Done: Fixed duplicate exports.",
  "findings": [{"fact": "The export ran twice.", "source": "src/export.mjs:12"}],
  "changed": ["src/export.mjs", "test/export.test.mjs"],
  "evidence": "npm test: all tests passed, including the exporter regression.",
  "blockers": [],
  "remember": []
}
```

Keep full worker output on disk for review and return only the structured report to the bot. Orca's `orchestration worker-read --dispatch <dispatch-id>` can retrieve archived output. Save its pages to disk if you need a separate copy and include the path under `changed`. Use `collect` and `verify` for budget settlement and checked outcomes.

## Bot memory

Use Node 22.13+ and the local Orca CLI. Run writes from the owning bot's Home Chat. Use the absolute path to `src/cli.mjs` when the chat opens in the bot folder. Bot Brain uses Orca's caller identity to find the bot's folder. These commands take no Bot Brain config or bot selector. Workers suggest up to three facts in their handoff report's `remember` list. The bot decides which facts to add. These are the bot's own facts; see [shared memory](#shared-memory) for facts about a project or the company.

```sh
node src/cli.mjs memory add "The exporter shares one helper."
node src/cli.mjs memory find "exporter"
node src/cli.mjs memory forget "The exporter shares one helper."
```

- `add` saves one line of text and returns `{fact, indexed}`. An identical fact can be added again without duplication. `indexed` tells you whether the fact appears in `MEMORY.md`.
- `find` returns `{searched, facts}` using a case-insensitive substring search. Omit the query to list all facts. With no level flag it searches the bot's facts, the current project and the company, and each fact's `level` says where it came from. It reads both the bot database and existing Markdown facts, including before the first write.
- `forget` takes the exact fact text or its line in `MEMORY.md` and returns `{fact, forgotten}`. It calls `orca bot memory forget --fact "<line>"` for an indexed fact so Orca records the removal. Retry the same command if it is interrupted. A direct Orca forget removes the Markdown line. Run Bot Brain's `memory forget` to also remove the stored fact.

The first write imports existing facts and opens a private SQLite store at `~/.orca/bots/<bot>/memory.db`. SQLite serializes Bot Brain writers to the same bot and waits up to five seconds for a busy writer. The bot's existing `MEMORY.md` stays in place. Bot Brain appends dated facts in the order accepted, up to 12 facts total in the index and 240 characters per new indexed fact. Longer and overflow facts remain searchable. Existing lines take precedence even if they already exceed the limit. When space opens, eligible stored facts can fill it on the next write. A fact whose index line has already been removed stays out of the index. Use `memory forget` to remove or replace facts because Orca restores lines that are removed or edited by hand.

For the first use on a machine, run the following from a bot's own Home Chat. It lists the existing memory read-only. The bot's first `memory add` with an accepted fact initializes its database automatically.

```sh
node /absolute/path/to/orca-plugins/plugins/company-hq/src/cli.mjs memory find
```

## Shared memory

`--project` or `--company` after `add`, `find` or `forget` picks a shared level. Without a flag, `add` and `forget` work on the bot's own memory only.

```sh
cli=/absolute/path/to/orca-plugins/plugins/company-hq/src/cli.mjs
node $cli memory add --project --repo /path/to/checkout "Release builds need Node 22."
node $cli memory add --company "Invoices go out on the first of the month."
node $cli memory find "invoice"                       # bot, current project and company
node $cli memory find --repo /path/to/checkout        # the same, naming the project
node $cli memory find --project "release"             # current folder's project only
node $cli memory forget --company "Invoices go out on the first of the month."
```

| Level | Stored at | Project or scope |
| --- | --- | --- |
| Bot | `~/.orca/bots/<bot>/memory.db` | One bot |
| Project | `~/.orca/bot-brain/projects/<name>-<hash>.db` | One repository |
| Company | `~/.orca/bot-brain/company.db` | Everything on this computer, under this user account |

- The project is the one the current folder belongs to, or the one `--repo <path>` names. A bot's Home Chat folder is not a checkout, so pass `--repo` there. Linked worktrees share one project. So do clones with the same hosted `origin`; a repository without one is keyed by the path of its Git directory. Moving such a repository, or adding or changing `origin`, starts a new empty project store; the old file stays where it was.
- Nothing is written inside the repository.
- **Add:** any bot, from its Home Chat. The fact records the bot's name and the time. Adding a fact that is already there keeps the first bot and time.
- **Read:** any bot or worker. A worker's `find` with no flag searches the project and company; `searched` lists the levels covered.
- **Forget:** only the bot that added the fact, from its Home Chat, so one bot cannot erase what another recorded. If that bot is gone, the owner removes the row from the `shared_facts` table with an SQLite client.
- Shared facts are never copied into a bot's `MEMORY.md`.
- Project and company facts, work asks and evidence are refused when they look like a credential (GitHub, Anthropic/OpenAI, Stripe, AWS, Slack tokens, private keys, `password=`-style text). The check is basic; bot memory is not screened. Keep secrets in a secret manager, not in memory.
- A program or dashboard cannot write the tracker: writes need a bot in its Home Chat. It should send the ask to the project's owning bot, which runs `work add --by "<program name>" ...`.
- Writers take SQLite's write lock in turn and wait up to five seconds. A write that cannot get it fails with an error.

## Work tracker

Each project store also records every ask, so none gets lost. `work` takes the project from the current folder or `--repo <path>`.

```sh
node $cli work add --repo /path/to/checkout --by owner --link https://github.com/org/repo/issues/12 "Add CSV export."
node $cli work update 1 --repo /path/to/checkout --finished "commit 1a2b3c4" --link https://github.com/org/repo/pull/15
node $cli work update 1 --repo /path/to/checkout --reviewed "review on PR 15" --tested "exported a real file and opened it"
node $cli work update 1 --repo /path/to/checkout --undo tested
node $cli work open --repo /path/to/checkout           # asks with any state still empty
node $cli work list --repo /path/to/checkout           # every ask
node $cli work list --id 1                             # one ask, with its history
node $cli work list --link https://github.com/org/repo/issues/12
```

- Each ask has an `id` that is unique within its project and never reused, the text as given, `askedAt`, `askedBy` and the bot that recorded it. `--by` defaults to that bot. `--at` takes a date or an ISO time with a zone, for an ask or a step that happened earlier.
- The states are `finished`, `reviewed`, `tested`, `merged` and `live`. Each holds evidence, a date and the bot that set it. An empty state (`null`) means not done. `tested` means tried for real; automated tests alone do not count.
- `open` returns every ask with at least one empty state and lists them in `open`. An ask that has no "live" step stays open until that state records why.
- `--link` takes full GitHub issue or pull request URLs; an ask can have several. `list --link` finds the asks that carry one, so a caller can check before adding an issue twice.
- Asks cannot be deleted or reworded. `--undo <state>` empties a state, and the earlier evidence stays in the history.
- Any bot can add and update from its Home Chat. Workers can read.

## Company project list

`projects` keeps one list of the company's projects for every bot. Each row has the project, its repository path, manager, priority and state. The list is stored in `~/.orca/bot-brain/company.db`, beside company memory, so any bot or worker can read it.

```sh
cli=/absolute/path/to/orca-plugins/plugins/company-hq/src/cli.mjs
node $cli projects list
node $cli projects add example-app --repo /absolute/path/to/example-app --manager "Example PM" --priority top --state "Waiting on owner"
node $cli projects update example-app --state "Shipped" --manager ""
node $cli projects seed /absolute/path/to/projects.md
```

- `list` returns `{projects}`: top-priority rows first, then in the order they were added. A blank field is `null`. Reading needs no bot.
- `add` needs a project name that is not yet in the list and returns `{status, project}`. `update` changes only the fields it is given, and an empty value clears a field. `--repo` takes an absolute path. `--priority` is `top`, or empty for not ranked. `--manager` and `--state` take one line of text each.
- Project names are keys: any one-line text you choose, such as a repository name. Update an existing row rather than adding a second name for the same project.
- Writes come from the owning bot's Home Chat and record the bot and the time. Values that look like a credential are refused.
- `seed <file>` loads rows from a Markdown file. It takes one argument, the absolute path to the file, and needs no bot, so run it from a terminal. It reads the file's first Markdown table that has a `Project` column. Optional columns are `Repo` (an absolute path), `Manager`, `Priority` and `State`. A `Priority` of `top`, or a number such as `1`, is stored as `top`; anything else is not ranked.

  ```md
  | Project | Repo | Manager | Priority | State |
  | --- | --- | --- | --- | --- |
  | example-app | /absolute/path/to/example-app | Example PM | 1 | Waiting on owner |
  ```

- Seeding never writes to the file. It only adds rows that are missing, so rows already in the list are kept as they are and a later seed does not overwrite them. It returns `{status, added, kept, total}`; running it again gives `added: 0`. If the file cannot be read, has no table with a `Project` column, or a row is invalid (for example a `Repo` that is not an absolute path), nothing is written.
- The states are snapshots of what you wrote in the file, not live checks.

## Dev server ports

`port` gives each workspace its own dev server port. The port is `base + number`, where `number` belongs to that workspace while its folder exists. Use Node 22.13+. It takes no Bot Brain config, prints only the port, and needs no bot selector.

```sh
port=$(node /absolute/path/to/orca-plugins/plugins/company-hq/src/cli.mjs port 3000 "$(git rev-parse --show-toplevel)") && PORT="$port" npm run dev
```

Ask with the workspace root, so every server started from that workspace uses the same path. Pass the port the way your server takes one: the `PORT` variable for servers that read it, or a flag such as Vite's, `npm run dev -- --port "$port"`. If the command exits with an error, do not start the server; report the error.

- The same folder gets the same number while it exists. Repeated calls from any bot or worker under this user account return the same port. Symbolic links resolve to the real folder first.
- Folders that exist at the same time never share a number, even when calls arrive together. The registry is one SQLite file, and its writes are serialized.
- Numbers run from 1 to 99. A 100th live workspace is refused until one of the others is gone.
- Each successful call first removes registry entries whose folder no longer exists, and their numbers become free for new folders. A folder that exists but cannot be checked, such as one behind a permission error, keeps its number until it can be checked again.
- The registry is `~/.orca/bot-brain/ports.db`, shared by every Company HQ checkout that runs under this user account on this machine. Ports are not coordinated across machines.

Give each server in a workspace its own base, and keep bases at least 100 apart, such as 3000 for the web app and 4000 for an API. Bases closer than 100 can give two different workspaces the same port. The base must be from 1024 to 65436, so `base + 99` is still a valid port.

Limits: the command reserves numbers only. It does not check whether another program already listens on the port. A dev server still running from a deleted folder keeps its port, so stop it before a new workspace can take that number. A folder that is missing when a successful call runs loses its number. If it returns, it gets a number again, which may differ. On a case-insensitive file system, the same folder typed with different capital letters may get two numbers. Each number is still unique, so the servers do not clash.

## Benchmark runner

`benchmark` runs the same project tasks across model/effort pairs and records each run as a verified outcome.

```sh
node src/cli.mjs benchmark <config> --tasks tasks.json                 # dry run: matrix, skips, limit check; nothing written
node src/cli.mjs benchmark <config> --tasks tasks.json --check         # validate the tasks with no worker
node src/cli.mjs benchmark <config> --tasks tasks.json --fake benchmarks/fake-worker.mjs --ledger /tmp/fake-ledger.json
node src/cli.mjs benchmark <config> --tasks tasks.json --live --confirmed --models haiku --efforts low --task add-two
```

- **Matrix:** every registry entry whose ID is, or starts with, one of `astra`, `terra`, `luna`, `fable`, `opus`, `sonnet`, `haiku`, `hydrogen`, `neon` (change with `--models`; narrow with `--efforts` and `--task`). Names absent from the registry are reported as `unsupported`. Efforts are the ones the registry lists. `available: false` entries are included, because the benchmark is how they are evaluated.
- **Gates:** live runs need host-verified settings. Premium entries (`premium: true`) need `--premium-reason "…"`. Entries above a `profile.effortCaps` limit are skipped (see [effort caps](#effort-caps-profileeffortcaps)). The whole matrix must fit the ledger limits and model quotas before anything starts. Before each live run, a provider at or below its reserve is skipped. `--live` also needs `--confirmed`: it spends plan quota, so confirm the matrix first.
- **Tasks:** `--tasks <file>` is required; there is no default tasks file. `benchmarks/tasks.example.json` shows the format: a `repo` (resolved against the tasks file's folder; defaults to its parent folder) and a list of `tasks`, each with an `id`, a `workload`, a `prompt`, a `base` commit, a `reference` commit, `acceptance` (`files` and `command`) and `regression` (`command` and `restore`). Each task names a `base` commit, a `reference` commit, the acceptance test files taken from the reference, and the commands to run. `restore` lists the test directories reset to trusted copies. The regression command must print TAP. Run `--check` after editing: each task must fail at `base` and pass at `reference` with no regressions.
- **Isolation:** each task's base tree is copied into a temporary one-commit repository, and every run gets a new git worktree of it, so a worker sees no later history and cannot change the real repository's refs. This is not an OS sandbox.
- **Workers:** headless `claude -p`, `codex exec` or `agy --print`, started directly rather than through Orca so token usage can be read. `GIT_*` and `ORCA_*` variables and API keys are removed from their environment (so a run started from a git hook cannot touch that repository). A run stops at `--timeout-minutes` (default 15), which counts as a failure.
- **Recorded:** `success` (acceptance tests pass), `durationMs` (worker wall time), `tokens` and `reportedCostMicros` when the CLI reports them, `quotaFraction` when the 5-hour usage visibly rose, `costPerSuccessMicros`, `humanInterventionCount` (always 0: headless workers get no help; Claude's refused permission requests are listed in `worker.log` and are not counted) and `regressionsIntroduced` (tests passing at base that no longer pass). `actualMicros` stays the registry estimate, marked `costBasis: "estimate"`.
- **Errors:** a CLI that fails to start, hits authentication or quota errors, or returns no result is settled without an outcome, and that pair's remaining runs are skipped. A runner killed mid-run leaves a `dispatched` record that an operator settles with `settle`.
- **Output:** patches, logs and `report.json` go to `benchmarks/<run-id>/` beside the ledger (or `--out`). `--keep` retains the temporary worktrees.
- **`--fake`** runs a local script instead of a model and requires a `--ledger` other than the configured one, so invented results never train routing.

### Orca provider-limit escalation

When Orca reports an escalation with `failureKind: "usageLimitReached"`, `resetsAt` and `continuesAt`, the coordinator should record the provider limit and cooldown, then retry the same task with `orca orchestration worker-start --task <task-id> --retry-of <failed-dispatch> --agent <available-agent>`. The `failover <config> <failure.json>` command records a provider-limit event and prints an advisory retry command; it does not launch or reserve the replacement worker. For a [pinned bot](#bot-pins) the command is the pinned model and effort, or `failover` fails. Recheck current policy, host verification, cash, budget and effective model/effort through the normal authorized dispatch path before using a retry. The helper is not a substitute for those checks. Existing long-lived bots cannot be rebound through the available `orca bot` commands.

## Corp-managed worker admission

Optional `corpAdmission.stateDir` requires a one-use keyed Corp launch intent. Direct pick (including preview flags), failover and benchmark are denied in that mode. Dry route and reconciliation remain available. See [managed admission](CORP_ADMISSION.md) for configuration, migration and trust boundaries.

## Company HQ

The plugin's **Company HQ** panel is the company command center: executives and their bots, decisions waiting on the owner, activity, plan usage, projects, mandates and orders. It runs inside Orca only; there is no server to start. For a full-width view, open any file whose name ends in `.companyhq` (for example `HQ.companyhq`); Orca shows it in HQ's editor.

HQ reads the `corp.json` config (`~/.config/orca-corp/corp.json`), its personnel register, order records and signed mandates (each signature is checked with Bot Brain's own code and the owner's public key), Bot Brain's ledger and config, Orca's bot folders (`~/.orca/bots`), the company project list and live plan usage. Set `company.name` in the Brain config to brand it (`"Acme"` shows **Acme HQ**). `company` can also override any of those paths (`corpConfig`, `mandatesDir`, `botsDir`, `dataDir`) and lists each executive's planned bot, agent and model under `seats`, so HQ can flag a missing bot or a model that differs. A source that cannot be read is listed in HQ, not fatal.

Owner actions in HQ: tell the CEO about new work, message any executive's bot, and answer decisions. Messages go through `orca orchestration send`. HQ never signs anything.

### Decisions (`decide`)

```sh
node src/cli.mjs decide ask "Charge monthly or yearly?" --option Monthly --option Yearly   # from a bot's Home Chat
node src/cli.mjs decide list [--open]
node src/cli.mjs decide answer 3 "Yearly"                                                   # owner: from a terminal or HQ
```

Decisions live in `~/.orca/bot-brain/company.db`. Each is answered once, by the owner; a bot chat cannot answer. When answered in HQ, the asking bot gets a message with the answer.
