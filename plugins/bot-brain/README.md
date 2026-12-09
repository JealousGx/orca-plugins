# Bot Brain

An Orca plugin and CLI for running bots as a team: it picks the model and effort for each job, keeps a budget ledger, and shows per-employee activity. It adds two panels to Orca's sidebar: **Bot Brain** (routing and ledger) and **Company HQ** (a command center for a company of bots).

> **Credits.** Bot Brain was created by [SpaceFoon](https://github.com/SpaceFoon) and released under the MIT License. This copy is maintained by [JealousGx](https://github.com/JealousGx) and adds provider discovery, routing to any Orca provider, Company HQ and the decisions inbox. See [LICENSE](LICENSE) and [what changed](#changes-in-this-copy).

## Install

Add this repository's catalog to Orca once, then install the plugin:

```sh
orca plugin catalog add JealousGx/orca-plugins
orca plugin install jealousgx.bot-brain
```

The plugin runs its own code on your machine with your user account's access. Orca will ask you to approve it first, and prints a fingerprint to pass with `--approve`. Read the code before you approve.

To work on it from a clone instead: `orca plugin dev load plugins/bot-brain` (Orca asks for approval the same way).

## Set up

1. Node 20+ is needed for the CLI. Run `npm test` in a clone to check it.
2. Copy `config/runtime.example.json` to `config/runtime.local.json` (git ignores it).
3. Set an absolute ledger `statePath`, then fill the placeholder model IDs from your Orca install: `node src/cli.mjs discover config/runtime.local.json` shows the changes and `--write` saves them ([discovery](docs/RUNTIME.md#discovery-discover)).
4. In Bot Brain plugin settings, enter the absolute path to that file as `configPath`.
5. Open Bot Brain in the sidebar and refresh.
6. To run bots as a company (executives, roles, decisions, Company HQ), follow the [company guide](docs/COMPANY.md).

Dry run from the CLI: `node src/cli.mjs route config/runtime.local.json config/task.example.json`. Live dispatch needs an explicit `--live`. See the [runtime guide](docs/RUNTIME.md) and [panel setup](docs/INSTALL.md).

Use a recorded `pick --repo` before starting each code worker. Several code workers can work on one repository at once, each in its own git worktree, and read-only workers can run alongside them. [Parallel code workers](docs/RUNTIME.md#parallel-code-workers-on-one-repository)

Use the worker handoff commands to save the note a model pick's worker starts from, before the worker starts, and to save and retrieve its final report once the worker is attached. A bot can use `memory add`, `memory find` and `memory forget` to manage its own durable facts, and `--project` or `--company` to share them. `work` tracks every ask in a project from request to live. `projects` keeps the company's project list (repository, manager, priority and state) that every bot can read; `projects seed` fills it from the owner's two project lists. [Company project list](docs/RUNTIME.md#company-project-list) These features use Node 22.13+. [Worker handoffs](docs/RUNTIME.md#worker-handoffs) · [Bot memory](docs/RUNTIME.md#bot-memory) · [Shared memory](docs/RUNTIME.md#shared-memory) · [Work tracker](docs/RUNTIME.md#work-tracker)

Start each workspace's dev server on a port from `port <base> <workspace root>`, so servers in different worktrees get different ports while each base is at least 100 from the others. It needs Node 22.13+. [Dev server ports](docs/RUNTIME.md#dev-server-ports)

## Known limits

- Early prototype (0.x). The panel has had little testing on real Orca hosts.
- Provider IDs, quotas and efforts in the examples are placeholders. Check them on your host.
- Routing scores are a cold-start guess, not a ranking. Benchmark data in `data/` is a snapshot from slopalytics.com.
- No credentials are stored in Git. Keep your local config and ledger private.
- Prepaid credit is an operator-entered estimate, not a provider balance lookup or a hard billing cap. See [cash tracking](docs/RUNTIME.md#prepaid-api-credit-cash).
- Corp and Brain are local control-plane components today; multi-host execution and enforced credential/authority isolation remain separate work.

# Design notes

Permanent employee identity, interchangeable cognitive functions, explicit model/effort routing, and bounded communication.

## Architecture

Keep each bot's identity and durable knowledge in its Orca folder. `SOUL.md` defines the identity, `memory.db` stores facts, and Orca loads `MEMORY.md` as their short index. BRAIN is a separate per-employee profile. A supervisor skill provides the interface, and host policy enforces AUTHORITY. Organizational hierarchy and office visualization remain a separate integration.

Task -> deterministic preflight -> Jev typed decision -> eligible model/effort selection -> context broker -> Orca supervised dispatch -> evidence/verification -> settle budget and update memory. Jev advises; never grants authority. Prefer direct code/rules when the decision is unambiguous. No global premium coordinator required.

The missing layer is the [per-employee executive function](docs/EXECUTIVE_FUNCTION.md): coordinate separate cognitive session contexts, choose which functions to invoke, schedule dependencies and combine results into one employee report. This is a proposed layer above existing Brain routing and Orca orchestration, not implemented runtime behavior. Its primary purpose is [context lifecycle management](docs/CONTEXT_LIFECYCLE.md), using Orca's native bot identity and task-scoped sessions rather than permanently accumulating research/coding conversations. Owner target: 150k context tokens, normal ceiling 300k, justified larger exceptions only.

## Skills and resources

See [employee skills and resource management](docs/SKILLS_AND_RESOURCES.md) for the proposed shared VM/browser/account inventory, prerequisite checks, resource leases, Reddit researcher, project-specific skill backlog, and integration with Orca Corp. This is a design proposal for a separate resource-manager service; the current Brain runtime remains unchanged.

## Model registry
Every row is a provider/account/harness/model ID/effort combination, not merely a provider. Display aliases: local, Luna Low/Medium, Sol Low/Medium/High/XHigh, Terra Low/Medium/High/XHigh/Max, Haiku Low/Medium/High, Sonnet Medium/High, Opus 5.5 Low/Medium/High; Astra Low and Fable 5.2 Low (selected difficult workloads); Gemini 4 Hydrogen/Neon Low/Medium/High/XHigh via Antigravity, and Muse. Discover real IDs and supported effort on the installed host; never invent them. Track availability, quota/reset, context limit, cost estimate, latency, capability and verified success. Subscription quota and cash budgets are distinct. Prefer cheap capable candidates with explicit escalation, reserve expensive capacity for critical work.

## Adaptive routing
See [model routing policy](docs/MODEL_ROUTING.md) for the preferred/fallback matrix, evidence limits and the **strict escalation policy**: premium models need operator enablement plus either an explicit `escalationReason` or an operator-approved `profile.premiumWorkloads` entry. The example makes Opus Low available (not host-verified). Opus is capped at low effort for automatic picks (owner cap): Medium and higher are never picked automatically, even when enabled; they run only where the owner chose one for a kind of work (`routing set`). Astra and Fable remain unavailable. The matrix is a cold-start prior, not a permanent ranking. The example profiles enable [adaptive routing](docs/ADAPTIVE_ROUTING.md) with verified outcomes, risk-gated exploration and optional shared call allocations. Explicit Codex/Claude/Antigravity preference remains an operator override. There is no default provider: each workload lists peer groups across Codex, Claude and Antigravity, and the router can read live plan usage from Orca (`orca account list --json`) to preserve headroom. Adaptive routing also weighs verified performance, estimated cost and time; maximum headroom alone does not determine the winner.

## Owner model choices

`node src/cli.mjs routing <config> show` prints `usage` (each plan window as Orca reports it, its reserve, and the paced ranking figure, with where each comes from) and, for each function and workload, the model a pick would use now, every allowed model with the reason it cannot run (if any), and why a workload has no model. A dashboard can read this.

- `routing <config> set <function> <workload> <model>`: the owner's choice for that work, saved as `profile.choices`. A pick tries it alone first; if it cannot run, the normal list decides and the result names the skipped choice.
- `routing <config> reset <function> <workload>`: back to the automatic choice.
- `routing <config> model <model> on|off`: switch a model on or off everywhere. Opus above low effort can be switched on, but automatic picks still skip it; it runs only as an owner choice.
- `routing <config> provider <provider> owner-only|automatic`: an owner-only provider (`profile.ownerOnlyProviders`) is never picked automatically; the owner's choices and bot pins still use it. Use it to save a plan, for example Codex.

Changes are checked first (known function, workload and model, allowed for that function, switched on, host setup) and refused with a plain reason. The config is written atomically and the previous file is kept as `<config>.bak-routing`.

## Cognitive functions
- Classification and bounded routing: deterministic rules or Jev.
- Gemini: Hydrogen for bounded/routine tasks; Neon for complex engineering, synthesis and judgment, with evidence in the routing policy.
- Research/extraction: local, Luna/Haiku for narrow extraction; Terra/Haiku for broader discovery; Sol/Opus for synthesis.
- Context compression and memory consolidation: local or Luna Low.
- Coordination and routine reasoning: local, Luna/Haiku for bounded handoffs; Sol for judgment.
- Planning and difficult reasoning: Sol Medium/High or Sonnet High; Opus Low with a stated escalation reason. Astra/Fable are disabled until outcome data justifies them.
- Coding: Terra Medium / Haiku High for routine work (Sonnet Medium next); **Opus 5.5 Low, Sol Medium and Neon High are first-tier peers for complex coding, debugging and rescue** in the example (Opus is capped at low effort, so Opus Medium is never offered); availability, host verification, capacity and learned ranking decide the actual pick. Opus High and above, Fable and Astra are disabled premium entries.
- Verification: tests first, independent model when justified.
- Creativity/UI: model selected by measured outcome.

## Crosstalk
Structured messages: message ID, task ID, sender, recipient, objective, findings, decisions, blockers, evidence references, required response. No broadcast or full history by default. Transfer unchanged structured data without LLM calls; deduplicate by content hash and recipient. Store original artifacts and transcripts; summaries are derivative, never authoritative. Preserve exact code, error strings, security requirements, decisions and source references. Allow direct premium collaboration with capped exchanges when warranted. Routine progress uses task notes rather than wake-up messages. Track message, token, call, time and cost budgets including decision/compression overhead. Stop on exhaustion or repeated failure, escalate to human if necessary.

## Integration
Orca owns runs, tasks, dispatches, gates and worker lifecycle. Use version-matched `orca skills get orchestration --full` and `orca status --json`. For a new worker:
```sh
orca orchestration worker-start --task TASK_ID --worktree current --agent claude --model MODEL_ID --effort high --json
```
Check requested vs effective launch settings; do not silently accept mismatches. Do not reuse --terminal with overrides. A worker must report completion with active task/dispatch IDs. Never blindly retry ambiguous launches. Jev: use typed Choice/Score decisions with bounded candidates, explicit abstention, confidence thresholds calibrated on evaluation data. Do not send secrets or sensitive source to cloud decision models.

## Prototype milestones
1. Registry, brain profile, pure routing and policy tests, dry-run dispatch builder.
2. Jev adapter with mocked contracts and opt-in live smoke test. Compare against deterministic baselines.
3. Host-specific discovery, provider quotas, reservations and persistent accounting; transactional reservations across bots.
4. Context broker with immutable originals, deduplication, bounded exchange and optional local/Luna compression.
5. Orca worker lifecycle, identity/memory injection, audit and recovery.
6. Dashboard: per-bot calls, spend, quota, escalation reasons, communication overhead, effective model, verification and outcomes.
7. Measured routing improvements, no self-modification of budgets/authority; integration with separate organizational hierarchy.
8. [Review-first model experiments](docs/REVIEW_FIRST_EXPERIMENTS.md): preserve ordinary work outputs for later qualitative review; repeated model trials deferred until the owner explicitly approves funding. No dedicated experiment calls authorized now.
9. [Per-employee executive function](docs/EXECUTIVE_FUNCTION.md): bounded cognitive orchestration using existing Brain and Orca primitives. Proposed; prioritize deterministic coordination and avoid extra calls.

## References
- https://orca.dev/docs/cli/orchestration
- https://orca.dev/docs/cli/skills
- https://github.com/jev-ai/typesafe-ai-jev
- https://docs.typesafe.ai/introduction

This is a working early-stage plugin and CLI, not a production security boundary. Exact provider IDs, quotas, Jev API and installed Orca capabilities require live verification. The milestones above describe the broader design, not a claim that all items are complete.

## Local CI

Tests run on your machine before every push through the repository's `.githooks/pre-push`, which tests every plugin. A failing test blocks the push. Enable it once per clone, from the repository root:

```sh
git config core.hooksPath .githooks
```

## Changes in this copy

Since SpaceFoon's original release:

- **Any provider.** Routing, capacity, reserves and the ledger use every provider in the registry, not a fixed three, so a provider added to Orca works once it has registry rows.
- **Discovery.** `discover` reads Orca's agent and model catalog, fills host model IDs, and adds switched-off rows for new providers. `routing … peer` lets a new model share a known model's work.
- **Company HQ.** A command-center panel (and full-width editor) over Corp, Bot Brain and Orca: executives, what needs the owner, activity, plan usage, projects, mandates and orders.
- **Decisions inbox.** `decide` keeps the questions bots have for the owner; the owner answers in HQ.
