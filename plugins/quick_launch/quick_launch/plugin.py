"""Quick Launch: keystroke-launcher features in Llama Run's overlay.

Type in the overlay and results appear under the input box (an SDK 1.10
search provider): apps, a calculator with unit and currency conversion,
files and folders, web search shortcuts, open windows, system commands,
Windows Settings pages, clipboard history, shell commands and URLs. Every
feature is also a tool the model can call, and a few are /commands.

Prefixes narrow the results:
    >  command      run a shell command in a terminal
    <  title        switch to an open window
    f  name         files and folders only
    clip [text]     clipboard history
    yt / g / wiki … search the web with that site
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import llamarun
from llamarun import app, chats, permissions, settings, storage, ui

from . import calc, fuzzy, system, web, winapi
from .apps import App, AppIndex, launch
from .clipboard import ClipboardHistory
from .files import FileIndex

RATES_URL = "https://api.frankfurter.app/latest"
RATES_MAX_AGE = 12 * 3600
_NO_WINDOW = 0x08000000
_NEW_CONSOLE = 0x00000010
_RISKY_EXTENSIONS = {".exe", ".bat", ".cmd", ".ps1", ".msi", ".vbs", ".js", ".jse", ".wsf", ".lnk", ".scr", ".com", ".reg", ".hta"}

R = ui.SearchResult

DEFAULTS: Dict[str, Any] = {
    "apps": True, "calculator": True, "files": True, "web": True, "windows": True, "system": True,
    "clipboard": True, "shell": True, "urls": True,
    "enter_opens": True, "engine": "g", "terminal": "powershell", "file_folders": "",
    "clipboard_size": 50, "paste_on_pick": True,
}


def opt(name: str) -> Any:
    return settings.get(name, DEFAULTS[name])


def looks_like_question(text: str) -> bool:
    """Text meant for the model, so the top result shouldn't run on Enter."""
    t = text.strip().lower()
    return "?" in t or len(t.split()) > 3


class QuickLaunch(llamarun.Plugin):
    def on_load(self) -> None:
        self.apps = AppIndex(cached=[App(**a) for a in storage.get("apps", []) if isinstance(a, dict)],
                             on_update=lambda apps: storage.set("apps", [{"name": a.name, "app_id": a.app_id} for a in apps]))
        self.files = FileIndex(self._file_roots())
        self.clips = ClipboardHistory(winapi.read_clipboard_text, winapi.clipboard_sequence, limit=int(opt("clipboard_size")))
        self._rates: Dict[str, float] = storage.get("rates", {}) or {}
        self._rates_at: float = float(storage.get("rates_at", 0) or 0)
        self._rates_loading = False
        self._windows_cache: tuple = (0.0, [])

        ui.settings(
            ui.Heading("What shows up as you type", level=3),
            ui.Switch("apps", "Apps", default=True, description="Installed apps, from the Start menu."),
            ui.Switch("calculator", "Calculator", default=True, description="Sums, units (10 km to mi) and currencies (25 usd in inr)."),
            ui.Switch("files", "Files and folders", default=True, description="From the folders below. Type f and a name for files only."),
            ui.Switch("web", "Web search", default=True, description="yt, g, b, ddg, wiki, gh, maps, amz, so or r, then what to search for."),
            ui.Switch("windows", "Open windows", default=True, description="Switch to a window by its title. Type < to list them all."),
            ui.Switch("system", "System commands and Settings pages", default=True, description="Lock, sleep, restart, shut down, Wi-Fi settings…"),
            ui.Switch("clipboard", "Clipboard history", default=True,
                      description="Type clip to see what you copied. Kept in memory only; text password managers mark private is skipped."),
            ui.Switch("shell", "Shell commands", default=True, description="Type > and a command to run it in a terminal."),
            ui.Switch("urls", "Web addresses", default=True, description="Open a typed address in your browser."),
            ui.Separator(),
            ui.Switch("enter_opens", "Enter opens the top match", default=True,
                      description="For a close match (an app's name, a sum). Off: Enter always asks your model; use the arrow keys to pick a result."),
            ui.Select("engine", "Search the web with", options=[(e.keyword, e.name) for e in web.ENGINES], default="g"),
            ui.Select("terminal", "Run shell commands in", options=[("powershell", "PowerShell"), ("cmd", "Command Prompt")], default="powershell"),
            ui.Textarea("file_folders", "Folders to search", default="",
                        description="One per line. Empty: Desktop, Documents, Downloads, Pictures, Music, Videos and OneDrive."),
            ui.Slider("clipboard_size", "Clipboard items to keep", default=50, min=10, max=200),
            ui.Switch("paste_on_pick", "Paste a clipboard item when you pick it", default=True),
        )
        ui.add_search_provider(self.search, label="Quick Launch", id="quick-launch")

        chats.add_command("open", self.cmd_open, description="Open an app, file, folder or web address", args="<name>")
        chats.add_command("calc", self.cmd_calc, description="Calculate, or convert units and currencies", args="<sum or 10 km to mi>")
        chats.add_command("files", self.cmd_files, description="Find files and folders by name", args="<name>")
        chats.add_command("clip", self.cmd_clip, description="Clipboard history", args="[text]")

        self.apps.refresh()
        self.files.refresh()
        if opt("clipboard"):
            self.clips.start()

    def on_unload(self) -> None:
        self.clips.stop()

    def on_clear_clipboard(self) -> None:
        self.clips.clear()
        ui.toast("Clipboard history cleared", kind="success")

    def on_refresh(self) -> None:
        self.apps.refresh()
        self.files.refresh()
        ui.toast("Refreshing apps and files", description="New ones show up in a few seconds.")

    @settings.on_change
    def settings_changed(self, changed: Dict[str, Any]) -> None:
        if "file_folders" in changed:
            self.files.set_roots(self._file_roots())
        if "clipboard_size" in changed:
            self.clips.limit = int(changed["clipboard_size"])
        if "clipboard" in changed:
            (self.clips.start if changed["clipboard"] else self.clips.stop)()

    def _file_roots(self) -> Optional[List[Path]]:
        lines = [ln.strip().strip('"') for ln in str(opt("file_folders") or "").splitlines() if ln.strip()]
        roots = [Path(os.path.expandvars(os.path.expanduser(ln))) for ln in lines]
        return [r for r in roots if r.is_dir()] or None

    # ------------------------------------------------------------ actions

    def copy(self, text: str) -> None:
        self.clips.paused = True
        try:
            winapi.write_clipboard_text(text)
            self.clips.poll()  # take note of our own copy without adding it again
        finally:
            self.clips.paused = False
        self.clips.add(text)

    def paste(self, text: str) -> None:
        self.copy(text)
        if opt("paste_on_pick"):
            # The overlay hides once this returns; paste into the window that gets focus back.
            threading.Timer(0.25, winapi.send_paste).start()

    def open_path(self, path: str) -> None:
        app.open_path(path)

    def run_in_terminal(self, command: str) -> None:
        home = os.environ.get("USERPROFILE") or str(Path.home())
        if opt("terminal") == "cmd":
            argv = ["cmd.exe", "/k", command]
        else:
            argv = ["powershell.exe", "-NoExit", "-NoLogo", "-Command", command]
        subprocess.Popen(argv, cwd=home, creationflags=_NEW_CONSOLE)

    def run_system(self, cmd: system.Command, *, ask: bool) -> bool:
        if ask and not ui.confirm(f"{cmd.name}?", message=cmd.description + ". Unsaved work in open apps may be lost." if cmd.confirm else cmd.description,
                                  confirm_label=cmd.name, destructive=cmd.confirm):
            return False
        cmd.run()
        return True

    def windows(self) -> list:
        at, cached = self._windows_cache
        if time.monotonic() - at < 1.5:
            return cached
        found = winapi.list_windows(skip_pid=os.getppid())
        found = [w for w in found if w.process.lower() not in ("llamarun.exe", "llama run.exe", "electron.exe")]
        self._windows_cache = (time.monotonic(), found)
        return found

    # ------------------------------------------------------------ currency

    def rates(self) -> Dict[str, float]:
        if (not self._rates or time.time() - self._rates_at > RATES_MAX_AGE) and not self._rates_loading and permissions.has("network"):
            self._rates_loading = True
            threading.Thread(target=self._fetch_rates, name="quick-launch-rates", daemon=True).start()
        return self._rates

    def _fetch_rates(self) -> None:
        try:
            req = urllib.request.Request(RATES_URL, headers={"User-Agent": "LlamaRun-QuickLaunch"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            rates = {str(k).upper(): float(v) for k, v in (data.get("rates") or {}).items()}
            rates[str(data.get("base") or "EUR").upper()] = 1.0
            self._rates, self._rates_at = rates, time.time()
            storage.set("rates", rates)
            storage.set("rates_at", self._rates_at)
        except Exception as exc:  # noqa: BLE001 - offline: try again on the next search
            app.log("warning", f"couldn't fetch exchange rates: {exc}")
        finally:
            self._rates_loading = False

    # ------------------------------------------------------------ search

    def search(self, text: str) -> List[ui.SearchResult]:
        q = text.strip()
        if not q:
            return []
        lower = q.lower()

        if q.startswith(">"):
            return self._shell_results(q[1:].strip()) if opt("shell") else []
        if q.startswith("<"):
            return self._window_results(q[1:].strip(), limit=10, only=True) if opt("windows") else []
        if lower.startswith("f ") and opt("files"):
            return self._file_results(q[2:].strip(), limit=10, only=True)
        if (lower == "clip" or lower.startswith("clip ")) and opt("clipboard"):
            return self._clip_results(q[4:].strip())

        results: List[ui.SearchResult] = []
        if opt("web"):
            hit = web.split_keyword(q)
            if hit:
                engine, terms = hit
                link = web.search_url(engine, terms)
                results.append(R(f"Search {engine.name} for “{terms}”", subtitle=link, icon=engine.icon, primary=True, score=96,
                                 on_select=lambda link=link: app.open_url(link)))
        if opt("urls"):
            url = web.as_url(q)
            if url:
                results.append(R(f"Open {url}", subtitle="In your browser", icon="globe", primary=True, score=95,
                                 on_select=lambda url=url: app.open_url(url)))
        if opt("calculator"):
            results += self._calc_results(q)

        question = looks_like_question(q)
        if opt("windows"):
            results += self._window_results(q, limit=3)
        if opt("apps"):
            for s, a in self.apps.search(q, limit=5):
                results.append(R(a.name, subtitle="Store app" if a.is_store_app else "App", icon="app-window", score=s,
                                 primary=s >= 70 and not question, on_select=lambda a=a: launch(a)))
        if opt("system"):
            for s, c in system.search_commands(q, limit=2):
                results.append(R(c.name, subtitle=c.description, icon=c.icon, score=s - 5, primary=s >= 90 and not question,
                                 on_select=lambda c=c: self.run_system(c, ask=c.confirm)))
            for s, name in system.search_settings(q, limit=2):
                results.append(R(name, subtitle="Windows Settings", icon="settings", score=s - 10, primary=s >= 90 and not question,
                                 on_select=lambda n=name: system.open_settings(n)))
        if opt("files") and len(q) >= 3 and not question:
            results += self._file_results(q, limit=3)
        if opt("web") and not web.split_keyword(q):
            engine = web.engine(str(opt("engine"))) or web.ENGINES[0]
            fallback = web.search_url(engine, q)
            results.append(R(f"Search {engine.name} for “{q}”", subtitle="Web search", icon=engine.icon, score=1,
                             on_select=lambda fallback=fallback: app.open_url(fallback)))

        results.sort(key=lambda r: -r.score)
        if not opt("enter_opens"):
            for r in results:
                r.primary = False
        else:
            for r in results[1:]:
                r.primary = False  # only the top one may run on Enter
        return results[:12]

    def _calc_results(self, q: str) -> List[ui.SearchResult]:
        rates = self.rates() if calc.mentions_currency(q) else self._rates
        conv = calc.convert(q, rates=rates)
        if conv:
            value = calc.format_number(conv.value)
            plain = calc.plain_number(conv.value)
            note = f"{calc.format_number(conv.amount)} {conv.from_unit} · Enter copies"
            if conv.kind == "currency" and self._rates_at:
                note += f" · rates of {time.strftime('%d %b', time.localtime(self._rates_at))}"
            return [R(f"{value} {conv.to_unit}", subtitle=note, icon="arrow-right-left", primary=True, score=97,
                      on_select=lambda: self.copy(plain))]
        if calc.mentions_currency(q) and not rates:
            return [R("Getting exchange rates…", subtitle="Keep typing, or try again in a moment", icon="arrow-right-left", score=97)]
        if calc.looks_like_math(q):
            try:
                value = calc.evaluate(q)
            except calc.CalcError:
                return []
            plain = calc.plain_number(value)
            return [R(f"= {calc.format_number(value)}", subtitle=f"{q} · Enter copies", icon="calculator", primary=True, score=97,
                      on_select=lambda: self.copy(plain))]
        return []

    def _window_results(self, q: str, *, limit: int, only: bool = False) -> List[ui.SearchResult]:
        wins = self.windows()
        if only and not q:
            picked = [(50.0, w) for w in wins[:limit]]
        else:
            picked = fuzzy.rank(q, wins, key=lambda w: f"{w.title} {w.process.rsplit('.', 1)[0]}", limit=limit,
                                minimum=30 if only else 60)
        return [R(w.title, subtitle=f"Switch to {w.process or 'window'}", icon="monitor", score=s + 3,
                  primary=only or (s >= 75 and not looks_like_question(q)), on_select=lambda w=w: winapi.focus_window(w.hwnd))
                for s, w in picked]

    def _file_results(self, q: str, *, limit: int, only: bool = False) -> List[ui.SearchResult]:
        if not q:
            return [R("Type a file or folder name", subtitle=f"{self.files.count:,} indexed", icon="folder-open")] if only else []
        return [R(e.name, subtitle=e.path, icon="folder-open" if e.is_dir else "file-text", score=(s if only else s - 35),
                  primary=only and i == 0, on_select=lambda p=e.path: self.open_path(p))
                for i, (s, e) in enumerate(self.files.search(q, limit=limit))]

    def _clip_results(self, q: str) -> List[ui.SearchResult]:
        clips = self.clips.search(q, limit=10)
        if not clips:
            return [R("Nothing copied yet" if not q else "No copied text matches", subtitle="Text you copy shows up here", icon="clipboard-list")]
        return [R(c.preview(), subtitle=f"Copied {time.strftime('%H:%M', time.localtime(c.at))} · Enter pastes" if opt("paste_on_pick")
                  else "Enter copies", icon="clipboard-list", primary=i == 0, score=50 - i, on_select=lambda t=c.text: self.paste(t))
                for i, c in enumerate(clips)]

    def _shell_results(self, command: str) -> List[ui.SearchResult]:
        if not command:
            return [R("Type a command to run", subtitle="It opens in a terminal", icon="square-terminal")]
        shell = "Command Prompt" if opt("terminal") == "cmd" else "PowerShell"
        return [R(command, subtitle=f"Run in {shell}", icon="square-terminal", primary=True, score=99,
                  on_select=lambda: self.run_in_terminal(command))]

    # ------------------------------------------------------------ /commands

    def cmd_open(self, args: str, chat_id: str) -> str:
        name = args.strip()
        if not name:
            return "Usage: `/open <app, file, folder or web address>`"
        url = web.as_url(name)
        if url:
            app.open_url(url)
            return f"Opened {url}."
        if os.path.exists(name):
            self.open_path(name)
            return f"Opened `{name}`."
        found = self.apps.find(name)
        if found:
            launch(found)
            return f"Opened **{found.name}**."
        return f"No app called “{name}”. Try `/files {name}`."

    def cmd_calc(self, args: str, chat_id: str) -> str:
        try:
            return self.calculate(args)
        except llamarun.ToolError as exc:
            return str(exc)

    def cmd_files(self, args: str, chat_id: str) -> str:
        hits = self.files.search(args, limit=10)
        if not hits:
            return "No files or folders match." if self.files.ready else "Still indexing your folders; try again in a moment."
        return "\n".join(f"- {'📁' if e.is_dir else '📄'} `{e.path}`" for _, e in hits)

    def cmd_clip(self, args: str, chat_id: str) -> str:
        clips = self.clips.search(args, limit=10)
        if not clips:
            return "Nothing in the clipboard history yet."
        return "\n".join(f"{i + 1}. {c.preview(120)}" for i, c in enumerate(clips))

    # ------------------------------------------------------------ model tools

    @llamarun.tool
    def find_apps(self, query: str, limit: int = 10) -> list:
        """List installed apps whose name matches, best first.

        Args:
            query: Part of the app's name.
            limit: At most this many, 1 to 50.
        """
        return [{"name": a.name, "store_app": a.is_store_app} for _, a in self.apps.search(query, limit=max(1, min(50, limit)))]

    @llamarun.tool
    def open_app(self, name: str) -> str:
        """Open an installed app by name (the closest match from the Start menu).

        Args:
            name: The app's name, such as "Spotify" or "Visual Studio Code".
        """
        found = self.apps.find(name)
        if not found:
            raise llamarun.ToolError(f"No installed app matches {name!r}.")
        launch(found)
        return f"Opened {found.name}."

    @llamarun.tool
    def calculate(self, expression: str) -> str:
        """Calculate an expression, or convert units or currencies.

        Examples: "2^10 + sqrt(16)", "15% of 80", "10 km to mi", "72 f in c", "25 usd to inr".

        Args:
            expression: The sum or conversion.
        """
        q = expression.strip()
        conv = calc.convert(q, rates=self.rates() if calc.mentions_currency(q) else self._rates)
        if conv is None and calc.mentions_currency(q) and permissions.has("network") and not self._rates:
            self._fetch_rates()
            conv = calc.convert(q, rates=self._rates)
        if conv:
            return f"{calc.format_number(conv.amount)} {conv.from_unit} = {calc.format_number(conv.value)} {conv.to_unit}"
        try:
            return f"{q} = {calc.format_number(calc.evaluate(q))}"
        except calc.CalcError as exc:
            raise llamarun.ToolError(f"Can't calculate {q!r}: {exc}") from None

    @llamarun.tool
    def search_files(self, query: str, limit: int = 10) -> list:
        """Find files and folders in the user's folders (Desktop, Documents, Downloads…) by name.

        Args:
            query: Part of the file or folder name.
            limit: At most this many, 1 to 50.
        """
        if not self.files.ready:
            self.files.refresh(wait=True)
        return [{"path": e.path, "folder": e.is_dir} for _, e in self.files.search(query, limit=max(1, min(50, limit)))]

    @llamarun.tool
    def open_file(self, path: str) -> str:
        """Open a file or folder with its default app (a folder opens in File Explorer).

        Args:
            path: The full path.
        """
        p = Path(path)
        if not p.exists():
            raise llamarun.ToolError(f"{path} doesn't exist.")
        if p.suffix.lower() in _RISKY_EXTENSIONS and not ui.confirm(f"Run {p.name}?", message=f"Your model wants to open {p}, which runs a program.",
                                                                   confirm_label="Run", destructive=True):
            raise llamarun.ToolError("The user said no.")
        self.open_path(str(p))
        return f"Opened {p}."

    @llamarun.tool
    def web_search(self, query: str, site: str = "") -> str:
        """Open a web search in the user's browser.

        Args:
            query: What to search for.
            site: Google, Bing, DuckDuckGo, YouTube, Wikipedia, GitHub, Google Maps, Amazon, Stack Overflow or Reddit
                (or its keyword: g, b, ddg, yt, wiki, gh, maps, amz, so, r). Empty: the user's default.
        """
        engine = web.engine(site) if site else web.engine(str(opt("engine")))
        if engine is None:
            raise llamarun.ToolError(f"Unknown site {site!r}. Use one of: {', '.join(e.name for e in web.ENGINES)}.")
        url = web.search_url(engine, query)
        app.open_url(url)
        return f"Opened {url}"

    @llamarun.tool
    def open_url(self, url: str) -> str:
        """Open a web address in the user's browser.

        Args:
            url: An http(s) address or a bare domain such as "github.com".
        """
        link = web.as_url(url)
        if not link:
            raise llamarun.ToolError(f"{url!r} isn't a web address.")
        app.open_url(link)
        return f"Opened {link}"

    @llamarun.tool
    def list_windows(self) -> list:
        """The windows open on the user's screen, front-most first: title and program."""
        return [{"title": w.title, "program": w.process} for w in self.windows()]

    @llamarun.tool
    def switch_to_window(self, title: str) -> str:
        """Bring an open window to the front, by (part of) its title or its program's name.

        Args:
            title: Part of the window's title, or the program, such as "chrome".
        """
        picked = fuzzy.rank(title, self.windows(), key=lambda w: f"{w.title} {w.process.rsplit('.', 1)[0]}", limit=1, minimum=30)
        if not picked:
            raise llamarun.ToolError(f"No open window matches {title!r}.")
        w = picked[0][1]
        winapi.focus_window(w.hwnd)
        return f"Switched to “{w.title}”."

    @llamarun.tool
    def system_command(self, command: str) -> str:
        """Lock, sleep, hibernate, restart, shut down or sign out of the PC, or empty the Recycle Bin.

        Everything except lock asks the user first.

        Args:
            command: lock, sleep, hibernate, restart, shutdown, signout or recycle.
        """
        try:
            cmd = system.command(command.strip().lower())
        except KeyError as exc:
            raise llamarun.ToolError(str(exc.args[0])) from None
        if not self.run_system(cmd, ask=cmd.id != "lock"):
            raise llamarun.ToolError("The user said no.")
        return f"Done: {cmd.name}."

    @llamarun.tool
    def open_windows_settings(self, page: str) -> str:
        """Open a page of Windows Settings, such as "Display", "Bluetooth", "Wi-Fi" or "Windows Update".

        Args:
            page: The page's name.
        """
        hits = system.search_settings(page, limit=1)
        if not hits:
            raise llamarun.ToolError(f"No Settings page matches {page!r}. Pages: {', '.join(system.SETTINGS_PAGES)}.")
        name = hits[0][1]
        system.open_settings(name)
        return f"Opened {name}."

    @llamarun.tool
    def clipboard_history(self, limit: int = 10) -> list:
        """The text the user copied recently, newest first. The user is asked before it is shared.

        Args:
            limit: At most this many, 1 to 50.
        """
        clips = self.clips.search("", limit=max(1, min(50, limit)))
        if not clips:
            return []
        if not ui.confirm("Share your clipboard history?", message=f"Your model asked for the last {len(clips)} things you copied.",
                          confirm_label="Share"):
            raise llamarun.ToolError("The user chose not to share their clipboard history.")
        return [c.text for c in clips]

    @llamarun.tool
    def copy_to_clipboard(self, text: str) -> str:
        """Put text on the user's clipboard.

        Args:
            text: What to copy.
        """
        self.copy(text)
        return "Copied."

    @llamarun.tool
    def run_in_terminal_window(self, command: str) -> str:
        """Open a terminal window running a command, so the user sees it and its output. The user is asked first.

        Args:
            command: The command line.
        """
        if not ui.confirm("Run this command?", message=command, confirm_label="Run", destructive=True):
            raise llamarun.ToolError("The user said no.")
        self.run_in_terminal(command)
        return "Started it in a terminal window; its output shows there."
