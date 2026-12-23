"""Real icons for results: the ones Explorer and the Start menu show.

Windows draws an app's, a program's or a file type's icon through
``IShellItemImageFactory``; Llama Run draws them for the plugin (llamarun.app.shell_icon). Icons are
turned into small PNG data URLs on one background thread, kept in memory and
in the plugin's data folder, so a search never waits for one: a result shows
its fallback Lucide icon until its real one is ready.
"""

from __future__ import annotations

import base64
import hashlib
import queue
import threading
from pathlib import Path
from typing import Callable, Dict, Optional, Tuple

SIZE = 48  # drawn at 24px, sharp on 200% displays


# ------------------------------------------------------------------ PNG

def data_url(png_bytes: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")


def shell_icon(parsing_name: str) -> Optional[bytes]:
    """The icon Explorer shows for ``parsing_name`` (a path, or ``shell:AppsFolder\\<app id>``), drawn by Llama Run."""
    from llamarun import app
    return app.shell_icon(parsing_name, SIZE)


# ------------------------------------------------------------------ cache

class IconCache:
    """Icons by key, made on one background thread and saved in ``folder``.

    ``get(key, source)`` returns the data URL when it's ready, and otherwise
    queues ``source`` (what to ask Windows for) and returns None.
    """

    def __init__(self, folder: Optional[Path], extract: Callable[[str], Optional[bytes]] = shell_icon) -> None:
        self.folder = folder
        self._extract = extract
        self._icons: Dict[str, Optional[str]] = {}  # None: tried, Windows has none
        self._queued: set = set()
        self._queue: "queue.Queue[Tuple[str, str]]" = queue.Queue()
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    def _file(self, key: str) -> Optional[Path]:
        if self.folder is None:
            return None
        return self.folder / (hashlib.sha1(key.encode("utf-8")).hexdigest()[:20] + ".png")

    def _saved(self, key: str) -> Optional[bytes]:
        """The icon as an earlier run saved it."""
        file = self._file(key)
        try:
            return file.read_bytes() if file is not None else None
        except OSError:
            return None

    def get(self, key: str, source: Optional[str] = None) -> Optional[str]:
        with self._lock:
            if key in self._icons:
                return self._icons[key]
        saved = self._saved(key)
        if saved:
            url = data_url(saved)
            with self._lock:
                self._icons[key] = url
            return url
        self.request(key, source or key)
        return None

    def request(self, key: str, source: str) -> None:
        """Have the icon ready for later: read, or drawn, on the icon thread."""
        with self._lock:
            if key in self._icons or key in self._queued:
                return
            self._queued.add(key)
        self._queue.put((key, source))
        self._start()

    def _start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._run, name="quick-launch-icons", daemon=True)
            self._thread.start()

    def _run(self) -> None:
        while True:
            try:
                key, source = self._queue.get(timeout=30)
            except queue.Empty:
                with self._lock:  # idle: the thread ends, and starts again when needed
                    if self._queue.empty():
                        self._thread = None
                        return
                continue
            saved = self._saved(key)
            try:
                data = saved or self._extract(source)
            except Exception:  # noqa: BLE001 - one broken icon must not stop the rest
                data = None
            url = data_url(data) if data else None
            with self._lock:
                self._icons[key] = url
                self._queued.discard(key)
            target = self._file(key)
            if data and not saved and target is not None:
                try:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
                except OSError:
                    pass

    def wait(self, timeout: float = 5.0) -> None:
        """Until everything queued is done (for tests)."""
        import time
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            with self._lock:
                if not self._queued:
                    return
            time.sleep(0.01)
