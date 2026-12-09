# Personnel register and mandates

Company HQ has its own small implementation of two things the company uses: the personnel register and owner-signed mandates. It is independent of Orca Corp (written from a description of the file formats, not from Corp's code) and reads and writes the same files, so existing data keeps working. Orca Corp is no longer required for these.

## What they are

- **Personnel register.** One JSON file listing employees: id, name, manager, department, role and kind (`line`, `staff` or `advisor`). A manager is `owner` or a line employee; reporting cycles are refused; a non-line employee cannot have direct reports. Every change adds a `personnel.changed` entry to the register's `audit` list. Other keys in the file are left alone.
- **Mandate.** The owner's signed permission slip for one line manager: whom they may order, which work, how many sub-orders, and an expiry. Signed with the owner's Ed25519 key. A **revocation** is a signed document that switches a mandate off; it is stored as a marker file in the state directory.

## Commands

`corp.json` supplies `ownerPublicKey`, `personnelPath` and `stateDir` (absolute paths). The default is `~/.config/orca-corp/corp.json`.

```
node src/cli.mjs org list <corp.json>
node src/cli.mjs org enroll <corp.json> <id> <name> [--manager id] [--kind line|staff|advisor] [--department d] [--role r]
node src/cli.mjs mandate keygen <dir>
node src/cli.mjs mandate sign <corp.json> <draft.json> <private.pem>     # writes <draft>.signed.json
node src/cli.mjs mandate verify <corp.json> <signed.json>
node src/cli.mjs mandate list <corp.json>
node src/cli.mjs mandate revoke <corp.json> <revocation.json> <private.pem>
```

Enrolling an existing id replaces the name and keeps the manager, kind, department and role unless you pass them. New ids use lowercase letters, digits and hyphens (up to 64 characters). Mandate drafts and revocation documents have the fields described in the files you already have; unknown fields are refused.

## Where files live

- Register: `personnelPath` (for example `~/.orca-command-center/state.json`), with a short-lived `<register>.lock` beside it while a change is written.
- Owner keys: `mandate keygen <dir>` writes `owner.pem` (private, mode 0600) and `owner.pub.pem` (public) and never overwrites. Point `ownerPublicKey` at the public file.
- Mandates: `mandates/` next to `corp.json` (drafts as `<name>.json`, signed as `<name>.signed.json`).
- Revocations: `<stateDir>/.mandate-revoked-<id>.json`. Repeating the same revocation is fine; a different one for the same mandate is refused. HQ counts a mandate as revoked only if the marker's signature verifies.

## The passphrase is yours

If `CORP_KEY_PASSPHRASE` is set, `keygen` encrypts the private key with it, and `sign` and `revoke` need it to unlock the key. It is read only from that environment variable, never from a flag, and never printed. Type it yourself; bots and scripts should not hold it. Signing refuses a private key file that group or others can read.
