# Example plugins

| Plugin | What it shows |
| --- | --- |
| `ui_showcase` | Every kind of plugin UI: settings, a status HUD, dialogs, toasts, a Python panel and a TSX panel. |
| `chat_studio` | Plugins in the chat window: buttons, code blocks the plugin draws, status items and attach-menu entries. |
| `prompt_logger` | Message hooks. |
| `usage_charts` | npm libraries in a TSX panel (SDK 1.10): your token usage drawn with **recharts**. Needs the `usage` permission. |
| `studio_3d` | A 3D scene with **three.js, react-three-fiber and drei**, which your model can lay out from a description. |
| `sql_playground` | **SQLite compiled to WebAssembly** (sql.js) with a **CodeMirror** editor, and SQL written by your model from a question. |
| `fps_arena` | **Stillglass Relay**, a 3D first-person arena game with Rapier physics, model-designed missions and an enemy commander that adapts between waves. |

## Trying the npm examples
The last three bundle packages from npm, so install them first:

```
cd examples/plugins/studio_3d
npm install --omit=dev
```

Then add it in Settings → Plugins → Install from Disk → Plugin folder… (or Link folder for development…, to edit it live). Each also has a `tsconfig.json` that extends the SDK preset, so your editor gets full types after a plain `npm install` (with dev dependencies).

They run in the usual panel sandbox: no network, no Node.js. sql.js loads its `.wasm` from a data URL bundled into the panel, and drei's helpers that would download things (environment maps, fonts) aren't used.
