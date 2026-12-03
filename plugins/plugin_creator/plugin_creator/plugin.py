"""Plugin Creator: gives your models a way to get capabilities they don't have.

When you ask for something no tool can do, the model can:

1. look for an MCP server in the MCP directory, and add it (you confirm);
2. look for a plugin on the plugin marketplace (not open yet, so it says so);
3. write a plugin itself and install it (you see its permissions and confirm).
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Dict, List, Optional

import llamarun
from llamarun import app, mcp, plugins, storage

from .builder import BuildError, Draft, build, module_name, next_version, write

GUIDE = Path(__file__).with_name("guide.md")
DESCRIPTION_LIMIT = 220
NEXT_MESSAGE = "Its tools can be used from the user's next message."


def _short(text: str, limit: int = DESCRIPTION_LIMIT) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rsplit(" ", 1)[0] + "…"


def _words(text: str) -> List[str]:
    return [w for w in re.findall(r"[a-z0-9]+", text.lower()) if len(w) > 2]


class PluginCreator(llamarun.Plugin):
    def on_load(self) -> None:
        self.drafts = app.get_data_dir() / "drafts"
        self._guide_read = False

    def on_show_drafts(self) -> None:
        self.drafts.mkdir(parents=True, exist_ok=True)
        app.open_path(self.drafts)

    # ------------------------------------------------------------- MCP servers

    @llamarun.tool
    def search_mcp_directory(self, query: str, page: Optional[str] = None) -> str:
        """Search the MCP server directory for a capability you don't have (an app, service or data source).

        Use this first whenever the user asks for something none of your tools can do. If a server fits,
        check it with get_mcp_server and offer to add it with add_mcp_server. If nothing fits, try
        search_plugin_marketplace, then create_plugin.

        Args:
            query: A few keywords, e.g. "github", "google calendar", "postgres".
            page: The next-page value from an earlier result.
        """
        try:
            result = mcp.search_directory(query, cursor=page)
        except llamarun.PluginError as exc:
            raise llamarun.ToolError(f"Couldn't reach the MCP directory: {exc}")
        if not result.servers:
            return f'No MCP servers match "{query}". Try other keywords, then search_plugin_marketplace or create_plugin.'
        lines = []
        for s in result.servers:
            notes = []
            if s.installed:
                notes.append("already added")
            if s.verified:
                notes.append("verified")
            if s.config.get("env"):
                notes.append("needs " + ", ".join(s.config["env"]))
            elif s.requires_auth:
                notes.append("needs sign-in")
            lines.append(f"- {s.name} (id {s.id}): {_short(s.description)}" + (f" [{'; '.join(notes)}]" if notes else ""))
        if result.next_cursor:
            lines.append(f'More results: page="{result.next_cursor}"')
        return "\n".join(lines)

    @llamarun.tool
    def get_mcp_server(self, server_id: str) -> str:
        """Details of an MCP directory entry: what it does, what it runs and what it needs.

        Args:
            server_id: The id from search_mcp_directory.
        """
        try:
            s = mcp.get_directory_server(server_id)
        except llamarun.PluginError as exc:
            raise llamarun.ToolError(f"No directory entry {server_id}: {exc}")
        config = s.config
        runs = config.get("url") if config.get("type") == "url" else " ".join([config.get("command") or "", *config.get("args", [])])
        lines = [f"{s.name} (id {s.id})" + (" — verified" if s.verified else ""), _short(s.long_description or s.description, 1200)]
        if s.features:
            lines.append("Features: " + "; ".join(s.features[:12]))
        lines.append(f"Runs: {runs.strip() or 'unknown'}")
        if config.get("env"):
            lines.append("Needs these values from the user (they fill them in when adding it): " + ", ".join(config["env"]))
        if s.requires_auth:
            lines.append("Requires signing in to the service.")
        if s.documentation_url or s.repository_url:
            lines.append(f"Docs: {s.documentation_url or s.repository_url}")
        if s.installed:
            lines.append("A server with this name is already added.")
        return "\n".join(lines)

    @llamarun.tool
    def add_mcp_server(self, reason: str, server_id: Optional[str] = None, name: Optional[str] = None,
                       command: Optional[str] = None, args: Optional[List[str]] = None, url: Optional[str] = None) -> str:
        """Ask the user to add an MCP server. Llama Run shows them what it runs and they confirm.

        Pass server_id for a directory entry. Only pass command/args or url for a server the user
        described themselves. Don't ask the user for API keys in chat: they type them into the dialog.

        Args:
            reason: One sentence for the user on why to add it, e.g. "to read your GitHub issues".
            server_id: The directory id from search_mcp_directory.
            name: Name for the server (defaults to the directory name).
            command: Program to run, e.g. "npx", for a server not in the directory.
            args: Arguments for command, e.g. ["-y", "@scope/server"].
            url: Address of a remote (HTTP) MCP server not in the directory.
        """
        if not (server_id or command or url):
            raise llamarun.ToolError("Pass server_id (from search_mcp_directory), or a command or url.")
        try:
            server = mcp.add_server(name, directory_id=server_id, command=command, args=args, url=url, reason=reason)
        except llamarun.PluginError as exc:
            raise llamarun.ToolError(str(exc))
        if server is None:
            return "The user chose not to add it. Don't offer it again unless they ask."
        if server.state == "connected":
            return f'Added "{server.name}"; it connected with {server.tool_count} tools. {NEXT_MESSAGE}'
        return (f'Added "{server.name}", but it couldn\'t connect: {server.error or server.state}. Tell the user; '
                "they can fix it (often a missing API key or sign-in) in Settings → MCP.")

    # ----------------------------------------------------------------- plugins

    @llamarun.tool
    def search_plugin_marketplace(self, query: str) -> str:
        """Search the Llama Run plugin marketplace, and the installed plugins, for a capability.

        Use after search_mcp_directory found nothing that fits, before create_plugin.

        Args:
            query: A few keywords describing the capability.
        """
        lines = []
        try:
            market = plugins.search_marketplace(query)
            if not market.available:
                lines.append("The plugin marketplace isn't available yet.")
            elif market.plugins:
                lines.append("Marketplace:")
                lines += [f"- {p.get('name')}: {_short(str(p.get('description', '')))}" for p in market.plugins[:10]]
            else:
                lines.append(f'Nothing on the marketplace matches "{query}".')
        except llamarun.PluginError as exc:
            lines.append(f"Couldn't search the marketplace: {exc}")

        wanted = set(_words(query))
        matches = [p for p in plugins.installed() if wanted & set(_words(f"{p.name} {p.description} {' '.join(p.tools)}"))]
        if matches:
            lines.append("Installed plugins that may already do it:")
            for p in matches[:10]:
                tools = f" Tools: {', '.join(p.tools)}." if p.tools else ""
                lines.append(f"- {p.name} ({p.state}): {_short(p.description)}{tools}")
        lines.append("If nothing fits, read plugin_authoring_guide and make one with create_plugin.")
        return "\n".join(lines)

    @llamarun.tool
    def plugin_authoring_guide(self) -> str:
        """How to write a Llama Run plugin. Read it before calling create_plugin."""
        self._guide_read = True
        return GUIDE.read_text(encoding="utf-8")

    @llamarun.tool
    def create_plugin(self, name: str, description: str, code: str, reason: str,
                      permissions: Optional[List[str]] = None, requirements: Optional[List[str]] = None,
                      actions: Optional[Dict[str, str]] = None, files: Optional[Dict[str, str]] = None) -> str:
        """Write a plugin and ask the user to install it. Calling it again with the same name updates it.

        Only when no MCP server or existing plugin can do the job. Call plugin_authoring_guide first.

        Args:
            name: Short name, e.g. "Hacker News Reader".
            description: One sentence on what it does, shown to the user.
            code: The whole Python source of the plugin's __init__.py.
            reason: One sentence for the user on why you're making it.
            permissions: Permission ids it needs, e.g. ["network"]. Ones the code clearly needs are added for you.
            requirements: pip packages, only if the standard library can't do it.
            actions: Menu label -> method name, for things the user starts by hand.
            files: Extra files, relative path -> content.
        """
        if not self._guide_read:
            raise llamarun.ToolError("Call plugin_authoring_guide first, then write the plugin following it.")
        created: Dict[str, str] = storage.get("created", {})
        module = self._check_name(name, created)
        draft = Draft(name=name, description=description, code=code, permissions=list(permissions or []),
                      requirements=list(requirements or []), actions=dict(actions or {}), files=dict(files or {}),
                      version=next_version(created.get(module)))
        try:
            built = build(draft)
        except BuildError as exc:
            raise llamarun.ToolError(f"{exc}\nFix it and call create_plugin again.")

        folder = self.drafts / built.module
        write(folder, built.files)
        app.log("info", f"wrote {name} {draft.version} to {folder}")
        try:
            result = plugins.install(str(folder), reason=reason)
        except llamarun.PluginError as exc:
            raise llamarun.ToolError(f"Couldn't install it: {exc}")
        if result is None:
            return f"The user didn't install it. The files are in {folder}."

        created[built.module] = draft.version
        storage.set("created", created)
        added = "".join(f"\nAdded the {p} permission because {why}." for p, why in built.added.items())
        if result.state != "running":
            return (f"Installed {result.name} {draft.version}, but it failed to start: {result.error or result.state}.{added}\n"
                    "Fix the code and call create_plugin again with the same name.")
        tools = f" It offers these tools: {', '.join(result.tools)}. {NEXT_MESSAGE}" if result.tools else ""
        if result.tools and "tools" not in result.granted:
            tools = " Its tools aren't available: the user didn't allow the tools permission."
        refused = [p for p in built.permissions if p not in result.granted and p != "tools"]
        if refused:
            tools += f" The user didn't allow: {', '.join(refused)}, so parts of it may not work."
        return f"Installed {result.name} {draft.version} and it's running.{tools}{added}\nFiles: {folder}"

    def _check_name(self, name: str, created: Dict[str, str]) -> str:
        """The plugin's module name, if it's free or one this plugin made before."""
        try:
            module = module_name(name)
        except BuildError as exc:
            raise llamarun.ToolError(str(exc))
        if module in created:
            return module
        for p in plugins.installed():
            if module in (p.module, p.id) or p.name.lower() == name.strip().lower():
                raise llamarun.ToolError(
                    f'A plugin called "{p.name}" is already installed and wasn\'t made here. Pick another name.')
        return module
