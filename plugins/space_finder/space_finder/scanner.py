"""Walking folders quickly and safely: folder sizes, biggest files, file types, duplicates, old files and
what in the temp folder can go.

Pure Python on ``os.scandir``. Nothing here deletes or moves anything. Every walk:

- skips links (symlinks, junctions, mount points), so it can't loop or count a folder twice,
- counts OneDrive files that are online only as taking no space (they aren't on the disk),
- keeps going past folders it may not open, and counts them,
- stops early when its :class:`CancelToken` is cancelled or runs out of time, and says so.
"""

from __future__ import annotations

import hashlib
import heapq
import os
import stat
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Dict, Iterator, List, Optional, Tuple

# Windows file attributes (stat.FILE_ATTRIBUTE_* on Windows; spelled out so the module imports anywhere).
REPARSE_POINT = 0x400
OFFLINE = 0x1000
RECALL_ON_OPEN = 0x40000
RECALL_ON_DATA_ACCESS = 0x400000
ONLINE_ONLY = OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
#: Reparse tags with this bit stand for another name (symlinks, junctions, mount points): never followed.
NAME_SURROGATE = 0x20000000
#: OneDrive and other cloud folders (IO_REPARSE_TAG_CLOUD_*): real folders, safe to walk.
CLOUD_TAG, CLOUD_MASK = 0x9000001A, 0xFFFF0FFF

PER_FOLDER_FILES = 12
"""Biggest files kept for each folder in a scan's tree (what the panel's treemap shows inside a folder)."""
PROGRESS_SECONDS = 0.25
ERROR_SAMPLES = 10

Progress = Callable[[int, int, str], None]
"""progress(files so far, bytes so far, folder being read)"""


# ------------------------------------------------------------------ sizes


UNITS = ("B", "KB", "MB", "GB", "TB", "PB")


def human(n: float) -> str:
    """1536 -> "1.5 KB"; 1024-based, like File Explorer."""
    n = float(n or 0)
    if abs(n) < 1024:
        return f"{int(n)} B"
    for unit in UNITS[1:]:
        n /= 1024
        if abs(n) < 1024 or unit == UNITS[-1]:
            return f"{n:.1f} {unit}" if abs(n) < 100 else f"{n:.0f} {unit}"
    return f"{n:.0f} PB"  # pragma: no cover


_MULTIPLIERS = {"": 1, "b": 1, "byte": 1, "bytes": 1,
                "k": 1024, "kb": 1024, "kib": 1024, "m": 1024**2, "mb": 1024**2, "mib": 1024**2,
                "g": 1024**3, "gb": 1024**3, "gib": 1024**3, "t": 1024**4, "tb": 1024**4, "tib": 1024**4}


def parse_size(value) -> int:
    """ "100 MB", "1.5gb", "500k", 1048576 or "0" -> bytes. Raises ValueError for anything else."""
    if isinstance(value, bool):
        raise ValueError(f"not a size: {value!r}")
    if isinstance(value, (int, float)):
        if value < 0:
            raise ValueError(f"not a size: {value!r}")
        return int(value)
    text = str(value if value is not None else "0").strip().lower().replace(",", "").replace("_", "")
    number = text.rstrip("abcdefghijklmnopqrstuvwxyz ").strip()
    unit = text[len(number):].strip()
    try:
        amount = float(number or "x")
    except ValueError:
        raise ValueError(f"not a size: {value!r}") from None
    if unit not in _MULTIPLIERS or amount < 0:
        raise ValueError(f"not a size: {value!r}")
    return int(amount * _MULTIPLIERS[unit])


def share(part: float, whole: float) -> str:
    if whole <= 0:
        return "0%"
    pct = 100 * part / whole
    return "<1%" if 0 < pct < 1 else f"{pct:.0f}%"


# ------------------------------------------------------------------ stopping


class CancelToken:
    """Stops a walk: :meth:`cancel` (the user, a newer request), or ``max_seconds`` (None or 0: no limit)."""

    def __init__(self, max_seconds: Optional[float] = None) -> None:
        self._event = threading.Event()
        self.reason = ""
        self.started = time.monotonic()
        self.max_seconds = max_seconds if max_seconds and max_seconds > 0 else None
        self.deadline = self.started + self.max_seconds if self.max_seconds else None

    def cancel(self, reason: str = "stopped") -> None:
        if not self._event.is_set():
            self.reason = reason
            self._event.set()

    @property
    def cancelled(self) -> bool:
        if self._event.is_set():
            return True
        if self.deadline is not None and time.monotonic() > self.deadline:
            self.cancel(f"stopped after {self.max_seconds:g} seconds")
            return True
        return False


NEVER = CancelToken()


# ------------------------------------------------------------------ entries


def attributes(st: os.stat_result) -> int:
    return getattr(st, "st_file_attributes", 0)


def is_link(st: os.stat_result) -> bool:
    """A symlink, junction or mount point (anything that names another place). Cloud folders are not links."""
    if attributes(st) & REPARSE_POINT:
        tag = getattr(st, "st_reparse_tag", 0)
        if (tag & CLOUD_MASK) == CLOUD_TAG:
            return False
        return bool(tag & NAME_SURROGATE) or stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode)
    return stat.S_ISLNK(st.st_mode)


def online_only(st: os.stat_result) -> bool:
    """A OneDrive (or other cloud) file that isn't on this PC: it takes no space, and reading it downloads it."""
    return bool(attributes(st) & ONLINE_ONLY)


def last_changed(st: os.stat_result) -> float:
    """When the file last changed or arrived here: the later of modified and created (a file unzipped
    today keeps its old modified date, but it is new here)."""
    return max(st.st_mtime, getattr(st, "st_birthtime", 0) or 0)


def file_kind(name: str) -> str:
    """The extension, lower case (".mp4"), or "" when there is none."""
    ext = os.path.splitext(name)[1].lower()
    return ext if ext and len(ext) <= 12 else ""


CATEGORIES: Dict[str, str] = {}
for _label, _exts in {
    "Videos": "mp4 mkv avi mov wmv flv webm m4v mpg mpeg m2ts mts 3gp vob",
    "Pictures": "jpg jpeg png gif bmp tif tiff webp heic heif raw cr2 cr3 nef arw dng psd svg ico avif",
    "Music and audio": "mp3 wav flac aac ogg m4a wma opus aiff mid midi",
    "Documents": "pdf doc docx xls xlsx ppt pptx odt ods odp txt rtf md csv epub one pages key numbers",
    "Archives": "zip rar 7z tar gz tgz bz2 xz zst cab lz4 lzma",
    "Disk images and virtual machines": "iso img vhd vhdx avhdx vmdk vdi qcow2 wim esd",
    "Programs and installers": "exe msi msix msixbundle appx appxbundle dll sys apk jar bat cmd ps1 com scr",
    "Code": "py pyc pyd js mjs cjs ts tsx jsx c cc cpp h hpp cs java kt go rs rb php html htm css scss json xml yml yaml toml sql ipynb sh map lock",
    "AI models and data": "gguf ggml safetensors pt pth onnx ckpt h5 pb tflite npz npy parquet arrow feather db sqlite sqlite3 mdb",
    "Logs, temp and backups": "log tmp temp bak old dmp mdmp etl cache crdownload part partial",
    "Games": "pak vpk bsa ba2 upk uasset forge",
}.items():
    for _ext in _exts.split():
        CATEGORIES["." + _ext] = _label


def category(ext: str) -> str:
    return CATEGORIES.get(ext, "No extension" if not ext else "Other")


@dataclass
class WalkStats:
    """What a walk couldn't see or chose not to follow."""

    errors: int = 0
    error_samples: List[str] = field(default_factory=list)
    links_skipped: int = 0
    online_only_files: int = 0
    online_only_bytes: int = 0

    def error(self, path: str, exc: BaseException) -> None:
        self.errors += 1
        if len(self.error_samples) < ERROR_SAMPLES:
            self.error_samples.append(f"{path}: {getattr(exc, 'strerror', None) or exc}")

    def notes(self) -> List[str]:
        out = []
        if self.errors:
            out.append(f"Couldn't open {self.errors:,} folder(s) or file(s) (no access, or in use); they aren't counted.")
        if self.links_skipped:
            out.append(f"Skipped {self.links_skipped:,} link(s) and junction(s), so nothing is counted twice.")
        if self.online_only_files:
            out.append(f"{self.online_only_files:,} OneDrive file(s) ({human(self.online_only_bytes)}) are online only and take no space here.")
        return out


def _entries(folder: str, stats: WalkStats) -> Iterator[Tuple[os.DirEntry, os.stat_result]]:
    """The entries of one folder with their stat (from the directory listing, so no extra disk reads)."""
    try:
        it = os.scandir(folder)
    except OSError as exc:
        stats.error(folder, exc)
        return
    with it:
        while True:
            try:
                entry = next(it)
            except StopIteration:
                return
            except OSError as exc:
                stats.error(folder, exc)
                return
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError as exc:
                stats.error(entry.path, exc)
                continue
            yield entry, st


def iter_files(root: str, token: CancelToken = NEVER, stats: Optional[WalkStats] = None,
               progress: Optional[Progress] = None) -> Iterator[Tuple[str, os.stat_result]]:
    """Every file under ``root`` that takes space here, as ``(path, stat)``. Skips links and online-only files."""
    stats = stats if stats is not None else WalkStats()
    stack = [root]
    seen = total = 0
    tick = time.monotonic()
    while stack:
        if token.cancelled:
            return
        folder = stack.pop()
        for entry, st in _entries(folder, stats):
            if is_link(st):
                stats.links_skipped += 1
            elif stat.S_ISDIR(st.st_mode):
                stack.append(entry.path)
            elif online_only(st):
                stats.online_only_files += 1
                stats.online_only_bytes += st.st_size
            else:
                seen += 1
                total += st.st_size
                yield entry.path, st
                if token.cancelled:
                    return
        if progress is not None and time.monotonic() - tick > PROGRESS_SECONDS:
            tick = time.monotonic()
            progress(seen, total, folder)


# ------------------------------------------------------------------ scans


class Node:
    """A folder in a scan's tree. Folders deeper than the scan's depth are added into their nearest kept folder."""

    __slots__ = ("name", "path", "level", "own_bytes", "own_files", "own_dirs", "size", "files", "dirs",
                 "children", "top", "complete")

    def __init__(self, name: str, path: str, level: int) -> None:
        self.name = name
        self.path = path
        self.level = level
        self.own_bytes = 0  # files in this folder, plus everything under it that isn't kept as a node
        self.own_files = 0
        self.own_dirs = 0
        self.size = 0  # totals, filled in when the scan ends
        self.files = 0
        self.dirs = 0
        self.children: Dict[str, "Node"] = {}  # by normcase(name)
        self.top: List[Tuple[int, str]] = []  # min-heap of (size, name): its biggest files
        self.complete = True  # its subfolders are nodes (False at the scan's depth)

    def biggest(self, limit: int = 0) -> List["Node"]:
        nodes = sorted(self.children.values(), key=lambda n: -n.size)
        return nodes[:limit] if limit and limit > 0 else nodes

    def files_here(self) -> List[Tuple[int, str]]:
        """Its biggest files (size, name), biggest first."""
        return sorted(self.top, reverse=True)


@dataclass
class ScanResult:
    root: str
    tree: Node
    depth: int
    largest_count: int
    largest: List[Tuple[int, str, float]]  # (size, path, last changed), biggest first
    types: Dict[str, List[int]]  # extension -> [bytes, files]
    stats: WalkStats
    partial: str = ""  # why it stopped early, or "" when it finished
    seconds: float = 0.0
    finished_at: float = 0.0

    @property
    def size(self) -> int:
        return self.tree.size

    def node_at(self, path: str) -> Optional[Node]:
        """The tree's node for ``path`` (inside this scan's root), or None if it isn't kept."""
        rel = relative(self.root, path)
        if rel is None:
            return None
        node: Optional[Node] = self.tree
        for part in rel:
            node = node.children.get(os.path.normcase(part)) if node else None
        return node

    def covers(self, path: str, depth: int) -> bool:
        """True when this finished scan knows ``path``'s folders ``depth`` levels down."""
        node = self.node_at(path)
        return node is not None and node.level + depth <= self.depth and not self.partial

    def categories(self) -> List[Tuple[str, int, int]]:
        """(category, bytes, files), biggest first."""
        out: Dict[str, List[int]] = {}
        for ext, (size, count) in self.types.items():
            acc = out.setdefault(category(ext), [0, 0])
            acc[0] += size
            acc[1] += count
        return sorted(((k, v[0], v[1]) for k, v in out.items() if v[1]), key=lambda t: -t[1])

    def forget(self, path: str, size: int, files: int, is_dir: bool, types: Optional[Dict[str, List[int]]] = None) -> None:
        """Take something that left (moved to the Recycle Bin) out of the totals, so nothing needs a rescan."""
        rel = relative(self.root, path)
        if not rel:
            return
        chain = [self.tree]
        for part in rel[:-1]:
            nxt = chain[-1].children.get(os.path.normcase(part))
            if nxt is None:
                break
            chain.append(nxt)
        for n in chain:
            n.size = max(0, n.size - size)
            n.files = max(0, n.files - files)
        holder = chain[-1]
        name = os.path.normcase(rel[-1])
        if len(chain) == len(rel) and is_dir and name in holder.children:
            del holder.children[name]
        else:
            holder.own_bytes = max(0, holder.own_bytes - size)
            holder.own_files = max(0, holder.own_files - files)
        if len(chain) == len(rel) and not is_dir:
            holder.top = [t for t in holder.top if os.path.normcase(t[1]) != name]
            heapq.heapify(holder.top)
        gone = os.path.normcase(os.path.abspath(path)).rstrip("\\/")
        self.largest = [f for f in self.largest
                        if os.path.normcase(f[1]) != gone and not os.path.normcase(f[1]).startswith(gone + os.sep)]
        for ext, (b, c) in (types or {}).items():
            acc = self.types.get(ext)
            if acc:
                acc[0] = max(0, acc[0] - b)
                acc[1] = max(0, acc[1] - c)


def relative(root: str, path: str) -> Optional[List[str]]:
    """``path``'s parts under ``root`` ([] for the root itself), or None when it isn't inside."""
    r = os.path.normcase(os.path.abspath(root)).rstrip("\\/")
    original = os.path.abspath(path).rstrip("\\/")
    p = os.path.normcase(original)
    if p == r:
        return []
    if not p.startswith(r + os.sep):
        return None
    return [part for part in original[len(r) + 1:].split(os.sep) if part]


def scan(root: str, *, depth: int = 2, largest: int = 50, per_folder_files: int = PER_FOLDER_FILES,
         token: CancelToken = NEVER, progress: Optional[Progress] = None) -> ScanResult:
    """One pass over ``root``: a tree of folder sizes ``depth`` levels down, the ``largest`` biggest files,
    and bytes per file extension."""
    started = time.monotonic()
    root = os.path.abspath(root)
    depth = max(0, int(depth))
    stats = WalkStats()
    tree = Node(os.path.basename(root.rstrip("\\/")) or root, root, 0)
    tree.complete = depth > 0
    biggest: List[Tuple[int, str, float]] = []
    types: Dict[str, List[int]] = {}
    stack: List[Tuple[str, int, Node]] = [(root, 0, tree)]
    files = total = 0
    tick = started
    while stack and not token.cancelled:
        folder, level, node = stack.pop()
        direct = node.path == folder
        folder_bytes = folder_files = folder_dirs = 0
        for entry, st in _entries(folder, stats):
            if is_link(st):
                stats.links_skipped += 1
                continue
            if stat.S_ISDIR(st.st_mode):
                if level < depth:
                    child = Node(entry.name, entry.path, level + 1)
                    child.complete = level + 1 < depth
                    node.children[os.path.normcase(entry.name)] = child
                    stack.append((entry.path, level + 1, child))
                else:
                    folder_dirs += 1
                    stack.append((entry.path, level + 1, node))
                continue
            if online_only(st):
                stats.online_only_files += 1
                stats.online_only_bytes += st.st_size
                continue
            size = st.st_size
            folder_bytes += size
            folder_files += 1
            ext = file_kind(entry.name)
            acc = types.get(ext)
            if acc is None:
                types[ext] = [size, 1]
            else:
                acc[0] += size
                acc[1] += 1
            if largest and size > 0:
                item = (size, entry.path, last_changed(st))
                if len(biggest) < largest:
                    heapq.heappush(biggest, item)
                elif item > biggest[0]:
                    heapq.heapreplace(biggest, item)
            if direct and per_folder_files and size > 0:
                if len(node.top) < per_folder_files:
                    heapq.heappush(node.top, (size, entry.name))
                elif (size, entry.name) > node.top[0]:
                    heapq.heapreplace(node.top, (size, entry.name))
        node.own_bytes += folder_bytes
        node.own_files += folder_files
        node.own_dirs += folder_dirs
        files += folder_files
        total += folder_bytes
        if progress is not None and time.monotonic() - tick > PROGRESS_SECONDS:
            tick = time.monotonic()
            progress(files, total, folder)
    _sum_up(tree)
    return ScanResult(
        root=root, tree=tree, depth=depth, largest_count=largest, largest=sorted(biggest, reverse=True),
        types=types, stats=stats, partial=token.reason if token.cancelled else "",
        seconds=time.monotonic() - started, finished_at=time.time(),
    )


def _sum_up(tree: Node) -> None:
    order: List[Node] = []
    stack = [tree]
    while stack:
        n = stack.pop()
        order.append(n)
        stack.extend(n.children.values())
    for n in reversed(order):  # children before their parents
        n.size = n.own_bytes + sum(c.size for c in n.children.values())
        n.files = n.own_files + sum(c.files for c in n.children.values())
        n.dirs = n.own_dirs + len(n.children) + sum(c.dirs for c in n.children.values())


def measure(path: str, token: CancelToken = NEVER) -> Tuple[int, int, Dict[str, List[int]]]:
    """(bytes, files, [bytes, files] per extension) of a file or a folder."""
    try:
        st = os.stat(path, follow_symlinks=False)
    except OSError:
        return 0, 0, {}
    if not stat.S_ISDIR(st.st_mode):
        size = 0 if online_only(st) else st.st_size
        return size, 1, {file_kind(os.path.basename(path)): [size, 1]}
    total = count = 0
    types: Dict[str, List[int]] = {}
    for p, fst in iter_files(path, token):
        total += fst.st_size
        count += 1
        acc = types.setdefault(file_kind(os.path.basename(p)), [0, 0])
        acc[0] += fst.st_size
        acc[1] += 1
    return total, count, types


# ------------------------------------------------------------------ duplicates

PARTIAL_BYTES = 64 * 1024
CHUNK = 1024 * 1024


@dataclass
class DuplicateResult:
    root: str
    groups: List[Tuple[int, List[str]]]  # (size of one copy, paths), most space wasted first
    files_checked: int
    stats: WalkStats
    partial: str = ""
    seconds: float = 0.0

    @property
    def wasted(self) -> int:
        return sum(size * (len(paths) - 1) for size, paths in self.groups)


def _digest(path: str, size: int, token: CancelToken, full: bool) -> Optional[bytes]:
    h = hashlib.blake2b(digest_size=20)
    try:
        with open(path, "rb") as fh:
            if not full:
                h.update(fh.read(PARTIAL_BYTES))
                if size > 2 * PARTIAL_BYTES:
                    fh.seek(-PARTIAL_BYTES, os.SEEK_END)
                    h.update(fh.read(PARTIAL_BYTES))
                return h.digest()
            while True:
                if token.cancelled:
                    return None
                block = fh.read(CHUNK)
                if not block:
                    return h.digest()
                h.update(block)
    except OSError:
        return None


def find_duplicates(root: str, *, min_size: int = 1024 * 1024, token: CancelToken = NEVER,
                    progress: Optional[Progress] = None) -> DuplicateResult:
    """Files with the same content: grouped by size, then by a hash of their first and last 64 KB, then by
    a hash of the whole file. Hard links to one file aren't duplicates (it takes its space once). The
    biggest possible savings are checked first, so a scan stopped early has found those."""
    started = time.monotonic()
    stats = WalkStats()
    by_size: Dict[int, List[str]] = {}
    checked = 0
    for path, st in iter_files(root, token, stats, progress):
        if st.st_size >= max(1, min_size):
            by_size.setdefault(st.st_size, []).append(path)
            checked += 1
    groups: List[Tuple[int, List[str]]] = []
    candidates = sorted(((s, p) for s, p in by_size.items() if len(p) > 1), key=lambda t: -t[0] * (len(t[1]) - 1))
    for size, paths in candidates:
        if token.cancelled:
            break
        unique: Dict[Tuple[int, int], str] = {}
        for p in paths:
            try:
                st = os.stat(p)
            except OSError:
                continue
            key = (st.st_dev, st.st_ino) if st.st_ino else (0, len(unique))
            unique.setdefault(key, p)
        if len(unique) < 2:
            continue
        by_head: Dict[bytes, List[str]] = {}
        for p in unique.values():
            d = _digest(p, size, token, full=False)
            if d is not None:
                by_head.setdefault(d, []).append(p)
        for same in by_head.values():
            if len(same) < 2:
                continue
            if size <= 2 * PARTIAL_BYTES:  # the partial hash already read all of it
                groups.append((size, sorted(same)))
                continue
            by_full: Dict[bytes, List[str]] = {}
            for p in same:
                d = _digest(p, size, token, full=True)
                if d is not None:
                    by_full.setdefault(d, []).append(p)
            groups.extend((size, sorted(g)) for g in by_full.values() if len(g) > 1)
    groups.sort(key=lambda g: -g[0] * (len(g[1]) - 1))
    return DuplicateResult(root, groups, checked, stats, token.reason if token.cancelled else "",
                           time.monotonic() - started)


# ------------------------------------------------------------------ old files


def old_files(root: str, *, min_size: int, older_than_days: float, now: Optional[float] = None,
              token: CancelToken = NEVER, stats: Optional[WalkStats] = None) -> List[Tuple[int, str, float]]:
    """Files of at least ``min_size`` that haven't changed (or arrived) for ``older_than_days``:
    (size, path, days old), biggest first."""
    now = time.time() if now is None else now
    cutoff = now - older_than_days * 86400
    out = []
    for path, st in iter_files(root, token, stats):
        if st.st_size >= min_size:
            changed = last_changed(st)
            if changed <= cutoff:
                out.append((st.st_size, path, (now - changed) / 86400))
    out.sort(key=lambda t: -t[0])
    return out


# ------------------------------------------------------------------ temp folder


@dataclass
class TempSummary:
    bytes: int = 0
    files: int = 0
    old_bytes: int = 0
    old_files: int = 0
    stats: WalkStats = field(default_factory=WalkStats)
    partial: str = ""


def temp_summary(root: str, *, older_than_days: float = 1, now: Optional[float] = None,
                 token: CancelToken = NEVER) -> TempSummary:
    """How big the temp folder is, and how much of it is older than ``older_than_days``."""
    now = time.time() if now is None else now
    cutoff = now - older_than_days * 86400
    out = TempSummary()
    for _path, st in iter_files(root, token, out.stats):
        out.bytes += st.st_size
        out.files += 1
        if last_changed(st) <= cutoff:
            out.old_bytes += st.st_size
            out.old_files += 1
    out.partial = token.reason if token.cancelled else ""
    return out


@dataclass
class CleanupPlan:
    """What can go from the temp folder: whole folders where everything is old and unused, else single files."""

    items: List[Tuple[str, int, int]] = field(default_factory=list)  # (path, bytes, files)
    in_use_files: int = 0
    in_use_bytes: int = 0
    new_files: int = 0
    new_bytes: int = 0
    stats: WalkStats = field(default_factory=WalkStats)
    partial: str = ""

    @property
    def bytes(self) -> int:
        return sum(i[1] for i in self.items)


class _Dir:
    __slots__ = ("path", "parent", "ok", "bytes", "files", "eligible", "children", "old")

    def __init__(self, path: str, parent: Optional["_Dir"], old: bool) -> None:
        self.path = path
        self.parent = parent
        self.ok = True  # everything in it may go
        self.bytes = 0
        self.files = 0
        self.eligible: List[Tuple[str, int]] = []  # its own files that may go
        self.children: List["_Dir"] = []
        self.old = old


def plan_cleanup(root: str, *, older_than_days: float = 1, in_use: Callable[[str], bool],
                 now: Optional[float] = None, token: CancelToken = NEVER) -> CleanupPlan:
    """Plan clearing ``root`` (the temp folder): files that haven't changed for ``older_than_days`` and that no
    program has open. ``root`` itself stays, links are never touched, and a walk that was stopped plans nothing."""
    now = time.time() if now is None else now
    cutoff = now - older_than_days * 86400
    plan = CleanupPlan()
    top = _Dir(root, None, old=False)
    order: List[_Dir] = []
    stack = [top]
    while stack:
        if token.cancelled:
            plan.partial = token.reason
            return plan
        d = stack.pop()
        order.append(d)
        errors = plan.stats.errors
        for entry, st in _entries(d.path, plan.stats):
            if is_link(st):
                plan.stats.links_skipped += 1
                d.ok = False
            elif stat.S_ISDIR(st.st_mode):
                created = getattr(st, "st_birthtime", 0) or st.st_mtime
                child = _Dir(entry.path, d, old=created <= cutoff)
                d.children.append(child)
                stack.append(child)
            else:
                size = 0 if online_only(st) else st.st_size
                d.bytes += size
                d.files += 1
                if last_changed(st) > cutoff:
                    plan.new_files += 1
                    plan.new_bytes += size
                    d.ok = False
                elif in_use(entry.path):
                    plan.in_use_files += 1
                    plan.in_use_bytes += size
                    d.ok = False
                else:
                    d.eligible.append((entry.path, size))
        if plan.stats.errors != errors:
            d.ok = False  # something in it couldn't be read: keep the folder, take only what was checked
    for d in reversed(order):  # children before their parents
        if d.parent is not None:
            d.ok = d.ok and d.old and all(c.ok for c in d.children)
            d.parent.bytes += d.bytes
            d.parent.files += d.files
    queue = [top]
    while queue:
        d = queue.pop()
        plan.items.extend((p, s, 1) for p, s in d.eligible)
        for c in d.children:
            if c.ok:
                plan.items.append((c.path, c.bytes, c.files))
            else:
                queue.append(c)
    return plan
