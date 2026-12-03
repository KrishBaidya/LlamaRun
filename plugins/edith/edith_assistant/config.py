"""Edith's settings: the form on her page in LlamaRun's Settings → Plugins,
and turning the saved values into a :class:`Config`."""

from __future__ import annotations

import datetime as _dt
from dataclasses import asdict, dataclass, fields
from typing import Any, Dict, Mapping, Optional, Sequence

DEFAULT_INSTRUCTIONS = (
    "You are {name}, a warm, quick-witted voice assistant running inside LlamaRun on the user's computer. "
    "Your replies are spoken aloud, so talk naturally in plain sentences: no markdown, lists, tables, emoji "
    "or links unless the user asks. Keep answers to one to three sentences unless asked for more. "
    "When you use tools, don't narrate each step; say what you found or did. If an answer needs code or a "
    "lot of detail, give a one-sentence summary and say the rest is in the chat."
)
DEFAULT_SHORTCUT = "CommandOrControl+Alt+Space"


@dataclass
class Config:
    # Waking her up
    name: str = "Edith"
    """What to call her. Say it before a question: "Edith, what's the time?"."""
    shortcut: str = DEFAULT_SHORTCUT
    """Global push-to-talk shortcut. Empty turns it off."""
    wake_word_model: str = ""
    """A custom openWakeWord .onnx model (in the models folder) to use instead of listening for the name."""
    wake_threshold: float = 0.5

    # Listening
    input_device: Optional[Any] = None
    listen_timeout_seconds: float = 6.0
    end_silence_seconds: float = 0.8
    max_utterance_seconds: float = 20.0
    follow_up_seconds: float = 6.0

    # Speech recognition (faster-whisper)
    whisper_model: str = "base.en"
    language: str = "en"

    # Answering
    model: str = ""
    """LlamaRun model id. Empty uses the model selected in LlamaRun."""
    instructions: str = DEFAULT_INSTRUCTIONS
    use_tools: bool = True
    save_chats: bool = True
    conversation_timeout_minutes: float = 5.0

    # Speaking
    voice: str = ""
    rate: int = 0
    volume: int = 100

    # Feedback
    indicator: bool = True
    indicator_position: str = "bottom"
    sounds: bool = True
    notifications: bool = False

    @property
    def display_name(self) -> str:
        return self.name.strip() or "Edith"


def instructions_for(config: Config, now: _dt.datetime) -> str:
    """The instructions sent with each spoken question (not saved in the chat)."""
    text = (config.instructions.strip() or DEFAULT_INSTRUCTIONS).replace("{name}", config.display_name)
    return (
        f"{text}\n\nThe user is talking to you by voice; their words were transcribed and may contain "
        f"recognition mistakes, so ask if something seems misheard. "
        f"The current local date and time is {now:%A, %d %B %Y, %I:%M %p}."
    )


WHISPER_MODELS = {
    "tiny.en": "tiny.en (fastest, English)",
    "base.en": "base.en (English)",
    "small.en": "small.en (more accurate, English)",
    "medium.en": "medium.en (most accurate, slow)",
    "tiny": "tiny (any language)",
    "base": "base (any language)",
    "small": "small (any language)",
}


def settings_form(models: Sequence[str] = (), has_tools: bool = True):
    """The settings page, built with llamarun.ui. ``models`` fills the model picker."""
    from llamarun import ui

    d = Config()
    model_options = [("", "Same as LlamaRun")] + [(m, m) for m in models]
    return [
        ui.Heading("Talking to her", level=3),
        ui.Input("name", "Name", default=d.name, placeholder="Edith",
                 description="Say it before your question, e.g. \"Edith, what's on my calendar?\". Any name works; "
                             "short or very common words wake her by mistake."),
        ui.Input("shortcut", "Push-to-talk shortcut", default=d.shortcut, placeholder="Off",
                 description="Works anywhere, e.g. \"CommandOrControl+Alt+Space\". Press again to finish your question early, or while she talks to interrupt."),
        ui.Input("wake_word_model", "Custom wake word model", default=d.wake_word_model, placeholder="Listen for the name",
                 description="Optional. An openWakeWord .onnx file in Edith's models folder, used instead of the name."),
        ui.Slider("wake_threshold", "Custom model sensitivity", default=d.wake_threshold, min=0.1, max=0.95, step=0.05,
                  description="Only for a custom model. Raise it if she wakes by mistake."),
        ui.Separator(),
        ui.Heading("Answering", level=3),
        ui.Select("model", "Model", options=model_options, default=d.model),
        ui.Switch("use_tools", "Use MCP tools", default=d.use_tools,
                  description="Let her use your MCP servers, like in chat." if has_tools
                  else "Turn on \"Use your MCP tools\" in Edith's permissions to use this."),
        ui.Switch("save_chats", "Keep conversations in Chats", default=d.save_chats,
                  description="Each conversation becomes a chat you can read or carry on typing in."),
        ui.Slider("conversation_timeout_minutes", "Start a new conversation after (minutes of quiet)",
                  default=d.conversation_timeout_minutes, min=1, max=60, step=1),
        ui.Textarea("instructions", "Instructions", default=d.instructions, rows=6,
                    description="Sent with every spoken question. {name} becomes her name."),
        ui.Separator(),
        ui.Heading("Listening", level=3),
        ui.Input("input_device", "Microphone", default="", placeholder="System default",
                 description="Part of the microphone's name, e.g. \"Microphone Array\"."),
        ui.Slider("end_silence_seconds", "Silence that ends a question (seconds)", default=d.end_silence_seconds,
                  min=0.3, max=3, step=0.1),
        ui.Slider("follow_up_seconds", "Listen for a follow-up (seconds)", default=d.follow_up_seconds, min=0, max=15, step=1,
                  description="After she answers, keep listening without the name. 0 turns this off."),
        ui.Slider("listen_timeout_seconds", "Wait for a question (seconds)", default=d.listen_timeout_seconds,
                  min=2, max=20, step=1),
        ui.Slider("max_utterance_seconds", "Longest question (seconds)", default=d.max_utterance_seconds,
                  min=5, max=60, step=1),
        ui.Select("whisper_model", "Speech recognition", options=WHISPER_MODELS, default=d.whisper_model),
        ui.Input("language", "Language", default=d.language, placeholder="Detect automatically",
                 description="Spoken language code, e.g. \"en\" or \"de\". Use a model without \".en\" for other languages."),
        ui.Separator(),
        ui.Heading("Speaking", level=3),
        ui.Input("voice", "Voice", default=d.voice, placeholder="System default",
                 description="Part of a voice name, e.g. \"Zira\" or \"Aria\"."),
        ui.Slider("rate", "Speed", default=d.rate, min=-10, max=10, step=1),
        ui.Slider("volume", "Volume", default=d.volume, min=0, max=100, step=5),
        ui.Separator(),
        ui.Heading("Feedback", level=3),
        ui.Switch("indicator", "Status card", default=d.indicator,
                  description="A small card that shows what she's doing and never takes focus. Click it to open the chat."),
        ui.Select("indicator_position", "Status card position",
                  options={"bottom": "Bottom of the screen", "top": "Top of the screen"}, default=d.indicator_position),
        ui.Switch("sounds", "Chimes", default=d.sounds, description="Sounds when she starts and stops listening, and uses a tool."),
        ui.Switch("notifications", "Notify answers", default=d.notifications,
                  description="Also show each answer as a notification. Problems are always shown."),
    ]


def config_from_settings(values: Mapping[str, Any]) -> Config:
    """Build a Config from saved settings values, ignoring anything malformed."""
    defaults = Config()
    out: Dict[str, Any] = {}
    for f in fields(Config):
        if f.name not in values or values[f.name] is None:
            continue
        value, default = values[f.name], getattr(defaults, f.name)
        if f.name == "input_device":
            text = str(value).strip()
            out[f.name] = int(text) if text.isdigit() else (text or None)
        elif isinstance(default, bool):
            out[f.name] = bool(value)
        elif isinstance(default, int):
            try:
                out[f.name] = int(round(float(value)))
            except (TypeError, ValueError):
                pass
        elif isinstance(default, float):
            try:
                out[f.name] = float(value)
            except (TypeError, ValueError):
                pass
        else:
            out[f.name] = str(value)
    return Config(**{**asdict(defaults), **out})
