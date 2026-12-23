import base64
import json
import math
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE.parent), str(HERE.parents[2] / "sdk" / "python")]

import llamarun  # noqa: E402
from llamarun import _rpc, settings, ui  # noqa: E402
from quick_launch import calc, fuzzy, icons, system, web  # noqa: E402
from quick_launch.apps import App, AppIndex, parse_start_apps  # noqa: E402
from quick_launch.clipboard import ClipboardHistory  # noqa: E402
from quick_launch.files import FileIndex, icon_for, walk  # noqa: E402


# --------------------------------------------------------------------- fuzzy

def test_fuzzy_ranks_exact_prefix_words_initials_then_letters():
    s = fuzzy.score
    assert s("notepad", "Notepad") == 100
    assert s("note", "Notepad") > s("pad", "Notepad") > 0
    assert s("code", "Visual Studio Code") >= 65
    assert s("vsc", "Visual Studio Code") == 70
    assert s("stu cod", "Visual Studio Code") == 65
    assert s("ntpd", "Notepad") > 0
    assert s("xyz", "Notepad") == 0 and s("", "Notepad") == 0
    ranked = fuzzy.rank("calc", ["Calculator", "Calendar", "Recalc Tool", "Paint"], key=str)
    assert [name for _, name in ranked][:2] == ["Calculator", "Recalc Tool"] and "Paint" not in [n for _, n in ranked]


# --------------------------------------------------------------------- calculator

def test_calculator_handles_arithmetic_safely():
    assert calc.evaluate("2^10 + sqrt(16)") == 1028
    assert calc.evaluate("15% of 80") == 12
    assert calc.evaluate("2pi") == pytest.approx(2 * math.pi)
    assert calc.evaluate("5!") == 120
    assert calc.evaluate("1,000 * 3") == 3000
    assert calc.evaluate("7 // 2 + 7 % 2") == 4
    for bad in ("__import__('os')", "open('x')", "2 ** 99999", "(lambda: 1)()", "1/0", "hello", "999999!"):
        with pytest.raises(calc.CalcError):
            calc.evaluate(bad)


def test_calculator_refuses_numbers_too_long_to_show_and_stays_quick():
    for huge in ("9^9^9", "10^5000", "(10^4000) * (10^4000)", "2^10000 * 2^10000", "fact(1000) * fact(1000)"):
        with pytest.raises(calc.CalcError):
            calc.evaluate(huge)
    assert calc.format_number(calc.evaluate("2^10000"))


def test_a_comma_separates_arguments_or_thousands():
    assert calc.evaluate("max(5,100)") == 100 and calc.evaluate("min(1, 200)") == 1
    assert calc.evaluate("1,000,000 + 1") == 1000001 and calc.evaluate("sqrt(1,000,000)") == 1000
    assert calc.evaluate("log10(1000)") == 3 and calc.evaluate("3(4+1)") == 15


def test_calculator_only_claims_text_that_looks_like_math():
    assert calc.looks_like_math("2+2") and calc.looks_like_math("sqrt(9)") and calc.looks_like_math("3 * pi")
    assert not calc.looks_like_math("notepad") and not calc.looks_like_math("1990") and not calc.looks_like_math("what is love")


def test_numbers_are_formatted_for_reading_and_copying():
    assert calc.format_number(1234567) == "1,234,567"
    assert calc.format_number(2.5) == "2.5"
    assert calc.format_number(1 / 3) == "0.3333333333"
    assert calc.plain_number(1234.5) == "1234.5"


def test_unit_and_temperature_conversions():
    c = calc.convert("10 km to mi")
    assert c.kind == "length" and c.value == pytest.approx(6.21371, rel=1e-4)
    assert calc.convert("72 f in c").value == pytest.approx(22.2222, rel=1e-4)
    assert calc.convert("0 c to k").value == pytest.approx(273.15)
    assert calc.convert("1 GiB in MB").value == pytest.approx(1073.741824)
    assert calc.convert("2 hours to minutes").value == 120
    assert calc.convert("5 feet in cm").value == pytest.approx(152.4)
    assert calc.convert("1 acre to sqft").value == pytest.approx(43560, rel=1e-4)
    assert calc.convert("10 km to kg") is None  # different dimensions
    assert calc.convert("go to work") is None


def test_conversions_name_a_kind_with_its_own_icon():
    assert calc.convert("25 usd in inr") is None  # currencies aren't converted
    for text in ("10 km to mi", "5 kg in lb", "72 f in c", "2 gb to mb"):
        assert calc.KIND_ICONS[calc.convert(text).kind]

def test_web_keywords_and_urls():
    engine, terms = web.split_keyword("yt lofi beats")
    assert engine.name == "YouTube" and terms == "lofi beats"
    assert web.search_url(engine, terms) == "https://www.youtube.com/results?search_query=lofi+beats"
    assert web.split_keyword("hello world") is None and web.split_keyword("yt") is None
    assert web.engine("Wikipedia").keyword == "wiki" and web.engine("ddg").name == "DuckDuckGo"
    assert web.as_url("github.com/foo") == "https://github.com/foo"
    assert web.as_url("https://example.org/a?b=1") == "https://example.org/a?b=1"
    assert web.as_url("localhost:5173") == "http://localhost:5173"
    assert web.as_url("notepad") is None and web.as_url("what is example.com") is None and web.as_url("3.14") is None


# --------------------------------------------------------------------- apps

def test_start_apps_are_parsed_deduplicated_and_cleaned():
    raw = json.dumps([
        {"Name": "Notepad", "AppID": "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"},
        {"Name": "Visual Studio Code", "AppID": "C:\\Users\\x\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"},
        {"Name": "Uninstall Foo", "AppID": "C:\\Foo\\uninst.exe"},
        {"Name": "notepad", "AppID": "dup"},
        {"Name": "", "AppID": "x"},
    ])
    apps = parse_start_apps(raw)
    assert [a.name for a in apps] == ["Notepad", "Visual Studio Code"]
    assert apps[0].is_store_app and not apps[1].is_store_app
    assert parse_start_apps(json.dumps({"Name": "Solo", "AppID": "solo"})) == [App("Solo", "solo")]
    assert parse_start_apps("") == []


def test_app_index_searches_the_cached_list_and_refreshes():
    loaded = [App("Spotify", "Spotify.exe"), App("Notepad", "np")]
    saved = []
    index = AppIndex(lambda: loaded, cached=[App("Old", "old")], on_update=saved.append)
    index._loaded_at = float("inf")  # fresh: searching doesn't start a refresh
    assert index.find("old").name == "Old"
    index.refresh(wait=True)
    assert saved == [loaded] and index.find("spot").name == "Spotify"
    assert index.search("zzz") == []


# --------------------------------------------------------------------- files

def test_files_are_indexed_and_found_by_name(tmp_path):
    (tmp_path / "Projects" / "LlamaRun").mkdir(parents=True)
    (tmp_path / "Projects" / "LlamaRun" / "notes.md").write_text("x")
    (tmp_path / "Projects" / "node_modules" / "pkg").mkdir(parents=True)
    (tmp_path / "Projects" / "node_modules" / "pkg" / "notes.md").write_text("x")
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "Budget 2026.xlsx").write_text("x")
    entries = walk([tmp_path])
    paths = {Path(e.path).relative_to(tmp_path).as_posix() for e in entries}
    assert "Projects/LlamaRun/notes.md" in paths and "Projects/node_modules" in paths
    assert "Projects/node_modules/pkg" not in paths and ".hidden" not in paths

    index = FileIndex([tmp_path])
    index.refresh(wait=True)
    assert index.ready and index.count == len(entries)
    assert index.search("budget")[0][1].name == "Budget 2026.xlsx"
    top = index.search("llamarun")[0][1]
    assert top.is_dir and top.name == "LlamaRun"
    assert index.search("") == []
    assert len(walk([tmp_path], limit=2)) == 2


def test_the_quick_test_of_names_misses_nothing_a_search_would_show():
    names = ["VisualStudioCode", "visual-studio_code", "Wi-Fi settings", "Budget 2026.xlsx", "notes.md", "LlamaRun", "My Holiday Photos"]
    for query in ("visual", "studio code", "vsc", "wifi", "wi fi", "wi-fi", "budget 26", "2026", "stu cod", "s.md", "mhp", "holi pho", "llama run", "zz"):
        may_match = fuzzy.matcher(query)
        for name in names:
            assert may_match(fuzzy.search_key(name)) or fuzzy.score(query, name) < fuzzy.CLOSE, (query, name)


def test_changing_the_folders_during_a_walk_walks_again(tmp_path, monkeypatch):
    import threading

    from quick_launch import files
    for name in ("old", "new"):
        (tmp_path / name).mkdir()
        (tmp_path / name / f"{name}.txt").write_text("x")
    started, go_on = threading.Event(), threading.Event()

    def slow_walk(roots, **options):
        started.set()
        go_on.wait(5)
        return walk(roots, **options)

    monkeypatch.setattr(files, "walk", slow_walk)
    index = FileIndex([tmp_path / "old"])
    index.refresh()
    started.wait(5)
    index.set_roots([tmp_path / "new"])
    go_on.set()
    index.refresh(wait=True)
    assert [e.name for e in index.items] == ["new.txt"]


# --------------------------------------------------------------------- clipboard

def test_clipboard_history_records_changes_newest_first():
    clipboard = {"seq": 1, "text": "already there"}
    h = ClipboardHistory(lambda: clipboard["text"], lambda: clipboard["seq"], limit=3)
    assert h.poll() is True and h.items[0].text == "already there"
    assert h.poll() is False  # nothing new
    for i, text in enumerate(["one", "two", "three", "two"]):
        clipboard.update(seq=10 + i, text=text)
        h.poll()
    assert [c.text for c in h.items] == ["two", "three", "one"]  # deduplicated, capped at 3
    clipboard.update(seq=20, text=None)  # an image, or private text a password manager copied
    assert h.poll() is False
    clipboard.update(seq=21, text="   ")
    assert h.poll() is False
    assert [c.text for c in h.search("thr")] == ["three"]
    assert h.items[0].preview(5) == "two"
    h.paused = True
    clipboard.update(seq=22, text="mine")
    assert h.poll() is False
    h.clear()
    assert h.items == []


# --------------------------------------------------------------------- system

def test_system_commands_and_settings_pages_are_found_by_name():
    assert system.search_commands("lock")[0][1].id == "lock"
    assert system.search_commands("reboot")[0][1].id == "restart"
    assert system.search_commands("shut")[0][1].id == "shutdown"
    with pytest.raises(KeyError, match="lock"):
        system.command("explode")
    name = system.search_settings("bluetooth")[0][1]
    assert system.SETTINGS_PAGES[name] == "bluetooth"
    assert system.SETTINGS_PAGES[system.search_settings("wifi")[0][1]] == "network-wifi"


# --------------------------------------------------------------------- the plugin

class FakeApp:
    """Llama Run's side: records calls; ``refuse`` makes a core action fail as when the user says no."""

    def __init__(self):
        self.calls = []
        self.refuse = set()
        #: What Llama Run's clipboard holds, and what was written to it.
        self.clipboard = {"seq": 1, "text": None, "written": []}
        self.windows = [{"hwnd": 1, "title": "Inbox - Outlook", "process": "olk.exe", "path": "C:/Apps/olk.exe"},
                        {"hwnd": 2, "title": "README.md - Notepad", "process": "notepad.exe", "path": ""}]

    def transport(self, method, params):
        self.calls.append((method, params))
        if method in self.refuse:
            raise RuntimeError("The user didn't allow it. Ask them how to continue.")
        clip = self.clipboard
        if method in ("app.write_clipboard", "app.paste"):
            clip["written"].append(params["text"])
            clip.update(seq=clip["seq"] + 1, text=params["text"])
            return True
        return {"permissions.granted": ["search", "tools", "commands", "filesystem", "clipboard", "windows"],
                "app.list_apps": [{"name": "Notepad", "app_id": "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"}],
                "app.list_windows": self.windows, "app.clipboard_sequence": clip["seq"], "app.read_clipboard": clip["text"],
                "app.shell_icon": base64.b64encode(TINY_PNG).decode("ascii")}.get(method)

    def made(self, method):
        """The params (without the origin) of each call to ``method``."""
        return [{k: v for k, v in p.items() if k != "origin"} for m, p in self.calls if m == method]

    def core(self):
        """The core actions asked for, in order: (method, params without the origin)."""
        return [(m, {k: v for k, v in p.items() if k != "origin"}) for m, p in self.calls
                if m in ("app.open_path", "app.open_url", "app.launch_app", "app.run_in_terminal", "app.system_action", "app.open_settings")]


@pytest.fixture
def plugin(monkeypatch, tmp_path):
    fake = FakeApp()
    _rpc.set_transport(fake.transport, lambda *a: None)
    from llamarun import storage
    store = {}
    monkeypatch.setattr(storage, "get", lambda k, d=None: store.get(k, d))
    monkeypatch.setattr(storage, "set", lambda k, v: store.__setitem__(k, v))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    from quick_launch import plugin as P
    extracted = []
    monkeypatch.setattr(P, "IconCache", lambda folder: icons.IconCache(tmp_path / "icons", extract=lambda src: extracted.append(src) or TINY_PNG))
    launched = []
    from quick_launch import apps as A
    real_launch = A.launch
    monkeypatch.setattr(P, "launch", lambda a: (launched.append(a.name), real_launch(a)))
    opened = []
    real_open_url, real_open_path = P.app.open_url, P.app.open_path
    monkeypatch.setattr(P.app, "open_url", lambda url: (opened.append(url), real_open_url(url)))
    monkeypatch.setattr(P.app, "open_path", lambda path: (opened.append(path), real_open_path(path)))
    monkeypatch.setattr(P.AppIndex, "refresh", lambda self, wait=False: None)
    monkeypatch.setattr(P.ClipboardHistory, "start", lambda self, interval=0.7: None)
    (tmp_path / "Documents").mkdir()
    (tmp_path / "Documents" / "Quarterly report.docx").write_text("x")

    p = P.QuickLaunch()
    p.on_load()
    p.files.refresh(wait=True)
    p.apps.items = [App("Notepad", "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"), App("Spotify", "Spotify.exe"),
                    App("Calculator", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App")]
    p.apps._loaded_at = 1e18
    p.extracted = extracted
    p.fake, p.clipboard, p.launched, p.opened = fake, fake.clipboard, launched, opened
    yield p
    _rpc.set_transport(None)
    ui._reset()
    settings._reset()


TINY_PNG = b"\x89PNG\r\n\x1a\nany image will do"


def pick(results, title_part):
    r = next(r for r in results if title_part in r.title)
    return r.on_select()


def test_it_registers_a_search_provider_commands_and_settings(plugin):
    methods = [m for m, _ in plugin.fake.calls]
    assert ("search.register", {"id": "quick-launch", "label": "Quick Launch"}) in plugin.fake.calls
    assert methods.count("commands.register") == 4 and "settings.register" in methods


def test_typing_an_app_name_preselects_it_and_enter_launches_it(plugin):
    results = plugin.search("notep")
    assert results[0].title == "Notepad" and results[0].primary
    assert sum(r.primary for r in results) == 1
    assert results[-1].title.startswith("Search Google") and not results[-1].primary
    results[0].on_select()
    assert plugin.launched == ["Notepad"]


def test_a_question_never_runs_on_enter(plugin):
    results = plugin.search("how do I open notepad faster")
    assert not any(r.primary for r in results)
    assert plugin.search("") == [] and plugin.search("   ") == []


def test_sums_and_conversions_are_copied(plugin):
    top = plugin.search("12*12")[0]
    assert top.title == "= 144" and top.primary
    top.on_select()
    assert plugin.clipboard["written"] == ["144"]
    assert plugin.clips.items[0].text == "144"  # recorded once, not twice
    assert len(plugin.clips.items) == 1
    conv = plugin.search("10 km to mi")[0]
    assert conv.title.startswith("6.21") and conv.icon == "ruler"
    assert not any("INR" in r.title for r in plugin.search("10 usd to inr"))


def test_web_keywords_and_addresses_open_in_the_browser(plugin):
    top = plugin.search("wiki Pune")[0]
    assert top.primary and "Wikipedia" in top.title
    top.on_select()
    top = plugin.search("github.com")[0]
    assert top.title == "Open https://github.com" and top.primary
    top.on_select()
    pick(plugin.search("best pizza near me"), "Search Google")
    assert plugin.opened == ["https://en.wikipedia.org/w/index.php?search=Pune", "https://github.com",
                             "https://www.google.com/search?q=best+pizza+near+me"]


def test_a_long_command_runs_whole(plugin):
    command = "Get-ChildItem C:/logs -Filter " + "a" * 2000 + " | Where-Object Length -gt 0 | Remove-Item -WhatIf"
    top = plugin.search("> " + command)[0]
    assert top.primary
    top.on_select()
    assert [c["command"] for c in plugin.fake.made("app.run_in_terminal")] == [command]


def test_long_text_is_scored_in_time(plugin):
    # Llama Run waits 1.2 s for results; the text is prepared once, not for each of thousands of names.
    names = [f"Some document name {i}.pdf" for i in range(5000)]
    started = time.perf_counter()
    assert fuzzy.rank("lorem ipsum dolor sit amet " * 4000, names, key=lambda n: n) == []
    assert time.perf_counter() - started < 1


def test_windows_files_clipboard_and_shell_prefixes(plugin, monkeypatch):
    wins = plugin.search("<")
    assert [r.title for r in wins] == ["Inbox - Outlook", "README.md - Notepad"]
    pick(plugin.search("outlook"), "Inbox")
    assert [c["hwnd"] for c in plugin.fake.made("app.focus_window")] == [1]

    files = plugin.search("f quarterly")
    assert files[0].title == "Quarterly report.docx" and files[0].primary
    files[0].on_select()
    assert plugin.opened[-1].endswith("Quarterly report.docx")
    assert any("Quarterly" in r.title for r in plugin.search("quarterly"))  # also among everything else

    assert plugin.search("clip")[0].title == "Nothing copied yet"
    plugin.clips.add("hello there")
    pastes = []
    monkeypatch.setattr(plugin.__class__, "paste", lambda self, text: pastes.append(text))
    top = plugin.search("clip hel")[0]
    assert top.title == "hello there" and top.primary
    top.on_select()
    assert pastes == ["hello there"]

    top = plugin.search("> git status")[0]
    assert top.title == "git status" and top.primary and "PowerShell" in top.subtitle
    top.on_select()
    assert plugin.fake.core()[-1] == ("app.run_in_terminal", {"command": "git status", "shell": "powershell"})


def test_system_commands_and_settings_are_done_by_llama_run(plugin, monkeypatch):
    asked = []
    monkeypatch.setattr(ui, "confirm", lambda *a, **k: asked.append(a[0]) or False)
    pick(plugin.search("restart"), "Restart")
    pick(plugin.search("lock"), "Lock")
    pick(plugin.search("bluetooth"), "Bluetooth")
    # Llama Run confirms a restart itself (the plugin no longer asks, or runs shutdown.exe).
    assert asked == []
    assert plugin.fake.core() == [("app.system_action", {"action": "restart"}), ("app.system_action", {"action": "lock"}),
                                  ("app.open_settings", {"page": "bluetooth"})]


def test_features_can_be_turned_off(plugin):
    settings._apply({"apps": False, "web": False, "enter_opens": False})
    results = plugin.search("notepad")
    assert all(r.title != "Notepad" or "Switch" in r.subtitle for r in results)
    assert not any(r.title.startswith("Search Google") for r in results)
    assert not any(r.primary for r in plugin.search("2+2"))
    # Off means off for the prefixes too: Enter asks the model rather than running a command or pasting.
    plugin.clips.add("hello there")
    for text in ("> git status", "<", "f quarterly", "clip", "clip hel"):
        assert not any(r.primary for r in plugin.search(text)), text


def test_enter_opens_the_top_match_still_applies_to_prefixes_when_on(plugin):
    assert plugin.search("> dir")[0].primary and plugin.search("<")[0].primary and plugin.search("f quarterly")[0].primary


def test_model_tools(plugin, monkeypatch):
    assert plugin.calculate("2^8") == "2^8 = 256"
    assert plugin.calculate("10 km to mi").startswith("10 km = 6.21")
    with pytest.raises(llamarun.ToolError):
        plugin.calculate("make me a sandwich")
    assert plugin.open_app("spot") == "Opened Spotify." and plugin.launched == ["Spotify"]
    with pytest.raises(llamarun.ToolError):
        plugin.open_app("zzzz")
    assert plugin.find_apps("calc") == [{"name": "Calculator", "store_app": True}]
    assert plugin.search_files("quarterly")[0]["path"].endswith("Quarterly report.docx")
    assert plugin.web_search("cats", site="yt").endswith("search_query=cats")
    with pytest.raises(llamarun.ToolError):
        plugin.web_search("cats", site="altavista")
    assert plugin.list_windows()[0] == {"title": "Inbox - Outlook", "program": "olk.exe"}
    assert plugin.switch_to_window("notepad") == "Switched to “README.md - Notepad”." and [c["hwnd"] for c in plugin.fake.made("app.focus_window")] == [2]
    assert plugin.open_windows_settings("wifi") == "Opened Wi-Fi settings."
    assert plugin.run_in_terminal_window("git log") == "Started it in a terminal window; its output shows there."
    assert plugin.system_command("lock") == "Done: Lock."
    with pytest.raises(llamarun.ToolError, match="lock"):
        plugin.system_command("explode")
    # Every one of them went to Llama Run, which decides whether to ask.
    assert plugin.fake.core() == [
        ("app.launch_app", {"app_id": "Spotify.exe", "args": ""}),
        ("app.open_url", {"url": "https://www.youtube.com/results?search_query=cats"}),
        ("app.open_settings", {"page": "network-wifi"}),
        ("app.run_in_terminal", {"command": "git log", "shell": "powershell"}),
        ("app.system_action", {"action": "lock"}),
    ]


def test_opening_files_and_links_is_left_to_llama_run(plugin):
    # Llama Run's own open_file and open_url tools do it, deciding by what the file is (a .pif asks).
    tools = {t["name"]: t for t in (llamarun.tools.spec(getattr(plugin, n)) for n in dir(plugin)
                                    if getattr(getattr(plugin, n, None), "__llamarun_tool__", None))}
    assert "open_file" not in tools and "open_url" not in tools
    assert tools["clipboard_history"].get("alwaysAsk") is True
    assert not any(t.get("alwaysAsk") for name, t in tools.items() if name != "clipboard_history")
    manifest = json.loads((HERE.parent / "plugin.json").read_text(encoding="utf-8"))
    assert "subprocess" not in manifest["permissions"]
    assert set(manifest["contributes"]["tools"]) == set(tools)


def test_the_plugin_never_starts_programs_itself():
    source = "\n".join(p.read_text(encoding="utf-8") for p in (HERE.parent / "quick_launch").glob("*.py"))
    for banned in ("subprocess", "os.startfile", "Popen", "_RISKY_EXTENSIONS", "ShellExecute"):
        assert banned not in source, banned


def test_the_plugin_runs_no_native_code():
    # Windows, the clipboard, pasting, the Recycle Bin and icons are Llama Run's calls (llamarun.app).
    manifest = json.loads((HERE.parent / "plugin.json").read_text(encoding="utf-8"))
    assert "native" not in manifest["permissions"]
    assert {"clipboard", "windows"} <= set(manifest["permissions"])
    source = "\n".join(p.read_text(encoding="utf-8") for p in (HERE.parent / "quick_launch").glob("*.py"))
    for banned in ("ctypes", "WinDLL", "keybd_event"):
        assert banned not in source, banned


def test_clipboard_history_reads_through_llama_run(plugin):
    plugin.clipboard.update(seq=7, text="copied elsewhere")
    assert plugin.clips.poll() is True
    assert plugin.clips.items[0].text == "copied elsewhere"
    called = [m for m, _ in plugin.fake.calls]
    assert "app.clipboard_sequence" in called and "app.read_clipboard" in called


def test_picking_a_clip_has_llama_run_paste_it(plugin):
    plugin.clips.add("hello there")
    plugin.search("clip hello")[0].on_select()
    assert plugin.fake.made("app.paste") == [{"text": "hello there"}]


def test_window_list_and_icons_come_from_llama_run(plugin):
    assert [w.title for w in plugin.windows()] == ["Inbox - Outlook", "README.md - Notepad"]
    assert ("app.list_windows", {}) in [(m, {k: v for k, v in p.items() if k != "origin"}) for m, p in plugin.fake.calls]
    # The plugin's own icon cache asks Llama Run to draw them (no prompt: it only draws a picture).
    assert icons.shell_icon("shell:AppsFolder\\x!App") == TINY_PNG
    assert plugin.fake.made("app.shell_icon") == [{"target": "shell:AppsFolder\\x!App", "size": icons.SIZE}]


def test_model_clipboard_and_window_tools_go_through_llama_run(plugin):
    plugin.copy_to_clipboard("from the model")
    assert plugin.fake.made("app.write_clipboard") == [{"text": "from the model"}]
    plugin.fake.refuse = {"app.write_clipboard", "app.focus_window"}
    with pytest.raises(llamarun.ToolError, match="didn't allow"):
        plugin.copy_to_clipboard("again")
    with pytest.raises(llamarun.ToolError, match="didn't allow"):
        plugin.switch_to_window("outlook")


def test_a_clipboard_another_app_holds_is_not_reported_as_copied(plugin, monkeypatch):
    from quick_launch import desktop
    monkeypatch.setattr(desktop, "write_clipboard_text", lambda text: False)
    with pytest.raises(llamarun.ToolError, match="Another app is using the clipboard"):
        plugin.copy_to_clipboard("hello")


def test_a_refusal_from_llama_run_goes_back_to_the_model(plugin):
    plugin.fake.refuse = {"app.system_action", "app.run_in_terminal"}
    with pytest.raises(llamarun.ToolError, match="didn't allow"):
        plugin.system_command("shutdown")
    with pytest.raises(llamarun.ToolError, match="didn't allow"):
        plugin.run_in_terminal_window("rm -rf /")


def test_clipboard_history_is_shared_without_a_prompt_of_its_own(plugin, monkeypatch):
    monkeypatch.setattr(ui, "confirm", lambda *a, **k: pytest.fail("Llama Run asks for this tool every time"))
    assert plugin.clipboard_history() == []
    plugin.clips.add("secret-ish")
    assert plugin.clipboard_history() == ["secret-ish"]


def test_apps_come_from_llama_run(plugin):
    from quick_launch.apps import read_start_apps
    assert read_start_apps() == [App("Notepad", "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App")]
    assert ("app.list_apps", {"refresh": True}) in plugin.fake.calls


def test_commands_answer_in_markdown(plugin):
    assert plugin.cmd_calc("3*3", "c") == "3*3 = 9"
    assert "Quarterly report.docx" in plugin.cmd_files("quarterly", "c")
    assert plugin.cmd_open("spotify", "c") == "Opened **Spotify**."
    assert plugin.cmd_clip("", "c") == "Nothing in the clipboard history yet."
    assert plugin.cmd_open("", "c").startswith("Usage")


# --------------------------------------------------------------------- icons

def test_icon_cache_extracts_once_in_the_background_and_keeps_icons_on_disk(tmp_path):
    asked = []
    cache = icons.IconCache(tmp_path, extract=lambda src: asked.append(src) or (None if "broken" in src else TINY_PNG))
    assert cache.get("app:x", "shell:x") is None  # not ready yet: the result shows its Lucide icon
    cache.get("app:x", "shell:x")
    cache.get("app:broken", "broken")
    cache.wait()
    assert cache.get("app:x").startswith("data:image/png;base64,")
    assert cache.get("app:broken") is None
    assert asked == ["shell:x", "broken"]
    again = icons.IconCache(tmp_path, extract=lambda src: pytest.fail("should come from disk"))
    assert again.get("app:x") == cache.get("app:x")


def test_file_types_have_their_own_icons():
    assert icon_for("a.PNG") == "file-image" and icon_for("song.mp3") == "file-music"
    assert icon_for("main.py") == "file-code" and icon_for("notes") == "file"
    assert system.settings_icon("Bluetooth settings") == "bluetooth" and system.settings_icon("Settings") == "settings"


def test_results_show_real_icons_once_windows_has_drawn_them(plugin):
    plugin.icons.wait()  # app icons are made as soon as the list loads
    first = {r.title: r for r in plugin.search("notep")}
    plugin.icons.wait()
    again = {r.title: r for r in plugin.search("notep")}
    assert again["Notepad"].image.startswith("data:image/png")
    assert again["README.md - Notepad"].image is None  # no program path: its Lucide icon only
    outlook = plugin.search("outlook")
    plugin.icons.wait()
    assert plugin.search("outlook")[0].image and "C:/Apps/olk.exe" in plugin.extracted
    plugin.search("f quarterly")
    plugin.icons.wait()
    assert plugin.search("f quarterly")[0].image
    assert first["Notepad"].icon == "app-window" and outlook
