# Edith for LlamaRun

A voice assistant that lives in LlamaRun. Say **"Edith"** and your question in one breath ("Edith, what's on my calendar today?"), or press **Ctrl+Alt+Space**. She answers out loud as the reply streams in, can use your **MCP tools**, and keeps every conversation in **Chats**, where you can read it or carry on typing.

Edith replaces the Jarvis sample. The main differences:

| | Jarvis | Edith |
|---|---|---|
| Waking up | "Hey Jarvis" (a fixed wake-word model) | Her name, **any name you choose**, with the question in the same breath; or a global shortcut |
| Answers | `llm.generate`, spoken once finished | The app's chat pipeline, **spoken sentence by sentence while it streams** |
| MCP tools | No | Yes: your servers, like in chat, with the tool shown on the status card |
| History | Kept in the plugin, lost on restart | **A chat per conversation** in LlamaRun's Chats, marked as spoken |
| Long tool runs | n/a | At the tool-call limit she says so; say "continue" and she picks up where she stopped |

Your audio never leaves your computer. Whisper and the voice detector run locally. The transcribed text goes to your model the same way a typed message would: to Ollama, or through LlamaRun's server for a cloud model.

## Install

Edith needs LlamaRun with plugin SDK 1.2 or newer.

1. In LlamaRun, open **Settings → Plugins → Install from Disk** and pick this `edith` folder.
2. Review the permissions and choose **Install**:
   - **Chat with your models in your chats**, to ask questions and keep the conversations.
   - **Use your MCP tools** (optional), so she can use your MCP servers. Without it she still answers, without tools.
   - **Use your AI models**, to list models on her settings page.
   - **Internet access**, only to download her speech models the first time.
   - **Native code**, for the speech and audio libraries.
   - **Microphone**.
   - **Run programs**, used only on macOS and Linux for their built-in voices.
3. LlamaRun installs the Python packages from `requirements.txt` (about 275 MB).
4. On first start she downloads the voice detector (about 2 MB) and the Whisper model (about 150 MB) into `PluginData/edith_assistant/`. The status card shows the progress, then says she's listening.

Windows may ask about microphone access: Edith uses **Settings → Privacy & security → Microphone → Let desktop apps access your microphone**.

## Talking to her

| Say or do | What happens |
|---|---|
| "Edith, how far is the moon?" | She answers straight away, speaking as the reply arrives. |
| "Edith." … "how far is the moon?" | A chime after her name; then she listens for the question. |
| **Ctrl+Alt+Space** | Push to talk. Press again to finish early; press while she's talking to interrupt and ask something else. |
| A follow-up within 6 seconds | No name needed. It goes to the same chat, so "and Mars?" works. |
| "Edith" while she's talking or thinking | She stops and listens to you. |
| "Edith, open Blender and add a cube" | She uses your MCP tools. The card shows each tool (e.g. `blender-mcp › execute_blender_code`) and a soft tick plays. |
| "Continue" / "keep going" | After she hits the tool-call limit, she carries on without redoing anything. |
| "Show me the chat" | Opens the conversation in the chat window. Clicking the status card does the same. |
| "Start over" / "new conversation" | The next question starts a new chat. |
| "Stop" / "never mind" | Nothing further. |
| "Stop listening" | She turns the microphone off until you press the shortcut or use **Pause or resume listening**. |

A conversation is one chat. After 5 quiet minutes, the next question starts a new one. Spoken messages show **Spoken to Edith** under them in the chat window. The instructions that keep her answers short and speakable are sent with each question but aren't shown or saved, so you can carry on typing in the same chat and get normal answers.

Her **⋯** menu in Settings → Plugins has: **Talk to Edith**, **Stop Edith**, **Pause or resume listening**, **Open the conversation** and **Start a new conversation**.

## Settings

Her page in **Settings → Plugins → Edith** saves as you type. The model, instructions, tools, chats and timeout settings apply to the next question; the others restart her in the background, keeping the current conversation.

| Setting | Default | |
|---|---|---|
| Name | `Edith` | What to call her. Any name works. Pick something you don't say at the start of sentences to other people. |
| Push-to-talk shortcut | `CommandOrControl+Alt+Space` | Empty turns it off. A global shortcut takes the keys from every other app. |
| Custom wake word model | empty | An [openWakeWord](https://github.com/dscripka/openWakeWord) `.onnx` model in `PluginData/edith_assistant/models/`, used instead of listening for the name. |
| Custom model sensitivity | `0.5` | Only for a custom model. |
| Model | same as LlamaRun | |
| Use MCP tools | on | Needs the MCP permission. |
| Keep conversations in Chats | on | Off: conversations stay in memory only, never listed or saved. |
| Start a new conversation after | 5 minutes | |
| Instructions | *(voice style)* | Sent with each spoken question. `{name}` becomes her name. |
| Microphone | system default | Part of the device's name, or its index. |
| Silence that ends a question | 0.8 s | |
| Listen for a follow-up | 6 s | 0 turns follow-ups off. |
| Wait for a question | 6 s | After her name alone, or the shortcut. |
| Longest question | 20 s | |
| Speech recognition | `base.en` | `tiny.en` is faster; `small.en` more accurate; models without `.en` for other languages. |
| Language | `en` | Empty detects it. |
| Voice, Speed, Volume | system default | Part of a voice name, e.g. `Aria` or `Zira`. |
| Status card, position | on, bottom | |
| Chimes | on | |
| Notify answers | off | Problems are always shown. |

## How she hears her name

There's no ready-made wake-word model for "Edith", and training one takes hours of synthetic audio. Instead:

```
microphone (16 kHz, 80 ms frames)
   └─► Silero VAD cuts speech into phrases
          └─► each phrase with ≥ 0.4 s of speech: Whisper transcribes its first 3 s, primed with "Hey Edith."
                 └─► does it start with her name (after "hey", "ok"…)?  no → ignored, nothing shown
                        yes → the rest is the question  (or, if nothing follows, she listens for it)
                               └─► llamarun.chats.send(...)  →  tokens  →  sentence by sentence  →  speech
```

Whisper spells an unusual name inconsistently, so the name is matched loosely ("Edith", "Edie", "E-dith" all count). Only speech that starts with it counts: "I told Edith…" doesn't wake her. This costs more CPU than a wake-word model while people are talking near the microphone: one short Whisper run per phrase. With a custom openWakeWord model set, she uses that instead and Whisper only runs on questions.

| File | Purpose |
|---|---|
| `edith_assistant/plugin.py` | LlamaRun entry point: settings, shortcut, actions, commands, `chats.send` |
| `edith_assistant/assistant.py` | The idle → listening → busy state machine, name checks, streamed speech, interruptions |
| `edith_assistant/wake.py` | Finding her name at the start of a transcript |
| `edith_assistant/speech_text.py` | Markdown to speech, sentence streaming, spoken commands |
| `edith_assistant/session.py` | Which chat the conversation is in |
| `edith_assistant/hud.py` | The status card, a `llamarun.ui.hud` |
| `edith_assistant/config.py` | Settings form and the voice instructions |
| `edith_assistant/detectors.py` | Silero VAD, and custom openWakeWord models |
| `edith_assistant/transcriber.py` | faster-whisper |
| `edith_assistant/speaker.py` | Text-to-speech that can stop mid-sentence (Windows SAPI, macOS `say`, `espeak-ng`) |
| `edith_assistant/audio_io.py` | Microphone and chimes |

## Troubleshooting

| Symptom | Fix |
|---|---|
| "plugin targets SDK 1.2" on her card | Update LlamaRun. |
| She says "turn on Chat with your models" | Turn on that permission on her page in Settings → Plugins. |
| She doesn't react to her name | Say it first and clearly. If Whisper keeps mishearing it (see `debug.log`, "not for me: …"), try `small.en`, or pick a name that's easier to recognise. |
| She wakes by mistake | Pick a less common name, or use the shortcut and a custom wake-word model. |
| "Couldn't use the shortcut" | Another app has it. Choose another on her settings page. |
| She answers without tools | Turn on **Use your MCP tools** in her permissions, and check **Use MCP tools** in her settings. |
| "I can't hear anything from your microphone" | Check it isn't muted, and the Windows microphone privacy setting above. |

Logs are in `PluginData/edith_assistant/debug.log`. Heard questions and replies are logged at info level; ignored phrases at debug level.

## Development

The tests use fake audio, fake models and a fake LlamaRun, so they need neither a microphone nor the app:

```bash
pip install -e path/to/LlamaRun/sdk/python numpy pytest
pytest tests
```

## Limitations

- Her own voice through loud speakers can be heard by the microphone. It only interrupts her if it starts with her name, but it does cost a Whisper run per phrase while she talks. Headphones avoid both.
- Tested with fakes and against LlamaRun's chat pipeline. The microphone path is unchanged from Jarvis, and the rest has not been tried with a real microphone yet.
- macOS and Linux should work but are untested; Linux needs PortAudio and `espeak-ng`.
