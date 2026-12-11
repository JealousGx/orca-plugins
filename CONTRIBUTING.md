# Contributing

Thanks for helping. Please read this before you open a pull request.

## Ground rules

- Every change goes through a pull request. Do not push to `main` directly.
- Keep pull requests small. One change per pull request is easiest to review.
- Do not commit personal config, keys, tokens, local paths or ledgers.
- A new plugin permission (a new command, file or network access) must be justified in the pull request.
- Your contribution is under the license of the plugin folder you change.

## Before you push

Run the tests in the plugin folder:

```sh
cd plugins/<name>
npm test
```

Turn on the local hook once per clone, from the repository root. It runs every plugin's tests before each push:

```sh
git config core.hooksPath .githooks
```

## Releasing (maintainers)

1. Merge the version change by pull request.
2. Tag the merge commit `<plugin>-v<version>`, for example `company-hq-v0.4.0`.
3. Run `orca plugin release-entry plugins/<plugin> --json`.
4. Put `result.entry` at the top of that plugin's `releases` in `orca-catalog.json`.
5. Run `orca plugin validate orca-catalog.json`.
6. Send the catalog change as a second pull request.

Published tags never move. If a release is wrong, publish a new version.
