"""File and folder search over the user's own folders.

The names are indexed in memory in the background (Desktop, Documents,
Downloads and the rest, or the folders chosen in settings), so a search is a
quick scan of a list rather than a walk of the disk.
"""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Tuple

from . import fuzzy

REFRESH_SECONDS = 30 * 60
MAX_ENTRIES = 200_000
MAX_DEPTH = 10
_SKIP_DIRS = {"node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv", ".cache", ".gradle", ".idea",
              "$recycle.bin", "appdata", ".npm", ".nuget", "bin", "obj", "dist", "build", ".next", "target"}


# A Lucide icon by file type, shown until (or instead of) the icon Windows draws.
_TYPE_ICONS = {
    "file-image": (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".svg", ".ico", ".heic", ".tif", ".tiff", ".psd"),
    "file-video-camera": (".mp4", ".mkv", ".mov", ".avi", ".webm", ".wmv", ".m4v"),
    "file-music": (".mp3", ".wav", ".flac", ".m4a", ".ogg", ".aac", ".wma"),
    "file-archive": (".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".iso"),
    "file-spreadsheet": (".xlsx", ".xls", ".csv", ".ods", ".tsv"),
    "file-code": (".py", ".js", ".ts", ".tsx", ".jsx", ".json", ".html", ".css", ".c", ".cpp", ".h", ".cs", ".java", ".go",
                  ".rs", ".rb", ".php", ".sh", ".ps1", ".bat", ".cmd", ".xml", ".yaml", ".yml", ".toml", ".sql", ".ipynb"),
    "presentation": (".pptx", ".ppt", ".odp", ".key"),
    "file-text": (".txt", ".md", ".pdf", ".doc", ".docx", ".rtf", ".odt", ".log"),
    "app-window": (".exe", ".msi", ".lnk", ".appref-ms"),
}
_BY_EXT = {ext: icon for icon, exts in _TYPE_ICONS.items() for ext in exts}


def icon_for(name: str) -> str:
    """The Lucide icon for a file's type."""
    return _BY_EXT.get(os.path.splitext(name)[1].lower(), "file")


@dataclass(frozen=True)
class Entry:
    name: str
    path: str
    is_dir: bool


def default_roots(home: Optional[Path] = None) -> List[Path]:
    home = home or Path(os.environ.get("USERPROFILE") or Path.home())
    names = ["Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"]
    roots = [home / n for n in names]
    try:
        roots += [p for p in home.iterdir() if p.is_dir() and p.name.lower().startswith("onedrive")]
    except OSError:
        pass
    return [r for r in roots if r.is_dir()]


def walk(roots: Iterable[Path], *, limit: int = MAX_ENTRIES, max_depth: int = MAX_DEPTH) -> List[Entry]:
    """Every file and folder under ``roots``, skipping hidden folders and build output, up to ``limit``."""
    out: List[Entry] = []
    stack: List[Tuple[str, int]] = [(str(r), 0) for r in roots]
    seen = set()
    while stack and len(out) < limit:
        folder, depth = stack.pop()
        key = os.path.normcase(folder)
        if key in seen:
            continue
        seen.add(key)
        try:
            with os.scandir(folder) as it:
                for e in it:
                    if e.name.startswith(".") or e.name.startswith("~$"):
                        continue
                    try:
                        is_dir = e.is_dir(follow_symlinks=False)
                    except OSError:
                        continue
                    out.append(Entry(e.name, e.path, is_dir))
                    if is_dir and depth < max_depth and e.name.lower() not in _SKIP_DIRS:
                        stack.append((e.path, depth + 1))
                    if len(out) >= limit:
                        break
        except OSError:
            continue
    return out


class FileIndex:
    def __init__(self, roots: Optional[List[Path]] = None) -> None:
        self.roots = roots
        self._entries: List[Entry] = []
        self._loaded_at = 0.0
        self._loading = False
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    @property
    def ready(self) -> bool:
        return self._loaded_at > 0

    @property
    def count(self) -> int:
        return len(self._entries)

    def set_roots(self, roots: Optional[List[Path]]) -> None:
        self.roots = roots
        self.refresh()

    def refresh(self, *, wait: bool = False) -> None:
        with self._lock:
            if self._loading:
                if wait and self._thread is not None:
                    self._thread.join()
                return
            self._loading = True

        def run() -> None:
            try:
                self._entries = walk(self.roots if self.roots else default_roots())
            finally:
                self._loaded_at = time.monotonic()
                self._loading = False

        if wait:
            run()
        else:
            self._thread = threading.Thread(target=run, name="quick-launch-files", daemon=True)
            self._thread.start()

    def search(self, query: str, limit: int = 8) -> List[Tuple[float, Entry]]:
        if not self._loading and time.monotonic() - self._loaded_at > REFRESH_SECONDS:
            self.refresh()
        q = query.strip()
        if not q:
            return []
        lowered = q.lower()
        # A cheap filter first: the name must hold the query or its first letter.
        first = lowered[0]
        candidates = [e for e in self._entries if first in e.name.lower()]
        ranked = fuzzy.rank(q, candidates, key=lambda e: e.name, limit=limit * 4, minimum=50)
        # Shorter paths (closer to the top of a folder) first among equals; folders slightly ahead.
        ranked.sort(key=lambda p: (-p[0] - (2 if p[1].is_dir else 0), len(p[1].path)))
        return ranked[:limit]
