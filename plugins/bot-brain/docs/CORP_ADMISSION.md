# Corp-managed Brain admission

Optional, disabled by default. This integrates Bot Brain with Orca Corp, a separate tool that is not included in this repository. Skip this page if you do not use Corp. It is meant for an operator-controlled local Corp and Brain pair after converting employee abilities to the authorized Corp order workflow.

Use matching versions of Corp and Bot Brain. In Corp configure `requireWorkIdentity: true` after reconciling legacy active orders. In the protected Brain runtime configuration add:

```json
"corpAdmission": { "stateDir": "/absolute/trusted/corp/orders" }
```

Use the **same** trusted directory as Corp's `stateDir`. This setting requires an explicitly assigned employee in Brain's existing employee allowlist and a keyed Corp order. Do not turn it on for existing standalone-pick users before migrating them. Do not replace existing budget or profile configuration.

Corp checks the signed order or delegated authorization, claims declared work, creates the Orca task, and saves a locked launch intent binding the task digest. Brain's live CLI checks that intent before account reads, then rechecks and consumes it in the runtime before paid advice, reservation or worker launch. Task ID, run ID, employee, order ID, deadline, stage and exact canonical SHA-256 task digest must match. The marker `.brain-admitted-<orderId>.json` is exclusively created and persisted in Corp's directory, not the Brain ledger. A second process or different ledger cannot consume that intent again. A crash or rejected downstream launch can leave a consumed marker even without a worker. Never delete it to retry. Reconcile the recorded state and seek a fresh operator-authorized Corp order.

In managed mode **all** pick commands (including unrecorded flags), failover commands and benchmark commands are denied. Use dry route for hypothetical model selection; use Corp to request a replacement after reconciling an uncertain or failed launch. No standalone benchmark through this configuration. Existing attach/collect/verify/reconcile operations remain available to reconcile older work. Native worker starts are outside this module.

## Native Orca workflow

The current [Orca bot guide](https://orca.dev/docs/bots) and [security guide](https://orca.dev/docs/bots/security) describe native Home chats, scheduled Look around and memory upkeep separately from worker orchestration. Look around is read-only and memory upkeep has no tools; both consume the native agent's allowance. The [orchestration CLI](https://orca.dev/docs/cli/orchestration) exposes worker-start directly. These documented interfaces do not establish a universal Corp admission interceptor.

For managed employees:
- Update the existing bot ability to request an authorized Corp order/suborder rather than directly starting a picked worker. Preserve existing identity, Soul, Memory and reporting responsibilities.
- Audit native schedules and recurring responsibilities in the installed Orca version. Ordinary employees should not run redundant Look around jobs; retain scoped monitoring and choose a low-cost supported upkeep setting after owner review. Do not assume those settings inherit Brain limits.
- Keep privileged state, config, executable, provider credentials and unrestricted worker-start outside untrusted workers' reach. A trusted launcher or OS boundary is needed to enforce this against hostile agents. Native Orca jobs, direct provider calls, other configs, arbitrary library callers, and separate coordinator state directories remain bypasses without that boundary.
- No live settings or schedule changes are made by this code. Test one protected configuration first. Preserve native chat/schedule functionality for approved uses.

This is a cooperative CLI/runtime admission guard, not a cryptographic authentication of Corp's filesystem, a distributed lock, a verified native Orca task-content attestation, or an OS sandbox. The trusted operator must control the files and deployment. Do not advertise company-wide enforcement. Context compression and non-worker model calls remain subject to their own policy; managed mode is not a comprehensive spend cap.

Run `node --test test/corp-admission.test.mjs` and `npm test`. Fixtures use ephemeral local records and fake runners; they do not contact providers.
