"""Finding the images a job works on, and naming and writing the files it makes.

Originals are never written over unless a job is told to replace them: new files get a suffix or go to
another folder, and a name that is already taken gets " (2)", " (3)"… The name is claimed by creating the
file before anything is written into it, so two images of one batch can't end up with the same name.
"""

from __future__ import annotations

import glob
import os
import re
import urllib.parse
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple, Union

#: What a folder scan picks up. A file named on its own is tried whatever its extension.
IMAGE_EXTS = {
    ".jpg", ".jpeg", ".jpe", ".jfif", ".png", ".apng", ".webp", ".avif", ".gif", ".bmp", ".dib", ".tif", ".tiff",
    ".ico", ".heic", ".heif", ".tga", ".jp2", ".j2k", ".qoi", ".ppm", ".pgm", ".pbm", ".pcx", ".psd", ".dds",
}
_MAGIC = re.compile(r"[*?\[]")
_BAD_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}


@dataclass(frozen=True)
class Source:
    """One image to work on. ``root`` is the folder it was found under (the file's own folder when it was named
    directly), so a job writing to another folder can keep the same subfolders."""

    path: Path
    root: Path


def same(a: Union[str, Path], b: Union[str, Path]) -> bool:
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def clean(raw: str) -> str:
    """A path as people paste it: quotes from Explorer's "Copy as path", file:// links, spaces around it."""
    text = str(raw or "").strip().strip('"').strip("'").strip()
    if text.lower().startswith("file:"):
        text = urllib.parse.unquote(urllib.parse.urlparse(text).path)
        if re.match(r"^/[A-Za-z]:", text):
            text = text[1:]
    return text


def expand(raw: str) -> Path:
    return Path(os.path.expandvars(os.path.expanduser(clean(raw))))


def resolve(raw: str) -> Path:
    """An absolute path. Relative ones are taken from the user's home folder (or OneDrive, where Windows keeps
    Pictures and Desktop for many people), so "Pictures\\Trip" works."""
    path = expand(raw)
    if path.is_absolute():
        return path
    home = Path.home()
    for base in (home, home / "OneDrive"):
        if (base / path).exists():
            return base / path
    return home / path


def is_image_name(path: Path) -> bool:
    return path.suffix.lower() in IMAGE_EXTS and not path.name.startswith((".", "~$"))


def natural_key(path: Path):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", str(path))]


def as_list(paths: Union[str, Sequence[str], None]) -> List[str]:
    """Paths from a tool call or the panel: a list, or one string with a path per line."""
    if paths is None:
        return []
    if isinstance(paths, (str, bytes)):
        paths = [paths if isinstance(paths, str) else paths.decode()]
    out: List[str] = []
    for item in paths:
        out.extend(line for line in str(item).splitlines() if line.strip())
    return out


def under(path: Path, folder: Path) -> bool:
    p, f = os.path.normcase(os.path.abspath(path)), os.path.normcase(os.path.abspath(folder))
    return p == f or p.startswith(f.rstrip("\\/") + os.sep)


def _scan(folder: Path, recursive: bool, skip: Sequence[Path]) -> Iterable[Path]:
    if recursive:
        for here, dirs, names in os.walk(folder):
            base = Path(here)
            dirs[:] = [d for d in dirs if not d.startswith(".") and not any(under(base / d, s) for s in skip)]
            for name in names:
                if is_image_name(base / name):
                    yield base / name
    else:
        with os.scandir(folder) as entries:
            for entry in entries:
                if entry.is_file() and is_image_name(Path(entry.path)):
                    yield Path(entry.path)


def _glob_root(pattern: Path) -> Path:
    parts = []
    for part in pattern.parts:
        if _MAGIC.search(part):
            break
        parts.append(part)
    return Path(*parts) if parts else Path.home()


def collect(paths: Union[str, Sequence[str], None], *, recursive: bool = False,
            output_folder: str = "") -> Tuple[List[Source], List[dict]]:
    """The images that ``paths`` name: files, folders (their images; subfolders too with ``recursive``) and
    glob patterns like ``C:\\Photos\\**\\*.jpg``. Returns them in natural order, once each, with the names
    that matched nothing. Files already inside the job's output folder are left out, so running a job
    twice doesn't work on its own results."""
    sources: List[Source] = []
    missing: List[dict] = []
    seen = set()

    def outputs_of(root: Path) -> List[Path]:
        if not output_folder:
            return []
        out = expand(output_folder)
        return [out if out.is_absolute() else root / out]

    def add(path: Path, root: Path) -> None:
        key = os.path.normcase(os.path.abspath(path))
        if key not in seen:
            seen.add(key)
            sources.append(Source(Path(os.path.abspath(path)), Path(os.path.abspath(root))))

    for raw in as_list(paths):
        path = resolve(raw)
        if path.is_file():
            add(path, path.parent)
        elif path.is_dir():
            found = sorted(_scan(path, recursive, outputs_of(path)), key=natural_key)
            if not found:
                missing.append({"path": str(path), "reason": "no images in this folder" + ("" if recursive else " (subfolders weren't searched)")})
            for f in found:
                add(f, path)
        elif _MAGIC.search(str(path)):
            root = _glob_root(path)
            skip = outputs_of(root)
            found = []
            for match in glob.glob(str(path), recursive=True):
                m = Path(match)
                if any(under(m, s) for s in skip):
                    continue
                if m.is_file() and is_image_name(m):
                    found.append(m)
                elif m.is_dir():
                    found.extend(_scan(m, recursive, skip))
            if not found:
                missing.append({"path": str(raw), "reason": "nothing matches"})
            for f in sorted(found, key=natural_key):
                add(f, root)
        else:
            missing.append({"path": str(path), "reason": "not found"})
    return sources, missing


@dataclass
class Output:
    """Where a job's new files go. ``suffix`` None means the job's own (``default_suffix``), which is only added
    next to the originals: in an output folder files keep their names."""

    folder: str = ""
    suffix: Optional[str] = None
    replace: bool = False
    default_suffix: str = ""

    def folder_for(self, src: Source) -> Path:
        if not self.folder or self.replace:
            return src.path.parent
        base = expand(self.folder)
        if not base.is_absolute():
            base = src.root / base
        try:
            rel = src.path.parent.relative_to(src.root)
        except ValueError:
            rel = Path()
        return base / rel

    def target(self, src: Source, ext: str, stem: Optional[str] = None) -> Path:
        stem = src.path.stem if stem is None else stem
        if self.replace:
            return src.path if ext.lower() == src.path.suffix.lower() else src.path.with_suffix(ext)
        if self.folder:
            suffix = self.suffix or ""
        else:
            suffix = self.default_suffix if self.suffix is None else self.suffix
        return self.folder_for(src) / f"{safe_name(stem + suffix)}{ext}"


def safe_name(name: str) -> str:
    """A file name Windows accepts (no extension handling)."""
    text = _BAD_NAME.sub("-", name).strip().rstrip(". ")
    if not text:
        text = "image"
    if text.split(".")[0].lower() in _RESERVED:
        text += "_"
    return text


def numbered(path: Path, n: int) -> Path:
    return path if n <= 1 else path.with_name(f"{path.stem} ({n}){path.suffix}")


def reserve(path: Path) -> Path:
    """Claim the first free name of ``path``, ``path (2)``, ``path (3)``… by creating it empty."""
    path.parent.mkdir(parents=True, exist_ok=True)
    n = 1
    while True:
        candidate = numbered(path, n)
        try:
            with open(candidate, "xb"):
                pass
            return candidate
        except FileExistsError:
            n += 1


def write(data: bytes, target: Path) -> None:
    """Write ``data`` to ``target`` in one step: a half-written file never takes its place."""
    tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex[:8]}.part")
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def discard(path: Path) -> None:
    """Remove a name claimed with :func:`reserve` that nothing was written to."""
    try:
        if path.exists() and path.stat().st_size == 0:
            os.remove(path)
    except OSError:
        pass


def human(n: float) -> str:
    n = float(n)
    if n < 1024:
        return f"{int(n)} bytes"
    if n < 1024 ** 2:
        return f"{n / 1024:.0f} KB"
    if n < 1024 ** 3:
        return f"{n / 1024 ** 2:.1f} MB"
    return f"{n / 1024 ** 3:.2f} GB"
