# Company HQ

![Company HQ dashboard](docs/cover.png)

Company HQ runs a company of Orca bots: a dashboard, a decisions inbox, a work tracker, projects, shared memory, a personnel register and signed mandates. Bot Brain is the model and effort routing engine inside it.

An Orca plugin and CLI for running bots as a team: it picks the model and effort for each job, keeps a budget ledger, and shows per-employee activity. It adds two panels to Orca's sidebar: **Bot Brain** (routing and ledger) and **Company HQ** (a control panel for a company of bots).

> **Credits.** Company HQ is based on Bot Brain by [SpaceFoon](https://github.com/SpaceFoon) (MIT License). Bot Brain was created by SpaceFoon and released under the MIT License. This copy is maintained by [JealousGx](https://github.com/JealousGx) and adds provider discovery, routing to any Orca provider, Company HQ and the decisions inbox. See [LICENSE](LICENSE) and [what changed](#changes-in-this-copy).

## Install

Add this repository's catalog to Orca once, then install the plugin:

```sh
orca plugin catalog add JealousGx/orca-plugins
orca plugin install jealousgx.company-hq
```

The plugin runs its own code on your machine with your user account's access. Orca will ask you to approve it first, and prints a fingerprint to pass with `--approve`. Read the code before you approve.

To work on it from a clone instead: `orca plugin dev load plugins/company-hq` (Orca asks for approval the same way).

## Set up

1. Node 20+ is needed for the CLI. Run `npm test` in a clone to check it.
2. Copy `config/runtime.example.json` to `config/runtime.local.json` (git ignores it).
3. Set an absolute ledger `statePath`, then fill the placeholder model IDs from your Orca install: `node src/cli.mjs discover config/runtime.local.json` shows the changes and `--write` saves them ([discovery](docs/RUNTIME.md#discovery-discover)).
4. In Company HQ plugin settings, enter the absolute path to that file as `configPath`.
5. Open Bot Brain in the sidebar and refresh.
6. To run bots as a company (executives, roles, decisions, Company HQ), follow the [company guide](docs/COMPANY.md).

Dry run from the CLI: `node src/cli.mjs route config/runtime.local.json config/task.example.json`. Live dispatch needs an explicit `--live`. See the [runtime guide](docs/RUNTIME.md) and [panel setup](docs/INSTALL.md).

Use a recorded `pick --repo` before starting each code worker. Several code workers can work on one repository at once, each in its own git worktree, and read-only workers can run alongside them. [Parallel code workers](docs/RUNTIME.md#parallel-code-workers-on-one-repository)

Use the worker handoff commands to save the note a model pick's worker starts from, before the worker starts, and to save and retrieve its final report once the worker is attached. A bot can use `memory add`, `memory find` and `memory forget` to manage its own durable facts, and `--project` or `--company` to share them. `work` tracks every ask in a project from request to live. `projects` keeps the company's project list (repository, manager, priority and state) that every bot can read; `projects seed <file>` fills it from one Markdown table (Project, optional Repo, Manager, Priority, State) in a file you name. [Company project list](docs/RUNTIME.md#company-project-list) These features use Node 22.13+. [Worker handoffs](docs/RUNTIME.md#worker-handoffs) · [Bot memory](docs/RUNTIME.md#bot-memory) · [Shared memory](docs/RUNTIME.md#shared-memory) · [Work tracker](docs/RUNTIME.md#work-tracker)

Start each workspace's dev server on a port from `port <base> <workspace root>`, so servers in different worktrees get different ports while each base is at least 100 from the others. It needs Node 22.13+. [Dev server ports](docs/RUNTIME.md#dev-server-ports)

## Known limits

- Early prototype (0.x). The panel has had little testing on real Orca hosts.
- Provider IDs, quotas and efforts in the examples are placeholders. Check them on your host.
- Routing scores are a cold-start guess, not a ranking. Benchmark data in `data/` is a snapshot from slopalytics.com. Benchmarks need a tasks file you provide with `--tasks <file>` (see `benchmarks/tasks.example.json`).
- No credentials are stored in Git. Keep your local config and ledger private.
- Prepaid credit is an operator-entered estimate, not a provider balance lookup or a hard billing cap. See [cash tracking](docs/RUNTIME.md#prepaid-api-credit-cash).
- Company HQ (and Orca Corp, if you use it) are local control-plane components today; multi-host execution and enforced credential/authority isolation remain separate work.

## How it works

**Employee identity.** Each bot keeps its identity and durable knowledge in its own Orca folder: `SOUL.md` for identity, `memory.db` for facts, and `MEMORY.md` as the short index Orca loads. Bot Brain adds a per-employee profile (which functions and workloads the bot may use) and a skill that gives the bot the interface. Host policy, not this plugin, enforces authority.

**Model registry.** Every row is one provider, account, harness, model ID and effort combination, not just a provider. The example registry ships placeholder IDs; `discover` fills the real host model IDs from your Orca install and adds switched-off rows for new providers. Each row tracks availability, quota, context limit, cost estimate and strength. Subscription quota and cash budgets are tracked separately.

**Routing.** A task names a function (for example coding or research) and optionally a workload (for example `coding/complex`). The profile lists peer groups of models for each workload.

- Premium models need a reason: an explicit `escalationReason` on the task, or a workload the operator listed in `profile.premiumWorkloads`.
- An optional `profile.effortCaps` limits automatic picks, for example `"effortCaps": {"opus": "low"}`: a model whose ID or host model ID contains that name is picked automatically only at that effort or lower. No cap is set by default.
- Providers can be marked owner-only, so they are never picked automatically.
- The router reads live plan usage from Orca (`orca account list --json`) to keep headroom, and skips providers at or below `profile.capacityReserve`.
- With adaptive routing on, verified outcomes (success, cost, time, quota use, regressions) re-rank peers over time. See [adaptive routing](docs/ADAPTIVE_ROUTING.md).

**Owner model choices.** `node src/cli.mjs routing <config> show` prints plan usage and, for each function and workload, the model a pick would use now, every allowed model with the reason it cannot run (if any), and why a workload has no model.

- `routing <config> set <function> <workload> <model>`: the owner's choice for that work, saved as `profile.choices`. A pick tries it alone first; if it cannot run, the normal list decides and the result names the skipped choice. An owner's choice outranks an effort cap.
- `routing <config> reset <function> <workload>`: back to the automatic choice.
- `routing <config> model <model> on|off`: switch a model on or off everywhere.
- `routing <config> provider <provider> owner-only|automatic`: an owner-only provider (`profile.ownerOnlyProviders`) is never picked automatically; the owner's choices and bot pins still use it. Use it to keep a plan for work you pick yourself.
- `routing <config> peer <new-model> <existing-model>`: a new model joins every function list and peer group of an existing model.

Changes are checked first (known function, workload and model, allowed for that function, switched on, host setup) and refused with a plain reason. The config is written atomically and the previous file is kept as `<config>.bak-routing`.

**Integration with Orca orchestration.** Orca owns runs, tasks, dispatches, gates and worker lifecycle. Use the version-matched `orca skills get orchestration --full` and `orca status --json`. For a new worker:

```sh
orca orchestration worker-start --task TASK_ID --worktree current --agent claude --model MODEL_ID --effort high --json
```

Check requested against effective launch settings and do not silently accept a mismatch. Do not reuse `--terminal` with overrides. A worker must report completion with its active task and dispatch IDs. Do not blindly retry an ambiguous launch.

**Jev (optional).** `config.jev` enables optional typed advice from the [Typesafe](https://docs.typesafe.ai/api/system-one) Jev API when choosing among eligible models in static mode. It needs `TYPESAFE_API_KEY`, a per-task `cloudDecisionAllowed` and a `publicSummary`, never applies to local-only tasks, and falls back to deterministic routing. See the [runtime guide](docs/RUNTIME.md).

## References

- https://orca.dev/docs/cli/orchestration
- https://orca.dev/docs/cli/skills

This is a working early-stage plugin and CLI, not a production security boundary. Exact provider IDs, quotas and installed Orca capabilities need live verification on your host.

## Local CI

Tests run on your machine before every push through the repository's `.githooks/pre-push`, which tests every plugin. A failing test blocks the push. Enable it once per clone, from the repository root:

```sh
git config core.hooksPath .githooks
```

## Changes in this copy

Since SpaceFoon's original release:

- **Any provider.** Routing, capacity, reserves and the ledger use every provider in the registry, not a fixed three, so a provider added to Orca works once it has registry rows.
- **Discovery.** `discover` reads Orca's agent and model catalog, fills host model IDs, and adds switched-off rows for new providers. `routing … peer` lets a new model share a known model's work.
- **Agents that choose their own model.** A registry row with `launchModel: false` routes to an agent Orca cannot set a model on; it is launched with `--agent` only and its model is not verified. See [docs/RUNTIME.md](docs/RUNTIME.md).
- **Company HQ.** A control panel (and full-width editor) over the register and mandates, Bot Brain and Orca: executives, what needs the owner, activity, plan usage, projects, mandates and orders.
- **Personnel register and mandates, built in.** `org` and `mandate` commands enroll employees and keygen, sign, verify and revoke owner mandates. This is an independent implementation, written from a description of the file formats and compatible with existing register and mandate files; Orca Corp is no longer required. See [docs/ORG_AND_MANDATES.md](docs/ORG_AND_MANDATES.md).
- **Decisions inbox.** `decide` keeps the questions bots have for the owner; the owner answers in HQ.
- **Per-model starting scores.** A registry row can set `prior` per function (for example from public benchmarks); your own verified results outweigh it after a few runs. See [docs/RUNTIME.md](docs/RUNTIME.md).
- **Effort caps are optional.** The fixed rule that kept one model at low effort for automatic picks is now the optional `profile.effortCaps` setting. No cap is set by default.
- **`projects seed` reads a file you name.** It takes one Markdown table (Project, optional Repo, Manager, Priority, State).
- **Benchmarks take your tasks file.** `benchmark` needs `--tasks <file>`; see `benchmarks/tasks.example.json`.
- **Private planning notes removed.** The original author's design and planning notes were taken out of the docs.
