# Rebuilding a plugin from its requirements (what Plugin Creator needs to add)

Llama Run patches an AI-built plugin when it fails or when the user asks for something. Patches pile
up, so the host rebuilds the plugin instead once any of these is true
(`src/main/plugins/ledger.ts`, `shouldRegenerate`):

- more than 5 patches since it was built or last rebuilt;
- more than 30% of its lines changed by those patches;
- a patch for the same failure or ask failed the checks twice.

The host side is built. Plugin Creator lives outside this repository and needs two additions.

## 1. Say what a plugin was built from

When Plugin Creator installs a plugin it made, pass the user's request:

```python
llamarun.plugins.install(folder, reason="…", prompt=users_request)   # SDK 1.8
```

The host keeps it as the first entry of the plugin's requirements ledger
(`PluginLedger/<id>.json`). Without it, a rebuild starts from the user's later asks and the
requirements only.

## 2. Offer a `regenerate` service

Expose a method named `regenerate` (`@llamarun.expose`). The host calls it directly (not through
another plugin) with one keyword argument, `request`:

```python
@llamarun.expose
def regenerate(self, request: dict) -> dict:
    ...
    return {"files": {"my_plugin/__init__.py": "...", "plugin.json": "...", "requirements.txt": "..."}}
```

`request` (see `RegenerateRequest` in `src/main/plugins/selfRepair.ts`):

| Field | What it is |
|---|---|
| `plugin` | `{id, name, version, module, permissions}` of the installed plugin. |
| `reason` | Why it's rebuilt ("6 patches", "40% of its lines changed", "a fix failed the checks twice"). |
| `prompt` | What it was built from, when Plugin Creator said (above). |
| `asks` | The user's own typed asks, word for word, oldest first. |
| `requirements` | Everything it must keep doing: the prompt, the asks, failures restated from their clean signatures ("tool show works where it once failed with KeyError (font)"), and remarks that passed the evidence threshold. |
| `tests` | The mined tests in words, without the user's data: "lookup keeps returning JSON shaped like {...}", "save reaches only: write ~\\Documents\\Names". |

Return the complete files of the new version (relative paths, text). Files of the old version that
aren't returned are deleted (except `plugin.json`). Keep `entry.module` the same: it names the
plugin's data folder.

The call may take up to 10 minutes. Raise an exception to decline: the repair then patches the plugin as usual, on the same attempt. Returning no files counts as a failed rebuild. Plugin Creator answers only Llama Run (`llamarun.plugins.caller() == "app"`), never a plugin that depends on it.

## What the host does with it

`regeneratePlugin` → `evolvePlugin({ mode: 'auto', regenerate: true })`:

1. stages the files, bumps the version, checks every Python file parses (nothing runs);
2. the static change check (split): new kinds of risky calls, interpreter arguments, flow into
   deletes and `eval`, a tool parameter reaching a program/delete/eval, capability imports,
   dependency changes, broad excepts;
3. every mined test, run in a separate plugin process whose sandbox refuses and records every
   effect;
4. if all pass: installs it with no prompt, as one line in chat ("Llama Run changed X: rebuilt
   from its requirements · Undo"); the old version is kept, the new one is watched while it runs
   (reach), and the patch count starts over. Otherwise it waits in the plugin's Fix list.

## Not built yet

- The service itself (Plugin Creator's code). Until it exists, `shouldRegenerate` is noted but
  repairs keep patching (`regeneratePlugin` returns "Plugin Creator has no regenerate service").
- Plugin Creator's own tests for `regenerate`.
