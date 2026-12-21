"""Installed apps: what the Start menu lists, desktop programs and Store apps alike.

Llama Run reads the Start menu (``app.list_apps``) and starts its apps
(``app.launch_app``): every entry has an app id that ``shell:AppsFolder`` can
open, which launches both kinds the same way. The list is read in the
background and cached, so searching never waits on it.
"""

from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass
from typing import Callable, List, Optional

from llamarun import app as _app

from . import fuzzy

REFRESH_SECONDS = 15 * 60

# Entries that are noise in a launcher.
_SKIP = ("uninstall", "readme", "release notes", "documentation", "help and support", "website")


@dataclass(frozen=True)
class App:
    name: str
    app_id: str

    @property
    def is_store_app(self) -> bool:
        return "!" in self.app_id and "\\" not in self.app_id


def parse_start_apps(raw: str) -> List[App]:
    """``Get-StartApps | ConvertTo-Json`` output as apps, deduplicated and without uninstallers."""
    raw = raw.strip()
    if not raw:
        return []
    data = json.loads(raw)
    if isinstance(data, dict):
        data = [data]
    seen, apps = set(), []
    for item in data:
        name, app_id = str(item.get("Name") or "").strip(), str(item.get("AppID") or "").strip()
        if not name or not app_id or any(s in name.lower() for s in _SKIP):
            continue
        key = name.lower()
        if key in seen:
            continue
        seen.add(key)
        apps.append(App(name, app_id))
    apps.sort(key=lambda a: a.name.lower())
    return apps


def read_start_apps() -> List[App]:
    """The Start menu's apps, as Llama Run reads them (takes a second or two the first time)."""
    listed = _app.list_apps(refresh=True)
    return parse_start_apps(json.dumps([{"Name": a.get("name"), "AppID": a.get("app_id")} for a in listed if isinstance(a, dict)]))


def launch(app: App) -> None:
    """Start an app by its Start menu id. Llama Run starts it: who asked (the user, the model) decides whether it asks first."""
    _app.launch_app(app.app_id)


class AppIndex:
    """The cached app list, refreshed in the background."""

    def __init__(self, load: Callable[[], List[App]] = read_start_apps, *, cached: Optional[List[App]] = None,
                 on_update: Optional[Callable[[List[App]], None]] = None) -> None:
        self._load = load
        self._apps: List[App] = list(cached or [])
        self._on_update = on_update
        self._lock = threading.Lock()
        self._loading = False
        self._thread: Optional[threading.Thread] = None
        self._loaded_at = 0.0

    @property
    def apps(self) -> List[App]:
        return self._apps

    def refresh(self, *, wait: bool = False) -> None:
        with self._lock:
            if self._loading:
                if wait and self._thread is not None:
                    self._thread.join()
                return
            self._loading = True

        def run() -> None:
            try:
                apps = self._load()
                if apps:
                    self._apps = apps
                    if self._on_update:
                        self._on_update(apps)
            finally:
                self._loaded_at = time.monotonic()
                self._loading = False

        if wait:
            run()
        else:
            self._thread = threading.Thread(target=run, name="quick-launch-apps", daemon=True)
            self._thread.start()

    def refresh_if_stale(self) -> None:
        if not self._loading and time.monotonic() - self._loaded_at > REFRESH_SECONDS:
            self.refresh()

    def search(self, query: str, limit: int = 8) -> List[tuple]:
        self.refresh_if_stale()
        return fuzzy.rank(query, self._apps, key=lambda a: a.name, limit=limit, minimum=30)

    def find(self, name: str) -> Optional[App]:
        best = self.search(name, limit=1)
        return best[0][1] if best else None
