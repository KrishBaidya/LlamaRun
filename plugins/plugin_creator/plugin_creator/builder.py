"""Turns what the model wrote into a plugin folder, checking it on the way.

Nothing here runs the model's code: it is parsed (``ast``), never imported.
The code runs only after the user installs the plugin, in its own sandboxed
process with the permissions they approved.

The checks also keep the code in a shape Llama Run can reason about, so it can
repair the plugin later without asking: literal web addresses, specific
``except`` clauses, no ``eval``/``exec`` or imports by name, timeouts as
declared settings (tunables), and test cases for every tool.
"""

from __future__ import annotations

import ast
import json
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, Dict, List, Optional, Set, Tuple

SDK_VERSION = "1.8"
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

#: Code Llama Run can't follow: it can't tell what it will do, so every change to it would need asking.
FORBIDDEN_CALLS = {"eval", "exec", "compile", "__import__"}
FORBIDDEN_IMPORTS = {"importlib", "pickle", "marshal"}
#: Where the forbidden built-ins can be reached by another name.
BUILTIN_MODULES = {"builtins", "__builtins__"}
#: Names that end like a file, not a host (data.json is a file).
FILE_SUFFIX = re.compile(r"\.(json|txt|py|csv|md|log|html?|xml|ya?ml|png|jpe?g|gif|webp|ini|cfg|toml|exe|dll|db|wav|mp3)$", re.I)
#: Calls whose timeout is a positional argument (0-based index), besides timeout=.
POSITIONAL_TIMEOUTS = {"urlopen": 2, "create_connection": 1}
#: A string that is a host name and nothing else (a socket's or SMTP server's), as opposed to prose.
HOST = re.compile(r"^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}$", re.I)
BROAD = {"Exception", "BaseException"}
SETTING_FIELDS = {"Input", "Textarea", "Switch", "Checkbox", "Select", "Slider"}

MAX_FILE_BYTES = 200_000
MAX_FILES = 30
MAX_TUNABLES = 12
MAX_CASES = 50
CASES_FILE = "tests/cases.json"
#: Llama Run reads tests/cases.json only up to this size (MAX_CASES_BYTES in its minedTests.ts): a larger file
#: would install with no tests at all, so it is refused here instead.
MAX_CASES_BYTES = 64_000
REQUIREMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?\s*([<>=!~]=?\s*[A-Za-z0-9.*+!-]+\s*,?\s*)*$")
IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
URL = re.compile(r"^https?://([^/:?#\s{}]+)", re.I)
EXPECTATIONS = ("returns", "contains", "fails", "reaches")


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
    tunables: Dict[str, Any] = field(default_factory=dict)
    """Declared settings (SDK 1.8): name -> {type, default, min, max, step, label, ...}."""
    tests: List[Any] = field(default_factory=list)
    """Test cases, written to tests/cases.json: {tool, args, and one of returns/contains/fails/reaches}."""
    module: Optional[str] = None
    """Keep this module name (a rebuild); otherwise it comes from the name."""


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
    notes: List[str] = field(default_factory=list)
    """Things that work but that Llama Run can check less well (for the model to consider)."""
    signatures: List["ToolInfo"] = field(default_factory=list)
    setting_fields: List[str] = field(default_factory=list)
    tunables: List[str] = field(default_factory=list)
    storage_keys: List[str] = field(default_factory=list)
    hosts: List[str] = field(default_factory=list)
    requirements: List[str] = field(default_factory=list)
    actions: Dict[str, str] = field(default_factory=dict)
    setting_kinds: Dict[str, str] = field(default_factory=dict)
    tunable_specs: Dict[str, dict] = field(default_factory=dict)
    cases: List[dict] = field(default_factory=list)


def module_name(name: str) -> str:
    """A Python module name for a plugin name: "Gmail Helper" -> "gmail_helper"."""
    module = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:40].rstrip("_")
    if not module:
        raise BuildError("The plugin needs a name with letters or digits")
    return module if not module[0].isdigit() else f"plugin_{module}"


def _version_tuple(version: Optional[str]) -> Optional[tuple]:
    parts = ((version or "").split(".") + ["0", "0"])[:3]
    try:
        return tuple(int(p) for p in parts)
    except ValueError:
        return None


def next_version(*previous: Optional[str]) -> str:
    """1.0.0 for a new plugin; for an update, the patch number of the highest earlier version plus one."""
    known = [v for v in (_version_tuple(p) for p in previous if p) if v]
    if not known:
        return "1.0.0"
    major, minor, patch = max(known)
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


def _literal(node: Optional[ast.AST]) -> Optional[str]:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


@dataclass
class Facts:
    """What a file's code reaches and keeps, read from its syntax tree."""

    imports: Set[str] = field(default_factory=set)
    hosts: Set[str] = field(default_factory=set)
    setting_fields: Set[str] = field(default_factory=set)
    """Fields of ui.settings(...) forms."""
    setting_kinds: Dict[str, str] = field(default_factory=dict)
    """Each field's widget: "Input:password", "Input:text", "Switch"... ("Input:?" when the type isn't written)."""
    reported: Set[str] = field(default_factory=set)
    """Failure kinds the code reports with app.report_failure("Kind", ...)."""
    setting_reads: Set[str] = field(default_factory=set)
    """settings.get("name") calls."""
    storage_keys: Set[str] = field(default_factory=set)
    problems: List[str] = field(default_factory=list)
    """Patterns Llama Run can't follow (build errors)."""
    notes: List[str] = field(default_factory=list)


def _handler_names(node: Optional[ast.AST]) -> Set[str]:
    if node is None:
        return {"(bare)"}
    if isinstance(node, ast.Tuple):
        return set().union(*(_handler_names(e) for e in node.elts))
    return {_dotted(node).split(".")[-1]}


def _numbers(tree: ast.AST) -> Set[str]:
    """Names only ever assigned a fixed number (TIMEOUT = 30), so timeout=TIMEOUT is a fixed timeout too."""
    fixed: Set[str] = set()
    other: Set[str] = set()
    for node in ast.walk(tree):
        targets: List[ast.AST] = []
        value: Optional[ast.AST] = None
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)) and node.value is not None:
            targets, value = [node.target], node.value
        for t in targets:
            if isinstance(t, ast.Name):
                (fixed if isinstance(node, (ast.Assign, ast.AnnAssign)) and _fixed_number(value, set()) else other).add(t.id)
    return fixed - other


def _is_setting_read(node: ast.AST) -> bool:
    return isinstance(node, ast.Call) and _dotted(node.func) in ("settings.get", "llamarun.settings.get")


def _setting_names(tree: ast.AST) -> Set[str]:
    """Names (and self.attributes) assigned from settings.get(...), so timeout=wait can come from a setting."""
    names: Set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            targets, value = [node.target], node.value
        else:
            continue
        if any(_is_setting_read(n) for n in ast.walk(value)):
            names.update(_dotted(t) for t in targets if isinstance(t, (ast.Name, ast.Attribute)))
    return names


def _from_setting(node: ast.AST, names: Set[str]) -> bool:
    """The value comes from a declared setting: settings.get(...) or a name assigned from it, maybe converted."""
    return any(_is_setting_read(n) or (isinstance(n, (ast.Name, ast.Attribute)) and _dotted(n) in names)
               for n in ast.walk(node))


#: HTTP calls of these libraries that take timeout=.
HTTP_LIBRARIES = {"requests", "httpx"}
HTTP_VERBS = {"get", "post", "put", "patch", "delete", "head", "options", "request"}


def _fixed_number(node: Optional[ast.AST], names: Set[str]) -> bool:
    """A number written in the code: a literal, a name only ever set to one, or arithmetic on them."""
    if isinstance(node, ast.Constant):
        return isinstance(node.value, (int, float)) and not isinstance(node.value, bool)
    if isinstance(node, ast.Name):
        return node.id in names
    if isinstance(node, ast.UnaryOp):
        return _fixed_number(node.operand, names)
    if isinstance(node, ast.BinOp):
        return _fixed_number(node.left, names) and _fixed_number(node.right, names)
    return False


def facts(tree: ast.AST, filename: str) -> Facts:
    f = Facts()
    numbers = _numbers(tree)
    from_settings = _setting_names(tree)
    for node in ast.walk(tree):
        line = f"{filename} line {getattr(node, 'lineno', '?')}"
        if isinstance(node, ast.Import):
            for a in node.names:
                f.imports.add(a.name)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            f.imports.add(node.module)
            if node.module in BUILTIN_MODULES:
                for a in node.names:
                    if a.name in FORBIDDEN_CALLS or a.name == "*":
                        f.problems.append(f"{line}: `from {node.module} import {a.name}` reaches code Llama Run can't "
                                          "read; write the code out instead")
        elif isinstance(node, ast.Name) and (node.id in FORBIDDEN_CALLS or node.id == "__builtins__"):
            # Called, or kept under another name (run = eval): either way it runs code Llama Run can't read.
            f.problems.append(f"{line}: `{node.id}` runs code Llama Run can't read; write the code out instead")
        elif isinstance(node, ast.Attribute) and node.attr in FORBIDDEN_CALLS and _dotted(node.value) in BUILTIN_MODULES:
            f.problems.append(f"{line}: `{_dotted(node)}` runs code Llama Run can't read; write the code out instead")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            m = URL.match(node.value)
            if m:
                f.hosts.add(m.group(1).lower())
            elif HOST.match(node.value.strip()) and not FILE_SUFFIX.search(node.value.strip()):
                f.hosts.add(node.value.strip().lower())
        elif isinstance(node, ast.JoinedStr) and node.values:
            first = _literal(node.values[0])
            if first is not None and re.fullmatch(r"https?://", first, re.I) and len(node.values) > 1:
                f.notes.append(f"{line} builds a web address whose host isn't written in the code; "
                               "write the host literally (e.g. f\"https://api.example.com/{path}\") when it's always the same")
        elif isinstance(node, ast.ExceptHandler):
            caught = _handler_names(node.type)
            reraises = any(isinstance(n, ast.Raise) for n in ast.walk(node))
            if "(bare)" in caught:
                f.problems.append(f"{line}: a bare `except:`. Catch the specific errors you expect "
                                  "(e.g. urllib.error.URLError, KeyError, ValueError)")
            elif caught & BROAD and not reraises:
                f.problems.append(f"{line}: `except {'/'.join(sorted(caught & BROAD))}` that carries on hides failures "
                                  "from the user and from Llama Run's repairs. Catch the specific errors you expect, "
                                  "or re-raise as llamarun.ToolError with what the user can do")
        elif isinstance(node, ast.Call):
            name = _dotted(node.func)
            tail = name.split(".")[-1]
            if tail == "getattr" and len(node.args) >= 2 and _dotted(node.args[0]) in BUILTIN_MODULES:
                attr = _literal(node.args[1])
                if attr is None or attr in FORBIDDEN_CALLS:
                    f.problems.append(f"{line}: `getattr({_dotted(node.args[0])}, ...)` can reach code Llama Run can't "
                                      "read; call the function you need by name")
            timeouts = [kw.value for kw in node.keywords if kw.arg == "timeout"]
            if tail in POSITIONAL_TIMEOUTS and len(node.args) > POSITIONAL_TIMEOUTS[tail]:
                timeouts.append(node.args[POSITIONAL_TIMEOUTS[tail]])
            for kw in node.keywords:
                # Only a written False leaves the shell out; True, a variable or an expression may turn it on.
                if kw.arg == "shell" and not (isinstance(kw.value, ast.Constant) and kw.value.value is False):
                    f.problems.append(f"{line}: `shell={ast.unparse(kw.value)[:40]}`. Pass the program and its "
                                      "arguments as a list, without shell")
            network_call = tail in POSITIONAL_TIMEOUTS or (name.split(".")[0] in HTTP_LIBRARIES and tail in HTTP_VERBS)
            if network_call and not timeouts:
                f.problems.append(f"{line}: `{name}` without a timeout can wait forever. Pass "
                                  'timeout=settings.get("timeout_seconds"), declared in tunables')
            for value in timeouts:
                if network_call and not _fixed_number(value, numbers) and not _from_setting(value, from_settings):
                    f.problems.append(f"{line}: the timeout ({ast.unparse(value)[:40]}) doesn't come from a declared "
                                      'setting. Pass settings.get("timeout_seconds") (or a name set from it)')
                if _fixed_number(value, numbers):
                    shown = ast.unparse(value)[:40]
                    default = value.value if isinstance(value, ast.Constant) else 30
                    f.problems.append(f"{line}: a fixed timeout ({shown}). Declare it in tunables "
                                      f'(e.g. "timeout_seconds": {{"type": "number", "default": {default}, "min": 5, '
                                      '"max": 120, "step": 10, "label": "Seconds to wait", "autonomous": true, '
                                      '"raise_on": ["Timeout"]}) and pass settings.get("timeout_seconds")')
            if tail in SETTING_FIELDS and name in (f"ui.{tail}", f"llamarun.ui.{tail}"):
                key = _literal(node.args[0]) if node.args else _literal(next((k.value for k in node.keywords if k.arg == "name"), None))
                if key:
                    f.setting_fields.add(key)
                    kind = tail
                    if tail == "Input":
                        written = next((k.value for k in node.keywords if k.arg == "type"), None)
                        kind += ":" + ("text" if written is None else _literal(written) or "?")
                    f.setting_kinds[key] = kind
            if tail == "report_failure" and node.args and _literal(node.args[0]):
                f.reported.add(_literal(node.args[0]))
            if name in ("settings.get", "llamarun.settings.get") and node.args and _literal(node.args[0]):
                f.setting_reads.add(_literal(node.args[0]))
            if name.split(".")[-2:-1] == ["storage"] and tail in ("get", "set", "delete") and node.args and _literal(node.args[0]):
                f.storage_keys.add(_literal(node.args[0]))
    for module in f.imports:
        if module.split(".")[0] in FORBIDDEN_IMPORTS:
            f.problems.append(f"{filename}: `import {module}`. Llama Run can't follow code loaded or unpickled at run "
                              "time; import modules normally and store data as JSON")
    return f


def _clean(text: str, limit: int = 120) -> str:
    """Plain words only: what goes into a rebuild's instructions from code the model wrote earlier."""
    text = re.sub(r"[^A-Za-z0-9 _.,:;()\[\]/=|'\"+*<>-]", " ", text or "")
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


@dataclass
class ToolInfo:
    name: str
    signature: str
    summary: str
    params: List[str] = field(default_factory=list)
    shape: List[Tuple[str, str, str, Optional[str]]] = field(default_factory=list)
    """Each parameter: (name, "positional-only", "positional" or "keyword", annotation as written,
    its default as written or None when it has none)."""
    any_keyword: bool = False
    """It takes **kwargs."""


def _shape(fn: ast.FunctionDef) -> List[Tuple[str, str, str, Optional[str]]]:
    a = fn.args
    positional = a.posonlyargs + a.args
    defaults: List[Optional[ast.AST]] = [None] * (len(positional) - len(a.defaults)) + list(a.defaults)
    kinds = ["positional-only"] * len(a.posonlyargs) + ["positional"] * len(a.args)
    written = lambda node: ast.unparse(node) if node is not None else None  # noqa: E731
    out = [(arg.arg, kind, written(arg.annotation) or "", written(d))
           for arg, kind, d in list(zip(positional, kinds, defaults))[1:]]
    out += [(arg.arg, "keyword", written(arg.annotation) or "", written(d))
            for arg, d in zip(a.kwonlyargs, a.kw_defaults)]
    return out


@dataclass
class Analysis:
    class_name: str
    methods: List[str]
    tools: List[str]
    needs: Dict[str, str]
    facts: Facts = field(default_factory=Facts)
    signatures: List[ToolInfo] = field(default_factory=list)


def _parameters(fn: ast.FunctionDef) -> List[ast.arg]:
    a = fn.args
    return (a.posonlyargs + a.args)[1:] + a.kwonlyargs


def _signature(fn: ast.FunctionDef, name: str) -> str:
    params = []
    a = fn.args
    positional = a.posonlyargs + a.args
    defaults = [None] * (len(positional) - len(a.defaults)) + list(a.defaults)
    for arg, default in list(zip(positional, defaults))[1:] + list(zip(a.kwonlyargs, a.kw_defaults)):
        text = arg.arg
        if arg.annotation is not None:
            text += f": {ast.unparse(arg.annotation)}"
        if default is not None:
            text += f" = {ast.unparse(default)[:40]}"
        params.append(text)
    return _clean(f"{name}({', '.join(params)})", 300)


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
    signatures: List[ToolInfo] = []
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
                doc = (ast.get_docstring(item) or "").strip().split("\n\n")[0]
                signatures.append(ToolInfo(name, _signature(item, name), _clean(doc), [p.arg for p in _parameters(item)],
                                           _shape(item), item.args.kwarg is not None))

    needs.update({k: v for k, v in code_needs(tree).items() if k not in needs})
    return Analysis(cls.name, methods, tools, needs, facts(tree, filename), signatures)


def code_needs(tree: ast.AST) -> Dict[str, str]:
    """The permissions a file's imports and SDK modules need: permission -> why."""
    needs: Dict[str, str] = {}
    # import llamarun as lr: lr.llm is llamarun.llm too.
    sdk_aliases = {"llamarun"} | {a.asname for n in ast.walk(tree) if isinstance(n, ast.Import)
                                  for a in n.names if a.name == "llamarun" and a.asname}

    def sdk(module: str) -> None:
        parts = module.split(".")
        if parts[0] == "llamarun" and len(parts) > 1 and parts[1] in SDK_MODULE_PERMISSIONS:
            needs.setdefault(SDK_MODULE_PERMISSIONS[parts[1]], f"it uses llamarun.{parts[1]}")

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots = [a.name.split(".")[0] for a in node.names]
            for alias in node.names:
                sdk(alias.name)  # import llamarun.llm
        elif isinstance(node, ast.ImportFrom):
            roots = [(node.module or "").split(".")[0]]
            if node.module == "llamarun":
                for alias in node.names:
                    sdk(f"llamarun.{alias.name}")  # from llamarun import llm
            elif roots[0] == "llamarun" and not node.level:
                sdk(node.module or "")  # from llamarun.llm import generate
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
    return needs


# ------------------------------------------------------------------ declared settings and test cases


def check_tunables(tunables: Any, reads: Set[str], fields: Set[str], reported: Optional[Set[str]] = None) -> Dict[str, dict]:
    """Declared settings, checked as Llama Run checks plugin.json (and read by the code)."""
    if not tunables:
        return {}
    if not isinstance(tunables, dict):
        raise BuildError('tunables must be an object: {"name": {"type": "number", "default": 20, "min": 5, "max": 120, "label": "..."}}')
    if len(tunables) > MAX_TUNABLES:
        raise BuildError(f"At most {MAX_TUNABLES} tunables")
    out: Dict[str, dict] = {}
    for name, spec in tunables.items():
        where = f"tunables.{name}"
        if not IDENTIFIER.match(str(name)):
            raise BuildError(f"{where}: names must be identifiers, like timeout_seconds")
        if not isinstance(spec, dict):
            raise BuildError(f"{where} must be an object with type, default, min, max and label")
        unknown = set(spec) - {"type", "default", "min", "max", "step", "label", "description", "autonomous", "raise_on"}
        if unknown:
            raise BuildError(f"{where}: unknown key(s) {', '.join(sorted(unknown))}")
        kind, default = spec.get("type"), spec.get("default")
        if kind not in ("integer", "number", "boolean"):
            raise BuildError(f'{where}: type must be "integer", "number" or "boolean"')
        clean: Dict[str, Any] = {"type": kind, "default": default}
        if kind == "boolean":
            if not isinstance(default, bool):
                raise BuildError(f"{where}: the default must be true or false")
            if spec.get("autonomous"):
                raise BuildError(f"{where}: only number tunables can be autonomous")
        else:
            numeric = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)  # noqa: E731
            lo, hi, step = spec.get("min"), spec.get("max"), spec.get("step")
            if not (numeric(default) and numeric(lo) and numeric(hi)):
                raise BuildError(f"{where}: number tunables need a numeric default, min and max")
            if kind == "integer" and not all(float(v).is_integer() for v in (default, lo, hi)):
                raise BuildError(f"{where}: an integer tunable needs whole numbers")
            if not lo <= default <= hi:
                raise BuildError(f"{where}: the default must be between min and max")
            clean.update({"min": lo, "max": hi})
            if step is not None:
                if not numeric(step) or step <= 0:
                    raise BuildError(f"{where}: step must be a positive number")
                clean["step"] = step
        label = spec.get("label") or str(name).replace("_", " ").capitalize()
        if not isinstance(label, str) or len(label) > 80:
            raise BuildError(f"{where}: label must be text of at most 80 characters")
        clean["label"] = label
        if spec.get("description"):
            clean["description"] = str(spec["description"])[:300]
        if spec.get("autonomous"):
            raise_on = spec.get("raise_on")
            if clean.get("step") is None or not isinstance(raise_on, list) or not raise_on or len(raise_on) > 10 \
                    or not all(isinstance(r, str) and IDENTIFIER.match(r) for r in raise_on):
                raise BuildError(f'{where}: an autonomous tunable needs a "step" and "raise_on": a list of failure '
                                 'kinds the code reports with app.report_failure, e.g. ["Timeout"]')
            if reported is not None and not set(raise_on) & reported:
                raise BuildError(f'{where} is autonomous, but the code never reports {" or ".join(raise_on)}: call '
                                 f'app.report_failure("{raise_on[0]}", "...") when it happens, or Llama Run can\'t move it')
            clean.update({"autonomous": True, "raise_on": raise_on})
        if name in fields:
            raise BuildError(f'{where}: "{name}" is also a field of ui.settings(); declare it once')
        if name not in reads:
            raise BuildError(f'{where} is declared but the code never reads it with settings.get("{name}")')
        out[str(name)] = clean
    return out


def _strings(value: Any) -> Optional[List[str]]:
    items = [value] if isinstance(value, str) else value if isinstance(value, list) else None
    if not items or len(items) > 20 or not all(isinstance(s, str) and s.strip() for s in items):
        return None
    return [s.strip() for s in items]


def _host_written(host: str, hosts: Set[str]) -> bool:
    """The host, or a subdomain of it, is written as a literal web address or host name in the code."""
    return any(h == host or h.endswith("." + host) for h in hosts)


def check_tests(tests: Any, tools: List[str], hosts: Set[str], signatures: Optional[List["ToolInfo"]] = None) -> List[dict]:
    """Test cases, one or more per tool, in the form Llama Run runs them (see the guide)."""
    if not tools:
        if tests:
            raise BuildError("Test cases call the plugin's tools, and this plugin has none: leave tests out")
        return []
    if not isinstance(tests, list) or not tests:
        raise BuildError("Add test cases (tests): at least one per tool, e.g. "
                         '[{"tool": "' + tools[0] + '", "args": {...}, "returns": ...}]. '
                         "Llama Run runs them when the plugin is installed and before every repair. See the guide")
    if len(tests) > MAX_CASES:
        raise BuildError(f"At most {MAX_CASES} test cases")
    out: List[dict] = []
    for i, case in enumerate(tests, 1):
        where = f"test case {i}"
        if not isinstance(case, dict):
            raise BuildError(f"{where} must be an object")
        tool = case.get("tool")
        if tool not in tools:
            raise BuildError(f"{where} calls {tool!r}, which isn't one of the tools: {', '.join(tools)}")
        args = case.get("args", {})
        if not isinstance(args, dict):
            raise BuildError(f"{where}: args must be an object of the tool's arguments")
        info = next((t for t in signatures or [] if t.name == tool), None)
        if info is not None:
            # Otherwise the call fails before the tool runs, and a "fails" case passes without testing anything.
            missing = [p[0] for p in info.shape if p[3] is None and p[0] not in args]
            if missing:
                raise BuildError(f"{where} leaves out {', '.join(missing)}, which {tool} needs: give every required "
                                 "argument, so the case runs the tool")
            unknown_args = [k for k in args if k not in {p[0] for p in info.shape}]
            if unknown_args and not info.any_keyword:
                raise BuildError(f"{where} passes {', '.join(unknown_args)}, which {tool} doesn't take")
        given = [k for k in EXPECTATIONS if k in case]
        if len(given) != 1:
            raise BuildError(f"{where} needs exactly one of: returns, contains, fails, reaches")
        unknown = set(case) - {"tool", "args", "settings", *EXPECTATIONS}
        if unknown:
            raise BuildError(f"{where}: unknown key(s) {', '.join(sorted(unknown))}")
        clean: Dict[str, Any] = {"tool": tool, "args": args}
        if "settings" in case:
            if not isinstance(case["settings"], dict):
                raise BuildError(f"{where}: settings must be an object")
            clean["settings"] = case["settings"]
        kind = given[0]
        value = case[kind]
        if kind == "fails":
            if value is not True:
                raise BuildError(f'{where}: write "fails": true')
        elif kind in ("contains", "reaches"):
            value = _strings(value)
            if value is None:
                raise BuildError(f"{where}: {kind} must be a string or a list of strings")
            if kind == "reaches":
                for target in value:
                    host = re.sub(r"^[a-z]+://", "", target, flags=re.I).split("/")[0].lower()
                    looks_like_host = "." in host and not host.endswith((".exe", ".cmd", ".bat")) \
                        and not re.search(r"[\\\s]", target) and not target.startswith(("~", "."))
                    # A literal address in the code, not a mention in a comment or an unused word.
                    if looks_like_host and not _host_written(host, hosts):
                        raise BuildError(f"{where} reaches {target}, which isn't written in the code. "
                                         "Write the host literally in the code, so Llama Run can see where it goes")
        clean[kind] = value
        try:
            json.dumps(clean)
        except (TypeError, ValueError) as exc:
            raise BuildError(f"{where} isn't plain JSON: {exc}") from exc
        out.append(clean)
    untested = [t for t in tools if not any(c["tool"] == t for c in out)]
    if untested:
        raise BuildError(f"Add at least one test case for: {', '.join(untested)}")
    return out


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
    module = draft.module or module_name(name)
    if not IDENTIFIER.match(module):
        raise BuildError(f"{module!r} isn't a module name")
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
    found = [analysis.facts]
    for path, content in draft.files.items():
        clean = _clean_path(path)
        if clean in ("plugin.json", f"{module}/__init__.py", "requirements.txt", CASES_FILE):
            raise BuildError(f"{clean} is written for you; don't pass it in files")
        if not isinstance(content, str):
            raise BuildError(f"File {clean!r} content must be a string, got {type(content).__name__}")
        files[clean] = content
        if clean.endswith(".py"):
            try:
                tree = ast.parse(content, filename=clean)
            except SyntaxError as exc:
                raise BuildError(f"Syntax error in {clean} line {exc.lineno}: {exc.msg}") from exc
            found.append(facts(tree, clean))
            # A helper file's imports need their permissions as much as __init__.py's do.
            for perm, why in code_needs(tree).items():
                if perm not in permissions and perm not in added:
                    added[perm] = f"{why} (in {clean})"
                    permissions.append(perm)
    if len(files) > MAX_FILES:
        raise BuildError(f"Too many files (at most {MAX_FILES})")

    problems = [p for f in found for p in f.problems]
    if problems:
        raise BuildError("Llama Run couldn't check or repair this code later:\n- " + "\n- ".join(problems[:8]))
    reads = set().union(*(f.setting_reads for f in found))
    fields_ = set().union(*(f.setting_fields for f in found))
    reported = set().union(*(f.reported for f in found))
    tunables = check_tunables(draft.tunables, reads, fields_, reported)
    hosts = set().union(*(f.hosts for f in found))
    cases = check_tests(draft.tests, analysis.tools, hosts, analysis.signatures)

    manifest: Dict[str, Any] = {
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
    if tunables:
        manifest["tunables"] = tunables
    files["plugin.json"] = json.dumps(manifest, indent=2) + "\n"
    files[f"{module}/__init__.py"] = draft.code if draft.code.endswith("\n") else draft.code + "\n"
    if requirements:
        files["requirements.txt"] = "\n".join(requirements) + "\n"
    if cases:
        files[CASES_FILE] = json.dumps({"cases": cases}, indent=2, ensure_ascii=False) + "\n"
        if len(files[CASES_FILE].encode("utf-8")) > MAX_CASES_BYTES:
            raise BuildError(f"The test cases come to more than {MAX_CASES_BYTES // 1000} KB, which Llama Run won't read "
                             "(it would run none of them). Keep each case's args and expected values short")
    for path, content in files.items():
        if len(content.encode("utf-8")) > MAX_FILE_BYTES:
            raise BuildError(f"{path} is too large (at most {MAX_FILE_BYTES // 1000} KB)")
    notes = list(dict.fromkeys(n for f in found for n in f.notes))
    kinds: Dict[str, str] = {}
    for f in found:
        kinds.update(f.setting_kinds)
    return Built(module, analysis.class_name, permissions, added, analysis.tools, files, notes,
                 analysis.signatures, sorted(fields_), sorted(tunables),
                 sorted(set().union(*(f.storage_keys for f in found))), sorted(hosts),
                 requirements, dict(draft.actions), kinds, tunables, cases)


def write(folder: Path, files: Dict[str, str]) -> None:
    """Replaces ``folder`` with exactly these files."""
    if folder.exists():
        shutil.rmtree(folder)
    for rel, content in files.items():
        path = folder / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")


# --------------------------------------------------------------------- what a plugin it made looks like


@dataclass
class Surface:
    """What must survive a rebuild of a plugin this made, read from its draft (never run)."""

    module: str
    description: str = ""
    permissions: List[str] = field(default_factory=list)
    actions: Dict[str, str] = field(default_factory=dict)
    tunables: Dict[str, Any] = field(default_factory=dict)
    requirements: List[str] = field(default_factory=list)
    tools: List[ToolInfo] = field(default_factory=list)
    setting_fields: List[str] = field(default_factory=list)
    setting_kinds: Dict[str, str] = field(default_factory=dict)
    storage_keys: List[str] = field(default_factory=list)
    hosts: List[str] = field(default_factory=list)
    imports: List[str] = field(default_factory=list)
    cases: List[dict] = field(default_factory=list)


def surface(folder: Path, module: str) -> Optional[Surface]:
    """The draft of ``module`` this wrote, or None when there isn't a readable one."""
    try:
        manifest = json.loads((folder / "plugin.json").read_text(encoding="utf-8-sig"))
        code = (folder / module / "__init__.py").read_text(encoding="utf-8")
    except (OSError, ValueError):
        return None
    try:
        analysis = analyze(code, f"{module}/__init__.py")
    except BuildError:
        return None
    found = [analysis.facts]
    for py in sorted((folder / module).rglob("*.py")):
        if py.name == "__init__.py" and py.parent == folder / module:
            continue
        try:
            found.append(facts(ast.parse(py.read_text(encoding="utf-8")), py.name))
        except (OSError, SyntaxError, ValueError):
            continue
    requirements: List[str] = []
    if (folder / "requirements.txt").exists():
        requirements = [r.strip() for r in (folder / "requirements.txt").read_text(encoding="utf-8").splitlines()
                        if r.strip() and not r.startswith("#")]
    cases: List[dict] = []
    try:
        data = json.loads((folder / CASES_FILE).read_text(encoding="utf-8"))
        cases = [c for c in (data.get("cases") if isinstance(data, dict) else data) or [] if isinstance(c, dict)]
    except (OSError, ValueError, AttributeError):
        pass
    union = lambda attr: sorted(set().union(*(getattr(f, attr) for f in found)))  # noqa: E731
    kinds: Dict[str, str] = {}
    for f in found:
        kinds.update(f.setting_kinds)
    return Surface(
        module=module,
        description=_clean(str(manifest.get("description", "")), 200),
        permissions=[str(p) for p in manifest.get("permissions") or []],
        actions={str(k): str(v) for k, v in (manifest.get("actions") or {}).items()},
        tunables=dict(manifest.get("tunables") or {}),
        requirements=requirements,
        tools=analysis.signatures,
        setting_fields=union("setting_fields"),
        setting_kinds=kinds,
        storage_keys=union("storage_keys"),
        hosts=union("hosts"),
        imports=union("imports"),
        cases=cases[:MAX_CASES],
    )
