# Adaptive routing MVP

The model registry is a catalog of candidates, not a universal ranking. Existing workload lists are cold-start priors and authority constraints. Benchmarks guide which candidates to trial; their numbers are not task observations. Extra proposed effort aliases (including Terra XHigh/Max and higher Astra/Fable) start disabled and are not claims of host support. Verify installed model IDs and effort strings, set accurate capabilities/context/cost, and enable only approved entries.

## Selection

1. Hard gates: employee function/workload allowlist, host verification for live launch, model availability, minimum strength/context, local-only requirement, premium escalation (a `premium` model needs a task `escalationReason`), cost/call limits, optional provider call allocation, provider capacity zero, and unresolved-dispatch protections. These are never learned or relaxed.
2. Group eligible candidates by local-first and explicit provider preference. Within a group, prefer alternatives to a model with a verified failure on this task. When no fresh candidate remains in the highest group, prefer a fresh candidate in another group.
3. For each exact model/account/harness/effort identity, count verified outcomes from the exact task class (function, workload, scope, reasoning, exploration, risk). With fewer than `learning.poolBelow` exact samples, also use that identity's verified outcomes from other classes with the same function and workload. Each exact sample has weight 1, and each pooled sample has weight `learning.poolWeight`. Use a small configurable prior (default four samples at ~70% success, with up to four percentage points of cold-start ordering). This is deliberately synthetic, not benchmark accuracy.
4. Score smoothed success minus weighted normalized observed cash cost, duration, quota fraction, manual provider capacity pressure, human-intervention penalty and regression penalty. Normalize cash/time using x/(x+scale); unknown observations use neutral priors. High-risk tasks reduce resource penalties and disable exploration. No estimate is counted as measured cost. This is a heuristic policy, not a guarantee of optimality or calibrated probability.
   - **Regressions:** each sample contributes r/(r+1), where r is its `regressionsIntroduced` (one regression 0.5, three 0.75; older records without the field count as 0). The weighted total over n plus the prior samples is multiplied by `learning.regressionWeight` (0 to 1, default 0.3) and subtracted from that model/effort pair's score. High risk does not reduce this penalty.
5. Controlled exploration selects the eligible candidate with the lowest weighted sample count every Nth retained recorded exact-class attempt (default 10), only on a first attempt with risk low and allowExploration true. No additional call is made solely for exploration. The reservation rechecks the slot under the ledger lock and rejects stale concurrent exploration plans. Opt out by setting explorationEnabled false. Absent or unknown risk does not permit exploration. Existing static profiles remain compatible when learning.enabled is absent/false; JEV's optional typed advice is used only in static mode. JEV may help classify/summarize outside this selector; an uncalibrated LLM choice cannot override learning.

Task fields (optional; omitted dimensions form an unspecified bucket):
- scope: tiny, small, medium, large
- reasoning: simple, moderate, hard
- exploration: none, narrow, broad
- risk: low, medium, high
- allowExploration: true only when the trusted task owner approves

`learning.poolBelow` accepts integers from 0 to 1000 and defaults to 3. Set it to 0 for exact-class-only learning. `learning.poolWeight` accepts numbers from 0 to 1 and defaults to 0.5. Invalid settings fall back to their defaults. A weight of 0 gives sibling classes no influence. The same weights apply to success, cost, time, quota, intervention and regressions. Quota averages use only samples with a recorded quota fraction.

The route response contains the selected model, reason, estimated reservation cost and candidate score breakdown. `exactSamples` and `pooledSamples` count the records used. `n` and `wins` report the weighted totals, which feed smoothed success. The response also includes normalized cost, time, quota, capacity pressure and regressions. Aliases are not automatically added to an employee's authority. Learning cannot change the config or launch additional work.

## Outcome collection

After independently verifying an actual dispatched worker, trusted operator settles once with:
```json
{"id":"reservation-id","actualMicros":5000,"outcome":{"success":true,"durationMs":42000,"evidenceRef":"commit/test-report-id","humanIntervention":false,"quotaFraction":0.01}}
```
Use `node src/cli.mjs settle config/runtime.local.json settlement.json --confirmed`.
Optional outcome fields, accepted by `settle` and (except the cost ones) by `verify`:

| Field | Meaning |
|---|---|
| `regressionsIntroduced` | Tests or behaviours that worked before the attempt and fail after it. Non-negative integer; stored as 0 when omitted, and read as 0 on older records. |
| `humanInterventionCount` | Times a person had to step in. Sets `humanIntervention` (count above 0); a contradicting pair is rejected. |
| `tokens` | `{input, output, total, cachedInput?}` as the provider reported them; `input` includes cached input. |
| `reportedCostMicros` | The provider CLI's own API-equivalent price. It is not a cash charge and does not feed scoring. |
| `costPerSuccessMicros`, `costPerSuccessBasis` | Written by the benchmark runner: the pair's total cost over its verified runs, failures included, divided by successes (`null` with none). Basis is `provider-reported` when every run reported a price, otherwise `estimate`. |

An omitted field other than `regressionsIntroduced` means unmeasured. Existing field names are unchanged.

Duration is wall time of that attempt; actualMicros is observed cash cost (zero if no incremental charge); quotaFraction is optional measured fraction of the applicable provider allowance, not a raw token count or guessed price ratio. Evidence must substantiate success or failure; an agent's own claim is not sufficient. Use success=false for verified unsuccessful attempts. Unknown dispatches and non-worker calls may be reconciled without outcome, but cannot train the selector. When `collect` has already settled a worker from its `worker_done`, attach the coordinator's verified outcome afterwards with `cli.mjs verify … --confirmed` (see RUNTIME.md); this is the normal path for learning. Old settlements without outcome remain compatible. Learning metadata is recorded on adaptive-mode dispatches, adaptive-mode `pick` reservations and benchmark runs. Pick and benchmark records carry `source` (`pick` or `benchmark`), kept through rollover. Retry expense is included as failed attempts in each model's history; the current policy does not attribute entire multi-model workflow cost to one model. Model identity includes alias, agent, actual host model ID, effort and optional accountId; changing these prevents pooling mismatched variants.

With live capacity enabled, a CLI launch records the selected provider's raw usage as `usageAtLaunch`. CLI `collect` tries to record `usageAtSettle` for each newly settled worker and still settles if the usage read fails. Each snapshot stores `usedPercent` and `resetsAt` for the available session, weekly and monthly windows. When `verify` receives no `quotaFraction` and the two session reset times are known and within 60 seconds of each other, it records the increase in session usage as a fraction, with a minimum of zero. Other sessions can use the same allowance, so the derived fraction is an approximate upper bound on this worker's drain. A missing session reading or a reset between readings leaves the fraction unset. A coordinator can supply an explicit `quotaFraction` to use its own measurement.

## Capacity and retention

Provider headroom comes from Orca's live usage data on every `route`/`launch` (see "Provider choice by live plan usage" in [MODEL_ROUTING.md](MODEL_ROUTING.md)). `profile.providerCapacity` is merged in and can only lower it; `0` excludes a provider. Providers with no data get `profile.unknownCapacity`, and anything at or below `profile.capacityReserve` is skipped. Within a workload tier, peers share the same cold-start prior, so headroom (through the capacity pressure term) decides between them. `limits.providerCalls` optionally maps these harnesses to operator-assigned worker-call caps for the accounting period. Caps are checked in planning and atomically at reservation. Existing records without provider IDs require a reconciled rollover before enabling shared caps. Per-model caps and cash budgets still apply.

Once all reservations have been reconciled and the actual accounting period has reset, the operator may run `node src/cli.mjs rollover config/runtime.local.json --confirmed`. This clears current call/spend/reservation counters and retains the latest 2000 verified worker observations in the ledger. Original messages remain. Back up the ledger first if full historical audit retention is required. This is not scheduled and never assumes a reset happened.

## Review-first experiments (deferred)

See [review-first model experiments](REVIEW_FIRST_EXPERIMENTS.md). Preserve existing work artifacts for later review without extra model calls. Repeated model/effort trials are deferred: no dedicated experiment budget or quota use approved. The proposed mode will retain independent outputs without mandatory numerical scoring, reference solutions or test-driven grading; unreviewed results must not train routing. The existing benchmark is separate and requires explicit authorization for live runs.

## Calibration and limitations

Compare identical representative tasks in isolated worktrees, with consistent context, tooling and acceptance tests; `cli.mjs benchmark` does this (see [RUNTIME.md](RUNTIME.md#benchmark-runner)). Its runs are verified by the runner's own tests and count as ordinary observations in the task's class. Small samples, selection bias, changing models/harnesses, different repositories, coarse task labels and unmeasured quota make the initial policy uncertain. Inspect observations before changing priors/weights. Classes with no applicable verified outcomes use cold-start priors. No online model grading, full task-chain attribution, live provider quota polling, multi-host locking, or verified Orca integration is claimed. Existing authority and human risk gates still apply. Do not allow workers to write the operator-owned ledger or approve their own results.
