"""What Space Finder asks Windows: drives, the Recycle Bin, whether a file is open, and where the temp and
Downloads folders are.

The Recycle Bin is reached through the shell's own file operation (``SHFileOperationW`` with
``FOF_ALLOWUNDO``) over ctypes, which needs the plugin's ``native`` permission. That is the call File
Explorer's Delete uses, so items can be put back from the Recycle Bin as usual. Before anything is handed to
the shell, :func:`recycle_problem` checks that it can really go to the Recycle Bin on its drive (a fixed
drive, the Recycle Bin turned on, the item not bigger than it), because Windows would otherwise delete it
for good. ``FOF_WANTNUKEWARNING`` stays on as a last guard: if Windows still can't recycle something, it asks
the user instead of deleting it.

Tests replace :data:`recycler` (and the drive helpers) so nothing real is touched.
"""

from __future__ import annotations

import os
import re
import shutil
import sys
import threading
from typing import Callable, Dict, Iterable, List, Optional, Tuple

IS_WINDOWS = sys.platform == "win32"

DRIVE_KINDS = {0: "unknown", 1: "unavailable", 2: "removable", 3: "fixed", 4: "network", 5: "CD/DVD", 6: "RAM disk"}

_ctypes_lock = threading.Lock()
_dlls: Dict[str, object] = {}


def _dll(name: str):
    import ctypes

    with _ctypes_lock:
        lib = _dlls.get(name)
        if lib is None:
            lib = _dlls[name] = ctypes.WinDLL(name, use_last_error=True)
        return lib


# ------------------------------------------------------------------ drives


def list_drives() -> List[str]:
    """Drive roots ("C:\\", "D:\\" ...)."""
    if hasattr(os, "listdrives"):
        try:
            return sorted(os.listdrives())
        except OSError:
            pass
    if not IS_WINDOWS:
        return ["/"]
    return [f"{c}:\\" for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ" if os.path.exists(f"{c}:\\")]


def drive_kind(root: str) -> str:
    """fixed, removable, network, CD/DVD, RAM disk, unavailable or unknown."""
    if not IS_WINDOWS:
        return "fixed"
    try:
        return DRIVE_KINDS.get(_dll("kernel32").GetDriveTypeW(root), "unknown")
    except (OSError, AttributeError, PermissionError):
        return "unknown"


def volume_label(root: str) -> Tuple[str, str]:
    """(label, file system), e.g. ("Windows", "NTFS"); empty strings when Windows doesn't say."""
    if not IS_WINDOWS:
        return "", ""
    import ctypes

    label = ctypes.create_unicode_buffer(261)
    fs = ctypes.create_unicode_buffer(261)
    try:
        ok = _dll("kernel32").GetVolumeInformationW(root, label, 261, None, None, None, fs, 261)
    except (OSError, PermissionError):
        return "", ""
    return (label.value, fs.value) if ok else ("", "")


def disk_usage(root: str, timeout: float = 5.0) -> Optional[Tuple[int, int, int]]:
    """(total, used, free) bytes, or None when the drive has no disc or doesn't answer in ``timeout``
    seconds (a network drive that is offline, say)."""
    out: list = []

    def run() -> None:
        try:
            out.append(shutil.disk_usage(root))
        except OSError:
            out.append(None)

    t = threading.Thread(target=run, daemon=True, name="space-finder-disk-usage")
    t.start()
    t.join(timeout)
    if not out or out[0] is None:
        return None
    u = out[0]
    return u.total, u.used, u.free


def system_drive() -> str:
    return (os.environ.get("SystemDrive") or "C:").rstrip("\\/") + "\\"


# ------------------------------------------------------------------ the Recycle Bin


def recycle_bin_size(root: Optional[str] = None) -> Optional[Tuple[int, int]]:
    """(bytes, items) in the Recycle Bin of one drive, or of every drive when ``root`` is None."""
    if not IS_WINDOWS:
        return None
    import ctypes
    from ctypes import wintypes

    class SHQUERYRBINFO(ctypes.Structure):
        _pack_ = 1 if ctypes.sizeof(ctypes.c_void_p) == 4 else 8
        _fields_ = [("cbSize", wintypes.DWORD), ("i64Size", ctypes.c_longlong), ("i64NumItems", ctypes.c_longlong)]

    info = SHQUERYRBINFO()
    info.cbSize = ctypes.sizeof(SHQUERYRBINFO)
    try:
        fn = _dll("shell32").SHQueryRecycleBinW
        fn.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(SHQUERYRBINFO)]
        fn.restype = ctypes.c_long
        hr = fn(root, ctypes.byref(info))
    except (OSError, PermissionError):
        return None
    if hr != 0:
        return None
    return int(info.i64Size), int(info.i64NumItems)


def _reg_value(path: str, name: str, hive=None):
    try:
        import winreg
    except ImportError:
        return None
    try:
        with winreg.OpenKey(hive if hive is not None else winreg.HKEY_CURRENT_USER, path) as key:
            value, kind = winreg.QueryValueEx(key, name)
    except OSError:
        return None
    if kind == winreg.REG_EXPAND_SZ and isinstance(value, str):
        value = os.path.expandvars(value)
    return value


def _volume_guid(root: str) -> Optional[str]:
    if not IS_WINDOWS:
        return None
    import ctypes

    buf = ctypes.create_unicode_buffer(64)
    try:
        ok = _dll("kernel32").GetVolumeNameForVolumeMountPointW(root, buf, 64)
    except (OSError, PermissionError):
        return None
    m = re.search(r"\{[0-9A-Fa-f-]+\}", buf.value) if ok else None
    return m.group(0) if m else None


_BITBUCKET = r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket"


def recycle_bin_settings(root: str) -> Tuple[bool, Optional[int]]:
    """(turned on, its size limit in bytes or None when unknown) for the Recycle Bin of ``root``'s drive."""
    if _reg_value(r"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer", "NoRecycleFiles") == 1:
        return False, None
    guid = _volume_guid(root)
    keys = [f"{_BITBUCKET}\\Volume\\{guid}"] if guid else []
    keys.append(_BITBUCKET)
    for key in keys:
        if _reg_value(key, "NukeOnDelete") == 1:
            return False, None
    for key in keys:
        mb = _reg_value(key, "MaxCapacity")
        if isinstance(mb, int) and mb > 0:
            return True, mb * 1024 * 1024
    return True, None


def drive_root(path: str) -> str:
    drive, _ = os.path.splitdrive(os.path.abspath(path))
    return drive.rstrip("\\/") + "\\" if drive else os.sep


def recycle_problem(path: str, size: int) -> Optional[str]:
    """Why ``path`` (``size`` bytes) can't go to the Recycle Bin, or None when it can."""
    root = drive_root(path)
    if root.startswith("\\\\"):
        return "network folders have no Recycle Bin"
    kind = drive_kind(root)
    if kind != "fixed":
        return f"{root.rstrip(chr(92))} is a {kind} drive, which has no Recycle Bin"
    on, limit = recycle_bin_settings(root)
    if not on:
        return f"the Recycle Bin is turned off for {root.rstrip(chr(92))}"
    if limit is not None and size > limit:
        from .scanner import human

        return f"it is bigger than the Recycle Bin on {root.rstrip(chr(92))} ({human(limit)})"
    return None


# SHFileOperationW
FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040
FOF_NOCONFIRMMKDIR = 0x0200
FOF_NOERRORUI = 0x0400
FOF_NO_CONNECTED_ELEMENTS = 0x2000
FOF_WANTNUKEWARNING = 0x4000
RECYCLE_FLAGS = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR
                 | FOF_NO_CONNECTED_ELEMENTS | FOF_WANTNUKEWARNING)
BATCH = 64

_ERRORS = {
    2: "not found", 3: "not found", 5: "access denied", 32: "in use by another program",
    33: "in use by another program", 0x71: "the same file was given twice", 0x75: "cancelled",
    0x78: "access denied", 0x79: "the path is too long", 0x7C: "not found", 0x402: "not found",
    0x4C7: "cancelled", 0x10000: "Windows couldn't move it",
}


def double_null(paths: Iterable[str]) -> bytes:
    """``pFrom`` for SHFileOperationW: the paths, each ending in NUL, then one more NUL (UTF-16)."""
    return ("".join(p + "\0" for p in paths) + "\0").encode("utf-16-le")


def _shell_delete(paths: List[str]) -> Tuple[int, bool]:
    """One SHFileOperationW call sending ``paths`` to the Recycle Bin: (result code, anything aborted)."""
    import ctypes
    from ctypes import wintypes

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _pack_ = 1 if ctypes.sizeof(ctypes.c_void_p) == 4 else 8
        _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", ctypes.c_void_p),
                    ("pTo", ctypes.c_void_p), ("fFlags", wintypes.WORD), ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", wintypes.LPVOID), ("lpszProgressTitle", wintypes.LPCWSTR)]

    data = double_null(paths)
    buf = ctypes.create_string_buffer(data, len(data))
    op = SHFILEOPSTRUCTW()
    op.hwnd = None
    op.wFunc = FO_DELETE
    op.pFrom = ctypes.addressof(buf)
    op.pTo = None
    op.fFlags = RECYCLE_FLAGS
    fn = _dll("shell32").SHFileOperationW
    fn.argtypes = [ctypes.POINTER(SHFILEOPSTRUCTW)]
    fn.restype = ctypes.c_int
    ole32 = _dll("ole32")
    hr = ole32.CoInitializeEx(None, 0x2 | 0x4)  # apartment-threaded, no OLE1 DDE: what the shell expects
    try:
        code = fn(ctypes.byref(op))
    finally:
        if hr in (0, 1):  # S_OK, S_FALSE: balance it; RPC_E_CHANGED_MODE: the thread was set up already
            ole32.CoUninitialize()
    return int(code), bool(op.fAnyOperationsAborted)


def explain(code: int, aborted: bool) -> str:
    if code in _ERRORS:
        return _ERRORS[code]
    if aborted:
        return "cancelled"
    return f"Windows couldn't move it (error 0x{code:X})"


_recycle_lock = threading.Lock()


def send_to_recycle_bin(paths: List[str], exists: Callable[[str], bool] = os.path.lexists) -> Dict[str, Optional[str]]:
    """Send full paths to the Recycle Bin. Returns {path: None if it went, else why not}.

    Paths go in batches; whatever is still there after a batch is tried once more on its own, so one file
    in use doesn't hold back the rest."""
    if not IS_WINDOWS:
        return {p: "the Recycle Bin is only on Windows" for p in paths}
    results: Dict[str, Optional[str]] = {}
    with _recycle_lock:  # one shell operation at a time
        for i in range(0, len(paths), BATCH):
            chunk = paths[i:i + BATCH]
            code, aborted = _shell_delete(chunk)
            left = [p for p in chunk if exists(p)]
            for p in chunk:
                if p not in left:
                    results[p] = None
            for p in left:
                if len(chunk) > 1:
                    code, aborted = _shell_delete([p])
                results[p] = None if not exists(p) else explain(code, aborted)
    return results


recycler: Callable[[List[str]], Dict[str, Optional[str]]] = send_to_recycle_bin
"""What actually sends paths to the Recycle Bin; tests swap it for a fake."""


def open_recycle_bin() -> None:
    """Show the Recycle Bin in File Explorer."""
    if IS_WINDOWS:
        _dll("shell32").ShellExecuteW(None, "open", "shell:RecycleBinFolder", None, None, 1)


# ------------------------------------------------------------------ files in use


GENERIC_DELETE = 0x00010000
FILE_READ_ATTRIBUTES = 0x0080
OPEN_EXISTING = 3
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000


def file_in_use(path: str) -> bool:
    """True when a program has ``path`` open (or it can't be opened to move at all).

    Opens it for deleting while sharing nothing: Windows refuses that while any other program holds the file,
    and it reads none of it (OneDrive files aren't downloaded)."""
    if not IS_WINDOWS:
        return False
    import ctypes
    from ctypes import wintypes

    k32 = _dll("kernel32")
    k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
                                wintypes.DWORD, wintypes.HANDLE]
    k32.CreateFileW.restype = wintypes.HANDLE
    handle = k32.CreateFileW(path, GENERIC_DELETE | FILE_READ_ATTRIBUTES, 0, None, OPEN_EXISTING,
                             FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, None)
    if handle in (None, wintypes.HANDLE(-1).value, -1):
        return ctypes.get_last_error() not in (2, 3)  # gone already: not in use
    k32.CloseHandle(handle)
    return False


# ------------------------------------------------------------------ the user's folders


def user_temp_dir() -> Optional[str]:
    """The user's own temp folder (not the plugin's: Llama Run points TEMP into the plugin's data folder)."""
    candidates = [_reg_value("Environment", "TEMP"), _reg_value("Environment", "TMP")]
    local = os.environ.get("LOCALAPPDATA")
    if local:
        candidates.append(os.path.join(local, "Temp"))
    profile = os.environ.get("USERPROFILE")
    if profile:
        candidates.append(os.path.join(profile, "AppData", "Local", "Temp"))
    for c in candidates:
        if isinstance(c, str) and c and "%" not in c and os.path.isdir(c):
            return os.path.abspath(c)
    return None


_DOWNLOADS_GUID = "{374DE290-123F-4565-9164-39C4925E467B}"


def downloads_dir() -> Optional[str]:
    """The user's Downloads folder, wherever they moved it."""
    for key in (r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders"):
        value = _reg_value(key, _DOWNLOADS_GUID)
        if isinstance(value, str) and "%" not in value and os.path.isdir(value):
            return os.path.abspath(value)
    profile = os.environ.get("USERPROFILE") or os.path.expanduser("~")
    path = os.path.join(profile, "Downloads")
    return path if os.path.isdir(path) else None


def user_profile() -> str:
    return os.path.abspath(os.environ.get("USERPROFILE") or os.path.expanduser("~"))
