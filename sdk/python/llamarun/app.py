"""Application-level services: version, notifications and logging."""

from __future__ import annotations

import datetime as _dt
import threading
from pathlib import Path
from typing import Literal

from . import _rpc

LogLevel = Literal["debug", "info", "warning", "error"]
_LEVELS = ("debug", "info", "warning", "error")
_MAX_LOG_BYTES = 1_000_000
_log_lock = threading.Lock()


def get_version() -> str:
    """Return the LlamaRun application version, e.g. ``"0.4.0"``."""
    return str(_rpc.call("app.get_version"))


def get_data_dir() -> Path:
    """Return this plugin's data folder (``PluginData/<plugin id>``), creating it if needed.

    Use it for caches, downloaded models and config files. It is kept outside
    the plugin folder, so it survives plugin updates and reinstalls.
    """
    path = _rpc.current_plugin().data_dir
    path.mkdir(parents=True, exist_ok=True)
    return path


def notify(title: str, message: str) -> None:
    """Show an OS notification."""
    _rpc.call("app.notify", {"title": str(title), "message": str(message)})


# ------------------------------------------------------------------ opening and running things
#
# Llama Run opens and runs things itself (SDK 1.11): files, links, apps, terminal commands, power actions
# and Settings pages. Who started the work your code is doing decides what happens, not your plugin:
#
# * the user picked your overlay result or typed your /command: it runs (restart, shut down and sign out
#   still confirm);
# * the model called your tool: documents, media, folders, http(s)/mailto links and Start-menu apps
#   without arguments open (without ``network``, links are refused and documents whose apps could
#   reach the internet show in LlamaRun's viewer); programs, scripts, macro-enabled Office files, other shortcuts, unknown file
#   types, other links and network paths ask the user every time; terminal commands are approved like
#   the model's own; lock runs and the other power actions ask;
# * your plugin on its own (a timer, a thread you started): your permissions decide, as before.
#
# Each raises PluginError when it is refused or the user says no.


def open_url(url: str) -> None:
    """Open an ``http(s)`` or ``mailto`` link in the user's browser. A link carries what's in it off
    the computer (to a website, or to a webmail site that handles mailto), so your plugin's own calls
    and the model's through your tools need the ``network`` permission; the user's pick doesn't."""
    _rpc.call("app.open_url", {"url": str(url)})


def open_path(path) -> None:
    """Open a file or folder with its default app (e.g. show your data folder).

    Your plugin's own calls: without the ``filesystem`` permission, only its data folder and what's
    in it (checked after links and junctions). Folders, documents, images and media (.txt, .md,
    .csv, .json, .pdf, .png, .mp4…) open in their apps; any other file could run as a program
    (.exe, .py, .ps1, shortcuts, .html…), so it also needs ``subprocess``.

    Without ``network`` (your own calls and the model's through your tools): folders, images,
    audio, video and plain text open in their apps. Other documents (.xml, .pdf, .md, .csv,
    .html…) open in LlamaRun's viewer (see :func:`show_file`), since their apps could reach the
    internet. The user can open them in their own app from there.
    """
    _rpc.call("app.open_path", {"path": str(Path(path).resolve())})


def show_file(path) -> None:
    """Show a file in LlamaRun's viewer, a window that can't reach the internet.

    Text (including Markdown, CSV, JSON, XML and code) shows as plain text; images,
    audio, video, SVG and HTML (with scripts off) show as themselves; anything else
    shows its name, with a menu for the user to open it in its own app or show it in
    its folder. Needs no permission; without ``filesystem``, only files in the
    plugin's data folder.
    """
    _rpc.call("app.show_file", {"path": str(Path(path).resolve())})


def list_apps(refresh: bool = False) -> list:
    """The Start menu's apps as ``[{"name": ..., "app_id": ...}]`` (cached; ``refresh`` reads them again)."""
    return list(_rpc.call("app.list_apps", {"refresh": bool(refresh)}) or [])


def launch_app(app_id: str, args: str = "") -> None:
    """Start an app by its Start menu id (from :func:`list_apps`), or a program by path with ``args``."""
    _rpc.call("app.launch_app", {"app_id": str(app_id), "args": str(args or "")})


def run_in_terminal(command: str, shell: str = "powershell") -> None:
    """Open a terminal window running ``command`` (``shell`` is ``"powershell"`` or ``"cmd"``), so the user sees it."""
    _rpc.call("app.run_in_terminal", {"command": str(command), "shell": "cmd" if shell == "cmd" else "powershell"})


def system_action(action: str) -> None:
    """``"lock"``, ``"sleep"``, ``"hibernate"``, ``"signout"``, ``"restart"`` or ``"shutdown"`` this PC."""
    _rpc.call("app.system_action", {"action": str(action)})


def open_settings(page: str = "") -> None:
    """Open a page of Windows Settings by its ``ms-settings:`` name (``"bluetooth"``; empty: Settings' home)."""
    _rpc.call("app.open_settings", {"page": str(page or "")})


def list_windows() -> list:
    """Open windows, front-most first: ``{"hwnd", "title", "process", "path"}`` each (Llama Run's own aren't listed).

    The plugin's own calls need the "windows" permission; the model may list windows.
    """
    return list(_rpc.call("app.list_windows") or [])


def focus_window(hwnd: int, title: str = "") -> None:
    """Bring a window (an ``hwnd`` from :func:`list_windows`) to the front. A model's call asks the user first."""
    _rpc.call("app.focus_window", {"hwnd": int(hwnd), "title": str(title or "")})


def clipboard_sequence() -> int:
    """A number that changes whenever anything is copied: poll it, then read when it changed. Needs "clipboard"."""
    return int(_rpc.call("app.clipboard_sequence") or 0)


def read_clipboard():
    """The clipboard's text, or None (no text, or a password manager marked it private).

    The plugin's own calls need "clipboard"; a model's call asks the user every time.
    """
    return _rpc.call("app.read_clipboard")


def write_clipboard(text: str) -> bool:
    """Put text on the clipboard. False: another app held it. A model's call asks the user every time."""
    return _rpc.call("app.write_clipboard", {"text": str(text)}) is not False


def paste(text: str) -> None:
    """Copy ``text`` and press Ctrl+V a moment later, in the window that has focus once your call returns
    (picking an overlay result hides the overlay first). A model's call asks the user every time."""
    _rpc.call("app.paste", {"text": str(text)})


def empty_recycle_bin() -> None:
    """Empty the Recycle Bin; Windows asks the user first. The plugin's own calls need "filesystem"."""
    _rpc.call("app.empty_recycle_bin")


def shell_icon(target, size: int = 48):
    """The icon Explorer shows for a path or ``shell:AppsFolder\\<app id>``, as PNG bytes (None: it has none).

    Only draws a picture, so nothing asks; a path outside the plugin's data folder needs "filesystem".
    """
    data = _rpc.call("app.shell_icon", {"target": str(target), "size": int(size)})
    if not data:
        return None
    import base64
    return base64.b64decode(data)


def report_failure(kind: str, detail: str = "") -> None:
    """Report something that went wrong without an exception (a timeout, an empty answer) so it counts
    as a failure: it goes into the plugin's health log, and settings declared in plugin.json with
    ``"raise_on": [kind]`` and ``"autonomous": true`` may be moved by Llama Run when it keeps happening.

    ``kind`` is a short name like ``"LspTimeout"`` (letters, digits and _); ``detail`` is only logged.
    """
    import re
    import traceback

    ctx = _rpc.current_plugin()
    folder = ctx.folder.resolve() if ctx.folder else None
    frames = []
    for fr in traceback.extract_stack()[:-1]:
        try:
            path = Path(fr.filename).resolve()
        except (OSError, ValueError):
            continue
        if folder is not None and folder in path.parents and (folder / ".deps") not in path.parents:
            frames.append({"file": path.relative_to(folder).as_posix(), "line": fr.lineno or 0,
                           "function": re.sub(r"[^A-Za-z0-9_]+", "_", fr.name or "")[:40]})
    clean = re.sub(r"[^A-Za-z0-9_]+", "_", kind).strip("_")[:40] or "Failure"
    signature = {"type": clean, "frames": frames[-8:], "message": re.sub(r"[^A-Za-z0-9_]+", "_", detail).strip("_")[:40]}
    _rpc.notify("app.failure", {"part": "report", "message": f"{clean}: {detail}".rstrip(": "), "signature": signature, "plugin": ctx.name})


def log(level: LogLevel, message: str) -> None:
    """Write a line to this plugin's ``debug.log`` and the app log.

    ``debug`` lines are dropped unless LlamaRun runs in development mode.
    The log lives in ``PluginData/<plugin id>/debug.log`` so it survives plugin updates.
    """
    if level not in _LEVELS:
        raise ValueError(f"level must be one of {_LEVELS}")
    ctx = _rpc.current_plugin()
    if level == "debug" and not ctx.debug:
        return
    line = f"{_dt.datetime.now().isoformat(timespec='seconds')} [{level.upper()}] {message}"
    _write_log(ctx.data_dir / "debug.log", line)
    _rpc.notify("app.log", {"level": level, "message": str(message), "plugin": ctx.name})


def _write_log(path, line: str) -> None:
    with _log_lock:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists() and path.stat().st_size > _MAX_LOG_BYTES:
                path.replace(path.with_suffix(".log.1"))
            with path.open("a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except OSError:
            pass


# ------------------------------------------------------------------ theme


def set_theme(css: str) -> None:
    """Restyle Llama Run's windows (overlay, chat, settings) with your CSS. Needs ``appearance``.

    The app is styled with CSS variables, so most themes only set a few, e.g.
    ``:root { --primary: oklch(0.7 0.2 150); --radius: 4px }``. Call again to
    replace it; it is removed when the plugin stops.
    """
    _rpc.call("appearance.set_css", {"css": css})


def clear_theme() -> None:
    _rpc.call("appearance.set_css", {"css": ""})


# ------------------------------------------------------------------ shortcuts

_shortcuts: dict = {}
_shortcuts_lock = threading.Lock()


def add_shortcut(accelerator: str, callback, *, id: str = "") -> None:  # noqa: A002
    """Call ``callback()`` when the user presses ``accelerator`` anywhere, e.g. ``"Ctrl+Alt+E"``.

    Uses Electron's accelerator syntax (``Ctrl``, ``Alt``, ``Shift``, ``Super``,
    ``CmdOrCtrl``, letters, ``F1``–``F24``, ``Space``…). Adding the same ``id``
    again replaces its shortcut, which suits a shortcut the user picks in
    settings. Raises :class:`~llamarun.PluginError` when the shortcut is
    invalid or taken. Shortcuts are removed when the plugin stops.
    """
    key = id or accelerator
    _rpc.call("app.shortcut.register", {"id": key, "accelerator": str(accelerator)})
    with _shortcuts_lock:
        _shortcuts[key] = callback


def remove_shortcut(id: str) -> None:  # noqa: A002
    """Remove a shortcut added with :func:`add_shortcut` (by its ``id``, or its accelerator if it had none)."""
    with _shortcuts_lock:
        _shortcuts.pop(id, None)
    _rpc.call("app.shortcut.unregister", {"id": id})


def _shortcut_pressed(params: dict) -> None:
    with _shortcuts_lock:
        callback = _shortcuts.get(str(params.get("id", "")))
    if callback is None:
        return
    try:
        callback()
    except Exception as exc:
        log("error", f"shortcut handler failed: {exc}")
