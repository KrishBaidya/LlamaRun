"""Turns what the model wrote into a plugin folder, checking it on the way.

Nothing here runs the model's code: it is parsed (``ast``), never imported.
The code runs only after the user installs the plugin, in its own sandboxed
process with the permissions they approved.
"""

from __future__ import annotations

import ast
import json
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Dict, List, Optional

SDK_VERSION = "1.3"
AUTHOR = "Plugin Creator"

PERMISSIONS = {
    "hooks": "read and change messages (on_before/after_text_generation)",
    "llm": "llamarun.llm",
    "chats": "llamarun.chats",
    "mcp": "llamarun.mcp tools",
    "tools": "@llamarun.tool",
    "install": "adding MCP servers or plugins",
    "network": "internet access",
    "subprocess": "running programs",
    "filesystem": "files outside its own folders",
    "native": "ctypes",
    "microphone": "the microphone",
    "clipboard": "the clipboard",
}

NETWORK_MODULES = {"urllib", "http", "socket", "requests", "httpx", "aiohttp", "websocket", "websockets", "ssl",
                   "smtplib", "imaplib", "poplib", "ftplib", "feedparser"}
SUBPROCESS_MODULES = {"subprocess"}
NATIVE_MODULES = {"ctypes"}
SDK_MODULE_PERMISSIONS = {"llm": "llm", "chats": "chats", "mcp": "mcp"}
HOOK_METHODS = {"on_before_text_generation", "on_after_text_generation"}

MAX_FILE_BYTES = 200_000
MAX_FILES = 30
REQUIREMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?\s*([<>=!~]=?\s*[A-Za-z0-9.*+!-]+\s*,?\s*)*$")


class BuildError(Exception):
    """The plugin can't be built as written; the message says what to fix."""


@dataclass
class Draft:
    name: str
    description: str
    code: str
    permissions: List[str] = field(default_factory=list)
    requirements: List[str] = field(default_factory=list)
    actions: Dict[str, str] = field(default_factory=dict)
    files: Dict[str, str] = field(default_factory=dict)
    version: str = "1.0.0"


@dataclass
class Built:
    module: str
    class_name: str
    permissions: List[str]
    added: Dict[str, str]
    """Permissions added because the code needs them: permission -> why."""
    tools: List[str]
    files: Dict[str, str]
    """Relative path -> contents, plugin.json included."""


def module_name(name: str) -> str:
    """A Python module name for a plugin name: "Gmail Helper" -> "gmail_helper"."""
    module = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:40].rstrip("_")
    if not module:
        raise BuildError("The plugin needs a name with letters or digits")
    return module if not module[0].isdigit() else f"plugin_{module}"


def next_version(previous: Optional[str]) -> str:
    """1.0.0 for a new plugin, the patch number plus one for an update."""
    if not previous:
        return "1.0.0"
    parts = (previous.split(".") + ["0", "0"])[:3]
    try:
        major, minor, patch = (int(p) for p in parts)
    except ValueError:
        return "1.0.0"
    return f"{major}.{minor}.{patch + 1}"


# ------------------------------------------------------------------ analysis


def _dotted(node: ast.AST) -> str:
    if isinstance(node, ast.Attribute):
        return f"{_dotted(node.value)}.{node.attr}"
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Call):
        return _dotted(node.func)
    return ""


@dataclass
class Analysis:
    class_name: str
    methods: List[str]
    tools: List[str]
    needs: Dict[str, str]


def analyze(code: str, filename: str = "__init__.py") -> Analysis:
    """Finds the Plugin class, its tools, and the permissions the code needs."""
    try:
        tree = ast.parse(code, filename=filename)
    except SyntaxError as exc:
        raise BuildError(f"Syntax error in {filename} line {exc.lineno}: {exc.msg}\n{(exc.text or '').rstrip()}") from exc

    classes = [
        node for node in tree.body
        if isinstance(node, ast.ClassDef) and any(_dotted(b) in ("llamarun.Plugin", "Plugin") for b in node.bases)
    ]
    if not classes:
        raise BuildError("The code needs a class that subclasses llamarun.Plugin, defined at the top level")
    if len(classes) > 1:
        raise BuildError(f"Only one llamarun.Plugin subclass is allowed, found {', '.join(c.name for c in classes)}")
    cls = classes[0]

    methods: List[str] = []
    tools: List[str] = []
    needs: Dict[str, str] = {}
    for item in cls.body:
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        methods.append(item.name)
        if item.name in HOOK_METHODS:
            needs.setdefault("hooks", f"it defines {item.name}")
        for deco in item.decorator_list:
            target = _dotted(deco)
            if target in ("llamarun.tool", "tool", "tools.tool"):
                needs.setdefault("tools", "it offers tools with @llamarun.tool")
                name = item.name
                if isinstance(deco, ast.Call):
                    for kw in deco.keywords:
                        if kw.arg == "name" and isinstance(kw.value, ast.Constant):
                            name = str(kw.value.value)
                tools.append(name)

    sdk_aliases = {"llamarun"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots = [a.name.split(".")[0] for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            roots = [(node.module or "").split(".")[0]]
            if roots[0] == "llamarun":
                for alias in node.names:
                    perm = SDK_MODULE_PERMISSIONS.get(alias.name)
                    if perm:
                        needs.setdefault(perm, f"it uses llamarun.{alias.name}")
        elif isinstance(node, ast.Attribute):
            dotted = _dotted(node)
            head = dotted.split(".")
            if len(head) >= 2 and head[0] in sdk_aliases and head[1] in SDK_MODULE_PERMISSIONS:
                needs.setdefault(SDK_MODULE_PERMISSIONS[head[1]], f"it uses llamarun.{head[1]}")
            continue
        else:
            continue
        for root in roots:
            if root in NETWORK_MODULES:
                needs.setdefault("network", f"it imports {root}")
            elif root in SUBPROCESS_MODULES:
                needs.setdefault("subprocess", f"it imports {root}")
            elif root in NATIVE_MODULES:
                needs.setdefault("native", f"it imports {root}")
    return Analysis(cls.name, methods, tools, needs)


# --------------------------------------------------------------------- build


def _clean_path(path: str) -> str:
    p = PurePosixPath(path.replace("\\", "/"))
    if p.is_absolute() or not p.parts or any(part in ("..", "") or part.startswith(".") for part in p.parts) \
            or re.match(r"^[A-Za-z]:", path):
        raise BuildError(f"Bad file path {path!r}: use a relative path inside the plugin, like 'data/words.txt'")
    return str(p)


def build(draft: Draft) -> Built:
    """Checks a draft and returns the files of the plugin it describes."""
    name = draft.name.strip()
    description = " ".join(draft.description.split())
    if not name or len(name) > 60:
        raise BuildError("The name must be 1 to 60 characters")
    if not description:
        raise BuildError("Describe what the plugin does in one sentence")
    module = module_name(name)
    analysis = analyze(draft.code, f"{module}/__init__.py")

    unknown = [p for p in draft.permissions if p not in PERMISSIONS]
    if unknown:
        raise BuildError(f"Unknown permission(s) {', '.join(unknown)}. Valid: {', '.join(PERMISSIONS)}")
    permissions = list(dict.fromkeys(draft.permissions))
    added = {p: why for p, why in analysis.needs.items() if p not in permissions}
    permissions += list(added)

    for label, method in draft.actions.items():
        if not label.strip():
            raise BuildError("Action labels can't be empty")
        if method not in analysis.methods:
            raise BuildError(f'Action "{label}" calls {method}, which {analysis.class_name} doesn\'t define')

    requirements = [r.strip() for r in draft.requirements if r.strip()]
    for req in requirements:
        if not REQUIREMENT.match(req):
            raise BuildError(f"Bad requirement {req!r}: use pip names like 'feedparser' or 'feedparser>=6'")

    files: Dict[str, str] = {}
    for path, content in draft.files.items():
        clean = _clean_path(path)
        if clean in ("plugin.json", f"{module}/__init__.py", "requirements.txt"):
            raise BuildError(f"{clean} is written for you; don't pass it in files")
        if not isinstance(content, str):
            raise BuildError(f"File {clean!r} content must be a string, got {type(content).__name__}")
        files[clean] = content
        if clean.endswith(".py"):
            try:
                ast.parse(content, filename=clean)
            except SyntaxError as exc:
                raise BuildError(f"Syntax error in {clean} line {exc.lineno}: {exc.msg}") from exc
    if len(files) > MAX_FILES:
        raise BuildError(f"Too many files (at most {MAX_FILES})")

    manifest = {
        "name": name,
        "description": description,
        "version": draft.version,
        "author": AUTHOR,
        "sdk_version": SDK_VERSION,
        "entry": {"module": module, "class": analysis.class_name},
        "permissions": permissions,
    }
    if draft.actions:
        manifest["actions"] = dict(draft.actions)
    files["plugin.json"] = json.dumps(manifest, indent=2) + "\n"
    files[f"{module}/__init__.py"] = draft.code if draft.code.endswith("\n") else draft.code + "\n"
    if requirements:
        files["requirements.txt"] = "\n".join(requirements) + "\n"
    for path, content in files.items():
        if len(content.encode("utf-8")) > MAX_FILE_BYTES:
            raise BuildError(f"{path} is too large (at most {MAX_FILE_BYTES // 1000} KB)")
    return Built(module, analysis.class_name, permissions, added, analysis.tools, files)


def write(folder: Path, files: Dict[str, str]) -> None:
    """Replaces ``folder`` with exactly these files."""
    if folder.exists():
        shutil.rmtree(folder)
    for rel, content in files.items():
        path = folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")
