# LlamaRun Plugin SDK (Python)

LlamaRun plugins are Python packages that hook into chats, talk to your models in chats, and use MCP tools, storage and notifications. They can also build UI that the app draws with its own components: a settings page, status cards, dialogs, toasts and windows. Plugins run on the **bundled CPython 3.13**, so users don't need Python installed. Each plugin runs **in its own process with only the permissions the user allowed**.

- SDK version: **1.11** (`llamarun.__version__`). 1.11 adds opening and running things through Llama Run (`app.list_apps`, `app.launch_app`, `app.run_in_terminal`, `app.system_action`, `app.open_settings`; see [`llamarun.app`](#llamarunapp)), the `windows` and `clipboard` permissions with their calls, `app.empty_recycle_bin`, `app.shell_icon`, and tools that always ask (`@llamarun.tool(always_ask=True)`). 1.10 added [npm libraries in TSX panels](#tsx-panels) and the web platform (WebAssembly, workers), [results in the overlay](#the-overlay-sdk-110), `system`, `think` and `on_token` for [`llm.generate`](#llamarunllm-needs-llm), and `app.show_file` (LlamaRun's offline viewer). 1.9 added [apps](#apps-sdk-19): a plugin window installed in the Start menu and on the desktop. 1.8 added [declared settings (`tunables`)](#declared-settings-sdk-18) and `app.report_failure`. 1.7 added [`contributes`, updates and plugins that improve themselves](#updates-versions-and-improvements-sdk-17). 1.6 added [the chat window and Settings](#the-chat-window-and-settings-sdk-16): code blocks a plugin draws, buttons, tool cards, status items, Settings pages and attach-menu entries. 1.5 added tool-call, session start and stop hooks, `llamarun.usage` and plugin skills. 1.3 added [tools for your models](#tools-for-your-models-needs-tools) and [installing MCP servers and plugins](#installing-mcp-servers-and-plugins-needs-install). 1.2 added [`llamarun.chats`](#llamarunchats-needs-chats) and [global shortcuts](#llamarunapp).
- Examples:
  - [`examples/plugins/prompt_logger`](../examples/plugins/prompt_logger) uses the chat hooks and a settings page.
  - [`examples/plugins/ui_showcase`](../examples/plugins/ui_showcase) uses every kind of UI and exposes a service to other plugins.
  - Edith, the voice assistant in `plugins/edith`, uses `chats`, MCP tools, a HUD, a settings page and a global shortcut.
  - Plugin Creator, in `plugins/plugin_creator`, gives models tools to find and add MCP servers, and to write and install plugins.

## Quick start

A plugin is a folder with a manifest and a module:

```
my_plugin/
├─ plugin.json
├─ my_plugin.py
├─ ui/               (optional: TSX panels)
├─ requirements.txt  (optional: installed with pip into .deps/ on install)
└─ icon.png          (optional: shown in Settings → Plugins)
```

`plugin.json`:

```json
{
  "name": "My Plugin",
  "description": "What it does",
  "version": "1.0.0",
  "author": "You",
  "sdk_version": "1.1",
  "entry": { "module": "my_plugin", "class": "MyPlugin" },
  "permissions": ["hooks"],
  "actions": { "Say hello": "on_say_hello" }
}
```

`my_plugin.py`:

```python
import llamarun
from llamarun import settings, ui


class MyPlugin(llamarun.Plugin):
    def on_load(self):
        ui.settings(ui.Input("prefix", "Shout prefix", default="/shout "))

    def on_before_text_generation(self, ctx):
        prefix = settings.get("prefix")
        if ctx.input_text.startswith(prefix):
            ctx.input_text = ctx.input_text[len(prefix):].upper()
            return ctx          # replace the context
        return None             # leave it unchanged

    def on_say_hello(self):
        ui.toast("Hello!", kind="success")
```

To try it, go to **Settings → Plugins → Install from Disk** and pick the folder or a `.zip`. While you're developing, choose **Link folder for development** instead (see [Development workflow](#development-workflow)).

## Manifest

| Field | Required | Notes |
|---|---|---|
| `name`, `description`, `version`, `author` | yes | Shown in the Plugins page. `name` is a free-text display name. |
| `sdk_version` | yes | `"MAJOR.MINOR"`. The plugin loads when the major version matches the app's SDK and the minor version isn't newer. |
| `entry.module` | yes | Module to import (a Python identifier). Must be unique across installed plugins. It also names the plugin's data folder and is how other plugins refer to it. |
| `entry.class` | yes | Class to instantiate. It must subclass `llamarun.Plugin`. |
| `permissions` | yes, from SDK 1.1 | What the plugin needs. See [Permissions and the sandbox](#permissions-and-the-sandbox). Use `[]` if it needs none. |
| `actions` | no | Maps menu labels to method names. The methods take no arguments. They appear on the plugin's page and in its `⋯` menu. |
| `dependencies` | no | Other plugins this one uses, by module: `{"ui_showcase": ">=1.0"}`. Accepted ranges look like `>=1.2`, `^1.0`, `~1.2` or `1.4`. |
| `shared` | no | `{"writers": ["module", …]}` or `["*"]`: which dependents may write to this plugin's [shared state](#shared-state). |
| `ui.panels` | no | TSX panels: `{"History": "ui/History.tsx"}`. See [TSX panels](#tsx-panels). |
| `contributes` | no | What the plugin adds, by kind: `{"tools": ["screenshot"], "commands": ["capture"]}`. Kinds are `commands`, `tools`, `mcpServers`, `skills` and `surfaces`. Shown on the install card before anything installs (SDK 1.7). |
| `tunables` | no | Settings declared up front, typed and bounded. See [Declared settings](#declared-settings-sdk-18) (SDK 1.8). |
| `app` | no | Installable as an app of its own: `{"name", "icon", "width", "height", "action", "permissions", "shortcut"}`, all optional. See [Apps](#apps-sdk-19) (SDK 1.9). |

Validation errors are reported per field and shown on the plugin's card.

### Skills that come with a plugin

Put skills in a `skills/` folder next to `plugin.json`, one folder per skill with its `SKILL.md`, as in a Claude Code plugin. While the plugin is turned on they join the user's skills: the model can load them, and they show in the chat box's `/` menu as "Skill · your plugin's name". Turning the plugin off or removing it takes them away. No permission is needed, since they are files the user already installed with the plugin.

## Permissions and the sandbox

Every plugin runs in its own Python process. A plugin that crashes or hangs affects only itself: LlamaRun restarts it with backoff and skips it for the chat turn it was holding up. A plugin can only do what its manifest asks for and the user approved. When a plugin is installed, LlamaRun shows its permissions. The user can untick optional ones, and can change them later on the plugin's page. Turning one off restarts the plugin.

| Permission | Allows | Enforcement |
|---|---|---|
| `hooks` | Seeing and rewriting chat messages (`on_before/after_text_generation`) | The app only sends hook events to plugins that have this. |
| `llm` | `llm.generate`, `llm.get_available_models`, `llm.get_selected_model` | The app checks each call. |
| `chats` | `llamarun.chats`: sending messages as the user and reading their chats | The app checks each call. |
| `mcp` | `mcp.list_tools`, `mcp.call_tool`, and MCP tools in `chats.send` | The app checks each call. |
| `tools` | Offering `@llamarun.tool` methods to models in chats, and drawing their cards with `ui.add_tool_card` | The app only offers tools (and draws cards) of plugins that have this. |
| `install` | Browsing the MCP directory, and asking to add MCP servers and install plugins | The app checks each call, and shows its own dialog before adding anything. |
| `network` | Internet access: sockets and DNS | The sandbox. Loopback connections the plugin itself sets up (such as asyncio's internal socket pair) are allowed without it. |
| `subprocess` | Starting programs and signalling processes | The sandbox. |
| `filesystem` | Files outside the plugin's own folders, and registry writes | The sandbox. Without it, a plugin can read its own folder (including `.deps`) and the Python install, and it can read and write its data folder and its temp folder. |
| `native` | ctypes: loading libraries and calling foreign functions | The sandbox. Compiled wheels in `.deps` (numpy, onnxruntime…) import without it. |
| `commands` | `chats.add_command` (/commands in the chat box) and `chats.post` | The app checks each call. |
| `context` | `chats.set_context`: adding live information to every message models see | The app checks each call. |
| `memory` | `llamarun.memory`: reading and changing what the AI remembers about the user | The app checks each call. |
| `usage` | `llamarun.usage`: token counts per day and model (SDK 1.5; counts only, never content) | The app checks each call. |
| `skills` | `llamarun.skills`: listing skills, and asking to install new ones | The app checks each call, and asks the user before installing. |
| `appearance` | `app.set_theme`: restyling Llama Run's windows with CSS | The app checks each call. |
| `renderers` | `ui.add_renderer`: drawing fenced code blocks of its languages in replies (SDK 1.6) | The app checks each call. |
| `buttons` | `ui.add_button`: buttons on messages, in the chat box and in the chat sidebar (SDK 1.6) | The app checks each call. |
| `statusbar` | `ui.status_item`: small items next to the chat box (SDK 1.6) | The app checks each call. |
| `pages` | `ui.settings_page`: pages of its own in Settings (SDK 1.6) | The app checks each call. |
| `attachments` | `ui.add_attachment_source`: entries in the chat box's attach menu (SDK 1.6) | The app checks each call. |
| `search` | `ui.add_search_provider`: seeing what is typed in the overlay and showing results under it (SDK 1.10) | The app checks each call, and only asks plugins that have it. |
| `clipboard` | `app.read_clipboard`, `app.write_clipboard`, `app.paste`, `app.clipboard_sequence` (SDK 1.11) | Llama Run does each call and checks it. |
| `windows` | `app.list_windows`, `app.focus_window`: your open windows' titles, and bringing one to the front (SDK 1.11) | Llama Run does each call and checks it. A plugin already allowed `native` has it (and `clipboard`) without being asked again. |
| `microphone` | Shown to the user | Declared only. It can't be enforced from Python. |

Things that need no permission:
- Your own `storage`, `settings` and data folder.
- `app.notify`, `app.log` and global shortcuts (`app.open_url` needs `network`).
- All of `ui`.
- Talking to your `dependencies`.

**How it's enforced:**
- The plugin process starts with `-I` and a minimal environment. No secrets are inherited, and `HOME`, `APPDATA` and `TEMP` point into its data folder unless it has `filesystem`.
- Before your module is imported, a [`sys.addaudithook`](https://docs.python.org/3/library/sys.html#sys.addaudithook) hook is installed. It can't be removed, and it raises `PermissionError` for anything that wasn't granted.
- The error message names the permission that's missing. The attempt is logged and flagged on the plugin's page, so users and authors can see why something failed.

**What it doesn't do:** this is a policy layer, not an operating-system sandbox. It keeps honest plugins honest, stops accidents, and makes a plugin's reach visible. Native code runs outside it, which is why `native` is marked high risk: a C extension or a ctypes call can do anything the user can.

Plugins written for SDK 1.0 (no `permissions` field) still load. They are shown as **Full access (older plugin)** and run without the sandbox, once the user accepts that.

Check permissions at runtime with `llamarun.permissions.has("network")`, since the user may have turned one off.

## Lifecycle and events

| Hook | When | Return |
|---|---|---|
| `on_load(self)` | After the plugin is imported and instantiated | – |
| `on_unload(self)` | App quit, plugin reload, disable, removal, or a permission change | – |
| `on_before_text_generation(self, ctx)` | Before the prompt goes to the model (needs `hooks`) | `TextGenerationContext` or `None` |
| `on_after_text_generation(self, result)` | After the model has finished (needs `hooks`) | `TextGenerationResult` or `None` |
| `on_before_tool_call(self, ctx)` | Before any tool a model calls in a chat runs (needs `hooks`, SDK 1.5) | `ToolCallContext` with `block=True` to stop it, or `None` |
| `on_after_tool_call(self, result)` | After a tool call finished (needs `hooks`, SDK 1.5) | Text to add to the result the model sees, or `None` |
| `on_session_start(self, ctx)` | Before a new chat's first message is answered (needs `hooks`, SDK 1.5) | Text to add to that turn's context, or `None` |
| `on_stop(self, ctx)` | A reply to the user's message finished (needs `hooks`, SDK 1.5) | Text to send back as the next message so the model keeps going, or `None` |

```python
@dataclass
class TextGenerationContext:
    input_text: str
    model: str
    cancel: bool = False

@dataclass
class TextGenerationResult:
    input_text: str
    response_text: str
    model: str

@dataclass
class ToolCallContext:      # SDK 1.5
    tool: str               # Llama Run's tool name: run_command, edit_file, an MCP tool...
    arguments: dict
    chat_id: str
    block: bool = False
    reason: str = ""        # told to the model when you block

@dataclass
class ToolCallResult:       # SDK 1.5
    tool: str
    arguments: dict
    result: str             # the result as text
    chat_id: str
    is_error: bool = False
```

The tool-call hooks see every call a chat makes (built-in tools, MCP tools, other plugins' tools, and calls from `run_code` scripts and `agent_run` sub-agents), after the user's own hooks (Settings > Hooks).

The user's `hooks.json` (Claude Code's format, Settings > Hooks) runs on these same events, built in and ahead of plugins: `UserPromptSubmit` on `before_text_generation`, `SessionStart` on `session_start`, `PreToolUse` and `PostToolUse` on `before_tool_call` and `after_tool_call`, and `Stop` on `stop`. Anything a hook command can do, a plugin can do with these methods. `on_stop` gets `StopContext(chat_id, cwd, response_text, again)`; `again` is true when the reply already continued because of a stop hook, and Llama Run stops after three in a row. A blocked call never runs and the model is told your reason. Text you return from `on_after_tool_call` is added under the result, so the model reads it in its next step. Both run in the same order and with the same 120-second budget as the text hooks.

Hooks fire once per chat turn, in both the overlay and the chat window. `ctx.input_text` is the newest user message; the earlier conversation is sent to the model automatically. If you rewrite `input_text`, the chat shows the user's original text with a "Rewritten by a plugin" marker. The rewritten text is what the model sees, now and in later turns.

Pipeline rules:

- Plugins run in a fixed order: dependencies first, then sorted by `entry.module`.
- Each plugin receives the value returned by the previous plugin, so edits chain.
- Returning a context with `cancel=True` stops generation immediately, and later plugins are not called. The chat shows "Cancelled by <plugin name>".
- If a hook raises, the error is logged, the plugin is skipped, and the previous value is carried forward.
- If `on_after_text_generation` changes `response_text`, the chat replaces the streamed response with your version.
- Hooks run on a background thread, so blocking calls (even dialogs) are fine. Each hook has a 120-second budget before the app continues without it. A plugin that then doesn't answer a ping is restarted.

Any thread your plugin starts acts on its behalf, because each plugin has its own process. `self.start_thread(fn)` still works but is no longer required.

## UI

LlamaRun draws plugin UI with its own components, so it matches the app in light and dark mode and uses the Windows accent colour. Your plugin keeps the state and gets the events. No GUI toolkit is needed; the bundled Python doesn't even ship tkinter.

### Settings page

Declare your settings form in `on_load`. It appears on your plugin's page in **Settings → Plugins**. LlamaRun saves the values in `settings.json` in your plugin's data folder, so they survive updates and reinstalls.

```python
from llamarun import settings, ui

class Jarvis(llamarun.Plugin):
    def on_load(self):
        ui.settings(
            ui.Heading("Voice", level=3),
            ui.Select("voice", "Voice", options=list_voices()),        # list, (value, label) pairs, or dict
            ui.Slider("rate", "Speed", default=0, min=-10, max=10),
            ui.Switch("sounds", "Play chimes", default=True, description="When listening starts and stops."),
        )

    @settings.on_change
    def settings_changed(self, changed):          # {"rate": 3}
        ...

    def speak(self):
        rate = settings.get("rate")
```

`settings.get(name, default=None)`, `settings.all()` and `settings.set(name, value)` read and write values; a value you set shows up on the page straight away. Call `ui.settings(...)` again whenever the choices change. Fields: `Input`, `Textarea`, `Switch`, `Checkbox`, `Select`, `Slider`. Use `Heading`, `Text` and `Separator` to group them.

### Status card (HUD)

A small floating card at the bottom (or top) of the screen that never takes keyboard focus. It suits "listening / thinking / done" status.

```python
hud = ui.hud("Listening…", "Say something", indicator="pulse")
hud.update(level=0.6)                     # 0–1; throttled to ~30/s, so call it per audio frame
hud.update(title="Thinking…", indicator="spinner")
hud.hide(after=3)                         # or hud.hide(), hud.show(...), hud.close()
```

The indicators are `spinner`, `pulse` (its ring follows `level`), `bars` (speaking), `dot` (ready), `error` and `none`. Other options are `position="top"`, `on_click=callable` (without it, a click hides the card) and `show=False`.

### Toasts and dialogs

```python
ui.toast("Saved", kind="success", description="3 notes")        # info | success | warning | error

if ui.confirm("Delete all notes?", confirm_label="Delete", destructive=True): ...
name = ui.prompt("Name?", placeholder="Ada")                     # str or None
voice = ui.select("Voice", ["George", "Zira"])                   # value or None
values = ui.form("New reminder", ui.Input("what", "What"), ui.Slider("mins", "In (minutes)", default=10, max=120))
ui.alert("Done", "Everything is set up.")
```

Dialogs block the calling thread until the user answers. That's fine in hooks, actions and your own threads. They return `False`/`None` if the user dismisses them.

### Panels built in Python

A panel is a window. Build it from a `View`: `render()` returns a tree, and `set_state()` re-renders it.

```python
class Counter(ui.View):
    def __init__(self):
        super().__init__(count=0)

    def render(self):
        return ui.Column(
            ui.Heading(f"Clicked {self.state['count']} times"),
            ui.Row(
                ui.Input("step", "Step", default="1"),
                ui.Button("Add", on_click=self.add, icon="plus"),
            ),
        )

    def add(self, values):                 # values of the panel's inputs, by name
        self.set_state(count=self.state["count"] + int(values["step"]))

panel = ui.panel("Counter", view=Counter(), width=420, height=400)
panel.show()                               # also panel.close(), panel.set_title(), @panel.on_close
```

Components:

| Kind | Components |
|---|---|
| Layout | `Column(gap=)`, `Row(gap=, align=, justify=, wrap=)`, `Card(title=, description=)`, `Separator` |
| Text | `Heading(level=)`, `Text(tone=, size=, weight=)`, `Markdown`, `Code(language=)`, `Callout(title=, tone=)` |
| Display | `Badge(variant=)`, `Progress(value | None)`, `Spinner(label=)`, `List(items)`, `Image(src)` (use `ui.image_file("icon.png")` for your own files) |
| Inputs | `Input`, `Textarea`, `Switch`, `Checkbox`, `Select`, `Slider`, all with `name`, `label`, `default`, `description`, `on_change` |
| Actions | `Button(label, on_click, variant=, size=, icon=, disabled=)`. `icon` is a Lucide name such as `"trash-2"`. |

Handlers can take fewer arguments than they're given. `on_click` gets the input values, and `on_change`/`on_submit` get the new value. Changing a field's `default` between renders sets the field to that value.

### TSX panels

For anything the Python components don't cover, write the panel in TSX and keep the logic in Python:

```json
"ui": { "panels": { "Notes": "ui/Notes.tsx" } }
```

```tsx
// ui/Notes.tsx
import { Button, Card, Icon, Input } from '@llamarun/ui'
import { call, emit, usePluginState } from '@llamarun/plugin'

export default function Notes() {
  const { notes = [] } = usePluginState<{ notes: string[] }>()
  return (
    <div className="flex flex-col gap-2 p-4">
      {notes.map((n, i) => <Card key={i} className="px-4 py-2">{n}</Card>)}
      <Button onClick={() => emit('add', 'Another note')}><Icon name="plus" /> Add</Button>
    </div>
  )
}
```

```python
panel = ui.panel("Notes", tsx="Notes", state={"notes": []})
panel.on("add", lambda text: panel.set_state(notes=panel.state["notes"] + [text]))
panel.on("summarize", lambda _: llm.generate("…"))       # call('summarize') resolves with this
panel.show()
```

- `@llamarun/ui` is the app's own component set: `Button`, `Card*`, `Input`, `Textarea`, `Select*`, `Switch`, `Checkbox`, `Slider`, `Tabs*`, `DropdownMenu*`, `Popover*`, `Tooltip*`, `Badge`, `Separator`, `Skeleton`, `ScrollArea`, `Label`, `Markdown`, `Icon` (every Lucide icon), `icons` and `cn`.
- `@llamarun/plugin` covers the connection to Python:
  - `usePluginState()` returns the state from `panel.set_state` and re-renders when it changes.
  - `emit(event, payload)` sends an event without waiting.
  - `call(event, payload)` returns a promise of the handler's return value.
  - It also provides `close()`, `setTitle()` and `usePanel()`.
  - In an installed app's window (SDK 1.9): `setAlwaysOnTop(on)` and `notify(title, body)`, each only with the matching [app permission](#app-permissions).
- You can import React, files in your plugin folder and, from SDK 1.10, **any browser library installed in the plugin's own `node_modules`** (three.js, charts, editors, Spline and so on). Tailwind classes work: LlamaRun generates the ones your panel uses, against the app's theme.
- npm libraries (SDK 1.10):
  - You install them in the plugin's folder and ship `node_modules` with the plugin. LlamaRun never runs npm. Links, native addons, programs and `.bin` shims are left out at install, and `node_modules` can be at most 200 MB.
  - Imports never resolve outside the plugin folder, through a link or junction, or from a parent folder.
  - Every library shares LlamaRun's React (`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`, `react/jsx-dev-runtime`), so hooks and context work. Other React subpaths are refused.
  - Imported CSS is bundled. Images, fonts, media, 3D files and `.wasm` are inlined as data URLs.
  - Node.js modules aren't available. Use Python through `call()`.
- LlamaRun compiles panels itself (with esbuild) when they open, and caches the result until a file the panel uses, a package or LlamaRun's React changes. There is no build step. For editor types, extend the preset in [`sdk/ts`](../sdk/ts) (`tsconfig.panels.json`) and `npm install -D @types/react@19`. The ui_showcase example uses it.
- Panels have the web platform: WebAssembly, workers created from bundled code (`blob:`), WebGL and WebGPU, canvas, audio and video, and IndexedDB.
- **Panels are sandboxed.** They run in a separate browser session of their own (two plugins never share one), with no network access (CSP plus a request filter), no Node.js, and no access to the app's API. They can only talk to their own plugin, through the bridge above, and LlamaRun checks every message. Each library a panel bundles runs with the panel's access, so only use libraries you trust.

### Apps (SDK 1.9)

A plugin window can be installed as an app. Llama Run then puts it in the Start menu and on the desktop. Opening it shows just that window, with its own taskbar button and icon. The chat window stays closed and Llama Run waits in the notification area. The window opens where it was last time and at the same size.

An app is the plugin's own window, the same sandboxed panel as before, so it has exactly the power its panel has. Updates from the marketplace, self-repairs and changes the user asks for reach it by themselves because it is the same plugin. Installing or opening an app calls no model and needs no network, so it works offline with local models.

**Declaring one.** Add `app` to plugin.json. Every field is optional. Llama Run never reads a plugin's code to decide whether it has a window. A plugin without `app` becomes installable once it declares TSX panels under `ui`, or once it has opened a Llama Run window (from then on, Install as app is in that window's menu and on its plugin page):

```json
"app": {
  "name": "Daily Notes",
  "icon": "assets/app.png",
  "width": 720,
  "height": 900,
  "action": "Open notes",
  "permissions": ["always_on_top", "shortcut"],
  "shortcut": "Ctrl+Alt+N"
}
```

| Field | Notes |
|---|---|
| `name` | The app's name in the Start menu, on the desktop and in its title bar. Defaults to the plugin's `name`. |
| `icon` | A `.png` or `.ico` inside the plugin folder (256×256 looks best). Defaults to `icon.png`, then Llama Run's icon. |
| `width`, `height` | The window's size the first time it opens (280–1600 by 200–1200). After that it opens at the user's size. |
| `action` | The entry in `actions` that opens the window, for plugins that create their window there. |
| `permissions` | [App permissions](#app-permissions) it asks for: `always_on_top`, `shortcut`, `notifications`, `tray`. |
| `shortcut` | The key combination for the `shortcut` permission, with at least one modifier, like `"Ctrl+Alt+N"`. |

**Which window opens.** When the app is opened, Llama Run asks the plugin to show its window. The first of these that applies is used:

1. `on_app_open(self)`, if the plugin defines it.
2. The panel created with `ui.panel(..., app=True)`. Create it in `on_load` so it exists before anything else runs.
3. The window that opened as the app last time.
4. The `app.action` action.
5. The plugin's only panel, if it has exactly one.

```python
class Notes(llamarun.Plugin):
    def on_load(self):
        self.window = ui.panel("Notes", tsx="Notes", state={"notes": []}, app=True, width=720, height=900)
        self.window.on("add", self.add)
```

<a id="app-permissions"></a>**Permissions.** There are three levels:

- **By default** the app window is the plugin's panel under the same CSP and request filter: no network, no Node.js, only its own plugin.
- **App permissions**, which the plugin declares in `app.permissions`. Each is asked about once, at install, in Llama Run's own dialog, and nothing is asked when it declares none. The plugin page has a switch for each.
  - `always_on_top`: "Keep on top" in the window's menu, `setAlwaysOnTop(on)` in TSX, `panel.set_always_on_top(on)` in Python.
  - `shortcut`: `app.shortcut` opens the app from anywhere while Llama Run runs.
  - `notifications`: `notify(title, body)` in TSX shows a Windows notification with the app's icon, and a click opens the app. `app.notify` from Python then uses the app's icon too. `ui.badge(n)` puts a count on the app's taskbar button (1 to 9, then 9+; `0` clears it). The count clears when the user switches to the window, and one set while the window is closed shows once it opens.
  - `tray`: an icon next to the clock that opens the app. Its menu can hide it, which turns the permission off.
- **Python permissions** stay as they were: the plugin process keeps the grants the user gave the plugin. An app gets nothing more.

**Installing.** "Install as app" is in the menu at the top of the plugin's window and on its plugin page. Plugin code can't install itself: only the user can, from Llama Run's own controls. When a plugin with `app` is installed through `plugins.install` (Plugin Creator's "an app for X"), the install card has a ticked "Install as an app" box and the app permissions, so the user answers once. A plugin built as an app should declare `app`, make its window with `app=True`, and keep everything it needs local.

**Its actions.** The plugin's `actions` appear on the app's taskbar button when it is right-clicked (its jump list, up to 10). Each one runs that action, starting the plugin first if it isn't running, without opening the window unless the action does. The list follows the actions when the plugin updates.

**Its icon.** `app.icon`, else `icon.png`. A plugin with neither gets its initial, in white on a colour picked from its id, rather than Llama Run's icon. Installed apps also appear in Llama Run's tray flyout and at the top of the Plugins page.

**Removing.** "Remove app" on the window's menu or the plugin page deletes the shortcuts and keeps the plugin. Uninstalling the plugin removes its app too, and uninstalling Llama Run deletes every app shortcut it wrote. Llama Run only deletes shortcut files it wrote that still open that app. If a file of the same name already exists and belongs to something else, Llama Run leaves it and names its shortcut "Name (Llama Run)".

**On your other computers.** With sync on, a marketplace plugin installed as an app is marked as an app on your account, never copied as shortcuts. Your other computer installs the plugin with nothing granted, as for any synced plugin, and once it runs there asks once: "Install it as an app here too?" Only a yes writes shortcuts there. Removing the app on one computer doesn't remove it on another, and plugins built on one computer stay there.

**Under the hood.** Shortcuts run Llama Run with `--plugin-app=<plugin id>` (jump-list tasks add `--plugin-action=<action>`) and carry an AppUserModelID of `com.krishbaidya.llamarun.app.<id>`, which the window uses too. A second launch goes to the running Llama Run. For testing, `LLAMARUN_SHORTCUTS_DIR` puts the shortcuts in `<dir>/Start Menu` and `<dir>/Desktop` instead of the real ones. Shortcuts made with `LLAMARUN_USER_DATA` set carry `--llamarun-user-data=<profile>`, so they open that profile and not the user's own.

### The chat window and Settings (SDK 1.6)

Plugins can add to the chat window and to Settings, not just open windows of their own. Each surface has its own permission, and everything a plugin added goes away when it stops.

| Surface | Call | Permission |
| --- | --- | --- |
| Code blocks it draws in replies | `ui.add_renderer(language, render, label=)` | `renderers` |
| Buttons on messages, in the chat box, in the sidebar | `ui.add_button(where, label, on_click, icon=, tooltip=, id=)` | `buttons` |
| The card for calls of its own tools | `ui.add_tool_card(tool, render)` | `tools` |
| Small items next to the chat box | `ui.status_item(text, icon=, tooltip=, on_click=, id=)` | `statusbar` |
| Pages of its own in Settings | `ui.settings_page(title, view, icon=, id=)` | `pages` |
| Entries in the attach menu | `ui.add_attachment_source(label, provide, icon=, id=)` | `attachments` |

Each has a matching `remove_…` (`item.remove()` and `page.remove()` for status items and pages). Icons are Lucide names such as `"languages"` or `"refresh-cw"`.

**Code blocks.** `render(code)` returns HTML for a fenced block of that language in a reply. It shows like an ```` ```html ```` block: in a sandboxed frame (scripts on, no access to the app) that grows to fit, with the source, copy and expand on hover. Return `None` to leave the block as code. A block that is still streaming is drawn once it stops changing, and each text is drawn once. One plugin owns a language; `html`, `svg`, `mermaid` and `xml` stay the app's. Models only write such blocks if they know about them, so say so with `chats.set_context`:

```python
import json
from llamarun import chats, ui

def chart(code: str) -> str:
    points = json.loads(code)
    bars = "".join(f'<div style="height:{v}px;width:18px;background:#7c3aed"></div>' for v in points)
    return f'<div style="display:flex;gap:4px;align-items:end;padding:12px">{bars}</div>'

ui.add_renderer("chart", chart, label="Chart")
chats.set_context("To draw a bar chart, write a ```chart block holding a JSON list of numbers.")
```

**Buttons.** `where` is `"message"` (under every message, next to Copy), `"composer"` (the chat box's toolbar) or `"sidebar"` (above Settings in the chat list). Message and composer buttons with an icon show only the icon. `on_click(ctx)` gets a `ButtonContext`: `where`, `chat_id` (`None` before the chat exists), and `message_id`, `message_text` and `role` for message buttons or `draft` (what is typed) for composer buttons. A composer button can return text, which is added to the chat box. Everything else is up to the plugin: post a message, open a panel, send the text to a model.

```python
def translate(ctx: ui.ButtonContext) -> None:
    english = llm.generate(f"Translate to English:\n\n{ctx.message_text}")
    chats.post(english, chat_id=ctx.chat_id)

ui.add_button("message", "Translate", translate, icon="languages")
ui.add_button("composer", "Signature", lambda ctx: "\n\n-- Sam", icon="pen-line")
```

**Tool cards.** `render(call)` gets a `ToolCall` (`tool`, `arguments`, `result`, and `status`: `"running"`, `"done"` or `"error"`) and returns HTML for the card, or `None` for the usual one. It's called again as the call runs and finishes. The card keeps its header; clicking it still shows the raw input and result. A plugin can only draw the cards of tools it offers itself.

```python
class Weather(llamarun.Plugin):
    def on_load(self):
        ui.add_tool_card("get_forecast", self.card)

    @llamarun.tool
    def get_forecast(self, city: str) -> str:
        """Weather forecast for a city."""
        return json.dumps({"city": city, "high": 21, "sky": "sunny"})

    def card(self, call: ui.ToolCall):
        if call.status != "done":
            return f"<p style='font:13px system-ui;padding:8px'>Looking up {call.arguments.get('city')}…</p>"
        w = json.loads(call.result)
        return f"<div style='font:13px system-ui;padding:8px'>☀️ <b>{w['city']}</b> {w['high']}°</div>"
```

**Status items.** `ui.status_item(...)` shows the item right away and returns a `StatusItem`. Change it with `item.update(text=, icon=, tooltip=, on_click=)`; with `on_click` it's a button. Keep the text to a few words.

```python
inbox = ui.status_item("Checking…", icon="mail")
inbox.update(text=f"{count} unread", on_click=lambda: ui.panel("Inbox", view=InboxView()).show())
```

**Settings pages.** A page is a `ui.View`, drawn with the app's own components the way a [Python panel](#panels-built-in-python) is, under "From plugins" in Settings' sidebar. It updates in place when the view calls `set_state`. Unlike [`ui.settings`](#settings-page) it saves nothing for you: it's for accounts, lists, status and anything else that isn't a form of settings.

```python
class Accounts(ui.View):
    def __init__(self):
        super().__init__(accounts=storage.get("accounts", []))

    def render(self):
        return ui.Column(
            ui.List([ui.Text(a) for a in self.state["accounts"]]),
            ui.Input("name", placeholder="Account name"),
            ui.Button("Add", on_click=lambda values: self.set_state(accounts=self.state["accounts"] + [values["name"]])),
        )

ui.settings_page("Accounts", Accounts(), icon="users")
```

**Attachment sources.** Once a plugin adds one, the chat box's paperclip opens a menu: the usual file picker, then the plugins' entries. `provide(ctx)` gets an `AttachContext` (`chat_id`) and returns what to attach: a `ui.Attachment`, a file path, or a list of up to 10. `ui.Attachment(name, text=...)` attaches text; `ui.Attachment(name, data=bytes, mime_type=...)` and `ui.Attachment.from_file(path)` attach bytes, which are read the way picked files are (images, PDFs, Word files, text). Return `None` or `[]` to attach nothing. Reading files outside the plugin's own folders needs `filesystem`.

```python
def todays_notes(ctx: ui.AttachContext):
    path = app.get_data_dir() / "notes" / f"{date.today()}.md"
    return path if path.exists() else ui.Attachment("notes.md", text="(no notes today)")

ui.add_attachment_source("Today's notes", todays_notes, icon="notebook")
```

Callbacks run on the plugin's thread pool, like panel events, and an exception shows the user an error. Drawing a block or a card has 30 seconds; a click has 5 minutes, so a button can ask the user something with a dialog first.

### The overlay (SDK 1.10)

The overlay is where people type to Llama Run from anywhere. A plugin with the `search` permission can show results under its input box while the user types, the way a keystroke launcher does, drawn with the app's own components:

```python
from llamarun import ui

def search(text: str) -> list[ui.SearchResult]:
    hits = [app for app in APPS if text.lower() in app.name.lower()]
    return [
        ui.SearchResult(app.name, subtitle="App", icon="app-window", score=80,
                        primary=app.name.lower() == text.lower(), on_select=lambda app=app: app.launch())
        for app in hits
    ]

ui.add_search_provider(search, label="Apps")
```

- `search(text)` gets what is typed so far, on every pause in typing, and returns up to 20 results (or `None`). Text that starts with `/` is a command and is never sent. Answer from memory, such as an index you keep up to date in a background thread: Llama Run waits about a second and drops late or failed answers.
- `SearchResult(title, subtitle="", icon=None, image=None, on_select=None, primary=False, score=0)`. `icon` is a Lucide name. `image` is a data URL (`ui.image_file(path)`) drawn instead of the icon. Results from every plugin are sorted by `score`, highest first.
- Results show only while no conversation is open in the overlay. Enter still asks the model unless the user picks a result with the arrow keys or a click. If the top result has `primary=True`, it is preselected, so Enter runs it. Use `primary` only for confident matches, such as an app's exact name or a sum. Never set it when the text reads like a question.
- `on_select()` runs when the result is picked, with up to 5 minutes to finish (it can show a dialog first). By default the overlay then hides. If it returns a `str`, the overlay puts that text in its input box and stays open, which suits narrowing a search ("f " + text).
- `ui.remove_search_provider(id)` takes one away. Providers go when the plugin stops.

Quick Launch, in [`plugins/quick_launch`](../plugins/quick_launch), uses this for apps, a calculator, files, web searches, windows, system commands, clipboard history, shell commands and web addresses.

## Updates, versions and improvements (SDK 1.7)

### Updates from the marketplace

Installed plugins are checked against the marketplace a minute after launch and then daily. A plugin the marketplace marks **verified** updates itself when its new version asks for no permission the user hasn't already given; anything else (an unverified plugin, new permissions, a version the model changed here) shows **Update available** in Settings › Plugins and goes through the usual permission review. Users can turn automatic updates off on the same page.

Every download is checked against the SHA-256 the marketplace lists, and the checked bytes are what installs. Automatic updates also need a signature: the listing's `publisherKey` (a base64 Ed25519 public key) and, on each version, a `signature` of this statement (earlier builds signed the .zip itself; those signatures no longer verify):

```
llamarun-plugin-v1
id=<plugin id>
version=<version>
min=<minVersion, or empty>
sha256=<hex SHA-256 of the .zip>
```

The key is remembered at first install, so later versions signed with a different key, or not signed at all, are refused. `minVersion` (optional, signed) is the lowest version that may ever be installed after this one: once a version with `minVersion` installs, older builds are refused even if they're signed, so a flawed old release can't be served again. A plugin without a key can still be installed by hand after the permission review, but never updates by itself. To sign a release:

```python
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import base64, hashlib, pathlib
key = Ed25519PrivateKey.from_private_bytes(pathlib.Path("publisher.key").read_bytes())
zip_sha = hashlib.sha256(pathlib.Path("my_plugin.zip").read_bytes()).hexdigest()
statement = f"llamarun-plugin-v1\nid=my_plugin\nversion=1.2.0\nmin=1.1.0\nsha256={zip_sha}"
print(base64.b64encode(key.sign(statement.encode())).decode())
```

Plugins that ship inside Llama Run are refreshed when an app update brings a newer version, including ones Llama Run changed. After any update, what Llama Run had changed is either carried over (a change you asked for in your own words is grown again on the new version) or listed under **Changes** as not carried over; a setting whose new default is your value shows **Built in since x.y**.

### Earlier versions

Whenever one version replaces another (an update, a refresh, an improvement), the old one is kept in `PluginVersions/<id>/<version>` (the last three). A plugin's page in Settings lists them under **Earlier versions**; going back is one click. A version that fails to load right after an update or an improvement is rolled back on its own. Your plugin's data folder isn't touched, so keep its format readable by the previous version.

### The health log

The host records each plugin's failures in `PluginHealth/<id>.json`: crashes, failed loads, hooks and tools that threw, and messages it logged at error level (`self.log.error`). It holds the last 50 for the installed version and starts over when the version changes. Settings shows how many there were today, and the plugin's page lists them.

### Plugins that improve themselves

Llama Run's model has two tools for installed plugins: `plugin_source` reads a plugin's files, its permissions and its health log, and `plugin_evolve` proposes a new version: the complete new contents of the files it changes. The app stages the change in a copy, bumps the patch version (unless the model chose a higher one), checks every Python file parses (nothing the model wrote runs before the user approves it), then shows the user the diff. Once applied, it runs in the plugin's sandbox with the plugin's permissions. Nothing changes until they apply it. New permissions stay off until the user turns them on; `entry.module` can't change, since it names the plugin's data folder.

So that a plugin can be improved well: keep its code readable in a few files, expose what people may want to change as settings, and log failures with enough detail to act on. Plugins linked for development are never changed this way; their source folder is the only copy.

### Declared settings (SDK 1.8)

Settings a plugin declares in `plugin.json` are typed and bounded, appear on its page without any code, and can be read from the start with `llamarun.settings.get(name)` (react to changes with `@llamarun.settings.on_change`, as with `ui.settings()`):

```json
"tunables": {
  "wait_seconds": {
    "type": "number", "default": 8, "min": 2, "max": 30, "step": 4,
    "label": "Seconds to wait for the language server",
    "autonomous": true, "raise_on": ["LspTimeout", "LspEmptyResult"]
  }
}
```

`type` is `integer`, `number` or `boolean`; numbers need `min` and `max`, and saved values are kept within them. With `"autonomous": true` (and a `step` and `raise_on`), Llama Run may move the setting a step toward `max` by itself when failures of those types keep happening (three in a day), even in plugins it never changes the code of. The user sees one line in chat with Undo, and the move is listed under **Changes**. Report those failures with `app.report_failure`:

```python
llamarun.app.report_failure("LspTimeout", "pyright sent nothing within 8 s")
```

`kind` is a short name (letters, digits and `_`); it's what `raise_on` matches. Like an exception, it goes into the health log, but no traceback is needed.

## Working with other plugins

Plugins can't import each other, because each runs in its own process. They work together through the app, and only with plugins they declare under `dependencies`. That declaration is the permission, and it also makes dependencies load (and hook) first. A missing or too-old dependency shows on the plugin's card.

### Services

```python
# provider (module "ui_showcase")
class Showcase(llamarun.Plugin):
    @llamarun.expose                      # or @llamarun.expose(name="add")
    def add_note(self, text: str) -> int: ...

# consumer, with "dependencies": {"ui_showcase": ">=1.0"}
count = llamarun.plugins.get("ui_showcase").add_note("from another plugin")
llamarun.plugins.available()              # your dependencies, whether they run, and what they expose
```

Arguments and return values must be JSON-serialisable. Errors come back as `PluginError`, and calls time out after 60 s (`plugins.get(module, timeout=…)`). Inside an exposed method, `llamarun.plugins.caller()` says who called it: `"app"` for Llama Run itself, or the calling plugin's module. A service only Llama Run should use (one that spends your plugin's model allowance, say) can refuse other callers.

### Events

```python
llamarun.events.publish("note_added", {"text": text})      # delivered as "ui_showcase.note_added"

class Listener(llamarun.Plugin):
    @llamarun.events.subscribe("ui_showcase.*")
    def on_showcase(self, data, event):                    # event.topic, event.source
        ...

off = llamarun.events.on("ui_showcase.note_added", handler)   # at runtime; off() unsubscribes
```

### Shared state

Each plugin owns a key/value namespace named after its module. It lives in the app and is saved to `PluginData/_shared/<module>.json`. The owner can always write to it. Dependents can read it, and they can write if the owner lists them in `"shared": {"writers": [...]}` (or `["*"]`).

```python
stats = llamarun.shared.namespace("stats")               # your own namespace if omitted
stats.get("prompts", 0)
stats.update("prompts", lambda n: (n or 0) + 1)          # atomic across plugins (compare-and-set with retries)
stats.set("last", "hi", if_version=3)                    # raises shared.ConflictError if it changed
stats.watch("prompts", lambda value, key: ...)           # called when anyone changes it
```

`storage` is the plugin's private store, and nobody else can read it.

## API

### `llamarun.app`

```python
app.get_version() -> str
app.get_data_dir() -> Path                         # PluginData/<plugin id>, survives updates
app.notify(title: str, message: str) -> None       # OS notification
app.log(level: "debug"|"info"|"warning"|"error", message: str) -> None
app.report_failure(kind: str, detail: str = "") -> None   # SDK 1.8: a failure without an exception
app.open_url(url: str) -> None                     # http(s)/mailto in the browser; your own calls and the model's need "network"
app.open_path(path) -> None                        # with the default app; your own calls: data folder only without "filesystem" (after links), anything but folders, documents, images and media needs "subprocess"; without "network", anything but folders, images, audio, video and plain text opens in the viewer
app.show_file(path) -> None                        # in LlamaRun's offline viewer (text, images, media, SVG, HTML with scripts off); no permission needed
app.list_apps(refresh: bool = False) -> list       # SDK 1.11: the Start menu's apps, [{"name", "app_id"}]
app.launch_app(app_id: str, args: str = "") -> None          # SDK 1.11: a Start menu app, or a program by path
app.run_in_terminal(command: str, shell: str = "powershell") -> None   # SDK 1.11: in a terminal window ("cmd" too)
app.system_action(action: str) -> None             # SDK 1.11: lock, sleep, hibernate, signout, restart, shutdown
app.open_settings(page: str = "") -> None          # SDK 1.11: a Windows Settings page by its ms-settings: name
app.list_windows() -> list                         # SDK 1.11: open windows, [{"hwnd", "title", "process", "path"}]
app.focus_window(hwnd: int, title: str = "") -> None   # SDK 1.11: bring one to the front
app.clipboard_sequence() -> int                    # SDK 1.11: changes whenever anything is copied
app.read_clipboard() -> str | None                 # SDK 1.11: None when there's no text or it's marked private
app.write_clipboard(text: str) -> bool             # SDK 1.11
app.paste(text: str) -> None                       # SDK 1.11: copy, then Ctrl+V once your call has returned
app.empty_recycle_bin() -> None                    # SDK 1.11: Windows asks first
app.shell_icon(target, size: int = 48) -> bytes | None   # SDK 1.11: Explorer's icon for a path or shell:AppsFolder\<app id>, as PNG
app.add_shortcut(accelerator: str, callback, *, id: str = "") -> None   # SDK 1.2
app.remove_shortcut(id: str) -> None
```

**Opening and running things is Llama Run's (SDK 1.11).** The calls above that open or start something are done by Llama Run, and who started the work your code is doing decides what happens, never your plugin:

- **The user** picked your overlay result or typed your /command: it runs. Restart, shut down and sign out still confirm.
- **The model** called your tool: folders, documents and media (images, audio, video, PDF, plain text, Office files that can't hold macros, HTML), http(s) and mailto links, and Start menu apps without arguments open. Without `network`, links are refused and documents whose apps could reach the internet show in LlamaRun's viewer, as for your own calls. Programs, scripts, macro-enabled Office files, shortcuts outside the Start menu, unknown file types, other links and network paths ask the user every time, with no "always". Terminal commands are approved like the model's own `run_command`. Lock runs; the other power actions ask.
- **Your plugin on its own** (a timer, a thread you started): your permissions decide, as before. Starting apps, terminals, power actions and Settings pages then needs `subprocess`.

The Windows calls plugins used to make with `ctypes` (`native`) go the same way: the user's pick runs; the model may list windows, and is asked every time before it reads or changes the clipboard, pastes, switches windows or empties the Recycle Bin; your plugin on its own needs `clipboard`, `windows`, or `filesystem` for the Recycle Bin. `shell_icon` only draws a picture and never asks (an icon of a file outside your data folder needs `filesystem`).

Llama Run tags each call it makes into your plugin and the SDK sends the tag back with these calls while you handle it; you can't set it yourself. Each raises `PluginError` when it is refused or the user says no: from a tool, let it reach the model (or raise `ToolError` with its message).

`add_shortcut` registers a global shortcut, such as `"CommandOrControl+Alt+Space"` (Electron's [accelerator syntax](https://www.electronjs.org/docs/latest/api/accelerator)). `callback()` runs on a worker thread whenever it's pressed, even when LlamaRun isn't focused. Adding the same `id` again replaces the shortcut, which suits one the user picks in settings. It raises `PluginError` if the shortcut is invalid or already taken, including by LlamaRun's own overlay shortcut. Shortcuts are removed when the plugin stops. Global shortcuts take the key combination away from every other app, so let users change or turn off yours.

Log lines go to `debug.log` in your plugin's data folder (rotated at 1 MB) and to the app's `logs/plugins.log`. `debug` lines are only written in development builds.

### `llamarun.llm` (needs `llm`)

```python
llm.get_selected_model() -> str
llm.get_available_models() -> list[str]                # cloud models + local Ollama models
llm.generate(prompt: str, *, model: str | None = None, system: str | None = None,
             think: bool | None = None, on_token: Callable[[str], None] | None = None) -> str
```

`generate` runs **headlessly**: nothing appears in a chat, and plugin hooks are *not* fired, so it's safe to call from inside a hook. It sends only what you give it, with the model's full context window (as chats get), so it is the cheap way to ask a model for something. `chats.send` runs a whole chat turn instead, with the user's memories, skills and what other plugins add.

SDK 1.10 adds three options:
- `system`: instructions for this request, sent as its system message.
- `think`: `False` turns a thinking model's reasoning off (a cloud model thinks at its lowest level), `True` turns it on. Left out, the model's default from Model settings applies. Turning it off makes structured answers, such as JSON, many times faster on local thinking models.
- `on_token`: gets the reply as it streams, on a worker thread.

On an older Llama Run these options don't exist, so a plugin that should still run there checks first: `"think" in inspect.signature(llm.generate).parameters`.

### `llamarun.chats` (needs `chats`)

SDK 1.2. Sends a message as if the user typed it, and waits for the reply. The turn goes through the whole chat pipeline:
- the chat's history;
- the user's MCP tools, if the plugin also has `mcp`;
- other plugins' hooks.

It shows up live in the chat window, with the message marked as sent by your plugin.

```python
chats.send(text, *, chat_id=None, model=None, instructions=None, tools=True, save=True, voice=False,
           on_token=None, on_tool=None, on_start=None) -> ChatReply
chats.cancel(chat_id) -> None
chats.list() -> list[ChatSummary]       # saved chats, newest first
chats.get(chat_id) -> dict | None       # the chat with its messages
chats.open(chat_id) -> None             # show it in the chat window
```

- `chat_id=None` starts a new chat; pass `reply.chat_id` to continue it.
- `instructions` apply to this reply only. They aren't shown in the chat or kept in its history, so the conversation still reads naturally when the user carries on typing. Use them for things like "your answer is read aloud".
- `save=False` keeps a new chat in memory only: it's never listed or written to disk, but follow-ups with its id still work while the plugin runs.
- `voice=True` shows the message as spoken (a microphone label) rather than sent.
- The reply streams to `on_token`. `on_tool` gets a `ToolUse(name, server)` for each MCP tool call. `on_start(chat_id)` fires as soon as the chat exists, so you can open or cancel it while the reply is still coming. Callbacks run on a worker thread, in order.
- `ChatReply` has `chat_id`, `message_id`, `text`, `status` (`"done"`, `"error"` or `"cancelled"`), `error`, `model` and `tools`. Model errors come back as `status == "error"` rather than an exception.

`send` blocks until the reply is finished, so call it from a worker thread. `cancel` is how another thread stops it early.

```python
from llamarun import chats

reply = chats.send("Summarise my unread email", on_token=lambda t: print(t, end=""))
chats.open(reply.chat_id)
```

### Shaping the chat (SDK 1.4)

Plugins can do more than answer through a model: they can add commands to the chat box, post their own rich messages, and feed live context into every turn.

```python
from llamarun import chats

class Weather(llamarun.Plugin):
    def on_load(self):
        # Typing "/weather Pune" calls this instead of a model; the returned Markdown is the reply.
        chats.add_command("weather", self.weather, description="Current weather", args="[city]")
        # Every message the user's models see now starts with this block (refresh it whenever you like).
        chats.set_context("The user is in Pune, India. Local time is shown in IST.", key="location")

    def weather(self, args: str, chat_id: str) -> str:
        city = args or "Pune"
        return f"### {city}\n**31°C**, clear skies\n\n```html\n<div style='font:600 40px system-ui'>☀️ 31°C</div>\n```"
```

- `chats.post(text, chat_id=None, images=[...], open=False)` adds a message from your plugin to a chat, without a model. Markdown renders as usual, and a fenced ```` ```html ```` (or ```` ```svg ````) block shows as a live, sandboxed preview with a Code toggle. `images` are data URLs (`ui.image_file(path)` makes one). Needs `commands` or `chats`.
- `chats.add_command(name, handler, description="", args="")` adds `/name`. The handler gets the text after the command and the chat id, and may return Markdown to post. Names are letters, digits, `-` and `_`. `/compact` and `/new` are built in. Needs `commands`.
- `chats.set_context(text, key="default")` / `chats.clear_context(key=None)` add instructions or live facts (the active window, today's meetings, the song playing) to every turn, up to 4,000 characters per block. They are labelled with your plugin's name. Needs `context`.
- `chats.compact(chat_id, instructions="")` summarises a chat's older messages, like `/compact`. Needs `chats`.
- Commands, context and themes are removed when the plugin stops.

### `llamarun.memory` (needs `memory`)

What the AI remembers about the user: short facts the model sees on every message, which it adds and corrects itself. Users manage them in Settings → Memory.

```python
memory.list() -> list[Memory]      # id, text, source ("user", "model" or a plugin name), created_at, updated_at
memory.add(text) -> Memory          # up to 500 characters; saving the same fact twice keeps one
memory.update(id, text) -> Memory
memory.delete(id) -> bool
```

### `llamarun.usage` (needs `usage`, SDK 1.5)

```python
from llamarun import usage

for day in usage.days(30):          # oldest first, up to 90 days
    for model, t in day.models.items():
        print(day.day, model, t.input_tokens, t.output_tokens, t.cached_input_tokens, t.reasoning_tokens, t.requests)
```

### `llamarun.skills` (needs `skills`)

Skills are folders with a `SKILL.md`, the format Claude uses. Models load a skill when a request fits it and can run its Python scripts (the user is asked first).

```python
skills.list() -> list[dict]          # id, name, description, enabled, scripts, files, source
skills.install(source) -> list[dict] # a GitHub/GitLab/git/.zip/SKILL.md link, a .zip or a folder; the user confirms first
```

### Themes (needs `appearance`)

`app.set_theme(css)` restyles the overlay, chat and settings windows; `app.clear_theme()` removes it. The UI is built on CSS variables, so a theme is usually a few lines:

```python
app.set_theme(":root, .dark { --primary: oklch(0.72 0.19 150); --radius: 0.4rem }")
```

### `llamarun.storage`

Private JSON key/value store at `storage.json` in your plugin's data folder. It's outside the plugin folder, so it survives updates.

```python
storage.get(key, default=None)
storage.set(key, value)      # value must be JSON-serialisable
storage.delete(key)
storage.clear()
```

### `llamarun.mcp` (needs `mcp`)

```python
mcp.list_tools() -> list[McpToolInfo]      # name, description, server, input_schema
mcp.call_tool(tool_name: str, arguments: dict) -> dict   # {"content": [...], "isError": bool}
```

### Tools for your models (needs `tools`)

SDK 1.3. Mark methods with `@llamarun.tool` and every chat model can call them, alongside the user's MCP tools:

```python
class DiceRoller(llamarun.Plugin):
    @llamarun.tool
    def roll_dice(self, sides: int = 6, count: int = 1) -> dict:
        """Roll dice.

        Args:
            sides: Faces on each die.
            count: How many dice, 1 to 100.
        """
        if not 1 <= count <= 100:
            raise llamarun.ToolError("Roll between 1 and 100 dice.")
        rolls = [random.randint(1, sides) for _ in range(count)]
        return {"rolls": rolls, "total": sum(rolls)}
```

- The description is the docstring's first paragraph, and parameter descriptions come from its `Args:` section. The input schema comes from the type hints: `str`, `int`, `float`, `bool`, `list[...]`, `dict`, `Optional[...]` and `Literal[...]`. Parameters without a default are required.
- `@llamarun.tool(name=..., description=..., parameters={...JSON Schema...})` overrides any of them. Names are 1 to 64 letters, digits, `_` or `-`.
- Like MCP tools, the model's first call to each tool asks the user, who can allow it once or always (SDK 1.11). `@llamarun.tool(always_ask=True)` makes a tool ask on every call with no "always", for tools that share something private or can't be undone. Nothing a plugin declares makes a tool ask less. In routines a tool that would ask is refused.
- A returned string goes to the model as is; anything else as JSON. Raise `llamarun.ToolError(message)` to report a failure the model should explain. Other exceptions are reported to the model and logged.
- Tools run on the plugin's worker threads with its own permissions. They can block, for example on a dialog, for up to 15 minutes.
- In chats, tools show the plugin's name like an MCP server's. A tool whose name an MCP tool, or a plugin earlier in load order, already uses is not offered; a warning is logged.
- Turns sent with `chats.send` include plugin tools only if the sending plugin has `mcp`, as for MCP tools.

### Installing MCP servers and plugins (needs `install`)

SDK 1.3. Adding a server or installing a plugin always shows a Llama Run dialog listing exactly what will run or which permissions are asked for. The plugin only supplies a `reason`. The calls block until the user answers and return `None` if they decline.

```python
mcp.search_directory(query="", cursor=None) -> DirectoryPage   # .servers, .next_cursor (also with "mcp")
mcp.get_directory_server(server_id) -> DirectoryServer         # name, description, config {command, args, url, env}, installed…
mcp.list_servers() -> list[McpServer]                          # name, state, tool_count, error (also with "mcp")
mcp.add_server(name=None, *, directory_id=None, command=None, args=None, env=None, url=None, reason="") -> McpServer | None

plugins.installed() -> list[InstalledPlugin]                   # id, name, module, state, error, tools, granted
plugins.install(folder, *, reason="", prompt="") -> InstalledPlugin | None
plugins.search_marketplace(query) -> MarketplaceResults         # available=False when it can't be reached
```

- `add_server` lets the user type the server's environment variables (API keys) into the dialog, so plugins and models never see them. It returns once the server has tried to connect; check `state` and `error`. New MCP tools reach the model from the next message.
- `install` takes a folder inside your data folder, unless you also have `filesystem`. A folder with the same name as an installed plugin updates it, and the dialog says so. Dev-linked plugins and your own plugin can't be replaced. Only the installed plugin is started; other plugins keep running.

### Also

`llamarun.ui`, `llamarun.settings`, `llamarun.plugins` / `llamarun.expose`, `llamarun.events`, `llamarun.shared` and `llamarun.permissions` are described in the sections above.

### Errors

Every host call raises `llamarun.PluginError` on failure, for example an unknown MCP tool, no network, or a missing permission. The sandbox raises `PermissionError`.

## Dependencies

If your plugin folder contains `requirements.txt`, LlamaRun installs it into `<plugin>/.deps/` at install time with the bundled pip, and adds that folder to `sys.path`. Only **prebuilt wheels** are accepted (`--only-binary=:all:`), so installing a plugin never runs a package's build scripts. Use packages that publish wheels for CPython 3.13 on the user's platform. Native wheels import without the `native` permission; `native` is only needed for ctypes.

## Development workflow

- **Link instead of install:** **Install from Disk → Link folder for development** runs the plugin from your source folder.
  - Saving a `.py` file or `plugin.json` restarts just that plugin.
  - Saving a `.tsx`/`.ts`/`.css` file recompiles open panels and reloads them.
  - Removing a linked plugin only unlinks it; your folder is left alone.
- **Autocomplete:**
  - For Python, run `pip install -e sdk/python` in your editor's environment. The package ships `py.typed`.
  - For TSX, see [`sdk/ts`](../sdk/ts).
- **Unit tests without the app:** `import llamarun` works outside LlamaRun.
  - `storage` writes to `./.llamarun_data/<name>/`.
  - `settings` uses the declared defaults.
  - UI calls and host calls raise `PluginError`, unless you install a fake transport:

  ```python
  from llamarun import _rpc
  _rpc.set_transport(lambda method, params: {"llm.generate": "fake"}.get(method),
                     lambda method, params: print("notify", method, params))
  ```

- **Seeing what went wrong:**
  - The plugin's page shows load errors, crashes, and permissions the sandbox refused.
  - In development builds (`npm run dev`), tracebacks go in full to `debug.log` and the terminal. An exception in a UI callback also shows as a toast.

## Migrating from SDK 1.0

1. Set `"sdk_version": "1.1"` (`"1.2"` to use `chats` and shortcuts, `"1.3"` for tools and installing) and list `"permissions"`. Run the plugin, then add whatever the sandbox reports as blocked.
2. Replace tkinter windows with `ui.hud`, `ui.panel` or the dialogs. Replace config files you asked users to edit with `ui.settings`, and import the old file once in `on_load`.
3. Plugins no longer share a process. To call another plugin, list it under `dependencies` and use `plugins.get()`, events or shared state instead of module globals.
4. `start_thread` is optional now, and `app.get_data_dir()` is always available.

Plugins that aren't migrated keep working as "Full access" plugins, each in its own process.

## How it works

For each enabled plugin, the app starts `python -I -X utf8 -B -u plugin_host.py --plugin <folder> --data <PluginData/plugin id> --grants …` with the bundled interpreter. The processes talk to the app with newline-delimited JSON-RPC 2.0 over stdin/stdout:

- The app calls `plugin.load`, `events.before_text_generation`, `ui.event`, `services.call`, `settings.changed`, and so on.
- Plugin code calls the app for `llm.*`, `mcp.*`, `app.*`, `ui.dialog`, `settings.*`, `services.*` and `shared.*`.
- UI updates are notifications: `ui.hud`, `ui.toast`, `ui.panel.open`, `ui.render` and `ui.state`. In SDK 1.9 `ui.panel.open` can carry `"app": true`, `ui.panel.top` asks to keep an app window on top, and `ui.badge` (`{"count": n}`) sets the app's taskbar badge.
- Opening an installed app (SDK 1.9) sends the plugin `app.open` with `{"hint": {"tsx", "title", "action"}, "action"}`: what opened as the app before and `app.action`. The plugin shows its window, and the first panel it opens then becomes the app window.
- The chat window's surfaces (SDK 1.6) are registered with requests (`renderers.register`, `buttons.register`, `toolcards.register`, `statusbar.set`, `pages.register`, `attachments.register`) so a missing permission raises in the plugin. The app asks the plugin back with `ui.render_block`, `ui.render_card`, `ui.button`, `ui.status_click` and `ui.attach`; Settings pages get `ui.event` like panels.

`print()` output goes to stderr and ends up in `plugins.log`. The main process routes everything between plugins and checks every call against the caller's grants and dependencies.
