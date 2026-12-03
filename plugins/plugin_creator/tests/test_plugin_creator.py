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
from plugin_creator.builder import BuildError, Draft, analyze, build, module_name, next_version, write  # noqa: E402

TOOL_PLUGIN = textwrap.dedent('''
    import json
    import urllib.request
    import llamarun
    from llamarun import llm, settings, ui

    class HackerNews(llamarun.Plugin):
        def on_load(self):
            ui.settings(ui.Input("count", "Stories", default="5"))

        @llamarun.tool
        def top_stories(self, count: int = 5) -> list:
            """Top Hacker News stories."""
            return []

        @llamarun.tool(name="hn_summary")
        def summary(self) -> str:
            return llm.generate("hi")

        def refresh(self):
            pass
''')


# ------------------------------------------------------------------- builder


def test_module_names_and_versions():
    assert module_name("Hacker News Reader!") == "hacker_news_reader"
    assert module_name("3D tools") == "plugin_3d_tools"
    with pytest.raises(BuildError):
        module_name("!!!")
    assert next_version(None) == "1.0.0"
    assert next_version("1.2.3") == "1.2.4"


def test_analyze_finds_class_tools_and_permissions():
    a = analyze(TOOL_PLUGIN)
    assert a.class_name == "HackerNews"
    assert a.tools == ["top_stories", "hn_summary"]
    assert set(a.needs) == {"tools", "network", "llm"}


@pytest.mark.parametrize("code, message", [
    ("class P(llamarun.Plugin):\n    def x(self)\n", "Syntax error"),
    ("import llamarun\nclass P:\n    pass\n", "subclasses llamarun.Plugin"),
    ("import llamarun\nclass A(llamarun.Plugin): pass\nclass B(llamarun.Plugin): pass\n", "Only one"),
])
def test_analyze_rejects_bad_code(code, message):
    with pytest.raises(BuildError, match=message):
        analyze(code)


def test_build_writes_manifest_and_adds_needed_permissions(tmp_path):
    built = build(Draft(name="HN Reader", description="Reads  Hacker\nNews.", code=TOOL_PLUGIN,
                        permissions=["network"], requirements=["feedparser>=6"],
                        actions={"Refresh": "refresh"}, files={"hn_reader/data/words.txt": "a"}))
    manifest = json.loads(built.files["plugin.json"])
    assert manifest["entry"] == {"module": "hn_reader", "class": "HackerNews"}
    assert manifest["sdk_version"] == "1.3" and manifest["description"] == "Reads Hacker News."
    assert manifest["permissions"] == ["network", "tools", "llm"]
    assert set(built.added) == {"tools", "llm"}
    assert manifest["actions"] == {"Refresh": "refresh"}
    assert built.files["requirements.txt"] == "feedparser>=6\n"
    write(tmp_path / "hn_reader", built.files)
    write(tmp_path / "hn_reader", built.files)  # replaces, doesn't merge
    assert (tmp_path / "hn_reader" / "hn_reader" / "__init__.py").read_text(encoding="utf-8").startswith("\nimport json")
    assert (tmp_path / "hn_reader" / "hn_reader" / "data" / "words.txt").exists()


@pytest.mark.parametrize("change, message", [
    ({"permissions": ["root"]}, "Unknown permission"),
    ({"actions": {"Go": "missing"}}, "doesn't define"),
    ({"files": {"../evil.py": ""}}, "Bad file path"),
    ({"files": {"C:/evil.py": ""}}, "Bad file path"),
    ({"files": {"plugin.json": "{}"}}, "written for you"),
    ({"files": {"x/helper.py": "def ("}}, "Syntax error in x/helper.py"),
    ({"requirements": ["pkg; rm -rf /"]}, "Bad requirement"),
    ({"description": "  "}, "Describe"),
])
def test_build_rejects_bad_drafts(change, message):
    draft = Draft(name="X", description="Does x.", code=TOOL_PLUGIN)
    for key, value in change.items():
        setattr(draft, key, value)
    with pytest.raises(BuildError, match=message):
        build(draft)


# ------------------------------------------------------------------ the tools


class FakeApp:
    def __init__(self, data_dir: Path):
        self.calls = []
        self.data_dir = data_dir
        self.installed = [{"id": "edith", "module": "edith_assistant", "name": "Edith", "description": "Voice assistant",
                           "state": "running", "tools": []}]
        self.answer = True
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
        }

    def _install(self, params):
        if not self.answer:
            return None
        folder = Path(params["path"])
        manifest = json.loads((folder / "plugin.json").read_text(encoding="utf-8"))
        return {"id": folder.name, "module": manifest["entry"]["module"], "name": manifest["name"],
                "state": "running", "tools": ["top_stories", "hn_summary"], "granted": manifest["permissions"]}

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
                                               debug=True, grants=frozenset({"tools", "install"}), folder=ROOT))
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
    assert specs["create_plugin"]["inputSchema"]["required"] == ["name", "description", "code", "reason"]
    assert specs["search_mcp_directory"]["description"].startswith("Search the MCP server directory")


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


def test_create_plugin_flow(creator, tmp_path):
    plugin, fake = creator
    args = dict(name="HN Reader", description="Reads Hacker News.", code=TOOL_PLUGIN, reason="you asked for HN")
    with pytest.raises(llamarun.ToolError, match="plugin_authoring_guide"):
        plugin.create_plugin(**args)
    assert "@llamarun.tool" in plugin.plugin_authoring_guide()

    text = plugin.create_plugin(**args)
    assert "Installed HN Reader 1.0.0 and it's running" in text and "top_stories, hn_summary" in text
    assert "Added the llm permission" in text
    assert (tmp_path / "drafts" / "hn_reader" / "plugin.json").exists()
    assert storage.get("created") == {"hn_reader": "1.0.0"}

    assert "HN Reader 1.0.1" in plugin.create_plugin(**args)  # same name: an update

    with pytest.raises(llamarun.ToolError, match="already installed"):
        plugin.create_plugin(**{**args, "name": "Edith"})
    with pytest.raises(llamarun.ToolError, match="Syntax error"):
        plugin.create_plugin(**{**args, "name": "Broken", "code": "def ("})

    fake.answer = False
    assert "didn't install it" in plugin.create_plugin(**{**args, "name": "Other"})
    assert "other" not in storage.get("created")
