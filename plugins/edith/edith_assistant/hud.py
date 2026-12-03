"""The floating status card that shows what Edith is doing.

LlamaRun draws it (``llamarun.ui.hud``): it follows the app's theme and accent
colour, sits above other windows and never takes keyboard focus. Any thread
can call it; streamed text is throttled so a fast model doesn't flood the app.
"""

from __future__ import annotations

import math
import threading
import time
from typing import Callable, Optional

from llamarun import ui

# status -> (title, indicator, seconds before hiding itself or None). "{name}" is filled in.
STATUSES = {
    "starting": ("{name} is getting ready", "spinner", None),
    "ready": ("{name} is listening", "dot", 4.0),
    "listening": ("Listening…", "pulse", None),
    "follow_up": ("Anything else?", "pulse", None),
    "transcribing": ("Got it…", "spinner", None),
    "thinking": ("Thinking…", "spinner", None),
    "tool": ("Working…", "spinner", None),
    "speaking": ("{name}", "bars", None),
    "paused": ("{name} is paused", "none", 3.0),
    "error": ("{name}", "error", 6.0),
    "info": ("{name}", "dot", 4.0),
}

TEXT_LIMIT = 260
TEXT_INTERVAL = 0.15
"""Seconds between updates of streaming text."""


def clip(text: str, limit: int = TEXT_LIMIT) -> str:
    """The end of long text: while an answer streams, the newest words matter most."""
    text = " ".join(text.split())
    if len(text) <= limit:
        return text
    return "…" + text[-(limit - 1):].split(" ", 1)[-1]


class Hud:
    def __init__(self, name: str, position: str = "bottom", on_click: Optional[Callable[[], None]] = None):
        self.name = name
        self.position = position if position in ("top", "bottom") else "bottom"
        self._on_click = on_click
        self._lock = threading.Lock()
        self._card: Optional[ui.Hud] = None
        self._status: Optional[str] = None
        self._text_at = 0.0

    @property
    def status(self) -> Optional[str]:
        return self._status

    def show(self, status: str, text: str = "", force: bool = False) -> None:
        title, indicator, seconds = STATUSES.get(status, STATUSES["error"])
        title = title.replace("{name}", self.name)
        text = clip(text)
        with self._lock:
            # A streaming answer updates the text many times a second; only the latest matters.
            if not force and status == self._status == "speaking" and time.monotonic() - self._text_at < TEXT_INTERVAL:
                return
            self._text_at = time.monotonic()
            self._status = status
            if self._card is None:
                self._card = ui.hud(title, text, indicator=indicator, position=self.position,
                                    on_click=self._clicked, show=False)
            self._card.show(title=title, text=text, indicator=indicator, level=0.0, position=self.position)
            if seconds:
                self._card.hide(after=seconds)

    def hide(self) -> None:
        with self._lock:
            self._status = None
            if self._card is not None:
                self._card.hide(after=0.4)

    def level(self, value: float) -> None:
        """Microphone loudness (0–1); the listening ring follows it. Cheap to call per audio frame."""
        card = self._card
        if card is not None and card.visible and self._status in ("listening", "follow_up"):
            card.update(level=value)

    def close(self) -> None:
        with self._lock:
            if self._card is not None:
                self._card.close()
                self._card = None

    def _clicked(self) -> None:
        if self._on_click is not None:
            self._on_click()
        else:
            self.hide()


def rms_level(frame) -> float:
    """Rough 0..1 loudness of an int16 frame, for the listening animation."""
    import numpy as np

    rms = float(np.sqrt(np.mean(frame.astype(np.float32) ** 2)))
    return min(1.0, max(0.0, (20 * math.log10(max(rms, 1.0)) - 30) / 40))  # ~30 dB floor, ~70 dB loud
