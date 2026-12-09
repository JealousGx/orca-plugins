# Running a company of bots

This guide sets up a small company inside Orca: an owner (you), a CEO bot, executive bots that each run a department, and short-lived workers that do the actual jobs. Bot Brain picks each worker's model and keeps the budget; **Company HQ** shows the whole company in Orca's sidebar.

You can stop at any step. Steps 1–4 give you working executive bots. Step 5 (the personnel register and signed mandates) is optional.

## How it fits together

| Part | What it owns |
|---|---|
| **Orca** | The bots, their chats, workers, worktrees and messages. |
| **Company HQ** (this plugin, with Bot Brain as its routing engine) | Which model and effort each worker gets, call and spend limits, the ledger, projects, shared memory, the work tracker, the decisions inbox and Company HQ. |
| **Personnel register and mandates** (optional) | Who may order whom: the personnel register and owner-signed manager mandates, built into Company HQ. See [ORG_AND_MANDATES.md](ORG_AND_MANDATES.md). |
| **You** | Goals, approvals, money, publishing and anything that cannot be undone. |

The example org:

```text
Owner
├── Auditor            reports only to the owner
└── CEO
    ├── Chief of Staff the owner's daily brief and decisions
    ├── COO            plans and schedules  → project-manager workers
    ├── CTO            engineering          → developer and QA workers
    ├── CMO            marketing and media  → marketer and media-producer workers
    ├── CSO            research and strategy → researcher workers
    └── CFO            plan usage and budgets
```

Executives are permanent Orca bots. Workers are not: an executive starts one per job, in its own worktree, on the model Bot Brain picks, then checks and records the result.

## 1. Set up Company HQ

Follow the plugin's [setup](../README.md#set-up) first: copy `config/runtime.example.json` to `config/runtime.local.json`, set an absolute `statePath`, run `discover`, and point the plugin's `configPath` setting at the file.

Then add your company to that config:

- **`profile.employees`**: every employee ID that may start workers, executives and worker roles alike:
  ```json
  "employees": ["ceo","chief-of-staff","coo","cto","cmo","cso","cfo","auditor",
                "developer","qa","researcher","marketer","media-producer","project-manager"]
  ```
- **`limits.employeeCallsById`**: a call cap per employee, so one busy role cannot spend everyone's budget:
  ```json
  "limits": { "calls": 300, "employeeCallsById": { "ceo": 20, "cto": 20, "developer": 60, "qa": 25 } }
  ```
- **Premium providers**: keep a paid plan for your own use with `node src/cli.mjs routing <config> provider <provider> owner-only`. Automatic picks then never use it.

## 2. Create the bots

Create one Orca bot per executive (Orca's **New bot** dialog, or ask an existing bot to offer them with `orca bot create --offer`; you click **Create**). Then, in each bot's **Settings → Agent and model**, pick its model. A sensible split:

| Role | Needs | Example choice |
|---|---|---|
| CEO | judgment | your strongest model, medium effort |
| CTO | engineering judgment | a strong coding model, high effort |
| Chief of Staff, CFO | short, routine summaries | a small, cheap model |
| COO, CMO, CSO | planning and writing | a mid-size model |
| Auditor | independence | a different provider from the CEO |

Use different providers where you can, so one plan's limits do not stop the whole company.

## 3. Give each bot its role

[`examples/company/`](../examples/company/) has a **playbook** shared by every bot and a **SOUL** (role, duties, limits) for each executive.

1. Copy `examples/company/PLAYBOOK.md` to `~/.orca-command-center/PLAYBOOK.md` and set `BRAIN` and `CFG` in it to your absolute paths.
2. Copy each `examples/company/souls/<role>.md` over the matching bot's `~/.orca/bots/<bot folder>/SOUL.md`. Keep Orca's original if you want to restore it.
3. In each bot's chat, ask it to re-read its SOUL and the playbook.

The playbook covers how executives message each other, start and check workers, record work, and when they must stop and ask you.

## 4. Open Company HQ

Open **Company HQ** from Orca's right sidebar. For a full-width view, create any file ending in `.companyhq` (for example `HQ.companyhq`) and open it in Orca.

To brand it and let HQ check each seat, add a `company` block to the Brain config:

```json
"company": {
  "name": "Acme",
  "seats": {
    "ceo": { "bot": "CEO", "agent": "claude", "model": "<model id>" },
    "cto": { "bot": "CTO", "agent": "codex",  "model": "<model id>" }
  }
}
```

HQ then shows **Acme HQ** and flags a seat whose bot is missing. Orca does not expose a bot's chosen model to plugins, so HQ shows the planned model as a reminder rather than checking it.

| View | What it shows |
|---|---|
| **Overview** | Headline numbers, the executive team, **Tell the CEO**, **Needs you**, activity, plan usage, projects and mandates. |
| **People** | Every employee, with a detail page and a message box per executive. |
| **Departments** | Each executive and the team that reports to them. |
| **Projects** | The company project list. |
| **Authority** | The chain of command, mandates and orders (when the register and mandates are set up). |

**Needs you** lists, most urgent first: open decisions, a plan down to its reserve, missing bots, employees near their call cap, mandates that are expiring or invalid, overdue orders and stale worker picks.

HQ only reads, except for three owner actions: tell the CEO about new work, message an executive, and answer a decision. It never signs anything and runs no server; it lives inside Orca.

### Decisions

When a bot needs your call, it asks in the decisions inbox instead of guessing:

```sh
node $BRAIN decide ask "Charge monthly or yearly?" --option Monthly --option Yearly
```

The question appears at the top of **Needs you**. Answer it there (or with `decide answer <id> "<answer>"` from your own terminal) and the bot gets the answer in its chat. A bot cannot answer a decision.

## 5. Personnel register and signed mandates (optional)

Without this step, executives start workers directly through Bot Brain, limited by Brain's budgets and caps. The register and mandates add a formal chain of command: who may order whom, proven by your signature. Bot Brain has its own independent, file-compatible implementation of them (`org` and `mandate` commands); Orca Corp is no longer required.

- **Personnel register**: each employee with a manager and a kind. Only `line` employees can manage, and coding needs a `line` assignee.
- **Owner key**: you generate it and keep it. Bots never hold it.
- **Mandates**: your signed permission slip for one manager. It lists whom the manager may order, which kinds of work, how many sub-orders in total, and an expiry. A mandate is checked and recorded when a sub-order uses it, so the Auditor and HQ can show who authorized what. Renew a mandate by signing a new one with a new ID before it expires; revoke one with a signed revocation.

Set `company.corpConfig` (default `~/.config/orca-corp/corp.json`, kept for compatibility with existing data) if the file lives somewhere else, and HQ will verify each mandate's signature with Bot Brain's own code and show the chain of command. Commands and file locations are in [ORG_AND_MANDATES.md](ORG_AND_MANDATES.md).

## Using it day to day

- **New work**: use **Tell the CEO** in HQ, or message the CEO bot. The CEO splits it across executives and reports back.
- **An existing project**: tell the CEO which repository it is. The COO records where it stands before anyone plans new work.
- **Check in**: the Chief of Staff sends a short daily brief, and **Needs you** shows what is waiting on you.
- **Approve**: answer decisions in HQ. Anything involving money, publishing, deleting, legal or security questions, or an owner-only provider comes to you first.
- **Review**: ask the Auditor for an audit whenever you want an independent check.

## Privacy

Keep company-specific files out of Git. The plugin's `.gitignore` already ignores `config/*.local.json` and `config/souls/`; your owner keys, mandates and the personnel register live outside the repository.
