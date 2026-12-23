# Writing a LlamaRun plugin (SDK 1.8)

You write ONE Python file: the plugin package's `__init__.py`. Pass it as `code` to `create_plugin`,
with `request` (the user's request, word for word), its `tests` and, for any knob, `tunables`.
`plugin.json` is generated from the other arguments. Python is 3.13; prefer the standard library.

Llama Run repairs plugins by itself after they're installed. It can only do that without asking
the user when it can follow the code: write it the way this guide says.

## Skeleton: a plugin that gives you (the model) new tools

```python
import json
import urllib.error
import urllib.parse
import urllib.request

import llamarun
from llamarun import app, settings, ui

API = "https://api.example.com/forecast"   # the host, written literally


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
        if not city.strip() or not 1 <= days <= 7:
            raise llamarun.ToolError("Give a city and 1 to 7 days.")
        key = settings.get("api_key")
        if not key:
            raise llamarun.ToolError("Set an API key on the Weather Tools page in Settings → Plugins first.")
        query = urllib.parse.urlencode({"q": city, "days": days, "key": key})
        wait = settings.get("timeout_seconds")
        try:
            with urllib.request.urlopen(f"{API}?{query}", timeout=wait) as r:
                data = json.load(r)
        except (TimeoutError, urllib.error.URLError) as exc:
            if isinstance(getattr(exc, "reason", exc), TimeoutError):
                app.report_failure("Timeout", f"api.example.com took over {wait} s")
                raise llamarun.ToolError("The weather service didn't answer in time. Try again.") from exc
            raise llamarun.ToolError(f"Couldn't reach the weather service: {exc}") from exc
        return {"city": city, "today": data["current"], "forecast": data["days"][:days]}
```

With these arguments to `create_plugin`:

```json
"tunables": {
  "timeout_seconds": {"type": "number", "default": 20, "min": 5, "max": 120, "step": 10,
                      "label": "Seconds to wait for the weather service",
                      "autonomous": true, "raise_on": ["Timeout"]}
},
"tests": [
  {"tool": "get_weather", "args": {"city": "Paris"}, "settings": {"api_key": "test"}, "reaches": ["api.example.com"]},
  {"tool": "get_weather", "args": {"city": "Paris", "days": 9}, "settings": {"api_key": "test"}, "fails": true},
  {"tool": "get_weather", "args": {"city": "Paris"}, "fails": true}
]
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

## Test cases (`tests`, required when the plugin has tools)

At least one case per tool. They're saved as `tests/cases.json`. Llama Run runs them once the plugin is
installed (the result comes back from `create_plugin`) and before every repair, in a sandbox that
lets the plugin use its own folders but stops anything else (websites, other folders, programs) and
records it. Each case is `{"tool": ..., "args": {...}}` plus exactly one of:

| key | the call must |
|---|---|
| `"returns": value` | return exactly this (a JSON value, or the string a `str` tool returns), reaching nothing |
| `"contains": "text"` or `[...]` | answer with text that includes each string, reaching nothing |
| `"fails": true` | fail (ToolError) before reaching anything: bad input is turned down |
| `"reaches": ["api.example.com"]` | try to reach one of these websites (hosts), folders or programs, and nothing else |

- Add `"settings": {...}` to a case for a value it needs, such as a test API key: it applies to that one call.
  Cases run with the declared defaults otherwise, never the user's saved values. Give a `fails` case
  what it needs to get past every other check, so it fails for the reason it tests.
- Every case gives each argument the tool requires, and only arguments it takes: a call that can't
  reach the tool is refused, since a `fails` case would pass without testing anything.
- `returns` and `contains` suit tools that work things out from their arguments (conversions,
  formatting, parsing, local files). For tools that go online, test what they reach and what input they turn down.
- Only test what's always true: no dates, random values or live data in `returns`.

## Declared settings (`tunables`)

Knobs the plugin reads with `settings.get(name)`: they show on its page with no code, and saved values
are kept within bounds. Every network call needs a timeout, and it must be one: pass
`timeout=settings.get("timeout_seconds")` or a name set from it (a fixed `timeout=20`, a missing
timeout or one from elsewhere is refused). Counts or limits that the user may want different should be too.

```json
"max_results": {"type": "integer", "default": 10, "min": 1, "max": 50, "label": "Results to return"}
```

- `type`: `"integer"`, `"number"` or `"boolean"`; numbers need `min` and `max`; `label` is shown to the user.
- `"autonomous": true` with a `step` and `raise_on` lets Llama Run move it a step toward `max` by
  itself when those failures repeat (three in a day). Report them with
  `app.report_failure("Timeout", "what happened")`, as in the skeleton: an autonomous setting whose
  failure the code never reports is refused.
- Text settings (API keys, folders, names) go in `ui.settings(...)` instead.

## Write code Llama Run can follow

- Write web addresses and hosts literally (a constant like `API = "https://api.example.com/v1"`).
  Llama Run watches where a plugin goes; a host it can read in the code is one it expects.
- Write fixed folders literally too (e.g. under `pathlib.Path.home() / "Documents" / "Notes"`), and keep
  the plugin's own files in `app.get_data_dir()`.
- Catch the specific errors you expect (`urllib.error.URLError`, `KeyError`, `ValueError`…) and raise
  `llamarun.ToolError` with what the user can do. A bare `except:`, or `except Exception:` that
  carries on without raising, is refused: it hides failures from the user and from repairs.
- Import only what you use. `eval`, `exec`, `compile`, `__import__`, `importlib`, `pickle`, `marshal`
  and `shell=True` are refused. Store data as JSON.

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
| `hooks` | the hook methods below: see every message and tool call |
| `usage`, `memory`, `skills` | `llamarun.usage` (token counts), `llamarun.memory` (what the AI remembers), `llamarun.skills` |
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
  `app.open_url(url)`, `app.get_data_dir()`, `app.report_failure(kind, detail)`.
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
  `def on_before_tool_call(self, ctx)`: `ctx.tool`, `ctx.arguments`; set `ctx.block = True` and `ctx.reason` and return it
  to stop the call. `def on_after_tool_call(self, result)` (`result.tool`, `result.arguments`, `result.result`, `result.is_error`)
  and `def on_session_start(self, ctx)` (a new chat): return text to add for the model, or None. `def on_stop(self, ctx)`
  (a reply finished; `ctx.response_text`, `ctx.again`): return text to keep the model going, or None.
- Actions: pass `actions={"Menu label": "method_name"}`; the method takes no arguments and appears in the plugin's menu.

## Extra files and packages

- `files={"relative/path.txt": "content"}` adds files next to `plugin.json` (e.g. `plugin_name/helpers.py`,
  imported as `from . import helpers`). Read your own files with `pathlib.Path(__file__).parent`.
- `requirements=["feedparser>=6"]` installs packages with pip. Only prebuilt wheels for Python 3.13 are allowed.
  Prefer the standard library; each package makes installing slower.

## Rules

- One class subclassing `llamarun.Plugin`, at the top level of the code.
- Don't print; use `app.log`. Don't call `input()`. Don't block `on_load`.
- Don't put secrets, personal data or the user's files into the code or the test cases.
- Handle errors in tools with clear `ToolError` messages that tell the user what to do.
- After `create_plugin`, read the result: if the plugin failed to start or a test case failed, fix the
  code (or the case) and call `create_plugin` again with the same name (it updates the plugin). New
  tools can be used from the user's next message.
