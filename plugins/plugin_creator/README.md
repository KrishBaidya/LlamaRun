# Plugin Creator for LlamaRun

Ask for something your models can't do yet ("check my GitHub issues", "read Hacker News for me") and the model finds a way to do it:

1. **MCP directory.** It searches the MCP directory and offers to add a server that fits.
2. **Plugin marketplace.** It looks there next. The marketplace isn't open yet, so it says so and checks your installed plugins instead.
3. **A new plugin.** If nothing fits, it writes a plugin and asks you to install it. The plugin's tools work from your next message.

Nothing is added without you. Adding a server or installing a plugin opens a Llama Run dialog, not one from the plugin:
- **Servers:** the dialog shows the exact command it runs (or the address it connects to), and you type any API keys into it yourself. Keys never go through the chat.
- **Plugins:** the dialog lists the permissions it asks for, which you can untick, and the files it consists of.

## Install

It needs LlamaRun with plugin SDK 1.8 or newer.

1. In LlamaRun, open **Settings → Plugins → Install from Disk** and pick this `plugin_creator` folder.
2. Allow its three permissions:
   - **Give your models new tools**, so models can use it.
   - **Suggest MCP servers and plugins to install**, so it can browse the directory and ask you to add things.
   - **Use your models**, so it can rebuild a plugin it made when Llama Run asks it to (see below).

Then ask in any chat. It works best with models that are good at tool calling.

## The tools it gives your models

| Tool | What it does |
|---|---|
| `search_mcp_directory` | Searches the MCP directory: names, what they need (API keys, sign-in), whether you've added them already |
| `get_mcp_server` | One entry's details, including the command it runs |
| `add_mcp_server` | Asks you to add a server from the directory (or one you described) |
| `search_plugin_marketplace` | Searches the marketplace (not available yet) and your installed plugins |
| `plugin_authoring_guide` | How to write a plugin; the model must read it before `create_plugin` |
| `create_plugin` | Writes the plugin with its test cases, checks it, and asks you to install it. The same name again updates it. |

Every tool definition is sent with each message, so the descriptions are kept short.

## How it makes a plugin

The model writes one Python file, the plugin's `__init__.py`, plus optional extra files, pip requirements and menu actions. It also passes:

- `request`: the user's request, word for word. Llama Run keeps it as what the plugin is for, and repairs and rebuilds must keep doing it.
- `tests`: at least one test case per tool, saved as `tests/cases.json`.
- `tunables`: bounded settings for its knobs (timeouts, counts), which show on the plugin's page with no code and which Llama Run can move by itself when matching failures repeat.

Before anything is installed, Plugin Creator:

- parses the code (it never imports or runs it) and finds the `llamarun.Plugin` class, its tools and the methods behind any actions;
- works out the permissions the code obviously needs: `tools` for `@llamarun.tool`, `network` for `urllib`/`requests`…, `llm`, `chats`, `mcp`, `hooks`, `subprocess`, `native`. It adds the missing ones, so the install dialog shows them;
- rejects syntax errors, paths outside the plugin, odd requirement strings and names already used by plugins it didn't make;
- rejects code Llama Run couldn't follow or repair later: a bare `except:`, `except Exception:` that carries on without raising, `eval`/`exec`/`compile`/`__import__`, `importlib`/`pickle`/`marshal`, `shell=True`, and fixed network timeouts (they must be tunables). A web address it can't read in the code gets a note;
- checks the test cases (one per tool, one expectation each, hosts that appear in the code) and the tunables (types, bounds, read with `settings.get`);
- writes the plugin to `PluginData/plugin_creator/drafts/<name>/` and asks LlamaRun to install it.

Llama Run runs the test cases right after installing, in a sandbox that stops anything outside the plugin's own folders, and the model gets the results. If the plugin fails to start or a case fails, the model can fix the code (or a case that expects the wrong thing) by calling `create_plugin` again. Each update takes the next patch version after both its last draft and the installed copy, which Llama Run may have repaired since.

## Rebuilding a plugin (the `regenerate` service)

When Llama Run has patched a plugin Plugin Creator made too often, it asks Plugin Creator to rebuild it rather than patch it again. It calls the `regenerate` service with the plugin's id and module, the request it was built from, the user's later asks, its requirements and its test descriptions, and nothing else from the chat.

Only Llama Run can ask (not a plugin that depends on Plugin Creator), and only for an installed plugin Plugin Creator made. Plugin Creator rebuilds it on the model Llama Run names: your selected one, cloud or local (an older Llama Run that names none gets the model that made the plugin, else the selected one). Llama Run keeps your words private before sending them: when the rebuild runs on a cloud model and a local model is installed, the local model first rewrites the request and your asks as change requests with no names, numbers, places or other personal details, and only those reach the cloud. A plugin set to **Keep this plugin on this computer** is rebuilt on a local model only. It works from those and from the shape of its last draft (tool names and arguments, settings, tunables, storage keys and hosts: never the draft's code itself), keeping the same module, every tool and argument with its default, every setting with its kind (a password field stays masked) and its range, and every test case the plugin had (they're carried over as they are; a rebuild may only add cases). Its build checks apply as for `create_plugin`, and a rebuild that fails them gets one more try with the problem. It returns the files, and Llama Run puts them through the same checks and tests as any repair before replacing the plugin; a rebuild that needs more access waits for you in the plugin's Fix list. If it can't rebuild (no request to work from, no model, or two failed tries) it declines and Llama Run keeps patching.

The plugins it makes run like any other: in their own sandboxed process, with only the permissions you allowed. Use **Show plugins it made** in its menu to open the drafts folder, and remove them in Settings → Plugins like any plugin.

## Files

| File | Purpose |
|---|---|
| `plugin_creator/plugin.py` | The tools and the `regenerate` service |
| `plugin_creator/builder.py` | Checks the model's code, test cases and tunables, and writes the plugin folder |
| `plugin_creator/regen.py` | Rebuilds a plugin from what it was built from |
| `plugin_creator/guide.md` | The authoring guide the model reads |

## Development

```bash
pip install -e path/to/LlamaRun/sdk/python pytest
pytest tests
```

The tests use a fake LlamaRun and a fake model, so they need neither the app nor the network. They need the SDK from a LlamaRun with SDK 1.8 (`install(..., prompt=)`, `tunables`).

## Limitations

- Models write plugins of varying quality. Small models often struggle; the error loop helps, but read the code (it's in the drafts folder) before giving a plugin risky permissions like `filesystem` or `subprocess`.
- Test cases are written by the same model as the code. They catch a later change that breaks what worked, not mistakes the model made in both.
- Plugins made by Plugin Creator 1.0 have no test cases and no request on record. They get them when they're made again or rebuilt.
- The marketplace search is a placeholder until LlamaRun has a marketplace.
- Some directory entries contain placeholders such as `${input:…}` in their arguments. The add dialog shows them as they are; fix them in Settings → MCP after adding.
