"""The base class every LlamaRun plugin subclasses."""

from __future__ import annotations

import contextvars
import threading
from typing import Any, Callable, Optional

from .types import SessionContext, StopContext, TextGenerationContext, TextGenerationResult, ToolCallContext, ToolCallResult


class Plugin:
    """Base class for LlamaRun plugins.

    All hooks are no-ops by default, so override only what you need. Hooks run
    on a background thread, never on the UI thread, so blocking work is fine.

    Plugins are instantiated with no arguments. Use ``on_load`` for setup rather
    than ``__init__`` so that errors are reported against the hook.
    """

    def on_load(self) -> None:
        """Called once after the plugin is imported and instantiated."""

    def on_unload(self) -> None:
        """Called when the app shuts down, or the plugin is reloaded or removed."""

    def on_before_text_generation(self, ctx: TextGenerationContext) -> Optional[TextGenerationContext]:
        """Called before a prompt is sent to the model.

        Return a (possibly modified) context to replace it for later plugins and
        for generation, or ``None`` to leave it unchanged. Returning a context
        with ``cancel=True`` stops generation; later plugins are not called.
        """
        return None

    def on_after_text_generation(self, result: TextGenerationResult) -> Optional[TextGenerationResult]:
        """Called after the model has finished responding.

        Return a (possibly modified) result to replace it, or ``None``.
        """
        return None

    def on_before_tool_call(self, ctx: ToolCallContext) -> Optional[ToolCallContext]:
        """Called before any tool a model calls in a chat runs (SDK 1.5, ``hooks`` permission).

        Return the context with ``block=True`` and a ``reason`` to stop the call
        (the model is told why), or ``None`` to let it run.
        """
        return None

    def on_after_tool_call(self, result: ToolCallResult) -> Optional[str]:
        """Called after a tool call finished (SDK 1.5, ``hooks`` permission).

        Return text to add to the result the model sees (a lint error, say), or ``None``.
        """
        return None

    def on_session_start(self, ctx: SessionContext) -> Optional[str]:
        """Called before a new chat's first message is answered (SDK 1.5, ``hooks`` permission).

        Return text to add to that turn's context (the current git branch, say), or ``None``.
        """
        return None

    def on_stop(self, ctx: StopContext) -> Optional[str]:
        """Called when a reply to the user's message finished (SDK 1.5, ``hooks`` permission).

        Return text to send back as the next message so the model keeps going
        ("the tests still fail: ..."), or ``None`` to let the reply end.
        Llama Run stops after three in a row.
        """
        return None

    def on_app_open(self) -> None:
        """Show your app's window (SDK 1.9). Llama Run calls this when the plugin, installed as an app, is
        opened from its Start menu or desktop shortcut, its keyboard shortcut, its tray icon or a notification.

        Optional: without it, Llama Run shows the panel created with ``ui.panel(..., app=True)``, or runs the
        action named in ``"app": {"action": ...}`` in plugin.json. The first window opened here is the app's.
        """

    def start_thread(self, target: Callable[..., Any], *args: Any, name: Optional[str] = None) -> threading.Thread:
        """Run ``target(*args)`` on a new daemon thread that acts on behalf of this plugin.

        A plain ``threading.Thread`` does not know which plugin started it, so
        ``storage``, ``app.log`` and ``app.get_data_dir`` would fall back to the
        working directory. Threads started here keep the plugin's identity.
        Call it from ``on_load``, a hook or an action, and stop the thread in
        ``on_unload``.
        """
        context = contextvars.copy_context()
        thread = threading.Thread(
            target=context.run, args=(target, *args), name=name or type(self).__name__, daemon=True
        )
        thread.start()
        return thread
