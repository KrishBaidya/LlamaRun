"""Permission sandbox for plugin processes.

The plugin host calls :func:`install` before it imports the plugin. It adds a
:func:`sys.addaudithook` hook (which can't be removed afterwards) that raises
:class:`PermissionError` when the plugin does something its manifest didn't ask
for: opening sockets, starting programs, writing files outside its data
folder, or loading native code with ctypes.

This is a *policy* layer, not an OS security boundary. It stops accidents and
honest-but-careless plugins and makes a plugin's reach visible to the user,
but native code (which the ``native`` permission gates) can get around it, and
so can SQL that names another file (``ATTACH``), which Python never sees.
"""

from __future__ import annotations

import os
import sys
import threading
import weakref
from importlib.machinery import PathFinder
from typing import Callable, Iterable, Optional, Tuple
from urllib.parse import unquote

from . import _reach

#: Every permission a plugin can request in ``plugin.json``.
PERMISSIONS = (
    "hooks",
    "llm",
    "chats",
    "mcp",
    "tools",
    "install",
    "network",
    "subprocess",
    "filesystem",
    "native",
    "microphone",
    "clipboard",
    "windows",
    "memory",
    "skills",
    "context",
    "appearance",
    "commands",
    "usage",
    "renderers",
    "buttons",
    "statusbar",
    "pages",
    "attachments",
    "search",
)
UNRESTRICTED = "unrestricted"

_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1", ""}
_WIN_DEVICES = ("\\\\.\\nul", "\\\\.\\conin$", "\\\\.\\conout$")  # as abspath names them, from any folder

_NETWORK = {"socket.connect", "socket.connect_ex", "socket.sendto", "socket.sendmsg", "socket.bind",
            "socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyname_ex", "socket.gethostbyaddr"}
_SUBPROCESS = {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.startfile",
               "os.fork", "os.forkpty", "_winapi.CreateProcess", "os.kill", "os.killpg", "pty.spawn"}
_NATIVE = {"ctypes.dlopen", "ctypes.dlsym", "ctypes.dlsym/handle", "ctypes.call_function", "ctypes.cdata",
           "ctypes.cdata/buffer", "ctypes.string_at", "ctypes.wstring_at", "ctypes.PyObj_FromPtr", "sqlite3.load_extension"}
_FS_READ = {"os.listdir", "os.scandir"}
_FS_WRITE_ONE = {"os.remove", "os.rmdir", "os.mkdir", "os.chmod", "os.chown", "os.truncate", "os.utime",
                 "shutil.rmtree", "os.chflags", "os.lchflags", "os.setxattr", "os.removexattr"}
_FS_WRITE_TWO = {"os.rename", "os.link", "os.symlink", "shutil.move", "_winapi.CreateJunction"}
#: From a file it may read to one it may write. (shutil.copy2 on Windows is CopyFile2, and nothing else.)
_FS_COPY = {"shutil.copyfile", "shutil.copymode", "shutil.copystat", "_winapi.CopyFile2"}
_REGISTRY_WRITE = {"winreg.CreateKey", "winreg.DeleteKey", "winreg.DeleteValue", "winreg.SetValue",
                   "winreg.SaveKey", "winreg.LoadKey"}
#: What a request says about itself (its verb) and where it goes; only the watch looks at these.
_HTTP = {"http.client.connect", "http.client.send"}
_DELETES = {"os.remove", "os.rmdir", "shutil.rmtree", "os.truncate"}
_WATCHED = frozenset({"open", "sqlite3.connect", "object.__setattr__"} | _NETWORK | _SUBPROCESS | _NATIVE | _FS_READ
                     | _FS_WRITE_ONE | _FS_WRITE_TWO | _FS_COPY | _REGISTRY_WRITE | _HTTP)


class Denied(PermissionError):
    """The plugin did something its permissions don't allow."""


class Blocked(PermissionError):
    """Llama Run refused a reach: the first time for a changed version, or anything outside its folders in a test run."""


def _norm(path) -> Optional[str]:
    if path is None or isinstance(path, int):
        return None
    try:
        return os.path.normcase(os.path.abspath(os.fsdecode(path)))
    except (TypeError, ValueError):
        return None


def _real(path: str) -> Optional[str]:
    """Where ``path`` really is (8.3 short names expanded, links followed), or None. Never for a network
    path: looking one up can send the user's Windows sign-in to that computer."""
    if path.startswith(("\\\\", "//")):
        return None
    try:
        return os.path.normcase(os.path.realpath(path))
    except (OSError, ValueError):
        return None


def _database(name) -> Tuple[Optional[str], bool]:
    """The file ``sqlite3.connect(name)`` opens (None: a database in memory), and whether it can change it."""
    text = os.fsdecode(name)
    writing = True
    if text.lower().startswith("file:"):
        text, _, query = text[len("file:"):].partition("#")[0].partition("?")
        options = query.lower().split("&")
        if "mode=memory" in options:
            return None, False
        writing = "mode=ro" not in options
        text = unquote(text)
        if text.startswith("//"):  # file://localhost/C:/data.db
            text = "/" + text[2:].partition("/")[2]
        if sys.platform == "win32" and text[2:3] == ":":  # /C:/data.db
            text = text.lstrip("/")
    return (None, False) if text in ("", ":memory:") else (text, writing)


class _AsyncioAudit:
    """asyncio's Windows event loop connects and sends in ways Python raises no audit event for. This import
    finder raises them, once a plugin imports asyncio."""

    def find_spec(self, name, path=None, target=None):
        if name != "asyncio.windows_events":
            return None
        sys.meta_path.remove(self)
        spec = PathFinder.find_spec(name, path, target)
        if spec is None or spec.loader is None:
            return spec
        run = spec.loader.exec_module

        def exec_module(module) -> None:
            run(module)
            proactor = module.IocpProactor
            connect, sendto = proactor.connect, proactor.sendto

            def audited_connect(self, conn, address):
                sys.audit("socket.connect", conn, address)
                return connect(self, conn, address)

            def audited_sendto(self, conn, buf, flags=0, addr=None):
                if addr is not None:
                    sys.audit("socket.sendto", conn, addr)
                return sendto(self, conn, buf, flags, addr)

            proactor.connect, proactor.sendto = audited_connect, audited_sendto

        spec.loader.exec_module = exec_module
        return spec


def _roots(paths: Iterable) -> tuple:
    out = []
    for p in paths:
        n = _norm(p)
        if n:
            out.append(n.rstrip("\\/") or n)
            # And where it really is, so a file named by its long path matches a root given by its short one.
            real = _real(n)
            if real:
                out.append(real.rstrip("\\/") or real)
    return tuple(dict.fromkeys(out))


def system_read_roots() -> list:
    """Folders any plugin may read: the Python install and OS system files (not user files)."""
    roots = [sys.prefix, sys.base_prefix, sys.exec_prefix]
    if sys.platform == "win32":
        roots.append(os.environ.get("SystemRoot") or os.environ.get("windir") or "C:\\Windows")
    else:
        roots += ["/usr", "/lib", "/lib64", "/etc", "/bin", "/opt", "/System", "/Library", "/dev/null",
                  "/dev/urandom", "/dev/random", "/proc/self", "/sys/devices/system/cpu"]
    return roots


def blocked_message(permission: str, what: str) -> str:
    return (
        f'LlamaRun blocked {what}: this plugin needs the "{permission}" permission. '
        f'Add it to "permissions" in plugin.json and reinstall, or ask the user to grant it.'
    )


def install(
    grants: Iterable[str],
    *,
    read_roots: Iterable = (),
    write_roots: Iterable = (),
    on_blocked: Optional[Callable[[str, str], None]] = None,
    watch=None,
    on_reach_blocked: Optional[Callable[[str], None]] = None,
) -> bool:
    """Install the audit hook. Returns False (and does nothing) for unrestricted plugins that aren't watched.

    ``watch`` (a :class:`llamarun._reach.Watch`) sees every write, connection and program start, even
    those the plugin has the permission for, and refuses first-time reach when it is armed."""
    granted = frozenset(grants)
    if UNRESTRICTED in granted and watch is None:
        return False
    unrestricted = UNRESTRICTED in granted
    write = _roots(write_roots)
    read = _roots([*read_roots, *system_read_roots()]) + write

    # State lives in keyword-only defaults: replacing a function's __kwdefaults__ or
    # __code__ raises an "object.__setattr__" audit event, which the hook refuses.
    def _llamarun_audit(
        event: str,
        args: tuple,
        *,
        _granted=granted,
        _unrestricted=unrestricted,
        _read=read,
        _write=write,
        _bound=weakref.WeakSet(),
        _reported=set(),
        _on_blocked=on_blocked,
        _watch=watch,
        _on_reach_blocked=on_reach_blocked,
        _busy=threading.local(),
    ) -> None:
        if event not in _WATCHED:
            return
        if getattr(_busy, "on", False):
            return  # the watch's own work (reading the suffix list, reporting) isn't the plugin's

        def deny(permission: str, what: str) -> None:
            if _unrestricted:
                return
            if _watch is not None:
                _watch.denied(permission)  # what a test run's call was refused for, apart from its own failures
            if _on_blocked is not None and (permission, event) not in _reported:
                _reported.add((permission, event))
                try:
                    _on_blocked(permission, what)
                except Exception:
                    pass
            raise Denied(blocked_message(permission, what))

        def watched(check, *a, **kw) -> None:
            if _watch is None:
                return
            _busy.on = True
            try:
                reason = check(*a, **kw)
            finally:
                _busy.on = False
            if reason:
                if _on_reach_blocked is not None:
                    _busy.on = True
                    try:
                        _on_reach_blocked(reason)
                    except Exception:
                        pass
                    finally:
                        _busy.on = False
                raise Blocked(f"LlamaRun stopped this plugin: it tried to {reason} for the first time. The user is asked before it can.")

        def self_connect(address) -> bool:
            """A connection to a socket this process itself is listening on (on this computer)."""
            if not (isinstance(address, tuple) and str(address[0]).lower() in _LOOPBACK_HOSTS):
                return False
            ports = set()
            for s in list(_bound):
                try:
                    ports.add(s.getsockname()[1])
                except OSError:
                    pass
            return len(address) > 1 and address[1] in ports

        def under(path: Optional[str], roots: tuple) -> bool:
            if path is None:
                return True
            if sys.platform == "win32" and path in _WIN_DEVICES:
                return True
            if any(path == r or path.startswith(r + os.sep) for r in roots):
                return True
            # The same place by another name (an 8.3 short name like C:\Users\RUNNER~1, or a link into a
            # root) is judged where it really is.
            busy = getattr(_busy, "on", False)
            _busy.on = True
            try:
                real = _real(path)
            finally:
                _busy.on = busy
            return real is not None and real != path and any(real == r or real.startswith(r + os.sep) for r in roots)

        def used(path, writing: bool, appending: bool = False) -> None:
            """A file is about to be read or written."""
            target = _norm(path)
            if target is None:
                return
            if "filesystem" not in _granted and not under(target, _write if writing else _read):
                deny("filesystem", f"{'writing' if writing else 'reading'} {os.fsdecode(path)!r}")
            if _watch is None:
                return
            if not writing:
                # A user file (the plugin has "filesystem"): recorded for mined tests, and kept within bounds in a test run.
                if _watch.notes_reads() and not under(target, _read):
                    watched(_watch.read, os.path.dirname(target))
            elif not (sys.platform == "win32" and target in _WIN_DEVICES):
                exists = os.path.exists(target)
                watched(_watch.write, target, creating=not exists, replacing=exists and not appending)

        if event == "object.__setattr__":
            obj, name = args[0], args[1]
            if getattr(obj, "__name__", None) == "_llamarun_audit" and name in (
                "__code__", "__defaults__", "__kwdefaults__"
            ):
                raise PermissionError("LlamaRun blocked tampering with the plugin sandbox")
            return

        if event == "open":
            path, _mode, flags = args
            flags = flags if isinstance(flags, int) else 0
            used(path, bool(flags & _WRITE_FLAGS), bool(flags & os.O_APPEND))
            return

        if event == "sqlite3.connect":
            database, writing = _database(args[0])
            used(database, writing, appending=True)
            return

        if event in _FS_READ:
            listed = (_norm(args[0]) if args and args[0] is not None else None) or _norm(".")
            if "filesystem" not in _granted and args and not under(listed, _read):
                deny("filesystem", f"listing {os.fsdecode(args[0])!r}")
            if listed and _watch is not None and _watch.notes_reads() and not under(listed, _read):
                watched(_watch.read, listed)
            return

        if event in _FS_COPY:
            source, dest = args[0], args[1]
            if event == "_winapi.CopyFile2":
                used(source, writing=False)  # the shutil events are followed by an "open" of each file
                used(dest, writing=True)
            elif "filesystem" not in _granted:
                if not under(_norm(source), _read):
                    deny("filesystem", f"{event} from {os.fsdecode(source)!r}")
                if not under(_norm(dest), _write):
                    deny("filesystem", f"{event} on {os.fsdecode(dest)!r}")
            return

        if event in _FS_WRITE_ONE or event in _FS_WRITE_TWO:
            paths = args[:2] if event in _FS_WRITE_TWO else args[:1]
            if event == "os.symlink" and isinstance(args[0], (str, bytes, os.PathLike)):
                # A link's target is relative to the link, not to the working directory.
                paths = (os.path.join(os.path.dirname(os.fsdecode(args[1])), os.fsdecode(args[0])), args[1])
            if "filesystem" not in _granted:
                for p in paths:
                    target = _norm(p)
                    if target is not None and not under(target, _write):
                        deny("filesystem", f"{event} on {os.fsdecode(p)!r}")
            if _watch is not None:
                first = _norm(paths[0]) if paths else None
                if event in _DELETES and first:
                    watched(_watch.delete, first)
                elif event in ("os.rename", "shutil.move") and first:
                    watched(_watch.delete, first)
                    if len(paths) > 1 and _norm(paths[1]):
                        dest = _norm(paths[1])
                        watched(_watch.write, dest, creating=not os.path.exists(dest), replacing=os.path.exists(dest))
                elif event == "os.mkdir" and first:
                    # Making a folder counts as writing in that folder (so making its own data folder is fine).
                    watched(_watch.write, os.path.join(first, "__folder__"), creating=False)
                elif event in ("os.link", "os.symlink", "_winapi.CreateJunction") and len(paths) > 1 and _norm(paths[1]):
                    dest = _norm(paths[1])
                    watched(_watch.write, dest, creating=not os.path.exists(dest), replacing=os.path.exists(dest))
            return

        if event in _REGISTRY_WRITE:
            if "filesystem" not in _granted:
                deny("filesystem", "changing the Windows registry")
            if _watch is not None and _watch.armed:
                watched(lambda: "change the Windows registry")
            return

        if event in _HTTP:
            if _watch is not None:
                conn = args[0]
                host = getattr(conn, "host", None)
                if event == "http.client.send" and host:
                    data = args[1] if len(args) > 1 else b""
                    head = bytes(data[:16]) if isinstance(data, (bytes, bytearray, memoryview)) else b""
                    verb = head.split(b" ", 1)[0].decode("ascii", "replace")
                    if verb.isalpha() and verb.isupper():
                        watched(_watch.request, str(host), verb)
            return

        if event in _NETWORK:
            if event == "socket.bind":
                sock, address = args
                if isinstance(address, tuple) and str(address[0]).lower() in _LOOPBACK_HOSTS:
                    _bound.add(sock)  # e.g. asyncio's socketpair() on Windows: talking to itself isn't reach
            if "network" not in _granted:
                if event in ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyname_ex"):
                    host = args[0]
                    if isinstance(host, bytes):
                        host = host.decode("ascii", "replace")
                    if not (host is None or str(host).lower() in _LOOPBACK_HOSTS):
                        deny("network", f"looking up {host!r}")
                elif event == "socket.bind":
                    address = args[1]
                    if not (isinstance(address, tuple) and str(address[0]).lower() in _LOOPBACK_HOSTS):
                        deny("network", f"listening on {address!r}")
                elif event in ("socket.connect", "socket.connect_ex", "socket.sendto"):
                    address = args[1]
                    if not self_connect(address):
                        deny("network", f"connecting to {address!r}")
                else:
                    deny("network", event)
            if _watch is not None:
                if event in ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyname_ex"):
                    host = args[0]
                    if host is not None and str(host).lower() not in _LOOPBACK_HOSTS:
                        watched(_watch.lookup, host)
                elif event in ("socket.connect", "socket.connect_ex", "socket.sendto") and len(args) > 1:
                    address = args[1]
                    if isinstance(address, tuple) and not self_connect(address):
                        watched(_watch.connect, address)
            return

        if event in _SUBPROCESS:
            if "subprocess" not in _granted:
                deny("subprocess", "starting or signalling another program")
            if _watch is not None:
                if event == "subprocess.Popen":
                    executable, argv = args[0], args[1] if len(args) > 1 else None
                    watched(_watch.program, executable or _reach.first_program(argv))
                elif event in ("os.system", "os.startfile", "os.spawn", "os.exec", "os.posix_spawn"):
                    target = args[0] if event in ("os.system", "os.startfile") else (args[1] if event == "os.spawn" and len(args) > 1 else args[0])
                    watched(_watch.program, _reach.first_program(target) if event == "os.system" else target)
            return

        if event in _NATIVE:
            if "native" not in _granted:
                deny("native", "loading native code with ctypes")
            return

    if sys.platform == "win32":
        sys.meta_path.insert(0, _AsyncioAudit())
    sys.addaudithook(_llamarun_audit)
    return True
