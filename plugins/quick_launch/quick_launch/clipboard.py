"""Clipboard history: text you copied, newest first, kept while the plugin runs."""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Callable, List, Optional

MAX_ITEM_CHARS = 100_000


@dataclass
class Clip:
    text: str
    at: float

    def preview(self, width: int = 90) -> str:
        line = " ".join(self.text.split())
        return line if len(line) <= width else line[: width - 1] + "…"


class ClipboardHistory:
    """Watches the clipboard (``sequence`` changes when anything is copied) and keeps the text."""

    def __init__(self, read: Callable[[], Optional[str]], sequence: Callable[[], int], *, limit: int = 50,
                 items: Optional[List[Clip]] = None, on_change: Optional[Callable[[List[Clip]], None]] = None) -> None:
        self._read = read
        self._sequence = sequence
        self.limit = limit
        self.items: List[Clip] = list(items or [])[:limit]
        self._on_change = on_change
        self._last_seq: Optional[int] = None
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        #: Text the launcher itself put on the clipboard: moves to the top instead of being added again.
        self.paused = False

    def add(self, text: str) -> bool:
        if not text or not text.strip() or len(text) > MAX_ITEM_CHARS:
            return False
        with self._lock:
            self.items = [c for c in self.items if c.text != text]
            self.items.insert(0, Clip(text, time.time()))
            del self.items[self.limit:]
            items = list(self.items)
        if self._on_change:
            self._on_change(items)
        return True

    def clear(self) -> None:
        with self._lock:
            self.items = []
        if self._on_change:
            self._on_change([])

    def poll(self) -> bool:
        """Record the clipboard if it changed since the last poll. True when something was added."""
        seq = self._sequence()
        if seq == self._last_seq:
            return False
        first = self._last_seq is None
        self._last_seq = seq
        if self.paused:
            return False
        text = self._read()
        if text is None:
            return False
        if first and self.items and self.items[0].text == text:
            return False
        return self.add(text)

    def start(self, interval: float = 0.7) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()

        def run() -> None:
            while not self._stop.wait(interval):
                try:
                    self.poll()
                except Exception:  # noqa: BLE001 - a busy clipboard is retried on the next tick
                    pass

        self._thread = threading.Thread(target=run, name="quick-launch-clipboard", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def search(self, query: str, limit: int = 8) -> List[Clip]:
        q = query.strip().lower()
        with self._lock:
            items = list(self.items)
        if not q:
            return items[:limit]
        return [c for c in items if q in c.text.lower()][:limit]
