# Writing a LlamaRun plugin (SDK 1.3)

You write ONE Python file: the plugin package's `__init__.py`. Pass it as `code` to `create_plugin`.
`plugin.json` is generated from the other arguments. Python is 3.13; prefer the standard library.

## Skeleton: a plugin that gives you (the model) new tools

```python
import json
import urllib.parse
import urllib.request

import llamarun
from llamarun import app, settings, ui


class WeatherTools(llamarun.Plugin):
    def on_load(self):
        # Optional settings form, shown on the plugin's page in Settings → Plugins.
        ui.settings(
            ui.Input("api_key", "API key", type="password", description="From example.com/account"),
            ui.Select("units", "Units", options=[("metric", "Celsius"), ("imperial", "Fahrenheit")]),
        )

    @llamarun.tool
    def get_weather(self, city: str, days: int = 1) -> dict:
        """Current weather and forecast for a city.

        Args:
            city: City name, e.g. "Paris" or "Austin, TX".
            days: Days of forecast, 1 to 7.
        """
        key = settings.get("api_key")
        if not key:
            raise llamarun.ToolError("Set an API key on the Weather Tools page in Settings → Plugins first.")
        query = urllib.parse.urlencode({"q": city, "days": days, "key": key})
        with urllib.request.urlopen(f"https://api.example.com/forecast?{query}", timeout=20) as r:
            data = json.load(r)
        return {"city": city, "today": data["current"], "forecast": data["days"][:days]}
```

## Tools (`@llamarun.tool`)

- Decorate methods of the plugin class. Each becomes a tool every chat model can call, like an MCP tool.
- The tool's description is the docstring's first paragraph; parameter descriptions come from the
  `Args:` section; the JSON Schema comes from type hints: `str`, `int`, `float`, `bool`,
  `list[str]`, `dict`, `Optional[...]`, `Literal["a", "b"]`. Parameters without a default are required.
- Return a `str` (given to the model as is) or anything JSON-serialisable. Keep results small: summarise, cap lists.
- Raise `llamarun.ToolError("message")` for failures the model should explain to the user. Other exceptions are reported too.
- Tools run on worker threads and may block (network calls, dialogs). Use timeouts on network calls.
- Names must be unique across all tools: use specific names (`gmail_search`, not `search`).
- `@llamarun.tool(name="...", description="...")` overrides the defaults.

## Permissions

List what the code needs in `permissions`. The user approves them at install time and can untick them.
Ask for as little as possible. Without a permission the action is blocked (PermissionError).

| id | allows |
|---|---|
| `tools` | offering `@llamarun.tool` methods to models (added automatically when you use it) |
| `network` | internet access (any socket that isn't localhost): `urllib`, `http.client`, packages |
| `llm` | `llamarun.llm.generate(prompt, model=None) -> str` (your models, headless) |
| `chats` | `llamarun.chats` (send messages into chats) |
| `mcp` | `llamarun.mcp.list_tools()`, `llamarun.mcp.call_tool(name, args)` |
| `hooks` | `on_before_text_generation(ctx)` / `on_after_text_generation(result)`: see every message |
| `filesystem` | files outside its own folders (risky; avoid unless the plugin's job is files) |
| `subprocess` | running programs (risky) |
| `native` | ctypes (risky) |
| `clipboard`, `microphone` | declared for the user's information |

Without `filesystem`, a plugin can read its own folder and read/write its data folder
(`app.get_data_dir()`, a `pathlib.Path`) and the temp folder (`tempfile`).

## The SDK

- `llamarun.Plugin`: override `on_load()` (keep it fast: no network), `on_unload()`.
  `self.start_thread(fn, *args, name=...)` for background work.
- `app.log(level, message)` (`"debug"|"info"|"warning"|"error"`), `app.notify(title, message)`,
  `app.open_url(url)`, `app.get_data_dir()`.
- `llamarun.storage.get(key, default=None)`, `storage.set(key, value)`, `storage.delete(key)`: small JSON values, private to the plugin.
- Settings: `ui.settings(*fields)` in `on_load`, then `settings.get(name, default)`. React to changes with
  a method decorated `@settings.on_change` taking `(self, changed)` (a dict of changed values).
  Fields: `ui.Input(name, label, default="", placeholder=None, description=None, type="text"|"password"|"number"|"url")`,
  `ui.Textarea(name, label, rows=4)`, `ui.Switch(name, label, default=False)`, `ui.Checkbox(...)`,
  `ui.Select(name, label, options=[...] or [(value, label)], default=None)`, `ui.Slider(name, label, default, min, max, step)`.
  Put secrets (API keys, tokens) in settings with `type="password"`; never hard-code them.
- UI: `ui.toast(message, kind="info"|"success"|"warning"|"error")`, `ui.confirm(title, message) -> bool`,
  `ui.prompt(title, message="", default="") -> str | None`, `ui.alert(title, message)`.
- Hooks (need `hooks`): `def on_before_text_generation(self, ctx)`: `ctx.input_text`, `ctx.model`,
  `ctx.cancel`; return the changed ctx or None. `def on_after_text_generation(self, result)`:
  `result.input_text`, `result.response_text`, `result.model`; return the changed result or None.
- Actions: pass `actions={"Menu label": "method_name"}`; the method takes no arguments and appears in the plugin's menu.

## Extra files and packages

- `files={"relative/path.txt": "content"}` adds files next to `plugin.json` (e.g. `plugin_name/helpers.py`,
  imported as `from . import helpers`). Read your own files with `pathlib.Path(__file__).parent`.
- `requirements=["feedparser>=6"]` installs packages with pip. Only prebuilt wheels for Python 3.13 are allowed.
  Prefer the standard library; each package makes installing slower.

## Rules

- One class subclassing `llamarun.Plugin`, at the top level of the code.
- Don't print; use `app.log`. Don't call `input()`. Don't block `on_load`.
- Don't put secrets, personal data or the user's files into the code.
- Handle errors in tools with clear `ToolError` messages that tell the user what to do.
- After `create_plugin`, read the result: if the plugin failed to start, fix the code and call `create_plugin`
  again with the same name (it updates the plugin). New tools can be used from the user's next message.
