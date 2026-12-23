"""Plugin Creator against a fake LlamaRun: no app, network or install needed."""

import json
import sys
import textwrap
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import llamarun  # noqa: E402
from llamarun import _rpc, storage  # noqa: E402

from plugin_creator import PluginCreator  # noqa: E402
from plugin_creator import regen  # noqa: E402
from plugin_creator.builder import (BuildError, Draft, analyze, build, check_tests, check_tunables,  # noqa: E402
                                    module_name, next_version, surface, write)

TOOL_PLUGIN = textwrap.dedent('''
    import json
    import urllib.request
    import llamarun
    from llamarun import app, llm, settings, ui

    class HackerNews(llamarun.Plugin):
        def on_load(self):
            ui.settings(ui.Input("count", "Stories", default="5"))

        @llamarun.tool
        def top_stories(self, count: int = 5) -> list:
            """Top Hacker News stories."""
            try:
                with urllib.request.urlopen("https://hacker-news.firebaseio.com/v0/topstories.json",
                                            timeout=settings.get("timeout_seconds")) as r:
                    return json.load(r)[:count]
            except TimeoutError as exc:
                app.report_failure("Timeout", "Hacker News took too long")
                raise llamarun.ToolError("Hacker News took too long") from exc

        @llamarun.tool(name="hn_summary")
        def summary(self) -> str:
            return llm.generate("hi")

        def refresh(self):
            pass
''')

CASES = [
    {"tool": "top_stories", "args": {"count": 3}, "reaches": ["hacker-news.firebaseio.com"]},
    {"tool": "hn_summary", "args": {}, "contains": "hi"},
]
TUNABLES = {"timeout_seconds": {"type": "number", "default": 20, "min": 5, "max": 120, "step": 10,
                                "label": "Seconds to wait", "autonomous": True, "raise_on": ["Timeout"]}}


def draft(**change):
    d = Draft(name="HN Reader", description="Reads Hacker News.", code=TOOL_PLUGIN, tests=list(CASES),
              tunables=dict(TUNABLES))
    for key, value in change.items():
        setattr(d, key, value)
    return d


# ------------------------------------------------------------------- builder


def test_module_names_and_versions():
    assert module_name("Hacker News Reader!") == "hacker_news_reader"
    assert module_name("3D tools") == "plugin_3d_tools"
    with pytest.raises(BuildError):
        module_name("!!!")
    assert next_version(None) == "1.0.0"
    assert next_version("1.2.3") == "1.2.4"
    assert next_version("1.0.0", "1.0.5") == "1.0.6"  # Llama Run repaired it since: carry on from there
    assert next_version("1.0.3", None) == "1.0.4"


def test_analyze_finds_class_tools_and_permissions():
    a = analyze(TOOL_PLUGIN)
    assert a.class_name == "HackerNews"
    assert a.tools == ["top_stories", "hn_summary"]
    assert set(a.needs) == {"tools", "network", "llm"}
    assert a.signatures[0].signature == "top_stories(count: int = 5)"
    assert a.facts.hosts == {"hacker-news.firebaseio.com"}
    assert a.facts.setting_fields == {"count"} and a.facts.setting_reads == {"timeout_seconds"}


def test_every_hook_and_app_data_module_needs_its_permission():
    a = analyze("""
import llamarun
from llamarun import memory, skills, usage


class Watcher(llamarun.Plugin):
    def on_before_tool_call(self, ctx):
        return None
""")
    assert set(a.needs) == {"hooks", "memory", "skills", "usage"}


@pytest.mark.parametrize("code, message", [
    ("class P(llamarun.Plugin):\n    def x(self)\n", "Syntax error"),
    ("import llamarun\nclass P:\n    pass\n", "subclasses llamarun.Plugin"),
    ("import llamarun\nclass A(llamarun.Plugin): pass\nclass B(llamarun.Plugin): pass\n", "Only one"),
])
def test_analyze_rejects_bad_code(code, message):
    with pytest.raises(BuildError, match=message):
        analyze(code)


def test_build_writes_manifest_tunables_and_test_cases(tmp_path):
    built = build(draft(permissions=["network"], requirements=["feedparser>=6"], actions={"Refresh": "refresh"},
                        files={"hn_reader/data/words.txt": "a"}, description="Reads  Hacker\nNews."))
    manifest = json.loads(built.files["plugin.json"])
    assert manifest["entry"] == {"module": "hn_reader", "class": "HackerNews"}
    assert manifest["sdk_version"] == "1.8" and manifest["description"] == "Reads Hacker News."
    assert manifest["author"] == "Plugin Creator"
    assert manifest["permissions"] == ["network", "tools", "llm"]
    assert manifest["tunables"]["timeout_seconds"]["raise_on"] == ["Timeout"]
    assert set(built.added) == {"tools", "llm"}
    assert manifest["actions"] == {"Refresh": "refresh"}
    assert built.files["requirements.txt"] == "feedparser>=6\n"
    cases = json.loads(built.files["tests/cases.json"])["cases"]
    assert cases[1] == {"tool": "hn_summary", "args": {}, "contains": ["hi"]}  # one string becomes a list
    assert built.setting_fields == ["count"] and built.tunables == ["timeout_seconds"]
    write(tmp_path / "hn_reader", built.files)
    write(tmp_path / "hn_reader", built.files)  # replaces, doesn't merge
    assert (tmp_path / "hn_reader" / "hn_reader" / "__init__.py").read_text(encoding="utf-8").startswith("\nimport json")
    assert (tmp_path / "hn_reader" / "hn_reader" / "data" / "words.txt").exists()
    assert (tmp_path / "hn_reader" / "tests" / "cases.json").exists()


@pytest.mark.parametrize("change, message", [
    ({"permissions": ["root"]}, "Unknown permission"),
    ({"actions": {"Go": "missing"}}, "doesn't define"),
    ({"files": {"../evil.py": ""}}, "Bad file path"),
    ({"files": {"C:/evil.py": ""}}, "Bad file path"),
    ({"files": {"plugin.json": "{}"}}, "written for you"),
    ({"files": {"tests/cases.json": "[]"}}, "written for you"),
    ({"files": {"x/helper.py": "def ("}}, "Syntax error in x/helper.py"),
    ({"files": {"x/data.txt": ["not", "text"]}}, "content must be a string"),
    ({"requirements": ["pkg; rm -rf /"]}, "Bad requirement"),
    ({"description": "  "}, "Describe"),
])
def test_build_rejects_bad_drafts(change, message):
    with pytest.raises(BuildError, match=message):
        build(draft(**change))


# ------------------------------------------------- code Llama Run can follow


def plugin_with(body: str, imports: str = "") -> str:
    return (f"import llamarun\n{imports}\n\nclass P(llamarun.Plugin):\n    @llamarun.tool\n    def go(self) -> str:\n"
            + textwrap.indent(textwrap.dedent(body), "        ") + "\n")


@pytest.mark.parametrize("body, imports, message", [
    ("try:\n    return 'x'\nexcept:\n    return ''", "", "bare `except:`"),
    ("try:\n    return 'x'\nexcept Exception:\n    return ''", "", "carries on hides failures"),
    ("try:\n    return 'x'\nexcept (ValueError, BaseException):\n    pass", "", "carries on hides failures"),
    ("return eval('1')", "", "`eval` runs code"),
    # Under another name, from builtins, or looked up: still code Llama Run can't read.
    ("run = eval\nreturn run('1')", "", "`eval` runs code"),
    ("return builtins.exec('x = 1')", "import builtins", "`builtins.exec` runs code"),
    ("return run('1')", "from builtins import eval as run", "from builtins import eval"),
    ("return getattr(builtins, 'ev' + 'al')('1')", "import builtins", "getattr\\(builtins"),
    ("return __builtins__['eval']('1')", "", "`__builtins__` runs code"),
    ("return 'x'", "import importlib", "import importlib"),
    ("return 'x'", "import pickle", "import pickle"),
    ("subprocess.run('dir', shell=True)\nreturn 'x'", "import subprocess", "shell=True"),
    ("flag = True\nsubprocess.run('dir', shell=flag)\nreturn 'x'", "import subprocess", "shell=flag"),
    ("import urllib.request\nurllib.request.urlopen('https://a.example.com', timeout=20)\nreturn 'x'", "",
     "fixed timeout \\(20\\)"),
    ("import urllib.request\nurllib.request.urlopen('https://a.example.com', None, 20)\nreturn 'x'", "",
     "fixed timeout \\(20\\)"),
    ("import urllib.request\nwait = 20\nurllib.request.urlopen('https://a.example.com', timeout=wait * 2)\nreturn 'x'", "",
     "fixed timeout \\(wait \\* 2\\)"),
    # A network call needs a timeout, and it must come from a declared setting.
    ("import urllib.request\nurllib.request.urlopen('https://a.example.com')\nreturn 'x'", "", "without a timeout"),
    ("requests.get('https://a.example.com')\nreturn 'x'", "import requests", "without a timeout"),
    ("import urllib.request\nurllib.request.urlopen('https://a.example.com', timeout=self.wait)\nreturn 'x'", "",
     "doesn't come from a declared setting"),
])
def test_patterns_llama_run_cant_follow_are_refused(body, imports, message):
    with pytest.raises(BuildError, match=message):
        build(Draft(name="P", description="p", code=plugin_with(body, imports), tests=[{"tool": "go", "fails": True}]))


def test_specific_and_reraising_excepts_are_fine_and_computed_hosts_get_a_note():
    body = ("import urllib.request\nhost = 'a'\ntry:\n    urllib.request.urlopen(f'https://{host}/x', "
            "timeout=float(llamarun.settings.get('wait')))\n"
            "except ValueError:\n    return ''\nexcept Exception as exc:\n    raise llamarun.ToolError(str(exc))\n"
            "return re.compile('x').pattern")
    built = build(Draft(name="P", description="p", code=plugin_with(body, "import re"),
                        tests=[{"tool": "go", "args": {}, "returns": "x"}]))
    assert len(built.notes) == 1 and "host isn't written in the code" in built.notes[0]


# ------------------------------------------------- declared settings and test cases


@pytest.mark.parametrize("spec, message", [
    ({"type": "text", "default": 1, "label": "x"}, "type must be"),
    ({"type": "number", "default": 1, "label": "x"}, "need a numeric default, min and max"),
    ({"type": "number", "default": 200, "min": 5, "max": 120, "label": "x"}, "between min and max"),
    ({"type": "integer", "default": 2.5, "min": 1, "max": 5, "label": "x"}, "whole numbers"),
    ({"type": "boolean", "default": 1, "label": "x"}, "true or false"),
    ({"type": "number", "default": 20, "min": 5, "max": 120, "label": "x", "autonomous": True}, "needs a \"step\""),
    ({"type": "number", "default": 20, "min": 5, "max": 120, "step": 0, "label": "x"}, "positive"),
    ({"type": "number", "default": 20, "min": 5, "max": 120, "label": "x", "colour": "red"}, "unknown key"),
])
def test_tunables_are_checked_like_plugin_json(spec, message):
    with pytest.raises(BuildError, match=message):
        check_tunables({"timeout_seconds": spec}, {"timeout_seconds"}, set())


def test_tunables_must_be_read_and_not_doubled_as_ui_fields():
    spec = {"type": "integer", "default": 10, "min": 1, "max": 50}
    assert check_tunables({"max_results": spec}, {"max_results"}, set())["max_results"]["label"] == "Max results"
    with pytest.raises(BuildError, match="never reads it"):
        check_tunables({"max_results": spec}, set(), set())
    with pytest.raises(BuildError, match="also a field of ui.settings"):
        check_tunables({"count": spec}, {"count"}, {"count"})
    with pytest.raises(BuildError, match="identifiers"):
        check_tunables({"max-results": spec}, {"max-results"}, set())


@pytest.mark.parametrize("cases, message", [
    (None, "Add test cases"),
    ([{"tool": "top_stories", "args": {}, "reaches": ["hacker-news.firebaseio.com"]}], "Add at least one test case for: hn_summary"),
    ([{"tool": "nope", "args": {}, "fails": True}], "isn't one of the tools"),
    ([{"tool": "hn_summary", "args": {}, "fails": True, "returns": 1}], "exactly one of"),
    ([{"tool": "hn_summary", "args": {}}], "exactly one of"),
    ([{"tool": "hn_summary", "args": [], "fails": True}], "args must be an object"),
    ([{"tool": "hn_summary", "fails": False}], '"fails": true'),
    ([{"tool": "hn_summary", "contains": []}], "string or a list of strings"),
    ([{"tool": "hn_summary", "fails": True, "expect": 1}], "unknown key"),
    ([{"tool": "top_stories", "reaches": ["evil.example.org"]}], "isn't written in the code"),
])
def test_test_cases_are_checked(cases, message):
    with pytest.raises(BuildError, match=message):
        check_tests(cases, ["top_stories", "hn_summary"], analyze(TOOL_PLUGIN).facts.hosts)


def test_folders_and_programs_can_be_reached_without_appearing_in_the_code():
    cases = [{"tool": "t", "args": {}, "reaches": ["~/Documents/Notes", "notepad.exe", "C:\\Temp\\out"]}]
    assert check_tests(cases, ["t"], set())[0]["reaches"] == ["~/Documents/Notes", "notepad.exe", "C:\\Temp\\out"]
    with pytest.raises(BuildError, match="has none"):
        check_tests(cases, [], set())
    assert check_tests([], [], set()) == []


# ------------------------------------------------------------------ the tools


class FakeApp:
    def __init__(self, data_dir: Path):
        self.calls = []
        self.data_dir = data_dir
        self.installed = [{"id": "edith", "module": "edith_assistant", "name": "Edith", "description": "Voice assistant",
                           "state": "running", "tools": [], "version": "1.0.0"}]
        self.answer = True
        self.tests = {"passed": 2, "failed": []}
        self.replies = []
        self.llm_error = None
        self.model = "local-llama"
        self.models = ["local-llama", "cloud-model"]
        self.results = {
            "mcp.directory.search": {"servers": [
                {"id": "gh", "name": "GitHub", "description": "Issues and pull requests", "verified": True,
                 "config": {"type": "command", "command": "npx", "args": ["-y", "gh-mcp"], "env": ["GITHUB_TOKEN"]}},
            ], "nextCursor": "p2"},
            "mcp.directory.get": {"id": "gh", "name": "GitHub", "description": "Issues", "features": ["Issues"],
                                  "config": {"type": "command", "command": "npx", "args": ["-y", "gh-mcp"],
                                             "env": ["GITHUB_TOKEN"]}},
            "mcp.add_server": lambda p: {"name": "GitHub", "state": "connected", "toolCount": 7} if self.answer else None,
            "plugins.installed": lambda p: self.installed,
            "plugins.marketplace.search": {"available": False},
            "plugins.install": self._install,
            "llm.generate": self._generate,
            "llm.get_selected_model": lambda p: self.model,
            "llm.get_available_models": lambda p: self.models,
        }

    def _install(self, params):
        if not self.answer:
            return None
        folder = Path(params["path"])
        manifest = json.loads((folder / "plugin.json").read_text(encoding="utf-8"))
        return {"id": folder.name, "module": manifest["entry"]["module"], "name": manifest["name"],
                "version": manifest["version"], "state": "running", "tools": ["top_stories", "hn_summary"],
                "granted": manifest["permissions"], "tests": self.tests}

    def _generate(self, params):
        if self.llm_error:
            raise RuntimeError(self.llm_error)
        return self.replies.pop(0)

    def transport(self, method, params):
        self.calls.append((method, params))
        result = self.results.get(method)
        return result(params) if callable(result) else result


@pytest.fixture
def creator(tmp_path, monkeypatch):
    fake = FakeApp(tmp_path)
    monkeypatch.chdir(tmp_path)
    _rpc.set_transport(fake.transport, lambda *a: None)
    _rpc.set_default_plugin(_rpc.PluginContext(module="plugin_creator", name="Plugin Creator", data_dir=tmp_path,
                                               debug=True, grants=frozenset({"tools", "install", "llm"}), folder=ROOT))
    plugin = PluginCreator()
    plugin.on_load()
    yield plugin, fake
    _rpc.set_transport(None)
    _rpc.set_default_plugin(None)


def test_tools_are_declared_for_models():
    from llamarun import tools

    specs = {tools.spec(getattr(PluginCreator, n))["name"]: tools.spec(getattr(PluginCreator, n))
             for n in dir(PluginCreator) if hasattr(getattr(PluginCreator, n), "__llamarun_tool__")}
    assert sorted(specs) == ["add_mcp_server", "create_plugin", "get_mcp_server", "plugin_authoring_guide",
                             "search_mcp_directory", "search_plugin_marketplace"]
    assert specs["create_plugin"]["inputSchema"]["required"] == ["name", "description", "code", "reason", "request"]
    assert {"tunables", "tests"} <= set(specs["create_plugin"]["inputSchema"]["properties"])
    assert specs["search_mcp_directory"]["description"].startswith("Search the MCP server directory")
    assert getattr(PluginCreator.regenerate, "__llamarun_expose__") == "regenerate"


def test_manifest_asks_for_what_the_code_uses():
    manifest = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
    assert manifest["sdk_version"] == "1.8" and manifest["version"] == "1.2.2"
    assert set(manifest["permissions"]) == {"tools", "install", "llm"}


def test_directory_search_and_add(creator):
    plugin, fake = creator
    text = plugin.search_mcp_directory("github")
    assert "GitHub (id gh)" in text and "needs GITHUB_TOKEN" in text and 'page="p2"' in text
    assert "Runs: npx -y gh-mcp" in plugin.get_mcp_server("gh")
    assert "connected with 7 tools" in plugin.add_mcp_server("to read issues", server_id="gh")
    assert fake.calls[-1] == ("mcp.add_server", {"directory_id": "gh", "args": [], "env": {}, "reason": "to read issues"})
    fake.answer = False
    assert "chose not to add" in plugin.add_mcp_server("again", server_id="gh")
    with pytest.raises(llamarun.ToolError):
        plugin.add_mcp_server("nothing to add")


def test_marketplace_falls_back_to_installed_plugins(creator):
    plugin, _ = creator
    text = plugin.search_plugin_marketplace("voice assistant")
    assert "isn't available yet" in text and "Edith (running)" in text and "create_plugin" in text


# Llama Run reports the results of a plugin's test cases at install only once the SDK carries them.
_REPORTS_TESTS = "tests_failed" in getattr(llamarun.plugins.InstalledPlugin, "__dataclass_fields__", {})
needs_test_results = pytest.mark.skipif(not _REPORTS_TESTS, reason="this SDK doesn't report test results at install")


ARGS = dict(name="HN Reader", description="Reads Hacker News.", code=TOOL_PLUGIN, reason="you asked for HN",
            request="Can you read Hacker News for me?", tests=CASES, tunables=TUNABLES)


@needs_test_results
def test_create_plugin_flow(creator, tmp_path):
    plugin, fake = creator
    with pytest.raises(llamarun.ToolError, match="plugin_authoring_guide"):
        plugin.create_plugin(**ARGS)
    assert "tests/cases.json" in plugin.plugin_authoring_guide()

    text = plugin.create_plugin(**ARGS)
    assert "Installed HN Reader 1.0.0 and it's running" in text and "top_stories, hn_summary" in text
    assert "Its 2 test cases pass" in text and "Added the llm permission" in text
    install = [p for m, p in fake.calls if m == "plugins.install"][-1]
    assert install["prompt"] == "Can you read Hacker News for me?" and install["reason"] == "you asked for HN"
    assert (tmp_path / "drafts" / "hn_reader" / "tests" / "cases.json").exists()
    assert storage.get("created") == {"hn_reader": "1.0.0"}

    assert "HN Reader 1.0.1" in plugin.create_plugin(**ARGS)  # same name: an update

    # Llama Run repaired it to 1.0.4 since: the next update carries on from there.
    fake.installed.append({"id": "hn_reader", "module": "hn_reader", "name": "HN Reader", "description": "",
                           "state": "running", "tools": ["top_stories", "hn_summary"], "version": "1.0.4"})
    assert "HN Reader 1.0.5" in plugin.create_plugin(**ARGS)

    with pytest.raises(llamarun.ToolError, match="already installed"):
        plugin.create_plugin(**{**ARGS, "name": "Edith"})
    with pytest.raises(llamarun.ToolError, match="Syntax error"):
        plugin.create_plugin(**{**ARGS, "name": "Broken", "code": "def ("})
    with pytest.raises(llamarun.ToolError, match="Add test cases"):
        plugin.create_plugin(**{**ARGS, "name": "Untested", "tests": None})

    fake.answer = False
    assert "didn't install it" in plugin.create_plugin(**{**ARGS, "name": "Other"})
    assert "other" not in storage.get("created")


@needs_test_results
def test_failed_test_cases_go_back_to_the_model(creator):
    plugin, fake = creator
    plugin.plugin_authoring_guide()
    fake.tests = {"passed": 1, "failed": [{"tool": "hn_summary", "why": 'its answer no longer contains "hi"'}]}
    text = plugin.create_plugin(**ARGS)
    assert "1 of its test cases failed" in text and 'hn_summary: its answer no longer contains "hi"' in text
    assert "call create_plugin again with the same name" in text


# ------------------------------------------------------------- rebuilding for Llama Run


REBUILT = textwrap.dedent('''
    import json
    import urllib.error
    import urllib.request
    import llamarun
    from llamarun import app, llm, settings, ui

    API = "https://hacker-news.firebaseio.com/v0/topstories.json"

    class HackerNews(llamarun.Plugin):
        def on_load(self):
            ui.settings(ui.Input("count", "Stories", default="5"))

        @llamarun.tool
        def top_stories(self, count: int = 5, offset: int = 0) -> list:
            """Top Hacker News stories."""
            try:
                with urllib.request.urlopen(API, timeout=settings.get("timeout_seconds")) as r:
                    return json.load(r)[offset:offset + count]
            except TimeoutError as exc:
                app.report_failure("Timeout", "Hacker News took too long")
                raise llamarun.ToolError("Hacker News took too long") from exc
            except urllib.error.URLError as exc:
                raise llamarun.ToolError(f"Couldn't reach Hacker News: {exc}") from exc

        @llamarun.tool(name="hn_summary")
        def summary(self) -> str:
            return llm.generate("hi")
''')


def reply(code=REBUILT, **manifest):
    meta = {"description": "Reads Hacker News, with paging.", "tunables": TUNABLES, "tests": CASES, **manifest}
    return f"Here it is.\n=== manifest\n```json\n{json.dumps(meta)}\n```\n=== code\n```python\n{code}```\n=== end\n"


def request(**change):
    r = {"plugin": {"id": "hn_reader", "name": "HN Reader", "version": "1.0.6", "module": "hn_reader",
                    "permissions": ["tools", "network", "llm"]},
         "reason": "6 patches", "prompt": "Can you read Hacker News for me?",
         "asks": ["let me page through older stories"],
         "requirements": ["Can you read Hacker News for me?", "tool top_stories works where it once failed with KeyError"],
         "tests": ['top_stories reaches only: domain firebaseio.com']}
    r.update(change)
    return r


@pytest.fixture
def made(creator, tmp_path):
    """Plugin Creator after it made HN Reader (its draft is in drafts/hn_reader)."""
    plugin, fake = creator
    plugin.plugin_authoring_guide()
    plugin.create_plugin(**ARGS)
    fake.installed.append({"id": "hn_reader", "module": "hn_reader", "name": "HN Reader", "description": "",
                           "state": "running", "tools": ["top_stories", "hn_summary"], "version": "1.0.6"})
    return plugin, fake


def test_surface_reads_names_and_shapes_from_the_draft(made, tmp_path):
    s = surface(tmp_path / "drafts" / "hn_reader", "hn_reader")
    assert [t.signature for t in s.tools] == ["top_stories(count: int = 5)", "hn_summary()"]
    assert s.setting_fields == ["count"] and list(s.tunables) == ["timeout_seconds"]
    assert s.hosts == ["hacker-news.firebaseio.com"] and "urllib.request" in s.imports
    assert s.cases[0]["tool"] == "top_stories" and s.permissions == ["tools", "network", "llm"]
    assert surface(tmp_path / "drafts" / "missing", "missing") is None


def test_regenerate_rebuilds_from_the_request_and_keeps_the_module(made):
    plugin, fake = made
    fake.replies = [reply()]
    files = plugin.regenerate(request=request())["files"]
    manifest = json.loads(files["plugin.json"])
    assert manifest["entry"]["module"] == "hn_reader" and manifest["version"] == "1.0.6"
    assert manifest["permissions"] == ["tools", "network", "llm"] and manifest["sdk_version"] == "1.8"
    assert "offset" in files["hn_reader/__init__.py"] and json.loads(files["tests/cases.json"])["cases"]
    prompt = [p for m, p in fake.calls if m == "llm.generate"][-1]["prompt"]
    # What it's rebuilt from: the user's words, the requirements, the tests, and names from the draft.
    for text in ["Can you read Hacker News for me?", "let me page through older stories", "KeyError",
                 "top_stories reaches only", "top_stories(count: int = 5)", "Settings fields (ui.settings): count",
                 "Websites it reaches: hacker-news.firebaseio.com", "Its current test cases", "=== manifest"]:
        assert text in prompt, text


def test_regenerate_asks_again_when_the_first_answer_loses_something(made):
    plugin, fake = made
    without_summary = REBUILT.replace('    @llamarun.tool(name="hn_summary")\n    def summary(self) -> str:\n'
                                      '        return llm.generate("hi")\n', "")
    fake.replies = [reply(without_summary, tests=CASES[:1]), reply()]
    files = plugin.regenerate(request=request())["files"]
    prompts = [p["prompt"] for m, p in fake.calls if m == "llm.generate"]
    assert len(prompts) == 2 and "must keep the tool hn_summary" in prompts[1]
    assert "hn_summary" in files["hn_reader/__init__.py"]


def test_regenerate_declines_cleanly(made, tmp_path):
    plugin, fake = made
    renamed = REBUILT.replace("count: int = 5, offset", "limit: int = 5, offset").replace("offset + count", "offset + limit")
    limit_cases = [{**CASES[0], "args": {"limit": 3}}, CASES[1]]
    fake.replies = [reply(renamed, tests=limit_cases), reply(renamed, tests=limit_cases)]
    with pytest.raises(llamarun.PluginError, match="the argument count of top_stories"):
        plugin.regenerate(request=request())

    fake.replies = ["I'd rather not.", "Still no."]
    with pytest.raises(llamarun.PluginError, match="no code section"):
        plugin.regenerate(request=request())

    fake.llm_error = "llm.generate: Plugin Creator doesn't have the llm permission"
    with pytest.raises(llamarun.PluginError, match="needs the llm permission"):
        plugin.regenerate(request=request())

    fake.llm_error = None
    # Only a plugin this made and that's installed under that id and module.
    with pytest.raises(llamarun.PluginError, match="isn't an installed plugin Plugin Creator made"):
        plugin.regenerate(request=request(plugin={**request()["plugin"], "module": "never_made", "id": "never_made"}))
    with pytest.raises(llamarun.PluginError, match="isn't an installed plugin Plugin Creator made"):
        plugin.regenerate(request=request(plugin={**request()["plugin"], "id": "edith"}))
    with pytest.raises(regen.Declined, match="neither what"):
        regen.rebuild(regen.Request.parse(request(prompt="", asks=[])), None, [], "", lambda p: "")
    with pytest.raises(llamarun.PluginError, match="isn't a plugin module name"):
        plugin.regenerate(request=request(plugin={**request()["plugin"], "module": "../evil"}))
    with pytest.raises(llamarun.PluginError, match="needs a plugin"):
        plugin.regenerate(request={})


@pytest.mark.parametrize("change, message", [
    # A type, a default or a new required argument breaks callers even when the names stay.
    (lambda c: c.replace("count: int = 5, offset", "count: str = '5', offset"), "the type of count in top_stories"),
    (lambda c: c.replace("count: int = 5, offset", "count: int, offset"), "a default for count in top_stories"),
    (lambda c: c.replace("count: int = 5, offset: int = 0", "count: int = 5, *, offset: int"),
     "give the new argument offset a default"),
    # A form field turned into a declared setting is a different setting.
    (lambda c: c.replace('        ui.settings(ui.Input("count", "Stories", default="5"))\n', "        pass\n"),
     "the setting count \\(a ui.settings field\\)"),
    # The address it reaches.
    (lambda c: c.replace("hacker-news.firebaseio.com", "news.example.com"), "the address hacker-news.firebaseio.com"),
])
def test_a_rebuild_must_keep_what_callers_and_saved_data_depend_on(made, change, message):
    plugin, fake = made
    cases = [{**CASES[0], "reaches": ["news.example.com"]}, CASES[1]] if "news.example.com" in change(REBUILT) else CASES
    if "*, offset: int)" in change(REBUILT):
        cases = [{**CASES[0], "args": {"count": 3, "offset": 0}}, CASES[1]]
    fake.replies = [reply(change(REBUILT), tests=cases)] * 2
    with pytest.raises(llamarun.PluginError, match=message):
        plugin.regenerate(request=request())


def test_a_rebuild_keeps_storage_keys_menu_actions_and_requirements():
    from plugin_creator.builder import Surface, ToolInfo
    old = Surface(module="m", storage_keys=["seen"], actions={"Refresh": "refresh"}, requirements=["feedparser>=6"],
                  tools=[ToolInfo("t", "t()", "", [])])
    built = build(draft())
    lost = regen.kept(built, [], old)
    assert "the storage key seen (saved data is under it)" in lost
    assert 'the menu action "Refresh"' in lost and "the requirement feedparser>=6" in lost
    again = build(draft(actions={"Refresh": "refresh"}, requirements=["FeedParser==6.0"],
                        code=TOOL_PLUGIN.replace('return llm.generate("hi")',
                                                 'llamarun.storage.set("seen", 1)\n        return llm.generate("hi")')))
    assert regen.kept(again, [], old) == []


def test_test_cases_llama_run_would_not_read_are_refused():
    big = [{"tool": "top_stories", "args": {"count": 3}, "contains": "x" * 2_000}] * 40 + [CASES[1]]
    with pytest.raises(BuildError, match="won't read"):
        build(draft(tests=big))


def test_permissions_come_from_helper_files_too():
    built = build(draft(files={"hn_reader/fetch.py": "import subprocess\n\ndef run(cmd):\n    return subprocess.run(cmd)\n"}))
    assert "subprocess" in built.permissions and "hn_reader/fetch.py" in built.added["subprocess"]


def test_a_reached_host_must_be_a_literal_address_not_a_mention():
    code = TOOL_PLUGIN.replace("    def refresh(self):", "    # see evil.example.org\n    def refresh(self):")
    assert "evil.example.org" in code
    with pytest.raises(BuildError, match="isn't written in the code"):
        build(draft(code=code, tests=[CASES[0], CASES[1], {"tool": "top_stories", "reaches": ["evil.example.org"]}]))
    hosted = TOOL_PLUGIN.replace("    def refresh(self):", '    SMTP = "smtp.example.org"\n\n    def refresh(self):')
    assert build(draft(code=hosted, tests=[*CASES, {"tool": "top_stories", "reaches": ["smtp.example.org"]}]))


def test_regenerate_without_a_draft_rebuilds_from_the_words(creator):
    plugin, fake = creator
    storage.set("created", {"hn_reader": "1.0.6"})  # made here, but its draft is gone
    storage.set("models", {"hn_reader": "local-llama"})
    fake.installed.append({"id": "hn_reader", "module": "hn_reader", "name": "HN Reader", "description": "",
                           "state": "running", "tools": ["top_stories", "hn_summary"], "version": "1.0.6"})
    fake.replies = [reply()]
    assert "hn_reader/__init__.py" in plugin.regenerate(request=request())["files"]
    prompt = [p for m, p in fake.calls if m == "llm.generate"][-1]["prompt"]
    assert "Tools it has now (keep every one)" in prompt and "top_stories, hn_summary" in prompt


def test_a_rebuild_that_needs_more_access_is_returned_for_the_user_to_decide(made):
    plugin, fake = made
    needs_subprocess = REBUILT.replace("import json\n", "import json\nimport subprocess\n")
    fake.replies = [reply(needs_subprocess), reply(needs_subprocess)]
    files = plugin.regenerate(request=request())["files"]
    assert "subprocess" in json.loads(files["plugin.json"])["permissions"]  # Llama Run puts it in the Fix list
    assert "Do it without them" in [p["prompt"] for m, p in fake.calls if m == "llm.generate"][-1]


def test_reply_sections_parse_with_or_without_fences():
    meta, code, files = regen.parse_reply("=== manifest\n{}\n=== code\nx = 1\n=== file a/b.py\ny = 2\n=== end\ntrailing")
    assert meta == {} and code == "x = 1\n" and files == {"a/b.py": "y = 2\n"}
    with pytest.raises(BuildError, match="isn't valid JSON"):
        regen.parse_reply("=== manifest\n{nope\n=== code\nx = 1\n")


# ------------------------------------------------------------- round 2 review


def test_a_rebuild_runs_on_the_model_llama_run_names(made):
    plugin, fake = made
    assert storage.get("models") == {"hn_reader": "local-llama"}
    fake.model = "cloud-model"  # the user switched models since
    fake.models = ["local-llama", "cloud-model"]
    last_model = lambda: [p for m, p in fake.calls if m == "llm.generate"][-1]["model"]  # noqa: E731

    fake.replies = [reply()]
    plugin.regenerate(request={**request(), "model": "cloud-model"})  # a cloud model may rebuild a local one's plugin
    assert last_model() == "cloud-model"
    with pytest.raises(llamarun.PluginError, match="isn't one of the available models"):
        plugin.regenerate(request={**request(), "model": "gone-model"})

    # An older Llama Run names none: the model that made it, else the selected one.
    fake.replies = [reply()]
    plugin.regenerate(request=request())
    assert last_model() == "local-llama"
    fake.models = ["cloud-model"]
    fake.replies = [reply()]
    plugin.regenerate(request=request())
    assert last_model() == "cloud-model"


def test_only_llama_run_may_ask_for_a_rebuild(made, monkeypatch):
    plugin, fake = made
    from llamarun import plugins as sdk_plugins

    monkeypatch.setattr(sdk_plugins, "caller", lambda: "some_dependent", raising=False)
    with pytest.raises(llamarun.PluginError, match="Only Llama Run"):
        plugin.regenerate(request=request())
    assert not [m for m, _ in fake.calls if m == "llm.generate"]
    monkeypatch.setattr(sdk_plugins, "caller", lambda: "app", raising=False)
    fake.replies = [reply()]
    assert plugin.regenerate(request=request())["files"]


def test_a_rebuild_keeps_password_fields_masked(made, tmp_path):
    plugin, fake = made
    secret = TOOL_PLUGIN.replace('ui.settings(ui.Input("count", "Stories", default="5"))',
                                 'ui.settings(ui.Input("count", "Stories", default="5"), ui.Input("api_key", "Key", type="password"))')
    plugin.create_plugin(**{**ARGS, "code": secret})
    assert surface(tmp_path / "drafts" / "hn_reader", "hn_reader").setting_kinds == {
        "count": "Input:text", "api_key": "Input:password"}
    shown = REBUILT.replace('ui.settings(ui.Input("count", "Stories", default="5"))',
                            'ui.settings(ui.Input("count", "Stories", default="5"), ui.Input("api_key", "Key"))')
    fake.replies = [reply(shown), reply(shown)]
    with pytest.raises(llamarun.PluginError, match="api_key as a password field"):
        plugin.regenerate(request=request())
    masked = shown.replace('ui.Input("api_key", "Key")', 'ui.Input("api_key", "Key", type="password")')
    masked = masked.replace('ui.Input("count", "Stories", default="5")', 'ui.Input("count", "Stories", default="5", type="password")')
    fake.replies = [reply(masked)]
    assert plugin.regenerate(request=request())["files"]  # masking more is fine


def test_a_declined_update_doesnt_become_the_draft(made, tmp_path):
    plugin, fake = made
    fake.answer = False
    changed = TOOL_PLUGIN.replace("count: int = 5", "count: int = 7")
    assert "didn't install it" in plugin.create_plugin(**{**ARGS, "code": changed})
    assert "count: int = 5" in (tmp_path / "drafts" / "hn_reader" / "hn_reader" / "__init__.py").read_text(encoding="utf-8")
    assert (tmp_path / "staging" / "hn_reader").exists()
    fake.answer = True
    plugin.create_plugin(**{**ARGS, "code": changed})
    assert "count: int = 7" in (tmp_path / "drafts" / "hn_reader" / "hn_reader" / "__init__.py").read_text(encoding="utf-8")
    assert not (tmp_path / "staging" / "hn_reader").exists()


def test_cases_must_call_the_tool_with_arguments_it_takes():
    with pytest.raises(BuildError, match="leaves out city"):
        build(draft(code=TOOL_PLUGIN.replace("def summary(self) -> str:", "def summary(self, city: str) -> str:"),
                    tests=[CASES[0], {"tool": "hn_summary", "args": {}, "fails": True}]))
    with pytest.raises(BuildError, match="passes town, which hn_summary doesn't take"):
        build(draft(tests=[CASES[0], {"tool": "hn_summary", "args": {"town": "x"}, "fails": True}]))
    taking_any = TOOL_PLUGIN.replace("def summary(self) -> str:", "def summary(self, **extra) -> str:")
    assert build(draft(code=taking_any, tests=[CASES[0], {"tool": "hn_summary", "args": {"town": "x"}, "fails": True}]))


def test_a_rebuild_carries_every_old_test_case_forward(made):
    plugin, fake = made
    fake.replies = [reply(tests=[CASES[1], {"tool": "top_stories", "args": {"count": 1}, "reaches": ["hacker-news.firebaseio.com"]}])]
    cases = json.loads(plugin.regenerate(request=request())["files"]["tests/cases.json"])["cases"]
    assert CASES[0] in cases and len(cases) == 3  # the old count=3 case stays beside the new count=1 one


def test_create_says_when_llama_run_didnt_run_the_cases(creator):
    plugin, fake = creator
    plugin.plugin_authoring_guide()
    fake.tests = None  # a Llama Run that doesn't run authored cases at install
    text = plugin.create_plugin(**ARGS)
    assert "didn't run its 2 test cases" in text and "pass" not in text.split("running.")[1].split("Added")[0]


@pytest.mark.parametrize("change, message", [
    (lambda c: c.replace("count: int = 5, offset", "count: int = 50, offset"), "the default count=5 in top_stories"),
    (lambda c: c.replace("count: int = 5, offset: int = 0", "count: int = 5, /, offset: int = 0"),
     "the argument count of top_stories as a positional argument"),
])
def test_a_rebuild_keeps_defaults_and_keyword_calls(made, change, message):
    plugin, fake = made
    fake.replies = [reply(change(REBUILT))] * 2
    with pytest.raises(llamarun.PluginError, match=message):
        plugin.regenerate(request=request())


def test_a_rebuild_keeps_a_declared_settings_type_and_range():
    from plugin_creator.builder import Surface

    old = Surface(module="m", tunables=TUNABLES)
    flipped = {"timeout_seconds": {"type": "boolean", "default": True, "label": "x"}}
    code = TOOL_PLUGIN.replace('app.report_failure("Timeout", "Hacker News took too long")', "pass")
    assert "the declared setting timeout_seconds as a number" in regen.kept(build(draft(code=code, tunables=flipped)), [], old)
    narrower = {"timeout_seconds": {**TUNABLES["timeout_seconds"], "max": 60}}
    assert any("range of the declared setting" in x for x in regen.kept(build(draft(tunables=narrower)), [], old))
    wider = {"timeout_seconds": {**TUNABLES["timeout_seconds"], "max": 300}}
    assert regen.kept(build(draft(tunables=wider)), [], old) == []


def test_an_autonomous_setting_needs_the_failure_it_moves_on():
    quiet = TOOL_PLUGIN.replace('app.report_failure("Timeout", "Hacker News took too long")', "pass")
    with pytest.raises(BuildError, match="never reports Timeout"):
        build(draft(code=quiet))


def test_permissions_follow_every_sdk_import_form():
    for helper in ("from llamarun.llm import generate\n", "import llamarun.llm\n", "import llamarun as lr\nX = lr.llm\n"):
        built = build(draft(code=TOOL_PLUGIN.replace("return llm.generate", "return str").replace(", llm,", ","),
                            permissions=[], files={"hn_reader/ask.py": helper}))
        assert "llm" in built.permissions, helper


def test_a_malformed_manifest_gets_a_second_try(made):
    plugin, fake = made
    fake.replies = [reply(requirements=1), reply()]
    assert plugin.regenerate(request=request())["files"]
    prompts = [p["prompt"] for m, p in fake.calls if m == "llm.generate"]
    assert '"requirements" must be a list' in prompts[-1]


def test_rebuild_instructions_say_each_requirement_once(made):
    plugin, fake = made
    fake.replies = [reply()]
    plugin.regenerate(request=request(requirements=["Can you read Hacker News for me?", "let me page through older stories",
                                                    "tool top_stories works where it once failed with KeyError"]))
    prompt = [p for m, p in fake.calls if m == "llm.generate"][-1]["prompt"]
    assert prompt.count("Can you read Hacker News for me?") == 1 and prompt.count("let me page through older stories") == 1
