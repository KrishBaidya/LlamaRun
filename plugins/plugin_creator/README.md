# Plugin Creator for LlamaRun

Ask for something your models can't do yet ("check my GitHub issues", "read Hacker News for me") and the model finds a way to do it:

1. **MCP directory.** It searches the MCP directory and offers to add a server that fits.
2. **Plugin marketplace.** It looks there next. The marketplace isn't open yet, so it says so and checks your installed plugins instead.
3. **A new plugin.** If nothing fits, it writes a plugin and asks you to install it. The plugin's tools work from your next message.

Nothing is added without you. Adding a server or installing a plugin opens a Llama Run dialog, not one from the plugin:
- **Servers:** the dialog shows the exact command it runs (or the address it connects to), and you type any API keys into it yourself. Keys never go through the chat.
- **Plugins:** the dialog lists the permissions it asks for, which you can untick, and the files it consists of.

## Install

It needs LlamaRun with plugin SDK 1.3 or newer.

1. In LlamaRun, open **Settings → Plugins → Install from Disk** and pick this `plugin_creator` folder.
2. Allow its two permissions:
   - **Give your models new tools**, so models can use it.
   - **Suggest MCP servers and plugins to install**, so it can browse the directory and ask you to add things.

Then ask in any chat. It works best with models that are good at tool calling.

## The tools it gives your models

| Tool | What it does |
|---|---|
| `search_mcp_directory` | Searches the MCP directory: names, what they need (API keys, sign-in), whether you've added them already |
| `get_mcp_server` | One entry's details, including the command it runs |
| `add_mcp_server` | Asks you to add a server from the directory (or one you described) |
| `search_plugin_marketplace` | Searches the marketplace (not available yet) and your installed plugins |
| `plugin_authoring_guide` | How to write a plugin; the model must read it before `create_plugin` |
| `create_plugin` | Writes the plugin, checks it, and asks you to install it. The same name again updates it. |

Every tool definition is sent with each message, so the descriptions are kept short.

## How it makes a plugin

The model writes one Python file, the plugin's `__init__.py`, plus optional extra files, pip requirements and menu actions. Before anything is installed, Plugin Creator:

- parses the code (it never imports or runs it) and finds the `llamarun.Plugin` class, its tools and the methods behind any actions;
- works out the permissions the code obviously needs: `tools` for `@llamarun.tool`, `network` for `urllib`/`requests`…, `llm`, `chats`, `mcp`, `hooks`, `subprocess`, `native`. It adds the missing ones, so the install dialog shows them;
- rejects syntax errors, paths outside the plugin, odd requirement strings and names already used by plugins it didn't make;
- writes the plugin to `PluginData/plugin_creator/drafts/<name>/` and asks LlamaRun to install it.

If the plugin fails to start, the model gets the error and can fix it by calling `create_plugin` again. Each update bumps the patch version.

The plugins it makes run like any other: in their own sandboxed process, with only the permissions you allowed. Use **Show plugins it made** in its menu to open the drafts folder, and remove them in Settings → Plugins like any plugin.

## Files

| File | Purpose |
|---|---|
| `plugin_creator/plugin.py` | The tools |
| `plugin_creator/builder.py` | Checks the model's code and writes the plugin folder |
| `plugin_creator/guide.md` | The authoring guide the model reads |

## Development

```bash
pip install -e path/to/LlamaRun/sdk/python pytest
pytest tests
```

The tests use a fake LlamaRun, so they need neither the app nor the network.

## Limitations

- Models write plugins of varying quality. Small models often struggle; the error loop helps, but read the code (it's in the drafts folder) before giving a plugin risky permissions like `filesystem` or `subprocess`.
- The marketplace search is a placeholder until LlamaRun has a marketplace.
- Some directory entries contain placeholders such as `${input:…}` in their arguments. The add dialog shows them as they are; fix them in Settings → MCP after adding.
