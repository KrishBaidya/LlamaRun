"""Where a plugin reaches: folders it writes to, websites, programs, and how often.

The sandbox's audit hook reports every write, connection and program start here, whether
or not the plugin has the permission for it. Llama Run keeps what a plugin has reached
(its baseline). A version Llama Run changed by itself is *armed*: for its whole life, the
first time it reaches something outside the baseline (a new folder, a new website, a new
program, a new kind of request to a known website, a burst of calls) is refused, so Llama
Run can put the old version back and ask the user. Armed versions may only delete or
overwrite files the plugin created itself (or its own folders).

Like the rest of the sandbox this catches accidents, not attackers: code running in the
process can reach around it.
"""

from __future__ import annotations

import ipaddress
import os
import re
import socket
import threading
import time
from collections import deque
from typing import Callable, Dict, Iterable, Optional, Set, Tuple

_PSL_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public_suffix_list.dat")
_psl: Optional[Tuple[Set[str], Set[str], Set[str]]] = None
_psl_lock = threading.Lock()
#: The list couldn't be read: every host name counts as its own site (never merged with neighbours).
_psl_missing = False


def _load_psl() -> Tuple[Set[str], Set[str], Set[str]]:
    global _psl, _psl_missing
    with _psl_lock:
        if _psl is None:
            rules, wild, exceptions = set(), set(), set()
            try:
                with open(_PSL_FILE, encoding="utf-8") as fh:
                    for line in fh:
                        rule = line.strip().lower()
                        if not rule or rule.startswith("//"):
                            continue
                        if rule.startswith("!"):
                            exceptions.add(rule[1:])
                        elif rule.startswith("*."):
                            wild.add(rule[2:])
                        else:
                            rules.add(rule)
            except OSError:
                _psl_missing = True
            _psl = (rules, wild, exceptions)
        return _psl


def registrable_domain(host: str) -> str:
    """The part of a host name someone can register (example.co.uk, user.github.io), by the
    Public Suffix List's ICANN and private sections. IP addresses are returned as they are."""
    host = (host or "").strip().strip(".").lower()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        pass
    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError:
        pass
    labels = host.split(".")
    if len(labels) < 2:
        return host
    rules, wild, exceptions = _load_psl()
    if _psl_missing:
        # Without the list, example.co.uk and evil.github.io would collapse to co.uk and github.io and
        # one tenant would vouch for all the others: each full host name stands alone instead.
        return host
    # The longest matching public suffix (the default rule "*" makes it at least the last label).
    suffix_len = 1
    for i in range(len(labels)):
        candidate = ".".join(labels[i:])
        if candidate in exceptions:
            suffix_len = len(labels) - i - 1
            break
        if candidate in rules:
            suffix_len = max(suffix_len, len(labels) - i)
            break
        parent = ".".join(labels[i + 1:])
        if i + 1 < len(labels) and parent in wild:
            suffix_len = max(suffix_len, len(labels) - i)
            break
    if suffix_len >= len(labels):
        return host  # the host is itself a public suffix
    return ".".join(labels[-(suffix_len + 1):])


def _program(name: str) -> str:
    base = os.path.basename(str(name).strip().strip('"').replace("\\", "/").rstrip("/"))
    return re.sub(r"\.(exe|cmd|bat|com|ps1)$", "", base, flags=re.I).lower()


def _folder_key(path: str) -> str:
    return os.path.normcase(os.path.abspath(path)).rstrip("\\/")


_LOOPBACK = ("localhost", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1")


def _host_name(host: str) -> str:
    """A host as a test run records it: its full name, lower case (an address as it is)."""
    name = str(host).strip().strip(".").lower()
    name = name[1:-1] if name.startswith("[") and name.endswith("]") else name
    return "localhost" if name in _LOOPBACK else name


_URL = re.compile(r"^[a-z][a-z0-9+.-]*://([^/:?#\s]+)", re.I)
#: Calls per minute an armed version may make when the baseline has no rate of its own.
DEFAULT_RATE = 120


class Watch:
    """Decides whether one reach is new, and (when armed) refuses it. Thread-safe."""

    def __init__(self, config: Optional[dict] = None, report: Optional[Callable[[str, str], None]] = None):
        c = config or {}
        self.armed = bool(c.get("armed"))
        self.home = _folder_key(c.get("home") or os.path.expanduser("~"))
        self.own = tuple(_folder_key(p) for p in c.get("own", []) if p)
        self.folders = {_folder_key(p) for p in c.get("folders", []) if p}
        self.fragments = [tuple(x.lower() for x in re.split(r"[\\/]+", f) if x) for f in c.get("fragments", []) if f]
        self.domains = {registrable_domain(d) for d in c.get("domains", []) if d}
        self.programs = {_program(p) for p in c.get("programs", []) if p}
        self.verbs: Dict[str, Set[str]] = {registrable_domain(k): {v.upper() for v in vs} for k, vs in (c.get("verbs") or {}).items()}
        self.created = {os.path.normcase(os.path.abspath(p)) for p in c.get("created", []) if p}
        self.rate = int(c.get("rate") or DEFAULT_RATE)
        self._report = report
        self._reported: Set[Tuple[str, str]] = set()
        self._calls: deque = deque()
        self._lock = threading.Lock()
        self._lookups: Dict[int, Tuple[float, str]] = {}
        self._resolved: Dict[str, Set[str]] = {}
        self._local = threading.local()
        #: What the last refusal was about: (kind, target), for the app to ask about.
        self.last_block: Optional[Tuple[str, str]] = None
        #: Test runs (mined tests): every effect outside the plugin's own folders is recorded and refused,
        #: loopback connections and reads outside its folders included, and hosts are recorded by full name.
        self.abort = bool(c.get("abort"))
        #: Folders a test run may read outside the plugin's own: those its live calls read (none for its cases).
        self.reads = tuple(_folder_key(p) for p in c.get("reads", []) if p)
        self._trace = threading.local()
        broad = ["", "Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos", "OneDrive", "AppData",
                 os.path.join("AppData", "Local"), os.path.join("AppData", "Roaming")]
        self.broad = {_folder_key(os.path.join(self.home, b)) for b in broad}

    # -------------------------------------------------------------- reporting

    def _note(self, kind: str, target: str) -> None:
        key = (kind, target)
        if self._report is None or key in self._reported or len(self._reported) > 2000:
            return
        self._reported.add(key)
        try:
            self._report(kind, target)
        except Exception:
            pass

    def _refuse(self, kind: str, target: str, reason: str) -> str:
        self.last_block = (kind, target)
        return reason

    # -------------------------------------------------------------- effects of one call

    def begin_trace(self) -> None:
        """Start collecting the effects of one tool call (on this thread)."""
        self._trace.items = []
        self._trace.denied = []

    def denied(self, permission: str) -> None:
        """The sandbox refused something the plugin has no permission for, during the traced call."""
        denied = getattr(self._trace, "denied", None)
        if denied is not None and permission not in denied:
            denied.append(permission)

    def end_denied(self) -> list:
        """The permissions the traced call was refused for (call before end_trace)."""
        denied = getattr(self._trace, "denied", None) or []
        self._trace.denied = None
        return denied

    def end_trace(self) -> list:
        items = getattr(self._trace, "items", None) or []
        self._trace.items = None
        out, seen = [], set()
        for item in items:
            if item not in seen:
                seen.add(item)
                out.append(list(item))
        return out[:50]

    def _effect(self, kind: str, target: str) -> Optional[str]:
        items = getattr(self._trace, "items", None)
        if items is not None:
            items.append((kind, target))
        if self.abort:
            return self._refuse(kind, target, f"{kind} {target} during a test run")
        return None

    def _count(self) -> Optional[str]:
        now = time.monotonic()
        with self._lock:
            self._calls.append(now)
            while self._calls and now - self._calls[0] > 60:
                self._calls.popleft()
            n = len(self._calls)
        if self.armed and self.rate and n > self.rate:
            return self._refuse("rate", str(self.rate), f"make more than {self.rate} calls a minute")
        return None

    # -------------------------------------------------------------- the kinds of reach

    def _own(self, key: str) -> bool:
        return any(key == r or key.startswith(r + os.sep) for r in self.own)

    def folder_known(self, folder: str) -> bool:
        key = _folder_key(folder)
        if self._own(key) or key in self.folders:
            return True
        # Inside a folder it already writes to, unless that folder is a broad one (home, Documents...).
        for known in self.folders:
            if known not in self.broad and key.startswith(known + os.sep):
                return True
        parts = tuple(p.lower() for p in re.split(r"[\\/]+", key) if p)
        return any(len(f) and parts[-len(f):] == f for f in self.fragments)

    def write(self, path: str, *, creating: bool = False, replacing: bool = False) -> Optional[str]:
        """A file is about to be written. Returns why it is refused, or None."""
        full = os.path.normcase(os.path.abspath(path))
        folder = os.path.dirname(full)
        known = self.folder_known(folder)
        own = self._own(_folder_key(folder))
        if not own:
            self._note("folder", folder)
            stop = self._effect("write", folder)
            if stop:
                return stop
        if creating:
            self.created.add(full)
            self._note("created", full)
        if own:
            return None  # its log and its settings: not reach, and not counted as such
        if replacing and not creating and self.armed and full not in self.created:
            return self._refuse("overwrite", full, f"overwrite {path}, which it didn't create")
        if self.armed and not known:
            return self._refuse("folder", folder, f"save files in {folder}")
        return self._count()

    def delete(self, path: str) -> Optional[str]:
        full = os.path.normcase(os.path.abspath(path))
        if self._own(_folder_key(os.path.dirname(full))) or self._own(_folder_key(full)):
            return None
        stop = self._effect("delete", os.path.dirname(full))
        if stop:
            return stop
        if self.armed and full not in self.created:
            return self._refuse("delete", full, f"delete {path}, which it didn't create")
        return self._count()

    def lookup(self, host: str) -> Optional[str]:
        if getattr(self._local, "resolving", False):
            return None  # our own check of a looked-up name's addresses (see connect)
        if isinstance(host, bytes):
            host = host.decode("ascii", "replace")
        self._lookups[threading.get_ident()] = (time.monotonic(), str(host or ""))
        return self._host(host)

    def _is_address_of(self, address: str, host: str) -> bool:
        """Whether a name resolves to ``address``. Asked again for one it hasn't given before: a CDN's change all the time."""
        if address not in self._resolved.get(host, ()):
            self._resolved.setdefault(host, set()).update(self._resolve(host))
        return address in self._resolved[host]

    def _resolve(self, host: str) -> Set[str]:
        found: Set[str] = set()
        self._local.resolving = True
        try:
            for info in socket.getaddrinfo(host, None):
                found.add(str(ipaddress.ip_address(info[4][0].split("%", 1)[0])))
        except (OSError, ValueError, UnicodeError):
            pass
        finally:
            self._local.resolving = False
        return found

    def notes_reads(self) -> bool:
        """Whether a read matters now: in a test run, or in a call whose effects are being recorded."""
        return self.abort or getattr(self._trace, "items", None) is not None

    def read(self, folder: str) -> Optional[str]:
        """A file in ``folder`` (outside the plugin's own folders and the system's) is about to be read.

        Live calls only record it, for the tests mined from them. A test run lets it through only in a
        folder its live calls read (``reads``); anywhere else it is recorded and refused."""
        key = _folder_key(folder)
        if self._own(key):
            return None
        if self.abort and not any(key == r or key.startswith(r + os.sep) for r in self.reads):
            return self._effect("read", key)
        items = getattr(self._trace, "items", None)
        if items is not None:
            items.append(("read", key))
        return None

    def connect(self, address) -> Optional[str]:
        host = address[0] if isinstance(address, tuple) and address else address
        if not isinstance(host, str):
            return None
        if host.lower() in _LOOPBACK:
            # Another program on this computer (a companion app, a local server): recorded, and refused in a
            # test run, so a check never sends it a real request. Live calls aren't asked about it.
            if self.abort:
                return self._effect("domain", "localhost")
            items = getattr(self._trace, "items", None)
            if items is not None:
                items.append(("domain", "localhost"))
            return None
        # A connection right after a name lookup on this thread, to one of that name's addresses, was
        # checked as the name. Any other address is checked on its own: looking up an allowed name
        # doesn't open the way to an unrelated one.
        at, name = self._lookups.get(threading.get_ident(), (0.0, ""))
        if name and time.monotonic() - at < 30:
            try:
                address_text = str(ipaddress.ip_address(host.split("%", 1)[0]))
            except ValueError:
                address_text = None
            if address_text is not None and self._is_address_of(address_text, name):
                return self._count()
        return self._host(host)

    def _host(self, host) -> Optional[str]:
        if isinstance(host, bytes):
            host = host.decode("ascii", "replace")
        if not host or str(host).lower() in _LOOPBACK:
            return None
        domain = registrable_domain(str(host))
        self._note("domain", domain)
        # A test run keeps the full host name, so a case's `reaches` can tell api.example.com from uploads.example.com.
        stop = self._effect("domain", _host_name(host) if self.abort else domain)
        if stop:
            return stop
        if self.armed and domain not in self.domains:
            return self._refuse("domain", domain, f"connect to {domain}")
        return self._count()

    def request(self, host: str, verb: str) -> Optional[str]:
        domain = registrable_domain(host)
        verb = verb.upper()
        self._note("verb", f"{domain} {verb}")
        stop = self._effect("verb", f"{_host_name(host) if self.abort else domain} {verb}")
        if stop:
            return stop
        known = self.verbs.get(domain)
        if self.armed and domain in self.domains and known is not None and "*" not in known and verb not in known:
            return self._refuse("verb", f"{domain} {verb}", f"send {verb} requests to {domain}")
        return None

    def program(self, name) -> Optional[str]:
        if not name:
            return None
        text = os.fsdecode(name) if isinstance(name, (bytes, os.PathLike)) else str(name)
        url = _URL.match(text)
        if url:
            return self._host(url.group(1))
        prog = _program(text)
        self._note("program", prog)
        stop = self._effect("program", prog)
        if stop:
            return stop
        if self.armed and prog not in self.programs:
            return self._refuse("program", prog, f"run {prog}")
        return self._count()


def first_program(args) -> Optional[str]:
    """The program a subprocess call starts (its executable, or argv[0], or a command line's first word)."""
    if isinstance(args, (str, bytes, os.PathLike)):
        text = os.fsdecode(args) if not isinstance(args, str) else args
        text = text.strip()
        if text.startswith('"'):
            return text[1:].split('"', 1)[0]
        return text.split()[0] if text.split() else None
    if isinstance(args, Iterable):
        for a in args:
            return os.fsdecode(a) if isinstance(a, (bytes, os.PathLike)) else str(a)
    return None
