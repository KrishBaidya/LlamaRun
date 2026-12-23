"""Per-plugin persistent key/value storage.

Values must be JSON-serialisable. Data is kept in
``PluginData/<plugin id>/storage.json``, outside the plugin folder, so it
survives plugin updates.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, TypeVar

from . import _rpc
from .errors import PluginError

T = TypeVar("T")

_lock = threading.RLock()


def _path() -> Path:
    return _rpc.current_plugin().data_dir / "storage.json"


def _patiently(step: Callable[[], T]) -> T:
    """``step()``, tried a few more times while another program (an antivirus, a sync tool) holds the file."""
    for wait in (0.02, 0.05, 0.1, 0.2):
        try:
            return step()
        except FileNotFoundError:
            raise
        except OSError:
            time.sleep(wait)
    return step()


def _read(path: Path) -> Dict[str, Any]:
    """What is stored. A file that can't be read raises: taken for an empty one, the next ``set`` would erase it."""
    try:
        raw = _patiently(path.read_bytes)
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise PluginError(f"the plugin's storage can't be read right now: {exc}") from exc
    try:
        data = json.loads(raw)
    except ValueError:
        data = None
    if isinstance(data, dict):
        return data
    # Damaged: kept beside the new one, not written over.
    _replace(path, path.with_suffix(".json.bad"))
    return {}


def _replace(source: Path, target: Path) -> None:
    try:
        _patiently(lambda: os.replace(source, target))
    except OSError as exc:
        raise PluginError(f"the plugin's storage can't be written right now: {exc}") from exc


def _write(path: Path, data: Dict[str, Any]) -> None:
    try:
        encoded = json.dumps(data, indent=2, ensure_ascii=False)
    except (TypeError, ValueError) as exc:
        raise PluginError(f"storage value is not JSON-serialisable: {exc}") from exc
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(encoded, encoding="utf-8")
    _replace(tmp, path)


def get(key: str, default: Any = None) -> Any:
    """Return the stored value for ``key``, or ``default``."""
    with _lock:
        return _read(_path()).get(key, default)


def set(key: str, value: Any) -> None:  # noqa: A001 - mirrors the documented API
    """Store ``value`` under ``key``."""
    with _lock:
        path = _path()
        data = _read(path)
        data[key] = value
        _write(path, data)


def delete(key: str) -> None:
    """Remove ``key`` if present."""
    with _lock:
        path = _path()
        data = _read(path)
        if key in data:
            del data[key]
            _write(path, data)


def clear() -> None:
    """Remove every key stored by this plugin."""
    with _lock:
        _write(_path(), {})
