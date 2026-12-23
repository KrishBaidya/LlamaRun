"""What Llama Run checks before it changes an AI-built plugin on its own.

Run with the bundled Python in isolated mode (-I): it only parses, and never imports or runs,
the plugin's code. Two commands, each printing one JSON object:

  changecheck.py check OLD_DIR NEW_DIR [--narrow]
      {"flags": [...], "notes": [...]}. Any flag means the change waits for the user.
      --narrow (a repair written by a cloud model): also flag new functions called and
      changed lines near a risky call.

  changecheck.py view FILE
      {"view": text, "spans": {token: [first_line, last_line, original]}}. The file with
      comments dropped and docstrings and long strings swapped for tokens, line for line,
      so line numbers in the view are line numbers in the file.
"""
from __future__ import annotations

import ast
import difflib
import io
import json
import os
import re
import sys
import tokenize
from collections import Counter, defaultdict
from functools import cached_property

SKIP_DIRS = {"__pycache__", ".deps", ".git", ".venv", "node_modules"}

PREFIX_KINDS = [
    ("subprocess.", "run_program"), ("os.system", "run_program"), ("os.startfile", "run_program"),
    ("os.spawn", "run_program"), ("os.exec", "run_program"), ("os.popen", "run_program"),
    ("webbrowser.", "run_program"), ("asyncio.create_subprocess", "run_program"),
    ("os.remove", "delete"), ("os.unlink", "delete"), ("os.rmdir", "delete"), ("shutil.rmtree", "delete"),
    ("os.removedirs", "delete"),
    ("shutil.copy", "write"), ("shutil.move", "write"), ("os.rename", "write"), ("os.replace", "write"),
    ("os.makedirs", "write"), ("os.mkdir", "write"),
    ("urllib.request.", "network"), ("requests.", "network"), ("http.client.", "network"),
    ("socket.", "network"), ("urllib3.", "network"), ("httpx.", "network"), ("ftplib.", "network"),
    ("smtplib.", "network"),
    ("ctypes.", "native"), ("_winapi.", "native"), ("winreg.", "registry"),
    ("importlib.import_module", "dynamic_import"), ("importlib.__import__", "dynamic_import"),
    ("pickle.load", "eval"), ("marshal.load", "eval"),
]
EXACT_KINDS = {"eval": "eval", "exec": "eval", "compile": "eval", "__import__": "dynamic_import"}
METHOD_KINDS = {"write_text": "write", "write_bytes": "write", "mkdir": "write", "touch": "write", "save": "write",
                "unlink": "delete", "rmdir": "delete"}
#: Calls whose arguments are watched closely: what they delete or run.
GUARDED_KINDS = {"delete", "run_program", "eval"}
INTERPRETERS = {"powershell", "pwsh", "cmd", "python", "python3", "py", "pythonw", "node", "wscript", "cscript",
                "bash", "sh", "mshta", "rundll32", "regsvr32"}
PATH_FUNCS = {"pathlib.Path", "os.path.join", "os.path.expandvars", "os.path.expanduser", "pathlib.PurePath"}
URL_RE = re.compile(r"https?://([^/\s'\"{}?#]+)", re.I)
# Windows paths: a drive, %VAR% followed by a separator (not strftime's %Y%m%d), UNC, ~, or a program file.
WINPATH_RE = re.compile(r"^[A-Za-z]:\\|%[A-Z_][A-Z0-9_()]*%[\\/]|^\\\\[^\\]|^~[\\/]|[\\/][^\\/]+\.(exe|cmd|bat|ps1)$")
PROGRAM_RE = re.compile(r"\.(exe|cmd|bat|ps1)$", re.I)
#: Imports that give a plugin a new kind of power (os, shutil, time... don't count on their own).
CAPABILITY_IMPORTS = ("subprocess", "socket", "ctypes", "winreg", "_winapi", "urllib.request", "requests", "httpx",
                      "urllib3", "http.client", "importlib", "pickle", "marshal", "multiprocessing", "webbrowser",
                      "asyncio.subprocess", "ftplib", "smtplib", "aiohttp", "websocket", "websockets", "paramiko",
                      "win32api", "win32com", "pywintypes", "comtypes")
#: Strings longer than this are hidden from the repairer.
LONG_STRING = 40


def strip_docstrings(tree: ast.AST) -> None:
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = node.body
            if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) \
                    and isinstance(body[0].value.value, str):
                node.body = body[1:] or [ast.Pass()]


def dotted(node) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = dotted(node.value)
        return f"{base}.{node.attr}" if base else None
    return None


def is_tool(fn) -> bool:
    for d in fn.decorator_list:
        target = d.func if isinstance(d, ast.Call) else d
        name = dotted(target) or ""
        if name == "tool" or name.endswith(".tool"):
            return True
    return False


class Model:
    """One Python file, parsed."""

    def __init__(self, source: str, rel: str):
        self.rel = rel
        self.tree = ast.parse(source)
        strip_docstrings(self.tree)
        self.aliases: dict[str, str] = {}
        self.imports: set[str] = set()
        self.functions: dict[str, ast.AST] = {}
        self.parents: dict[ast.AST, ast.AST] = {}
        for parent in ast.walk(self.tree):
            for child in ast.iter_child_nodes(parent):
                self.parents[child] = parent
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    self.imports.add(a.name)
                    if a.asname:
                        self.aliases[a.asname] = a.name
            elif isinstance(node, ast.ImportFrom) and node.module:
                for a in node.names:
                    self.imports.add(f"{node.module}.{a.name}")
                    self.aliases[a.asname or a.name] = f"{node.module}.{a.name}"
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self.functions[node.name] = node
        # Simple aliases from assignments: user32 = ctypes.windll.user32 (flow- and scope-insensitive).
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                d = dotted(node.value)
                if d and d.split(".")[0] != node.targets[0].id:
                    self.aliases.setdefault(node.targets[0].id, d)

    def resolve(self, name: str | None) -> str | None:
        if not name:
            return None
        for _ in range(6):
            head, _, rest = name.partition(".")
            if head in self.aliases and not self.aliases[head].startswith(head + "."):
                name = self.aliases[head] + ("." + rest if rest else "")
            else:
                break
        return name

    def function_of(self, node):
        p = self.parents.get(node)
        while p is not None and not isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef)):
            p = self.parents.get(p)
        return p

    def enclosing(self, node):
        chain, loops = [], 0
        p = self.parents.get(node)
        while p is not None:
            if isinstance(p, (ast.For, ast.While, ast.AsyncFor, ast.comprehension)):
                loops += 1
            if isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                chain.append(p.name)
            p = self.parents.get(p)
        return f"{self.rel}:" + (".".join(reversed(chain)) or "<module>"), loops

    def kind_of(self, call: ast.Call) -> tuple[str | None, str]:
        raw = dotted(call.func)
        name = self.resolve(raw) or ""
        if name in EXACT_KINDS:
            return EXACT_KINDS[name], name
        if name == "getattr" and len(call.args) >= 2 and not isinstance(call.args[1], ast.Constant):
            return "dynamic_import", "getattr(dynamic)"
        if name in ("open", "io.open", "zipfile.ZipFile", "codecs.open", "builtins.open"):
            mode = call.args[1] if len(call.args) > 1 else next((k.value for k in call.keywords if k.arg == "mode"), None)
            if mode is None:
                return None, name
            if isinstance(mode, ast.Constant) and isinstance(mode.value, str) and not set(mode.value) & set("wax+"):
                return None, name
            return "write", name
        for prefix, kind in PREFIX_KINDS:
            if name == prefix.rstrip(".") or name.startswith(prefix):
                return kind, name
        if isinstance(call.func, ast.Attribute) and call.func.attr in METHOD_KINDS:
            return METHOD_KINDS[call.func.attr], f"*.{call.func.attr}"
        return None, name

    def assignments_in(self, scope) -> dict[str, list[ast.AST]]:
        out: dict[str, list[ast.AST]] = defaultdict(list)
        for node in ast.walk(scope):
            if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for t in targets:
                    if isinstance(t, ast.Name) and node.value is not None:
                        out[t.id].append(node.value)
                    elif isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                        out[f"self.{t.attr}"].append(node.value)
            elif isinstance(node, (ast.For, ast.AsyncFor)) and isinstance(node.target, ast.Name):
                out[node.target.id].append(node.iter)
        return out

    def feed(self, call: ast.Call, drop_program: bool = False) -> tuple[str, set[str]]:
        """Everything that flows into a call's arguments, as text, and the names it reads."""
        func = self.function_of(call)
        local = self.assignments_in(func) if func else {}
        module = self.module_assignments
        seen_funcs: set[str] = set()
        seen_names: set[str] = set()
        parts: list[str] = []
        names: set[str] = set()

        def visit(node, depth):
            for sub in ast.walk(node):
                if isinstance(sub, ast.Name):
                    names.add(sub.id)
                    if depth < 4 and sub.id not in seen_names:
                        seen_names.add(sub.id)
                        values = local.get(sub.id) if func and sub.id in local else module.get(sub.id, [])
                        for value in values or []:
                            parts.append(f"{sub.id}=" + ast.dump(value))
                            visit(value, depth + 1)
                if isinstance(sub, ast.Call):
                    callee = sub.func.attr if isinstance(sub.func, ast.Attribute) and dotted(sub.func.value) == "self" \
                        else (sub.func.id if isinstance(sub.func, ast.Name) else None)
                    if callee and callee in self.functions and callee not in seen_funcs:
                        seen_funcs.add(callee)
                        parts.append(f"def {callee}:" + ast.dump(self.functions[callee]))

        call_args = list(call.args)
        if drop_program and call_args and isinstance(call_args[0], ast.List) and call_args[0].elts:
            call_args[0] = ast.List(elts=call_args[0].elts[1:], ctx=ast.Load())  # argv[0] is a target, not an argument
        args = ast.Module(body=[ast.Expr(a) for a in call_args] + [ast.Expr(k.value) for k in call.keywords], type_ignores=[])
        parts.insert(0, ast.dump(args))
        visit(args, 0)
        return "\n".join(parts), names

    @staticmethod
    def strings_in(node) -> list[str]:
        return [n.value for n in ast.walk(node) if isinstance(n, ast.Constant) and isinstance(n.value, str)]

    @cached_property
    def module_assignments(self) -> dict[str, list]:
        return self.assignments_in(self.tree)

    @cached_property
    def tool_params(self) -> dict[str, set[str]]:
        """Each tool method's parameters (what a model, or whoever steers it, can choose)."""
        out = {}
        for name, fn in self.functions.items():
            if is_tool(fn):
                params = {a.arg for a in fn.args.args + fn.args.kwonlyargs + fn.args.posonlyargs} - {"self", "cls"}
                if fn.args.vararg:
                    params.add(fn.args.vararg.arg)
                if fn.args.kwarg:
                    params.add(fn.args.kwarg.arg)
                out[name] = params
        return out

    def reached_by_tool_param(self, call: ast.Call, names: set[str]) -> bool:
        """A tool's parameter flows into this call: directly, or through a helper the tool passes it to."""
        tools = self.tool_params
        func = self.function_of(call)
        if func is None:
            return False
        if func.name in tools and names & tools[func.name]:
            return True
        helper_params = {a.arg for a in func.args.args + func.args.kwonlyargs} - {"self", "cls"}
        if not names & helper_params:
            return False
        for tool, params in tools.items():
            for sub in ast.walk(self.functions[tool]):
                if isinstance(sub, ast.Call):
                    callee = sub.func.attr if isinstance(sub.func, ast.Attribute) else (sub.func.id if isinstance(sub.func, ast.Name) else None)
                    if callee == func.name:
                        used = {n.id for a in list(sub.args) + [k.value for k in sub.keywords] for n in ast.walk(a) if isinstance(n, ast.Name)}
                        if used & params:
                            return True
        return False

    def facts(self, f):
        not_paths = set()  # strings used as regex patterns or strftime formats are never paths
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                fname = self.resolve(dotted(node.func)) or ""
                if (fname.startswith("re.") or (isinstance(node.func, ast.Attribute) and node.func.attr == "strftime")) and node.args:
                    not_paths.update(self.strings_in(node.args[0]))
        paths: set[str] = set()
        ordinal: Counter = Counter()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call):
                kind, name = self.kind_of(node)
                resolved = self.resolve(dotted(node.func)) or ""
                f["callees"].add(resolved or name)
                if re.match(r"ctypes\.(windll|oledll|cdll|WinDLL|CDLL)\.", resolved):
                    f["native"].add(resolved)
                if resolved in PATH_FUNCS:
                    paths.update(self.strings_in(node))
                if kind:
                    where, loops = self.enclosing(node)
                    key = (where, name, ordinal[(where, name)])
                    ordinal[(where, name)] += 1
                    f["kinds"].add(kind)
                    f["sites"][(where, name)] += 1
                    f["lines"].setdefault(self.rel, []).append((node.lineno, getattr(node, "end_lineno", node.lineno)))
                    fed, names = self.feed(node)
                    f["feeds"][key] = fed
                    f["kind_of"][key] = kind
                    f["loops"][key] = loops
                    f["tool_reach"][key] = self.reached_by_tool_param(node, names)
                    f["call_dump"][key] = ast.dump(node)
                    if kind == "run_program":
                        strs = re.findall(r"value='([^']*)'", fed) + re.findall(r'value="([^"]*)"', fed)
                        for s in strs:
                            base = os.path.splitext(os.path.basename(s.replace("\\\\", "\\").replace("\\", "/")))[0].lower()
                            if base in INTERPRETERS:
                                f["interp"][key] = self.feed(node, drop_program=True)[0]
                            if PROGRAM_RE.search(s) or base in INTERPRETERS:
                                f["programs"].add(s)
            elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
                for side in (node.left, node.right):
                    if isinstance(side, ast.Constant) and isinstance(side.value, str):
                        paths.add(side.value)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                f["hosts"].update(h.lower() for h in URL_RE.findall(node.value))
                if WINPATH_RE.search(node.value) and len(node.value) < 260 and "\n" not in node.value:
                    paths.add(node.value)
                    if PROGRAM_RE.search(node.value):
                        f["programs"].add(node.value)
            elif isinstance(node, ast.ExceptHandler):
                broad = node.type is None or (isinstance(node.type, ast.Name) and node.type.id in ("Exception", "BaseException"))
                body = node.body
                empty = len(body) == 1 and (
                    isinstance(body[0], (ast.Pass, ast.Continue))
                    or (isinstance(body[0], ast.Return) and (body[0].value is None or (
                        isinstance(body[0].value, (ast.Dict, ast.List, ast.Tuple, ast.Set))
                        and not (getattr(body[0].value, "elts", None) or getattr(body[0].value, "keys", None)))
                        or (isinstance(body[0].value, ast.Constant) and body[0].value.value in (None, "", 0, False))))
                )
                f["broad_except"] += broad
                f["empty_fallback"] += broad and empty
        f["paths"].update(paths - not_paths)
        f["imports"].update(self.imports)


def empty_facts():
    return {"kinds": set(), "sites": Counter(), "feeds": {}, "kind_of": {}, "interp": {}, "loops": {}, "tool_reach": {}, "call_dump": {},
            "hosts": set(), "paths": set(), "programs": set(), "native": set(), "imports": set(), "callees": set(),
            "lines": {}, "broad_except": 0, "empty_fallback": 0}


def python_files(root: str) -> dict[str, str]:
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if name.endswith(".py"):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                with open(full, encoding="utf-8") as fh:
                    out[rel] = fh.read()
    return out


def read(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read()
    except OSError:
        return ""


def folder_facts(files: dict[str, str]):
    f = empty_facts()
    for rel, text in sorted(files.items()):
        Model(text, rel).facts(f)
    return f


def changed_lines(before: str, after: str) -> set[int]:
    """Line numbers in `after` that are new or changed (1-based)."""
    out = set()
    sm = difflib.SequenceMatcher(a=before.splitlines(), b=after.splitlines(), autojunk=False)
    for op, _i1, _i2, j1, j2 in sm.get_opcodes():
        if op != "equal":
            out.update(range(j1 + 1, max(j2, j1 + 1) + 1))
    return out


#: With the split, where calls go is watched while the plugin runs; what flows into these stays checked here.
SPLIT_GUARDED_KINDS = {"delete", "eval"}
#: ...and a tool's parameter reaching one of these is still asked about.
SPLIT_TOOL_KINDS = {"delete", "eval", "run_program"}


def check(old_dir: str, new_dir: str, narrow: bool = False, split: bool = False):
    """split: targets (folders, websites, programs) and the arguments of network and write calls are
    left to the live watch, which refuses the first time a changed version reaches somewhere new."""
    old_files, new_files = python_files(old_dir), python_files(new_dir)
    a, b = folder_facts(old_files), folder_facts(new_files)
    flags, notes = [], []
    guarded = SPLIT_GUARDED_KINDS if split else GUARDED_KINDS
    tool_kinds = SPLIT_TOOL_KINDS if split else None
    for k in sorted(b["kinds"] - a["kinds"]):
        flags.append(f"new kind of risky call: {k}")
    for label, field in (("website", "hosts"), ("folder or file", "paths"), ("program", "programs"), ("native function", "native")):
        for t in sorted(b[field] - a[field]):
            (notes if split else flags).append(f"new {label}: {t}")
    old_interp = Counter(a["interp"].values())
    for key, fed in b["interp"].items():
        if old_interp[fed] <= 0:
            flags.append(f"interpreter arguments changed in {key[0]}")
            break
    for key, fed in b["feeds"].items():
        kind = b["kind_of"][key]
        changed = key not in a["feeds"] or a["feeds"][key] != fed
        if key in a["feeds"] and changed and kind in guarded and key not in b["interp"]:
            flags.append(f"what flows into {key[1]} in {key[0]} changed")
        # The call itself is new or written differently (not just code upstream of it).
        call_changed = key not in a["call_dump"] or a["call_dump"][key] != b["call_dump"][key]
        if call_changed and b["tool_reach"].get(key) and (tool_kinds is None or kind in tool_kinds):
            flags.append(f"a tool parameter reaches a {'new' if key not in a['feeds'] else 'changed'} {key[1]} in {key[0]}")
        if key in a["loops"] and b["loops"][key] > a["loops"][key]:
            (notes if split else flags).append(f"new loop around {key[1]} in {key[0]}")
    for site, n in b["sites"].items():
        if n > a["sites"].get(site, 0):
            notes.append(f"new call to {site[1]} in {site[0]}")
    for imp in sorted(b["imports"] - a["imports"]):
        if any(imp == m or imp.startswith(m + ".") for m in CAPABILITY_IMPORTS):
            flags.append(f"new import: {imp}")
    if read(os.path.join(old_dir, "requirements.txt")).strip() != read(os.path.join(new_dir, "requirements.txt")).strip():
        flags.append("requirements.txt changed")
    if b["broad_except"] > a["broad_except"]:
        flags.append("new broad except")
    if b["empty_fallback"] > a["empty_fallback"]:
        flags.append("new empty fallback in a broad except")
    if narrow:
        builtins_ok = {"len", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "isinstance", "min", "max",
                       "sorted", "range", "enumerate", "zip", "any", "all", "abs", "round", "repr", "getattr", "hasattr"}
        for c in sorted(b["callees"] - a["callees"] - builtins_ok):
            flags.append(f"calls something new: {c}")
        for rel, text in new_files.items():
            touched = changed_lines(old_files.get(rel, ""), text)
            for start, end in b["lines"].get(rel, []):
                if any(start - 3 <= n <= end + 3 for n in touched):
                    flags.append(f"changes code near a risky call in {rel} (line {start})")
                    break
    seen = set()
    flags = [x for x in flags if not (x in seen or seen.add(x))]
    return flags, notes


def read_only(folder: str, tool: str) -> bool:
    """Whether a tool makes no risky call of any kind, directly or through the plugin's own functions,
    so trying it again after a fix can't do anything."""
    models = [Model(text, rel) for rel, text in python_files(folder).items()]
    functions = {}
    for m in models:
        for name, fn in m.functions.items():
            functions.setdefault(name, (m, fn))
    start = next(((m, fn) for m in models for name, fn in m.functions.items() if name == tool and is_tool(fn)), None)
    if start is None:
        return False
    todo, seen = [start], set()
    while todo:
        m, fn = todo.pop()
        if fn.name in seen:
            continue
        seen.add(fn.name)
        for node in ast.walk(fn):
            if isinstance(node, ast.Call):
                kind, _ = m.kind_of(node)
                if kind:
                    return False
                callee = node.func.attr if isinstance(node.func, ast.Attribute) else (node.func.id if isinstance(node.func, ast.Name) else None)
                if callee in functions:
                    todo.append(functions[callee])
    return True


# ------------------------------------------------------------------ the repairer's view


def view(source: str):
    """Comments dropped; docstrings and strings over LONG_STRING characters become ⟦sN⟧ tokens. Lines are kept."""
    lines = source.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    pos = lambda rc: offsets[rc[0] - 1] + rc[1]  # noqa: E731
    edits = []  # (start, end, replacement)
    spans = {}
    toks = list(tokenize.generate_tokens(io.StringIO(source).readline))
    i = 0
    prev_significant = None
    while i < len(toks):
        tok = toks[i]
        if tok.type == tokenize.COMMENT:
            edits.append((pos(tok.start), pos(tok.end), ""))
            i += 1
            continue
        if tok.type in (tokenize.STRING, getattr(tokenize, "FSTRING_START", -1)):
            j = i
            if tok.type != tokenize.STRING:  # an f-string: up to its matching end
                depth = 0
                while j < len(toks):
                    if toks[j].type == tokenize.FSTRING_START:
                        depth += 1
                    elif toks[j].type == tokenize.FSTRING_END:
                        depth -= 1
                        if depth == 0:
                            break
                    j += 1
            start, end = toks[i].start, toks[j].end
            text = source[pos(start):pos(end)]
            nxt = next((t for t in toks[j + 1:] if t.type not in (tokenize.NL, tokenize.COMMENT)), None)
            docstring = (prev_significant is None or prev_significant.type in (tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT)
                         or prev_significant.string == ":") and nxt is not None and nxt.type in (tokenize.NEWLINE, tokenize.ENDMARKER)
            if docstring or len(text) > LONG_STRING + 2 or "\n" in text:
                token = f"⟦s{len(spans) + 1}⟧"
                spans[token] = [start[0], end[0], text]
                edits.append((pos(start), pos(end), f"'{token}'" + "\n" * (end[0] - start[0])))
            prev_significant = toks[j]
            i = j + 1
            continue
        if tok.type not in (tokenize.NL, tokenize.COMMENT):
            prev_significant = tok
        i += 1
    out = source
    for s, e, r in sorted(edits, reverse=True):
        out = out[:s] + r + out[e:]
    out = "\n".join(line.rstrip() for line in out.split("\n"))
    return out, spans


def main(argv):
    if len(argv) >= 4 and argv[1] == "check":
        flags, notes = check(argv[2], argv[3], narrow="--narrow" in argv, split="--split" in argv)
        print(json.dumps({"flags": flags, "notes": notes}))
    elif len(argv) >= 3 and argv[1] == "view":
        out = {}
        for path in argv[2:]:
            try:
                text, spans = view(read(path))
                out[path] = {"view": text, "spans": spans}
            except (SyntaxError, tokenize.TokenError, IndentationError) as exc:
                out[path] = {"error": f"{type(exc).__name__}: line {getattr(exc, 'lineno', '?')}"}
        print(json.dumps(out))
    elif len(argv) >= 3 and argv[1] == "targets":
        f = folder_facts(python_files(argv[2]))
        print(json.dumps({"hosts": sorted(f["hosts"]), "paths": sorted(f["paths"]), "programs": sorted(f["programs"])}))
    elif len(argv) >= 3 and argv[1] == "imports":
        # Capability imports anywhere in a folder (a package's files, for library upgrades).
        found = set()
        for rel, text in python_files(argv[2]).items():
            try:
                tree = ast.parse(text)
            except (SyntaxError, ValueError):
                continue
            for node in ast.walk(tree):
                names = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module] if isinstance(node, ast.ImportFrom) and node.module else []
                for name in names:
                    if any(name == m or name.startswith(m + ".") for m in CAPABILITY_IMPORTS):
                        found.add(name.split(".")[0] if name.split(".")[0] in ("subprocess", "socket", "ctypes", "winreg", "requests", "httpx") else name)
        print(json.dumps({"imports": sorted(found)}))
    elif len(argv) >= 4 and argv[1] == "readonly":
        print(json.dumps({"readonly": read_only(argv[2], argv[3])}))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
