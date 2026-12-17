"""Low-level bridge between the ``llamarun`` package and the LlamaRun app.

Plugin authors never import this module directly. The plugin host installs a
transport with :func:`set_transport`; every public SDK call goes through
:func:`call`. Outside the app no transport is installed, so host calls raise
:class:`~llamarun.errors.PluginError` while pure-Python pieces (dataclasses,
``storage``) keep working, which keeps plugins unit-testable.
"""

from __future__ import annotations

import concurrent.futures
import contextvars
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, FrozenSet, Optional

from .errors import PluginError

Transport = Callable[[str, dict], Any]
Starter = Callable[[str, dict], "concurrent.futures.Future[Any]"]


@dataclass(frozen=True)
class PluginContext:
    """Identifies the plugin on whose behalf SDK code is running."""

    module: str
    name: str
    data_dir: Path
    debug: bool = False
    grants: FrozenSet[str] = field(default_factory=lambda: frozenset({"unrestricted"}))
    folder: Optional[Path] = None


_transport: Optional[Transport] = None
_notifier: Optional[Callable[[str, dict], None]] = None
_starter: Optional[Starter] = None
_default: Optional[PluginContext] = None
_current: contextvars.ContextVar[Optional[PluginContext]] = contextvars.ContextVar(
    "llamarun_current_plugin", default=None
)


def set_transport(
    transport: Optional[Transport],
    notifier: Optional[Callable[[str, dict], None]] = None,
    starter: Optional[Starter] = None,
) -> None:
    global _transport, _notifier, _starter
    _transport = transport
    _notifier = notifier
    _starter = starter


def in_app() -> bool:
    """True when a host transport is installed (running inside LlamaRun)."""
    return _transport is not None


#: The token of the call from the app this code is handling (a model's tool call, the user's pick or
#: /command), sent back with ``app.*`` calls so Llama Run knows who asked to open or run something.
#: Only the app can make one; anything else counts as the plugin's own work.
_origin: contextvars.ContextVar[str] = contextvars.ContextVar("llamarun_origin", default="")


def with_origin(origin: Any, fn: Callable[[], Any]) -> Any:
    """Run ``fn()`` as part of the app's call tagged ``origin`` (the plugin host does this)."""
    token = _origin.set(str(origin or ""))
    try:
        return fn()
    finally:
        _origin.reset(token)


def call(method: str, params: Optional[dict] = None) -> Any:
    """Invoke a host method and return its result, raising PluginError on failure."""
    if _transport is None:
        raise PluginError(f"{method}: not running inside LlamaRun")
    params = dict(params or {})
    if method.startswith("app."):
        params.pop("origin", None)
        origin = _origin.get()
        if origin:
            params["origin"] = origin
    try:
        return _transport(method, params)
    except PluginError:
        raise
    except Exception as exc:  # transport failures surface as SDK errors
        raise PluginError(f"{method}: {exc}") from exc


def start(method: str, params: Optional[dict] = None) -> "Optional[concurrent.futures.Future[Any]]":
    """Sends a host call without waiting for it: its result arrives on the returned future, read
    with :func:`result`. None when the transport can only wait (tests): use :func:`call`."""
    if _starter is None:
        return None
    try:
        return _starter(method, params or {})
    except PluginError:
        raise
    except Exception as exc:
        raise PluginError(f"{method}: {exc}") from exc


def result(method: str, future: "concurrent.futures.Future[Any]") -> Any:
    """The result of a call from :func:`start`, raising PluginError on failure."""
    try:
        return future.result()
    except PluginError:
        raise
    except Exception as exc:
        raise PluginError(f"{method}: {exc}") from exc


def notify(method: str, params: dict) -> None:
    """Fire-and-forget message to the host (logging, UI updates)."""
    if _notifier is not None:
        try:
            _notifier(method, params)
        except Exception:
            pass


def current_plugin() -> PluginContext:
    ctx = _current.get() or _default
    if ctx is not None:
        return ctx
    # Outside the app (tests, REPL): scope data to the working directory.
    name = os.environ.get("LLAMARUN_PLUGIN", "dev_plugin")
    return PluginContext(module=name, name=name, data_dir=Path.cwd() / ".llamarun_data" / name, debug=True)


def set_default_plugin(ctx: Optional[PluginContext]) -> None:
    """Identity used by threads that have none bound. The host runs one plugin per process."""
    global _default
    _default = ctx


def bind_plugin(ctx: Optional[PluginContext]) -> contextvars.Token:
    return _current.set(ctx)


def unbind_plugin(token: contextvars.Token) -> None:
    _current.reset(token)
