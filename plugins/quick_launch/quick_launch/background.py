"""A list read in the background and kept: what the user types is searched in it without waiting."""

from __future__ import annotations

import threading
import time
from typing import Callable, Generic, List, Optional, TypeVar

T = TypeVar("T")


class BackgroundList(Generic[T]):
    """``load`` reads the list on a thread of its own, one read at a time. None from it keeps the list there was."""

    def __init__(self, load: Callable[[], Optional[List[T]]], *, name: str, stale_after: float,
                 items: Optional[List[T]] = None, on_update: Optional[Callable[[List[T]], None]] = None) -> None:
        self.items: List[T] = list(items or [])
        self._load = load
        self._name = name
        self._stale_after = stale_after
        self._on_update = on_update
        self._lock = threading.Lock()
        self._loading = False
        self._again = False
        self._thread: Optional[threading.Thread] = None
        self._loaded_at = 0.0

    @property
    def ready(self) -> bool:
        return self._loaded_at > 0

    def refresh(self, *, wait: bool = False, again: bool = False) -> None:
        """Read the list. ``again``: what it's read from has changed, so a read under way is followed by another."""
        with self._lock:
            if self._loading:
                self._again = self._again or again
            else:
                self._loading = True
                self._thread = threading.Thread(target=self._run, name=self._name, daemon=True)
                self._thread.start()
            thread = self._thread
        if wait:
            thread.join()

    def refresh_if_stale(self) -> None:
        if not self._loading and time.monotonic() - self._loaded_at > self._stale_after:
            self.refresh()

    def _run(self) -> None:
        try:
            while True:
                items = self._load()
                if items is not None:
                    self.items = items
                    if self._on_update:
                        self._on_update(items)
                if self._finish():
                    return
        except BaseException:
            self._again = False
            self._finish()
            raise

    def _finish(self) -> bool:
        """The list was read. False: read it again."""
        with self._lock:
            if self._again:
                self._again = False
                return False
            self._loaded_at = time.monotonic()
            self._loading = False
            return True
