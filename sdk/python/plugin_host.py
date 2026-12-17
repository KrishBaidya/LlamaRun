"""LlamaRun plugin host: runs exactly one plugin in its own process.

Launched by the Electron app with the bundled interpreter::

    python -I -X utf8 -B -u plugin_host.py --plugin <folder> --data <PluginData/plugin id>
        [--grants network,llm,...] [--debug]

Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout. Requests go both
ways: the app asks the host to load the plugin and dispatch events, and
plugin code asks the app for models, MCP tools, UI and other plugins.

Before the plugin is imported, :mod:`llamarun._sandbox` installs an audit hook
enforcing the permissions the user granted (unless the plugin is a legacy
"unrestricted" one). ``sys.stdout`` is redirected to stderr so a stray
``print()`` cannot corrupt the protocol stream.
"""

from __future__ import annotations

import os
import sys

# -I leaves the script's own folder off sys.path; the SDK lives next to it.
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import argparse  # noqa: E402
import concurrent.futures  # noqa: E402
import importlib  # noqa: E402
import json  # noqa: E402
import re  # noqa: E402
import tempfile  # noqa: E402
import threading  # noqa: E402
import traceback  # noqa: E402
from dataclasses import asdict  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import Any, Callable, Dict, FrozenSet, List, Optional  # noqa: E402

import llamarun  # noqa: E402
from llamarun import _rpc, _sandbox, app, chats, events, plugins, settings, tools, ui  # noqa: E402
from llamarun.types import SessionContext, StopContext, TextGenerationContext, TextGenerationResult, ToolCallContext, ToolCallResult  # noqa: E402

IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
REQUIRED_FIELDS = ("name", "description", "version", "author", "sdk_version")


# --------------------------------------------------------------------------- RPC


class RpcError(Exception):
    def __init__(self, message: str, code: int = -32000):
        super().__init__(message)
        self.code = code


class JsonRpcPeer:
    """Bidirectional JSON-RPC over a pair of text streams.

    The reader loop runs on the calling thread; incoming requests are handled
    on a thread pool so that a handler can itself make (blocking) outgoing
    requests without deadlocking the reader. Notifications named in ``inline``
    are handled on the reader thread, in the order they came.
    """

    def __init__(self, reader, writer, handlers: Dict[str, Callable[[dict], Any]], inline: FrozenSet[str] = frozenset()):
        self._reader = reader
        self._writer = writer
        self._handlers = handlers
        # Notifications handled on the reader thread as they arrive, so they keep their place before the
        # answers that follow them: quick hand-offs only (a chat reply's streamed pieces, which the
        # thread that asked delivers before the reply returns).
        self._inline = inline
        self._write_lock = threading.Lock()
        self._pending: Dict[int, concurrent.futures.Future] = {}
        self._pending_lock = threading.Lock()
        self._next_id = 0
        self._pool = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="llamarun")
        self.closed = threading.Event()

    def _send(self, message: dict) -> None:
        data = json.dumps(message, ensure_ascii=False, default=str)
        with self._write_lock:
            self._writer.write(data + "\n")
            self._writer.flush()

    def start(self, method: str, params: dict) -> concurrent.futures.Future:
        """Sends a request; its result arrives on the returned future."""
        if self.closed.is_set():
            raise RpcError("host connection closed")
        with self._pending_lock:
            self._next_id += 1
            msg_id = self._next_id
            future: concurrent.futures.Future = concurrent.futures.Future()
            self._pending[msg_id] = future
        future.add_done_callback(lambda _done, i=msg_id: self._forget(i))
        try:
            self._send({"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params})
        except BaseException:
            future.cancel()
            raise
        return future

    def _forget(self, msg_id: int) -> None:
        with self._pending_lock:
            self._pending.pop(msg_id, None)

    def request(self, method: str, params: dict, timeout: Optional[float] = None) -> Any:
        future = self.start(method, params)
        try:
            return future.result(timeout=timeout)
        finally:
            # Gave up waiting: a late answer is dropped.
            if not future.done():
                future.cancel()

    def notify(self, method: str, params: dict) -> None:
        if not self.closed.is_set():
            self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def serve_forever(self) -> None:
        try:
            for line in self._reader:
                line = line.strip()
                if not line:
                    continue
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if "method" in message:
                    if message.get("id") is None and message["method"] in self._inline:
                        self._handle_request(message)
                    else:
                        self._pool.submit(self._handle_request, message)
                else:
                    self._handle_response(message)
        finally:
            self.closed.set()
            # Completed outside the lock: each future's done-callback (_forget) takes it too.
            with self._pending_lock:
                pending = list(self._pending.values())
            for future in pending:
                if not future.done():
                    future.set_exception(RpcError("host connection closed"))
            self._pool.shutdown(wait=False, cancel_futures=True)

    def _handle_response(self, message: dict) -> None:
        with self._pending_lock:
            future = self._pending.get(message.get("id"))
        if future is None or future.done():
            return
        if "error" in message and message["error"] is not None:
            err = message["error"]
            future.set_exception(llamarun.PluginError(err.get("message", "host error")))
        else:
            future.set_result(message.get("result"))

    def _handle_request(self, message: dict) -> None:
        msg_id = message.get("id")
        handler = self._handlers.get(message["method"])
        try:
            if handler is None:
                raise RpcError(f"method not found: {message['method']}", -32601)
            result = handler(message.get("params") or {})
            response = {"jsonrpc": "2.0", "id": msg_id, "result": result}
        except Exception as exc:  # report every failure to the caller
            code = exc.code if isinstance(exc, RpcError) else -32000
            response = {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": code, "message": str(exc), "data": traceback.format_exc()},
            }
        if msg_id is not None:
            self._send(response)


# ---------------------------------------------------------------------- manifest


class ManifestError(Exception):
    pass


def parse_manifest(folder: Path) -> dict:
    """Validate ``plugin.json`` and return it, raising ManifestError with a precise message.

    The app validates manifests too (it needs the permissions before starting
    the process); this keeps the host usable on its own, e.g. in tests.
    """
    path = folder / "plugin.json"
    if not path.is_file():
        raise ManifestError("plugin.json not found")
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except ValueError as exc:
        raise ManifestError(f"plugin.json is not valid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ManifestError("plugin.json must contain a JSON object")
    for key in REQUIRED_FIELDS:
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise ManifestError(f'plugin.json: "{key}" is required and must be a non-empty string')
    entry = data.get("entry")
    if not isinstance(entry, dict):
        raise ManifestError('plugin.json: "entry" is required and must be an object with "module" and "class"')
    for key in ("module", "class"):
        value = entry.get(key)
        if not isinstance(value, str) or not IDENTIFIER.match(value):
            raise ManifestError(f'plugin.json: "entry.{key}" must be a valid Python identifier')
    actions = data.get("actions", {})
    if not isinstance(actions, dict) or not all(
        isinstance(k, str) and isinstance(v, str) and IDENTIFIER.match(v) for k, v in actions.items()
    ):
        raise ManifestError('plugin.json: "actions" must map event names to method names')
    check_sdk_version(data["sdk_version"])
    return data


def check_sdk_version(wanted: str, host: str = llamarun.__version__) -> None:
    """Compatible when majors match and the plugin's minor is not newer than the host's."""
    try:
        w_major, w_minor = (int(p) for p in wanted.split(".")[:2])
        h_major, h_minor = (int(p) for p in host.split(".")[:2])
    except ValueError as exc:
        raise ManifestError(f'plugin.json: "sdk_version" must look like "1.1", got {wanted!r}') from exc
    if w_major != h_major or w_minor > h_minor:
        raise ManifestError(f"plugin targets SDK {wanted}, but this LlamaRun provides SDK {host}")


# ------------------------------------------------------------------------ plugin

HOOKS = {
    "before_text_generation": "on_before_text_generation",
    "after_text_generation": "on_after_text_generation",
    "before_tool_call": "on_before_tool_call",
    "after_tool_call": "on_after_tool_call",
    "session_start": "on_session_start",
    "stop": "on_stop",
}


_UNSAFE = re.compile(r"[^A-Za-z0-9_]+")


def reduce_message(text: str) -> str:
    """An exception message cut down to letters, digits and _ (at most 40), so it can carry no instructions."""
    return _UNSAFE.sub("_", text or "").strip("_")[:40].rstrip("_")


_URL = re.compile(r"[a-z][a-z0-9+.-]*://\S+", re.I)
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_QUOTED = re.compile(r"""(['"`])([^'"`\n]{0,400})\1""")
_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_.]{0,39}")
_PATH = re.compile(r"""(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+){2,}[\\/]?""")
_TOKEN_PREFIX = re.compile(r"(gh[pousr]_|github_pat_|glpat-|sk-|sk_live_|rk_live_|xox[abprs]-|AKIA|AIza|ya29\.|eyJ[\w-]+\.[\w-]+\.)")
_TOKEN_SHAPE = re.compile(r"[A-Za-z0-9_-]{32,}")
_LONG_NUMBER = re.compile(r"\d{4,}")


def _looks_like_token(value: str) -> bool:
    """A credential's shape, whatever it's called (as the app's sync/secrets.ts reads it)."""
    v = value.strip()
    if _TOKEN_PREFIX.match(v):
        return True
    return bool(_TOKEN_SHAPE.fullmatch(v)) and any(c.isdigit() for c in v) and any(c.isalpha() for c in v)


def reduce_exception_message(text: str) -> str:
    """An exception message reduced to its wording, without the data it failed on (as the app's health.ts
    does it). Gone first: URLs, email addresses, file paths, anything shaped like a key or token, numbers
    of 4+ digits, and quoted text that isn't a plain name. Each leaves a placeholder word."""
    s = _URL.sub(" url ", text or "")
    s = _EMAIL.sub(" email ", s)
    s = _QUOTED.sub(lambda m: f" {m.group(2)} " if _NAME.fullmatch(m.group(2)) and not _looks_like_token(m.group(2)) else " value ", s)
    s = _PATH.sub(" path ", s)
    s = re.sub(r"\S+", lambda m: "value" if _looks_like_token(m.group()) else m.group(), s)
    s = _LONG_NUMBER.sub(" number ", s)
    return _UNSAFE.sub("_", s).strip("_")[:160].rstrip("_")


def failure_signature(exc: Optional[BaseException], folder: Path) -> dict:
    """What failed, without the data it failed on: the exception type, the frames in the plugin's own
    files (installed packages in .deps left out) and the reduced message without its values. Sent in every build."""
    frames = []
    package = ""
    root = folder.resolve()
    deps = root / ".deps"
    for fr in traceback.extract_tb(exc.__traceback__ if exc is not None else None):
        try:
            path = Path(fr.filename).resolve()
        except (OSError, ValueError):
            continue
        if deps in path.parents:
            # The installed package it failed inside (its top-level module), for a library upgrade.
            package = reduce_message(path.relative_to(deps).parts[0].removesuffix(".py"))
            continue
        if root not in path.parents:
            continue
        package = ""  # it failed back in the plugin's own code
        frames.append({"file": path.relative_to(root).as_posix(), "line": fr.lineno or 0,
                       "function": reduce_message(fr.name or "")})
    out = {"type": reduce_message(type(exc).__name__) if exc is not None else "Error", "frames": frames[-8:],
           "message": reduce_exception_message(str(exc or ""))}
    if package:
        out["package"] = package
    return out


class PluginRunner:
    """Loads one plugin and dispatches events to it."""

    def __init__(self, folder: Path, data_dir: Path, grants=frozenset({"unrestricted"}), debug: bool = False,
                 log: Optional[Callable[[str, str], None]] = None, failure: Optional[Callable[[dict], None]] = None):
        #: Where failures go with their signature (the app keeps them in the plugin's health log).
        self._failure = failure
        self.folder = folder
        #: Folders of installed packages besides the plugin's own .deps (a staged copy being tested uses the installed one's).
        self.extra_paths: list = []
        self.data_dir = data_dir
        self.grants = frozenset(grants)
        self.debug = debug
        self.manifest: dict = {}
        self.instance: Optional[llamarun.Plugin] = None
        self.error: Optional[str] = None
        self.services: Dict[str, str] = {}
        self.tools: Dict[str, str] = {}
        self._lock = threading.RLock()
        self._log = log or (lambda level, msg: print(f"[{level}] {msg}", file=sys.stderr))

    @property
    def name(self) -> str:
        return self.manifest.get("name") or self.folder.name

    @property
    def module(self) -> str:
        return (self.manifest.get("entry") or {}).get("module") or self.folder.name

    def context(self) -> _rpc.PluginContext:
        return _rpc.PluginContext(module=self.module, name=self.name, data_dir=self.data_dir, debug=self.debug,
                                  grants=self.grants, folder=self.folder)

    def info(self) -> dict:
        inst = self.instance
        hooks = []
        if inst is not None:
            for hook, method in HOOKS.items():
                if getattr(type(inst), method, None) is not getattr(llamarun.Plugin, method):
                    hooks.append(hook)
        return {
            "module": self.module,
            "name": self.name,
            "loaded": inst is not None,
            "error": self.error,
            "hooks": hooks,
            "services": sorted(self.services),
            "tools": self._tool_specs(),
            "subscriptions": [t for t in events.topics() if not t.startswith("$")],
            "pythonVersion": sys.version.split()[0],
            "sdkVersion": llamarun.__version__,
        }

    def _report(self, where: str) -> str:
        exc = sys.exc_info()[1]
        detail = traceback.format_exc() if self.debug else str(exc)
        message = f"{where} failed: {detail}".rstrip()
        if self._failure is not None:
            self._failure({"part": where, "message": message, "signature": failure_signature(exc, self.folder)})
        else:
            self._log("error", message)
        from llamarun import app as _app

        _app._write_log(self.data_dir / "debug.log", message)
        return str(sys.exc_info()[1])

    # -- lifecycle

    def load(self) -> dict:
        with self._lock:
            if self.instance is not None:
                return self.info()
            try:
                self.manifest = parse_manifest(self.folder)
            except ManifestError as exc:
                self.error = str(exc)
                return self.info()
            _rpc.set_default_plugin(self.context())
            for extra in (self.folder / ".deps", *self.extra_paths, self.folder):
                if extra.is_dir() and str(extra) not in sys.path:
                    sys.path.insert(0, str(extra))
            try:
                module = importlib.import_module(self.module)
            except Exception:
                self.error = f'could not import "{self.module}": {self._report("import")}'
                return self.info()
            class_name = self.manifest["entry"]["class"]
            cls = getattr(module, class_name, None)
            if cls is None:
                self.error = f'class "{class_name}" not found in module "{self.module}"'
                return self.info()
            if not (isinstance(cls, type) and issubclass(cls, llamarun.Plugin)):
                self.error = f'"{class_name}" must subclass llamarun.Plugin'
                return self.info()
            try:
                instance = cls()
            except Exception:
                self.error = f"constructor failed: {self._report('__init__')}"
                return self.info()
            self._bind(instance)
            self.instance = instance
            self.error = None
            self._install_tunables()
            try:
                instance.on_load()
            except Exception:
                self._report("on_load")
            events._sync()
            return self.info()

    def _install_tunables(self) -> None:
        """SDK 1.8: settings declared in plugin.json, readable with llamarun.settings.get() from the start."""
        tunables = self.manifest.get("tunables") or {}
        if not isinstance(tunables, dict) or not tunables:
            return
        defaults = {k: v.get("default") for k, v in tunables.items() if isinstance(v, dict)}
        values = {}
        if _rpc.in_app():
            try:
                values = _rpc.call("settings.values", {}) or {}
            except Exception:
                values = {}
        from llamarun import settings as _settings

        _settings._install_declared(defaults, values)

    def _bind(self, instance: llamarun.Plugin) -> None:
        """Collect @expose methods, @events.subscribe and @settings.on_change handlers."""
        self.services = {}
        self.tools = {}
        for attr_name in dir(type(instance)):
            attr = getattr(type(instance), attr_name, None)
            exposed = getattr(attr, "__llamarun_expose__", None)
            if exposed:
                self.services[str(exposed)] = attr_name
            meta = getattr(attr, "__llamarun_tool__", None)
            if meta:
                if meta["name"] in self.tools:
                    self._log("warning", f'two methods declare the tool "{meta["name"]}"; using {attr_name}')
                self.tools[meta["name"]] = attr_name
            if getattr(attr, "__llamarun_settings_listener__", False):
                settings._add_listener(getattr(instance, attr_name))
        events._bind_methods(instance)

    def unload(self) -> None:
        with self._lock:
            if self.instance is not None:
                try:
                    self.instance.on_unload()
                except Exception:
                    self._report("on_unload")
            self.instance = None
            for surface in list(ui._surfaces.values()):
                try:
                    surface.close()
                except Exception:
                    pass
            ui._reset()
            events._reset()
            settings._reset()

    # -- events

    def before_text_generation(self, input_text: str, model: str) -> Optional[dict]:
        if self.instance is None:
            return None
        ctx = TextGenerationContext(input_text=input_text, model=model)
        try:
            returned = self.instance.on_before_text_generation(ctx)
        except Exception:
            self._report("on_before_text_generation")
            return None
        if returned is None:
            return None
        if not isinstance(returned, TextGenerationContext):
            self._log("warning", f"on_before_text_generation returned {type(returned).__name__}; ignored")
            return None
        return asdict(returned)

    def after_text_generation(self, input_text: str, response_text: str, model: str) -> Optional[dict]:
        if self.instance is None:
            return None
        result = TextGenerationResult(input_text=input_text, response_text=response_text, model=model)
        try:
            returned = self.instance.on_after_text_generation(result)
        except Exception:
            self._report("on_after_text_generation")
            return None
        if returned is None:
            return None
        if not isinstance(returned, TextGenerationResult):
            self._log("warning", f"on_after_text_generation returned {type(returned).__name__}; ignored")
            return None
        return asdict(returned)

    def before_tool_call(self, tool: str, arguments: dict, chat_id: str) -> Optional[dict]:
        if self.instance is None:
            return None
        ctx = ToolCallContext(tool=tool, arguments=dict(arguments or {}), chat_id=chat_id)
        try:
            returned = self.instance.on_before_tool_call(ctx)
        except Exception:
            self._report("on_before_tool_call")
            return None
        if returned is None:
            return None
        if not isinstance(returned, ToolCallContext):
            self._log("warning", f"on_before_tool_call returned {type(returned).__name__}; ignored")
            return None
        return {"block": bool(returned.block), "reason": str(returned.reason or "")}

    def session_start(self, chat_id: str, cwd: str) -> Optional[str]:
        if self.instance is None:
            return None
        try:
            returned = self.instance.on_session_start(SessionContext(chat_id=chat_id, cwd=cwd))
        except Exception:
            self._report("on_session_start")
            return None
        return None if returned is None else str(returned)[:10000]

    def stop(self, chat_id: str, cwd: str, response_text: str, again: bool) -> Optional[str]:
        if self.instance is None:
            return None
        try:
            returned = self.instance.on_stop(StopContext(chat_id=chat_id, cwd=cwd, response_text=response_text, again=again))
        except Exception:
            self._report("on_stop")
            return None
        return None if returned is None else str(returned)[:10000]

    def after_tool_call(self, tool: str, arguments: dict, result: str, chat_id: str, is_error: bool) -> Optional[str]:
        if self.instance is None:
            return None
        call = ToolCallResult(tool=tool, arguments=dict(arguments or {}), result=result, chat_id=chat_id, is_error=is_error)
        try:
            returned = self.instance.on_after_tool_call(call)
        except Exception:
            self._report("on_after_tool_call")
            return None
        if returned is None:
            return None
        return str(returned)[:10000]

    def custom(self, action: str) -> bool:
        if self.instance is None:
            raise RpcError(f"{self.name} is not loaded")
        method = (self.manifest.get("actions") or {}).get(action)
        if not method:
            raise RpcError(f'{self.name} has no action "{action}"')
        try:
            getattr(self.instance, method)()
        except Exception as exc:
            self._report(f"action {action}")
            raise RpcError(f"{action} failed: {exc}") from exc
        return True

    def open_app(self, params: dict) -> bool:
        """Show the app's window (SDK 1.9): ``on_app_open``, else the app panel, else what opened it before."""
        inst = self.instance
        if inst is None:
            raise RpcError(f"{self.name} is not loaded")
        hint = params.get("hint") or {}
        actions = self.manifest.get("actions") or {}
        try:
            if getattr(type(inst), "on_app_open", None) is not getattr(llamarun.Plugin, "on_app_open"):
                inst.on_app_open()
                return True
            panel = ui._app_panel(hint)
            if panel is None:
                action = params.get("action") if "action" in params else hint.get("action")
                if action and action in actions:
                    getattr(inst, actions[action])()
                    return True
                panel = ui._only_panel()
            if panel is not None:
                panel.show()
                return True
        except Exception as exc:
            self._report("on_app_open")
            raise RpcError(f"opening its window failed: {exc}") from exc
        raise RpcError(
            f"{self.name} has no window to open. Create it in on_load with ui.panel(..., app=True), define "
            f"on_app_open(), or name the action that opens it as \"app\": {{\"action\": ...}} in plugin.json."
        )

    def call_service(self, method: str, args: List[Any], kwargs: Dict[str, Any], caller: str = "") -> Any:
        if self.instance is None:
            raise RpcError(f"{self.name} is not loaded")
        attr = self.services.get(method)
        if attr is None:
            raise RpcError(f'{self.module} does not expose "{method}" (mark it with @llamarun.expose)')
        # Who asked (Llama Run's "app" or a dependent plugin's module): llamarun.plugins.caller().
        token = plugins._caller.set(caller)
        try:
            return getattr(self.instance, attr)(*args, **kwargs)
        finally:
            plugins._caller.reset(token)

    def _tool_specs(self) -> List[dict]:
        if self.instance is None:
            return []
        specs = []
        for name, attr in sorted(self.tools.items()):
            try:
                specs.append(tools.spec(getattr(self.instance, attr)))
            except Exception:
                self._report(f"tool {name}")
        return specs

    def call_tool(self, name: str, arguments: Dict[str, Any], origin: str = "") -> dict:
        """Run a tool for the model. ``origin`` is the app's token for this call: the app.* calls the tool
        makes carry it, so Llama Run knows the model asked (see llamarun.app)."""
        return _rpc.with_origin(origin, lambda: self._call_tool(name, arguments))

    def _call_tool(self, name: str, arguments: Dict[str, Any]) -> dict:
        if self.instance is None:
            raise RpcError(f"{self.name} is not loaded")
        attr = self.tools.get(name)
        if attr is None:
            raise RpcError(f'{self.name} has no tool "{name}"')
        watch = getattr(self, "watch", None)
        if watch is not None:
            watch.begin_trace()
        try:
            result = tools.call(getattr(self.instance, attr), arguments)
        except Exception as exc:
            self._report(f"tool {name}")
            # How it failed, for test runs: Llama Run refused a reach ("blocked"), the plugin did something its
            # permissions don't allow ("denied"), or its code broke ("fault", with the exception's type).
            outcome = "blocked" if isinstance(exc, _sandbox.Blocked) else "denied" if isinstance(exc, _sandbox.Denied) else "fault"
            result = {"content": [{"type": "text", "text": f"{name} failed: {exc}"}], "isError": True,
                      "_outcome": outcome, "_error": type(exc).__name__}
        finally:
            denied = watch.end_denied() if watch is not None else []
            effects = watch.end_trace() if watch is not None else []
        # What the call reached outside the plugin's own folders (for tests mined from successful calls), and
        # what it was refused for lacking a permission (even if it caught the refusal).
        if effects and isinstance(result, dict):
            result = {**result, "_effects": effects}
        if denied and isinstance(result, dict):
            result = {**result, "_denied": denied}
        return result

    def surface(self, what: str, handler: Callable[[dict], Any], params: dict) -> Any:
        """Run a chat-window surface's callback (a renderer, a button), logging what fails."""
        try:
            return handler(params)
        except Exception as exc:
            self._report(what)
            raise RpcError(f"{what} failed: {exc}") from exc

    def ui_event(self, params: dict) -> Any:
        try:
            return ui._dispatch(params)
        except Exception as exc:
            self._report(f"UI event {params.get('event')}")
            if self.debug:
                ui.toast(f"{self.name}: {exc}", kind="error", description=traceback.format_exc(limit=3))
            raise


# -------------------------------------------------------------------------- main


def claim_stdio():
    """Take the JSON-RPC pipes off file descriptors 0 and 1 and return them as text streams.

    Afterwards fd 0 is the null device and fd 1 writes to stderr. This matters
    for two reasons:

    * On Windows the C runtime holds a per-descriptor lock for as long as a
      read is pending, and the reader loop is almost always waiting. Native
      code that touches fd 0 (loading numpy does) would block until the app
      happened to send the next message, so a plugin importing such a
      library on a background thread stalled.
    * Native code that prints to stdout can't corrupt the protocol stream.
    """
    in_fd, out_fd = os.dup(0), os.dup(1)
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.close(null)
    os.dup2(2, 1)
    sys.stdout = sys.stderr  # keep print() away from the protocol stream
    protocol_in = open(in_fd, "r", encoding="utf-8", newline="\n")
    protocol_out = open(out_fd, "w", encoding="utf-8", newline="\n")
    return protocol_in, protocol_out


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--plugin", required=True, help="plugin folder")
    parser.add_argument("--data", required=True, help="this plugin's data folder (PluginData/<plugin id>)")
    parser.add_argument("--grants", default="unrestricted", help="comma-separated granted permissions")
    parser.add_argument("--debug", action="store_true")
    parser.add_argument("--watch", default="", help="JSON file: where the plugin has reached before, and whether this version is armed")
    parser.add_argument("--deps", default="", help="installed packages to use when the plugin folder has none (a staged copy being tested)")
    args = parser.parse_args(argv)

    folder = Path(args.plugin).resolve()
    data_dir = Path(args.data).resolve()
    grants = frozenset(g for g in args.grants.split(",") if g)
    tmp = data_dir / "tmp"
    tmp.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(tmp)
    sys.dont_write_bytecode = True

    protocol_in, protocol_out = claim_stdio()
    peer: Optional[JsonRpcPeer] = None

    def log(level: str, message: str) -> None:
        if peer is not None:
            peer.notify("app.log", {"level": level, "message": message, "plugin": runner.name})
        else:
            print(f"[{level}] {message}", file=sys.stderr)

    def failure(report: dict) -> None:
        if peer is not None:
            peer.notify("app.failure", {**report, "plugin": runner.name})
        else:
            print(f"[error] {report['message']}", file=sys.stderr)

    runner = PluginRunner(folder, data_dir, grants, debug=args.debug, log=log, failure=failure)
    deps_dir = Path(args.deps).resolve() if args.deps else None
    if deps_dir is not None and deps_dir.is_dir() and not (folder / ".deps").is_dir():
        runner.extra_paths = [deps_dir]
    _rpc.set_default_plugin(runner.context())

    handlers: Dict[str, Callable[[dict], Any]] = {
        "ping": lambda p: {"python_version": sys.version.split()[0], "sdk_version": llamarun.__version__},
        "plugin.load": lambda p: runner.load(),
        "plugin.info": lambda p: runner.info(),
        "plugin.unload": lambda p: runner.unload(),
        "events.before_text_generation": lambda p: runner.before_text_generation(p["input_text"], p.get("model", "")),
        "events.after_text_generation": lambda p: runner.after_text_generation(
            p["input_text"], p["response_text"], p.get("model", "")
        ),
        "events.before_tool_call": lambda p: runner.before_tool_call(str(p.get("tool", "")), p.get("arguments") or {}, str(p.get("chat_id", ""))),
        "events.after_tool_call": lambda p: runner.after_tool_call(
            str(p.get("tool", "")), p.get("arguments") or {}, str(p.get("result", "")), str(p.get("chat_id", "")), bool(p.get("is_error"))
        ),
        "events.session_start": lambda p: runner.session_start(str(p.get("chat_id", "")), str(p.get("cwd", ""))),
        "events.stop": lambda p: runner.stop(str(p.get("chat_id", "")), str(p.get("cwd", "")), str(p.get("response_text", "")), bool(p.get("again"))),
        "events.custom": lambda p: runner.custom(p["action"]),
        "events.deliver": lambda p: events._deliver(p["topic"], p.get("data"), p.get("source", "")),
        "services.call": lambda p: runner.call_service(p["method"], p.get("args") or [], p.get("kwargs") or {},
                                                       str(p.get("caller") or "")),
        # Who started these (the model, the user) comes back with the app.* calls they make: _rpc.with_origin.
        "tools.call": lambda p: runner.call_tool(str(p.get("name", "")), p.get("arguments") or {}, origin=str(p.get("origin") or "")),
        "settings.changed": lambda p: list(settings._apply(p.get("values") or {})),
        "ui.event": runner.ui_event,
        # SDK 1.6: code blocks, buttons, tool cards, status items and attach-menu entries.
        "ui.render_block": lambda p: runner.surface("code block renderer", ui._render_block, p),
        "ui.render_card": lambda p: runner.surface("tool card", ui._render_card, p),
        "ui.button": lambda p: runner.surface("button", ui._button, p),
        "ui.status_click": lambda p: runner.surface("status item", ui._status_click, p),
        "ui.attach": lambda p: runner.surface("attachment source", ui._attach, p),
        # SDK 1.10: results in the overlay as the user types, and picking one.
        "ui.search": lambda p: runner.surface("search provider", ui._search, p),
        "ui.search_select": lambda p: _rpc.with_origin(p.get("origin"), lambda: runner.surface("search result", ui._search_select, p)),
        # Notifications from the app: streamed chat replies and global shortcuts.
        "chats.stream": lambda p: chats._deliver(p),
        "app.shortcut": lambda p: app._shortcut_pressed(p),
        # SDK 1.9: the plugin's app was opened (its shortcut, tray icon or a notification): show its window.
        "app.open": runner.open_app,
        # A /command the plugin added was typed; the return value is posted as the reply.
        "commands.run": lambda p: _rpc.with_origin(p.get("origin"), lambda: chats._run_command(p)),
    }
    peer = JsonRpcPeer(protocol_in, protocol_out, handlers, inline=frozenset({"chats.stream"}))
    _rpc.set_transport(lambda method, params: peer.request(method, params), peer.notify, peer.start)

    # ctypes loads kernel32 while it is imported. Import it now, so plugins (and the
    # many libraries that import ctypes "just in case") can still import it; the
    # sandbox then blocks loading libraries and calling foreign functions.
    import ctypes  # noqa: F401

    # Where the plugin reaches is watched (and, for a version Llama Run changed, first-time reach refused).
    watch_config: dict = {}
    if args.watch:
        try:
            with open(args.watch, encoding="utf-8") as fh:
                watch_config = json.load(fh)
        except (OSError, ValueError):
            watch_config = {}
    watch_config["own"] = [str(data_dir), str(tmp)]
    from llamarun import _reach

    watch = _reach.Watch(watch_config, report=lambda kind, target: peer.notify("sandbox.reach", {"kind": kind, "target": target}))
    runner.watch = watch

    # From here on the plugin's permissions apply, to the plugin and to the host alike.
    _sandbox.install(
        grants,
        read_roots=[folder, _HERE, data_dir, *runner.extra_paths],
        write_roots=[data_dir, tmp],
        on_blocked=lambda permission, what: peer.notify(
            "sandbox.blocked", {"permission": permission, "detail": what}
        ),
        watch=watch,
        on_reach_blocked=lambda reason: peer.notify(
            "sandbox.reachBlocked", {"reason": reason, "kind": (watch.last_block or ("", ""))[0], "target": (watch.last_block or ("", ""))[1]}
        ),
    )
    peer.notify("host.ready", {"python_version": sys.version.split()[0], "sdk_version": llamarun.__version__})
    peer.serve_forever()
    runner.unload()
    return 0


if __name__ == "__main__":
    sys.exit(main())
