# Orca plugins

Plugins for [Orca](https://orca.dev), each in its own folder under `plugins/`.

![Company HQ dashboard](plugins/company-hq/docs/cover.png)

| Plugin | What it does | Docs |
|---|---|---|
| [Company HQ](plugins/company-hq) | Run a company of Orca bots: a dashboard, decisions inbox, work tracker, projects, memory, personnel register and signed mandates, with Bot Brain as the model and effort routing engine inside. | [README](plugins/company-hq/README.md) · [Running a company](plugins/company-hq/docs/COMPANY.md) · [Runtime reference](plugins/company-hq/docs/RUNTIME.md) |

## Install

Add this repository's catalog to Orca once:

```sh
orca plugin catalog add JealousGx/orca-plugins
```

Orca asks you to approve the catalog and prints a fingerprint to pass with `--approve`. Then install any plugin by its ID:

```sh
orca plugin install jealousgx.company-hq
```

Plugins that run code ask for approval too. Read the code before you approve. `orca plugin update --all` moves you to the newest release listed here.

## Repository layout

```text
orca-catalog.json     the catalog Orca reads: one entry per plugin, each release pinned to a commit
plugins/<name>/       one plugin: its manifest, code, tests, docs and LICENSE
.githooks/pre-push    runs every plugin's tests before a push
```

## Developing

```sh
git config core.hooksPath .githooks       # once per clone: test before every push
orca plugin dev load plugins/<name>        # run a plugin from your clone
orca plugin validate plugins/<name>
```

To release a plugin: bump `version` in its `orca-plugin.json`, commit, run `orca plugin release-entry plugins/<name>`, add the printed entry to the top of that plugin's `releases` in `orca-catalog.json`, and commit. Tag the plugin's release commit `<name>-v<version>`, for example `company-hq-v0.4.0`, since tags are shared by every plugin in the repository.

## Credits

Company HQ is based on Bot Brain, created by [SpaceFoon](https://github.com/SpaceFoon) and used here under the MIT License; see [its LICENSE](plugins/company-hq/LICENSE) and [changes in this copy](plugins/company-hq/README.md#changes-in-this-copy).

## License

Each plugin carries its own license in its folder.
