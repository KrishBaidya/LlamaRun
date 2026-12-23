"""Installed apps: what the Start menu lists, desktop programs and Store apps alike.

Llama Run reads the Start menu (``app.list_apps``) and starts its apps
(``app.launch_app``): every entry has an app id that ``shell:AppsFolder`` can
open, which launches both kinds the same way. The list is read in the
background and cached, so searching never waits on it.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Callable, List, Optional

from llamarun import app as _app

from . import fuzzy
from .background import BackgroundList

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


class AppIndex(BackgroundList[App]):
    """The installed apps."""

    def __init__(self, load: Callable[[], List[App]] = read_start_apps, *, cached: Optional[List[App]] = None,
                 on_update: Optional[Callable[[List[App]], None]] = None) -> None:
        super().__init__(lambda: load() or None, name="quick-launch-apps", stale_after=REFRESH_SECONDS, items=cached, on_update=on_update)

    def search(self, query: str, limit: int = 8) -> List[tuple]:
        self.refresh_if_stale()
        return fuzzy.rank(query, self.items, key=lambda a: a.name, limit=limit, minimum=30)

    def find(self, name: str) -> Optional[App]:
        best = self.search(name, limit=1)
        return best[0][1] if best else None
