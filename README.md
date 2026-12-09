# Orca plugins

Plugins for [Orca](https://orca.dev), each in its own folder under `plugins/`.

| Plugin | What it does | Docs |
|---|---|---|
| [Bot Brain](plugins/bot-brain) | Run bots as a company: model and effort routing, budgets, a decisions inbox, and **Company HQ**, a command center in Orca's sidebar. | [README](plugins/bot-brain/README.md) · [Running a company](plugins/bot-brain/docs/COMPANY.md) · [Runtime reference](plugins/bot-brain/docs/RUNTIME.md) |

## Install

Add this repository's catalog to Orca once:

```sh
orca plugin catalog add JealousGx/orca-plugins
```

Orca asks you to approve the catalog and prints a fingerprint to pass with `--approve`. Then install any plugin by its ID:

```sh
orca plugin install jealousgx.bot-brain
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

To release a plugin: bump `version` in its `orca-plugin.json`, commit, run `orca plugin release-entry plugins/<name>`, add the printed entry to the top of that plugin's `releases` in `orca-catalog.json`, and commit. Tag the plugin's release commit `<name>-v<version>`, for example `bot-brain-v0.3.0`, since tags are shared by every plugin in the repository.

## Credits

Bot Brain was created by [SpaceFoon](https://github.com/SpaceFoon) and is used here under the MIT License; see [its LICENSE](plugins/bot-brain/LICENSE) and [changes in this copy](plugins/bot-brain/README.md#changes-in-this-copy).

## License

Each plugin carries its own license in its folder.
