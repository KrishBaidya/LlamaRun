"""Open windows, the clipboard, pasting and the Recycle Bin: Llama Run does them (llamarun.app).

The plugin no longer calls Windows itself. Who started the call decides what happens: a result the user picks
runs, a model's tool call asks before it reads or changes the clipboard, pastes or switches windows, and the
plugin's own background work (clipboard history, the window list as you type) uses its "clipboard" and
"windows" permissions.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

from llamarun import app


@dataclass(frozen=True)
class Window:
    hwnd: int
    title: str
    process: str  # "chrome.exe"
    path: str = ""  # the program's full path, for its icon


def list_windows() -> List[Window]:
    """Top-level windows the taskbar would show, front-most first (Llama Run's own aren't listed)."""
    found = app.list_windows() or []
    return [Window(int(w["hwnd"]), str(w["title"]), str(w.get("process") or ""), str(w.get("path") or "")) for w in found]


def focus_window(window: Window) -> None:
    app.focus_window(window.hwnd, window.title)


def clipboard_sequence() -> int:
    """Changes whenever anything is copied; cheap to poll."""
    return int(app.clipboard_sequence() or 0)


def read_clipboard_text() -> Optional[str]:
    """The clipboard's text, or None (no text, or a password manager marked it private)."""
    text = app.read_clipboard()
    return text if isinstance(text, str) else None


def write_clipboard_text(text: str) -> bool:
    return app.write_clipboard(text) is not False


def paste(text: str) -> None:
    """Copy ``text`` and paste it into the window that gets focus back once the overlay hides."""
    app.paste(text)


def empty_recycle_bin() -> None:
    app.empty_recycle_bin()  # Windows asks the user first
