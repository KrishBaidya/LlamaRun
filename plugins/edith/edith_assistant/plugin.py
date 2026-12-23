"""LlamaRun plugin entry point."""

from __future__ import annotations

import datetime as _dt
import threading
from pathlib import Path
from typing import Callable, Optional

import llamarun
from llamarun import app, chats, llm, permissions, settings, storage, ui

from .config import Config, config_from_settings, instructions_for, settings_form
from .session import ChatSession
from .speech_text import command_for

# Settings that apply to the next question without restarting the microphone and models.
LIVE_SETTINGS = {"model", "instructions", "use_tools", "save_chats", "conversation_timeout_minutes", "notifications"}


class Edith(llamarun.Plugin):
    # Class-level defaults: if on_load fails part-way, actions still find these
    # attributes and can explain the problem instead of crashing.
    config = Config()
    data_dir: Optional[Path] = None
    assistant = None
    speaker = None
    hud = None
    chimes = None
    session = ChatSession()
    _problem: Optional[str] = None
    _last_reply = ""
    _restarting = threading.Lock()
    _restarts = 0

    def on_load(self) -> None:
        self._ready = threading.Event()
        self._stopping = threading.Event()
        self._thread = None
        self._problem = None
        self.data_dir = app.get_data_dir()
        try:
            models = llm.get_available_models() if permissions.has("llm") else []
        except llamarun.PluginError:
            models = []
        ui.settings(*settings_form(models, has_tools=permissions.has("mcp")))
        self.config = config_from_settings(settings.all())
        if "session" in self.__dict__:  # restarted after a settings change: keep the conversation going
            self.session.timeout = self.config.conversation_timeout_minutes * 60
        else:
            self.session = ChatSession(self.config.conversation_timeout_minutes)
        self._add_shortcut()
        self._thread = self.start_thread(self._main, self._stopping, name="edith")

    @settings.on_change
    def _settings_changed(self, changed) -> None:
        self.config = config_from_settings(settings.all())
        if "conversation_timeout_minutes" in changed:
            self.session.timeout = self.config.conversation_timeout_minutes * 60
        if "shortcut" in changed:
            self._add_shortcut()
        if set(changed) <= LIVE_SETTINGS | {"shortcut"}:
            return
        # Microphone, models, name, voice or feedback changed: start over with the new settings.
        self._restarts += 1
        self.start_thread(self._restart, self._restarts, name="edith-restart")

    def _restart(self, number: int) -> None:
        with self._restarting:
            if number != self._restarts:
                return  # the settings changed again since: the last restart has them all
            self.on_unload()
            self.assistant = self.speaker = self.hud = None
            self.on_load()

    def on_unload(self) -> None:
        stopping = getattr(self, "_stopping", None)
        if stopping is not None:
            stopping.set()
        if self.assistant is not None:
            self.assistant.shutdown()
        if getattr(self, "_thread", None) is not None:
            self._thread.join(timeout=3)
        if self.speaker is not None:
            self.speaker.close()
        if self.hud is not None:
            self.hud.close()

    def _add_shortcut(self) -> None:
        shortcut = self.config.shortcut.strip()
        try:
            if shortcut:
                app.add_shortcut(shortcut, self.on_talk, id="talk")
            else:
                app.remove_shortcut("talk")
        except llamarun.PluginError as exc:
            message = f"Couldn't use the shortcut {shortcut}: {exc}. Pick another on Edith's settings page."
            app.log("warning", message)
            ui.toast(message, kind="warning")

    # ------------------------------------------------------------------ actions
    # Actions and the shortcut only signal the listening thread.

    def on_talk(self) -> None:
        if self._problem:
            self._report(self._problem)
        elif self._ready.is_set():
            self.assistant.talk()
        else:
            self._status("starting", "Still getting ready. Try again in a moment.")

    def on_stop(self) -> None:
        if self.assistant is not None:
            self.assistant.interrupt()

    def on_toggle_listening(self) -> None:
        if self._problem:
            self._report(self._problem)
        elif self.assistant is not None:
            self.assistant.toggle_pause()

    def on_open_chat(self) -> None:
        chat_id = self.session.last_chat_id
        if chat_id and self.config.save_chats:
            chats.open(chat_id)
        else:
            ui.toast(f"There's no conversation with {self.config.display_name} to open yet.")

    def on_new_conversation(self) -> None:
        self.session.reset()
        ui.toast(f"Your next question to {self.config.display_name} starts a new chat.")

    # ---------------------------------------------------------- listening thread

    def _main(self, stopping: threading.Event) -> None:
        try:
            self._start(stopping)
        except Exception as exc:
            if not stopping.is_set():
                self._fail(f"{self.config.display_name} couldn't start: {exc}")

    def _start(self, stopping: threading.Event) -> None:
        """Listens until ``stopping`` is set. (Its own event: by the time a slow start is done, self may have been restarted.)"""
        cfg = self.config
        name = cfg.display_name
        if not permissions.has("chats"):
            raise RuntimeError('turn on "Chat with your models" in her permissions (Settings → Plugins)')
        if cfg.indicator:
            from .hud import Hud

            self.hud = Hud(name, cfg.indicator_position, on_click=self._hud_clicked)
        self._status("starting", "Loading voice models…")

        # Heavy imports happen here, off the plugin-loading path, so LlamaRun
        # stays responsive and a missing dependency is reported clearly.
        from .assistant import Assistant, Timing
        from .audio_io import Chimes, Microphone
        from .detectors import VoiceActivityDetector, WakeWordDetector
        from .downloads import ensure_models, missing
        from .hud import rms_level
        from .speaker import Speaker
        from .transcriber import Transcriber

        models_dir = self.data_dir / "models"
        custom = bool(cfg.wake_word_model.strip())
        if missing(models_dir, custom):
            self._status("starting", "Downloading the voice detector (about 2 MB). This happens once.")
            ensure_models(models_dir, custom)
        transcriber = Transcriber(cfg.whisper_model, cfg.language, self.data_dir / "whisper")
        if not transcriber.downloaded and not Path(cfg.whisper_model).is_dir():
            self._status("starting", "Downloading the speech recognition model (about 150 MB). This happens once.")
        transcriber.load()  # before listening, so the first question is answered quickly
        if stopping.is_set():
            return

        # A relative custom model path is looked up in the models folder.
        wake = WakeWordDetector(models_dir, models_dir / cfg.wake_word_model) if custom else None
        self.speaker = Speaker(cfg.voice, cfg.rate, cfg.volume, log=lambda m: app.log("warning", m))
        self.chimes = Chimes(cfg.sounds)
        hud = self.hud
        self.assistant = Assistant(
            mic=Microphone(cfg.input_device),
            vad=VoiceActivityDetector(models_dir),
            wake=wake,
            wake_threshold=cfg.wake_threshold,
            name=name,
            transcribe=transcriber.transcribe,
            respond=self._respond,
            speaker=self.speaker,
            chimes=self.chimes,
            spawn=lambda fn, *args: self.start_thread(fn, *args, name="edith-work"),
            log=app.log,
            status=self._status,
            level=(lambda frame: hud.level(rms_level(frame))) if hud else (lambda frame: None),
            on_cancel=self._cancel_reply,
            timing=Timing(cfg.listen_timeout_seconds, cfg.follow_up_seconds,
                          cfg.end_silence_seconds, cfg.max_utterance_seconds),
        )
        if stopping.is_set():
            return
        self.start_thread(self._announce_when_listening, name="edith-ready")
        try:
            self.assistant.run()
        except Exception as exc:
            self._fail(
                f"Couldn't use the microphone ({exc}). Check that it's connected, and choose it under "
                "Microphone on Edith's settings page if you use a different one."
            )

    def _announce_when_listening(self) -> None:
        while not self.assistant.started.wait(0.2):
            if self._problem or self._stopping.is_set():
                return
        self._ready.set()
        name = self.config.display_name
        how = f'Say "{name}" to talk'
        if self.config.shortcut:
            how += f", or press {self.config.shortcut.replace('CommandOrControl', 'Ctrl')}"
        self._status("ready", how + ".")
        app.log("info", "listening")
        if not storage.get("welcomed", False):
            storage.set("welcomed", True)
            app.notify(f"{name} is ready", f'{how}, then ask anything, like "{name}, what\'s the time?"')

    # ------------------------------------------------------------------ answers

    def _respond(self, text: str, on_token: Callable[[str], None]) -> Optional[str]:
        """Answer one spoken question. Streams the reply to ``on_token`` and returns it; None says nothing."""
        name = self.config.display_name
        command = command_for(text, name)
        if command == "stop":
            return None
        if command == "reset":
            self.session.reset()
            return "Okay, fresh start."
        if command == "open":
            chat_id = self.session.last_chat_id
            if not chat_id or not self.config.save_chats:
                return "We haven't talked yet." if not chat_id else "I'm not keeping our conversations in Chats."
            chats.open(chat_id)
            return "Here it is."
        if command == "pause":
            self.assistant.pause_after_reply()
            key = self.config.shortcut.replace("CommandOrControl", "Ctrl")
            return f"Okay, I'll stop listening. Press {key} when you need me." if key else "Okay, I'll stop listening."
        chat_id = self.session.chat_id
        cfg = self.config
        return self._ask(text, lambda **kw: chats.send(
            text,
            chat_id=chat_id,
            model=cfg.model or None,
            instructions=instructions_for(cfg, _dt.datetime.now()),
            tools=cfg.use_tools,
            save=cfg.save_chats,
            voice=True,
            on_start=self.session.started,
            **kw,
        ), on_token)

    def _ask(self, question: str, send, on_token) -> Optional[str]:
        try:
            reply = send(on_token=on_token, on_tool=self._tool_used)
        except llamarun.PluginError as exc:
            app.log("error", f"chat error: {exc}")
            self.session.generating = None
            message = f"Sorry, I couldn't ask the model. {exc}"
            on_token(message)
            return message
        return self._finish(question, reply, on_token)

    def _finish(self, question: str, reply: chats.ChatReply, on_token) -> Optional[str]:
        self.session.finished(reply.chat_id)
        if reply.status == "cancelled":
            return None
        if reply.status == "error":
            app.log("error", f"model error: {reply.error}")
            message = f"Sorry, that didn't work. {reply.error or ''}".strip()
            on_token(message)
            return message
        text = reply.text
        if not text.strip():
            text = "Done."
            on_token(text)
        if self.config.notifications:
            app.notify(f"“{question}”", reply.text[:300] or text)
        return text

    def _tool_used(self, tool: chats.ToolUse) -> None:
        self._status("tool", f"{tool.server} › {tool.name}" if tool.server else tool.name)
        if self.chimes is not None:
            self.chimes.play("tool")

    def _cancel_reply(self) -> None:
        chat_id = self.session.generating
        if chat_id:
            try:
                chats.cancel(chat_id)
            except llamarun.PluginError:
                pass

    # ------------------------------------------------------------------ feedback

    def _hud_clicked(self) -> None:
        chat_id = self.session.last_chat_id
        if chat_id and self.config.save_chats:
            try:
                chats.open(chat_id)
                return
            except llamarun.PluginError:
                pass
        if self.hud is not None:
            self.hud.hide()

    def _status(self, status: str, text: str) -> None:
        if self.hud is None:
            return
        if status == "idle":
            self.hud.hide()
        elif status == "spoken":
            self._last_reply = text
            self.hud.show("speaking", text, force=True)
        elif status == "follow_up":
            self.hud.show("follow_up", self._last_reply)  # keep the answer on screen
        else:
            self.hud.show(status, text)

    def _report(self, message: str) -> None:
        """Show a problem on screen and as a notification."""
        if self.hud is not None:
            self.hud.show("error", message)
        app.notify(self.config.display_name, message)

    def _fail(self, message: str) -> None:
        self._problem = message
        app.log("error", message)
        self._report(message)
