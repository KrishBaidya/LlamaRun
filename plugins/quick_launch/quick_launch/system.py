"""System commands (lock, sleep, restart…) and Windows Settings pages.

Llama Run does the power actions and opens Settings (``app.system_action``,
``app.open_settings``): when the user picks one it runs (restart, shut down and
sign out confirm first); when the model asks, everything but lock asks.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict, List, Tuple

from llamarun import app

from . import desktop, fuzzy


@dataclass(frozen=True)
class Command:
    id: str
    name: str
    description: str
    icon: str
    run: Callable[[], None]
    aliases: Tuple[str, ...] = ()
    #: Ends the session or loses unsaved work: Llama Run confirms it first, even when the user picked it.
    confirm: bool = False


def _core(action: str) -> Callable[[], None]:
    return lambda: app.system_action(action)


COMMANDS: List[Command] = [
    Command("lock", "Lock", "Lock this PC", "lock", _core("lock"), ("lock screen", "lock computer")),
    Command("sleep", "Sleep", "Put this PC to sleep", "moon", _core("sleep"), ("suspend",)),
    Command("hibernate", "Hibernate", "Hibernate this PC", "snowflake", _core("hibernate")),
    Command("restart", "Restart", "Restart this PC now", "rotate-cw", _core("restart"), ("reboot",), True),
    Command("shutdown", "Shut down", "Turn this PC off now", "power", _core("shutdown"), ("power off", "turn off"), True),
    Command("signout", "Sign out", "Sign out of Windows", "log-out", _core("signout"), ("log off", "logout", "log out"), True),
    Command("recycle", "Empty Recycle Bin", "Windows asks before deleting", "trash-2", desktop.empty_recycle_bin, ("empty trash",)),
]
_BY_ID: Dict[str, Command] = {c.id: c for c in COMMANDS}

# Windows Settings pages: name -> ms-settings: page.
SETTINGS_PAGES: Dict[str, str] = {
    "Settings": "",
    "Display settings": "display",
    "Sound settings": "sound",
    "Bluetooth settings": "bluetooth",
    "Wi-Fi settings": "network-wifi",
    "Network settings": "network",
    "VPN settings": "network-vpn",
    "Apps settings": "appsfeatures",
    "Default apps": "defaultapps",
    "Startup apps": "startupapps",
    "Notifications settings": "notifications",
    "Power settings": "powersleep",
    "Battery settings": "batterysaver",
    "Storage settings": "storagesense",
    "Personalization": "personalization",
    "Background settings": "personalization-background",
    "Colors settings": "colors",
    "Taskbar settings": "taskbar",
    "Mouse settings": "mousetouchpad",
    "Keyboard settings": "keyboard",
    "Printers": "printers",
    "Date and time": "dateandtime",
    "Language settings": "regionlanguage",
    "Windows Update": "windowsupdate",
    "Privacy settings": "privacy",
    "Microphone privacy": "privacy-microphone",
    "Camera privacy": "privacy-webcam",
    "Accounts": "yourinfo",
    "Night light": "nightlight",
    "Focus settings": "quiethours",
    "About this PC": "about",
}


# A Lucide icon per Settings page, matched by the page's first word.
_SETTINGS_ICONS: Dict[str, str] = {
    "Display": "monitor", "Sound": "volume-2", "Bluetooth": "bluetooth", "Wi-Fi": "wifi", "Network": "network",
    "VPN": "shield-check", "Apps": "layout-grid", "Default": "app-window", "Startup": "rocket", "Notifications": "bell",
    "Power": "plug", "Battery": "battery-medium", "Storage": "hard-drive", "Personalization": "palette",
    "Background": "image", "Colors": "paintbrush", "Taskbar": "panel-bottom", "Mouse": "mouse", "Keyboard": "keyboard",
    "Printers": "printer", "Date": "clock", "Language": "languages", "Windows": "download", "Privacy": "shield",
    "Microphone": "mic", "Camera": "camera", "Accounts": "user", "Night": "moon", "Focus": "bell-off", "About": "info",
}


def settings_icon(name: str) -> str:
    return _SETTINGS_ICONS.get(name.split()[0], "settings")


def command(command_id: str) -> Command:
    try:
        return _BY_ID[command_id]
    except KeyError:
        raise KeyError(f"No system command {command_id!r}. Use one of: {', '.join(_BY_ID)}") from None


def search_commands(query: str, limit: int = 3) -> List[Tuple[float, Command]]:
    def best(c: Command) -> str:
        names = (c.name, *c.aliases)
        return max(names, key=lambda n: fuzzy.score(query, n))
    return fuzzy.rank(query, COMMANDS, key=best, limit=limit, minimum=60)


def search_settings(query: str, limit: int = 3) -> List[Tuple[float, str]]:
    return fuzzy.rank(query, SETTINGS_PAGES, key=lambda name: name, limit=limit, minimum=55)


def settings_uri(name: str) -> str:
    return "ms-settings:" + SETTINGS_PAGES[name]


def open_settings(name: str) -> None:
    app.open_settings(SETTINGS_PAGES[name])
