"""Rebuilding a plugin this made from its requirements: Llama Run's ``regenerate`` service.

Llama Run repairs the plugins Plugin Creator makes. Once one has been patched too often, it asks for a
rebuild instead (Llama Run's docs/plugin-regeneration.md). The request carries what the plugin was
built from, the user's asks, its requirements and its tests in words, never the user's data. This
module writes the model's instructions from that and from the plugin's draft (names and shapes only,
read from the syntax tree, never run), reads the answer, and checks it as ``create_plugin`` checks a
plugin, plus what a rebuild must keep: the module, every tool with its arguments, and the names
saved settings are filed under, each settings field's kind (a password field stays masked), and
every test case the plugin had. Llama Run then checks it again, runs the plugin's tests in its
sandbox and installs it only if everything passes.

Only Llama Run may ask (``llamarun.plugins.caller() == "app"``), and only for a plugin this made. The
rebuild runs on the model Llama Run names (the user's selected one, cloud or local). Llama Run keeps
the user's words private before they're sent: words that stayed on the computer reach a cloud model
only as requests a local model wrote from them.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

from .builder import CASES_FILE, IDENTIFIER, MAX_CASES, MAX_CASES_BYTES, BuildError, Built, Draft, Surface, ToolInfo, \
    _clean, build

MAX_ATTEMPTS = 2
MAX_TEXT = 4000
MAX_ITEMS = 200
MAX_CASES_TEXT = 8000


class Declined(Exception):
    """The plugin can't be rebuilt; the message says why. Llama Run keeps patching it."""


def _text(value: Any, limit: int = MAX_TEXT) -> str:
    return str(value or "").strip()[:limit]


def _texts(value: Any) -> List[str]:
    return [t for t in (_text(v, 2000) for v in (value or [])[:MAX_ITEMS] if isinstance(v, (str, int, float))) if t] \
        if isinstance(value, list) else []


@dataclass
class Request:
    """Llama Run's RegenerateRequest (src/main/plugins/selfRepair.ts)."""

    id: str
    name: str
    version: str
    module: str
    permissions: List[str]
    reason: str = ""
    prompt: str = ""
    asks: List[str] = field(default_factory=list)
    requirements: List[str] = field(default_factory=list)
    tests: List[str] = field(default_factory=list)
    #: The model Llama Run wants the rebuild written on.
    model: str = ""

    @staticmethod
    def parse(raw: Any) -> "Request":
        if not isinstance(raw, dict) or not isinstance(raw.get("plugin"), dict):
            raise Declined("The request needs a plugin: {id, name, version, module, permissions}")
        p = raw["plugin"]
        module = _text(p.get("module"), 80)
        if not IDENTIFIER.match(module):
            raise Declined(f"{module!r} isn't a plugin module name")
        name = _text(p.get("name"), 60)
        if not name:
            raise Declined("The request doesn't name the plugin")
        return Request(
            id=_text(p.get("id"), 200) or module,
            name=name,
            version=_text(p.get("version"), 40) or "1.0.0",
            module=module,
            permissions=[x for x in _texts(p.get("permissions")) if re.fullmatch(r"[a-z_]+", x)],
            reason=_text(raw.get("reason"), 300),
            prompt=_text(raw.get("prompt")),
            asks=_texts(raw.get("asks")),
            requirements=_texts(raw.get("requirements")),
            tests=_texts(raw.get("tests")),
            model=_text(raw.get("model"), 200),
        )


def _same(text: str) -> str:
    return " ".join(text.lower().split())


def _new_requirements(req: Request) -> List[str]:
    """The requirements that aren't the prompt or an ask again (Llama Run lists those as requirements too)."""
    said = {_same(req.prompt), *(_same(a) for a in req.asks)}
    out: List[str] = []
    for r in req.requirements:
        if _same(r) not in said:
            said.add(_same(r))
            out.append(r)
    return out


def _bullets(items: List[str], empty: str) -> str:
    return "\n".join(f"- {i}" for i in items) if items else empty


def instructions(req: Request, draft: Optional[Surface], keep_tools: List[str], guide: str,
                 problem: Optional[str] = None) -> str:
    """What the model is told to write. Everything in it is the user's own words, Llama Run's
    requirements and test descriptions, or names read from the draft's syntax tree."""
    parts = [
        "You are rebuilding a Llama Run plugin from its requirements. Write it fresh, as one clean plugin "
        "that does everything below. Don't explain; answer only in the format at the end.",
        "",
        "## The plugin",
        f"Name: {req.name}",
        f"Module: {req.module} (keep it: the plugin's saved data is filed under it)",
        f"Permissions it has: {', '.join(req.permissions) or 'none'}. Do everything with these: "
        "anything more waits for the user's OK.",
        f"Why it's rebuilt: {req.reason or 'it was patched many times'}",
        "",
        "## What it was built from (the user's request, word for word)",
        req.prompt or "(not recorded: go by the asks, requirements and what the current version has)",
        "",
        "## What the user asked for since, word for word (oldest first)",
        _bullets(req.asks, "(nothing)"),
        "",
        "## Requirements: everything it must keep doing",
        _bullets(_new_requirements(req), "(none recorded beyond the above)"),
        "",
        "## Checks the new version must pass",
        "Llama Run runs these on the new version before it goes in. They come from the plugin's earlier "
        "successful calls, without the user's data:",
        _bullets(req.tests, "(none yet)"),
    ]
    if draft is not None:
        if draft.cases:
            cases = json.dumps(draft.cases, ensure_ascii=False)
            parts += ["", "Its current test cases: they stay, and the new version must pass every one (you may add more):",
                      cases if len(cases) <= MAX_CASES_TEXT else cases[:MAX_CASES_TEXT] + " …(cut short)"]
        parts += ["", "## What the current version has (keep these names, so the user's saved settings and data still work)"]
        tools = {t.name: t for t in draft.tools}
        lines = []
        for name in keep_tools:
            t = tools.get(name)
            lines.append(f"- {t.signature}: {t.summary}" if t else f"- {name} (keep it)")
        parts += ["Tools (keep every one, accepting at least these arguments):", "\n".join(lines) or "(none)"]
        if draft.setting_fields:
            parts.append("Settings fields (ui.settings): " + ", ".join(
                _clean(s, 60) + (f" ({draft.setting_kinds[s]})" if s in draft.setting_kinds else "")
                for s in draft.setting_fields) + ". Keep each field's kind: a password field stays type=\"password\".")
        if draft.tunables:
            parts.append("Declared settings (keep each name; you may adjust labels): "
                         + json.dumps(draft.tunables, ensure_ascii=False)[:2000])
        if draft.storage_keys:
            parts.append("Saved data keys (llamarun.storage): " + ", ".join(_clean(s, 60) for s in draft.storage_keys))
        if draft.hosts:
            parts.append("Websites it reaches: " + ", ".join(draft.hosts)
                         + ". Write these hosts literally; reaching a new one stops the new version until the user allows it.")
        if draft.imports:
            parts.append("Modules it imports: " + ", ".join(draft.imports) + ". Don't add others that reach the network, "
                         "run programs or load code.")
        if draft.requirements:
            parts.append("pip requirements: " + ", ".join(_clean(r, 60) for r in draft.requirements))
        if draft.actions:
            parts.append("Menu actions (label -> method): " + json.dumps(draft.actions, ensure_ascii=False)[:1000])
    elif keep_tools:
        parts += ["", "## Tools it has now (keep every one)", ", ".join(keep_tools)]
    parts += [
        "",
        "## How to write it",
        "The guide below describes create_plugin's arguments. Here, description, requirements, tunables, "
        "tests and actions go in the manifest section, the plugin's __init__.py in the code section, and "
        "extra files in file sections.",
        "",
        guide.strip(),
        "",
        "## Answer format",
        "Exactly these sections, each marker on a line of its own, and nothing else:",
        "=== manifest",
        '{"description": "...", "requirements": [], "tunables": {}, "tests": [], "actions": {}}',
        "=== code",
        f"(the whole {req.module}/__init__.py)",
        f"=== file {req.module}/helpers.py",
        "(only for extra files; repeat as needed)",
        "=== end",
    ]
    if problem:
        parts += ["", "## Your previous answer couldn't be used", problem, "Fix that and answer again, in full."]
    return "\n".join(parts)


SECTION = re.compile(r"^===\s*(manifest|code|end|file\s+(\S+))\s*(?:===)?\s*$", re.I)


def _unfence(text: str) -> str:
    lines = text.strip("\n").splitlines()
    if lines and lines[0].lstrip().startswith("```"):
        lines = lines[1:]
        if lines and lines[-1].strip().startswith("```"):
            lines = lines[:-1]
    return "\n".join(lines).strip("\n")


def parse_reply(text: str) -> Tuple[Dict[str, Any], str, Dict[str, str]]:
    """The model's answer: the manifest fields, the code, and extra files."""
    sections: Dict[str, str] = {}
    files: Dict[str, str] = {}
    current: Optional[Tuple[str, Optional[str]]] = None
    buffer: List[str] = []

    def flush() -> None:
        if current is None:
            return
        body = _unfence("\n".join(buffer))
        if current[0] == "file":
            files[current[1] or ""] = body + "\n"
        else:
            sections[current[0]] = body

    for line in (text or "").splitlines():
        m = SECTION.match(line.rstrip())
        if m:
            flush()
            kind = m.group(1).lower()
            current = None if kind == "end" else ("file", m.group(2)) if kind.startswith("file") else (kind, None)
            buffer = []
        elif current is not None:
            buffer.append(line)
    flush()
    if not sections.get("code", "").strip():
        raise BuildError("The answer has no code section (=== code, then the whole __init__.py)")
    try:
        manifest = json.loads(sections.get("manifest") or "{}")
    except ValueError as exc:
        raise BuildError(f"The manifest section isn't valid JSON: {exc}") from exc
    if not isinstance(manifest, dict):
        raise BuildError("The manifest section must be a JSON object")
    return manifest, sections["code"] + "\n", files


def _package(requirement: str) -> str:
    """A requirement's package name, lower case: feedparser>=6 -> feedparser."""
    return re.split(r"[\[<>=!~ ;]", requirement.strip(), maxsplit=1)[0].lower().replace("_", "-")


def _arguments(old: ToolInfo, new: ToolInfo) -> List[str]:
    """How a tool's new parameters would break callers of the old ones (Llama Run calls tools by keyword)."""
    lost: List[str] = []
    after = {p[0]: p for p in new.shape}
    before = {p[0] for p in old.shape}
    for name, kind, annotation, default in old.shape:
        now = after.get(name)
        if now is None:
            if not new.any_keyword:
                lost.append(f"the argument {name} of {old.name}")
            continue
        # Positional-or-keyword and keyword-only both take name=value; positional-only doesn't.
        if (now[1] == "positional-only") != (kind == "positional-only"):
            lost.append(f"the argument {name} of {old.name} as a {kind} argument")
        if annotation and now[2] != annotation:
            lost.append(f"the type of {name} in {old.name} ({annotation})")
        if default is not None and now[3] is None:
            lost.append(f"a default for {name} in {old.name} (callers leave it out)")
        elif default is not None and now[3] != default:
            lost.append(f"the default {name}={default} in {old.name} (callers that leave it out get that)")
    for name, _kind, _annotation, default in new.shape:
        if name not in before and default is None:
            lost.append(f"old callers of {old.name}: give the new argument {name} a default")
    return lost


def _tunable(name: str, old: Any, new: Any) -> List[str]:
    """A declared setting keeps its type and every value it could be saved with."""
    if not isinstance(old, dict) or not isinstance(new, dict):
        return []
    if old.get("type") != new.get("type"):
        return [f"the declared setting {name} as a {old.get('type')}"]
    numeric = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)  # noqa: E731
    lo, hi = old.get("min"), old.get("max")
    if numeric(lo) and numeric(hi) and numeric(new.get("min")) and numeric(new.get("max")) \
            and (new["min"] > lo or new["max"] < hi):
        return [f"the range of the declared setting {name} ({lo} to {hi}): a saved value may be anywhere in it"]
    return []


def kept(built: Built, keep_tools: List[str], draft: Optional[Surface]) -> List[str]:
    """What the rebuild lost that it must keep: what callers, saved data and settings depend on."""
    lost = [f"the tool {t}" for t in keep_tools if t not in built.tools]
    if draft is not None:
        new = {t.name: t for t in built.signatures}
        for t in draft.tools:
            if t.name in new:
                lost += _arguments(t, new[t.name])
        # A setting stays the kind it was: a form field stays a field, a declared (tunable) one stays declared.
        lost += [f"the setting {s} (a ui.settings field)" for s in draft.setting_fields if s not in built.setting_fields]
        for s, kind in draft.setting_kinds.items():
            now = built.setting_kinds.get(s)
            if now is None or now == kind:
                continue
            if kind == "Input:password":
                # The saved value would show in Settings.
                lost.append(f'the settings field {s} as a password field (ui.Input(..., type="password"))')
            elif not (now == "Input:password" and kind.startswith("Input:")):
                lost.append(f"the settings field {s} as a {kind.replace(':', ' ')} field")
        lost += [f"the declared setting {s} (in tunables)" for s in draft.tunables if s not in built.tunables]
        for s, spec in draft.tunables.items():
            if s in built.tunable_specs:
                lost += _tunable(s, spec, built.tunable_specs[s])
        lost += [f"the storage key {k} (saved data is under it)" for k in draft.storage_keys if k not in built.storage_keys]
        lost += [f'the menu action "{label}"' for label in draft.actions if label not in built.actions]
        packages = {_package(r) for r in built.requirements}
        lost += [f"the requirement {r}" for r in draft.requirements if _package(r) not in packages]
        lost += [f"the address {h}" for h in draft.hosts if h not in built.hosts]
    return lost


def _manifest_field(meta: Dict[str, Any], key: str, kind: type, example: str) -> Any:
    value = meta.get(key)
    if value is None:
        return kind()
    if not isinstance(value, kind):
        raise BuildError(f'In the manifest section, "{key}" must be {example}')
    return value


def carry_cases(built: Built, old: List[dict]) -> Built:
    """The new version keeps every test case the old one had (a rebuild may add cases, never drop one):
    otherwise a later repair could break what an old case guarded."""
    cases = list(built.cases)
    for case in old:
        if case not in cases and case.get("tool") in built.tools:
            cases.append(case)
    if len(cases) == len(built.cases):
        return built
    if len(cases) > MAX_CASES:
        raise BuildError(f"With the plugin's {len(old)} existing test cases (kept as they are) there would be more than "
                         f"{MAX_CASES}: add fewer cases of your own")
    text = json.dumps({"cases": cases}, indent=2, ensure_ascii=False) + "\n"
    if len(text.encode("utf-8")) > MAX_CASES_BYTES:
        raise BuildError("With the plugin's existing test cases (kept as they are) the cases come to more than "
                         f"{MAX_CASES_BYTES // 1000} KB: keep your new cases short")
    built.files[CASES_FILE] = text
    built.cases = cases
    return built


def rebuild(req: Request, draft: Optional[Surface], keep_tools: List[str], guide: str,
            generate: Callable[[str], str]) -> Built:
    """Asks the model for the new version (twice at most) and returns it once it checks out."""
    if not (req.prompt or req.asks or draft is not None):
        raise Declined(f"Plugin Creator has neither what {req.name} was built from nor its draft, "
                       "so a rebuild would be a guess")
    problem: Optional[str] = None
    for attempt in range(MAX_ATTEMPTS):
        last = attempt == MAX_ATTEMPTS - 1
        answer = generate(instructions(req, draft, keep_tools, guide, problem))
        try:
            meta, code, files = parse_reply(answer)
            requirements = _manifest_field(meta, "requirements", list, 'a list of pip names, like ["feedparser>=6"]')
            tunables = _manifest_field(meta, "tunables", dict, "an object of declared settings")
            tests = _manifest_field(meta, "tests", list, "a list of test cases")
            actions = meta.get("actions")
            if actions is not None and not isinstance(actions, dict):
                raise BuildError('In the manifest section, "actions" must be an object: menu label -> method name')
            built = build(Draft(
                name=req.name,
                description=_text(meta.get("description"), 300) or (draft.description if draft else "") or req.name,
                code=code,
                permissions=list(req.permissions),
                requirements=[str(r) for r in requirements if isinstance(r, (str, int, float))],
                actions=actions if isinstance(actions, dict) else dict(draft.actions) if draft else {},
                files=files,
                version=req.version,
                tunables=tunables,
                tests=tests,
                module=req.module,
            ))
            if draft is not None:
                built = carry_cases(built, draft.cases)
            lost = kept(built, keep_tools, draft)
            if lost:
                raise BuildError("The new version must keep " + "; ".join(lost))
            if built.added and not last:
                raise BuildError("It needs permissions the plugin doesn't have ("
                                 + "; ".join(f"{p}: {why}" for p, why in built.added.items())
                                 + "). Do it without them, unless the requirements can't be met otherwise.")
            return built
        except BuildError as exc:
            problem = str(exc)
    raise Declined(f"Couldn't rebuild {req.name}: {problem}")
