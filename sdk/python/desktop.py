"""Llama Run's own Windows calls, run by the app itself (src/main/desktop.ts), never by a plugin.

Plugins used to make these calls through ctypes (the ``native`` permission), which no other permission can
limit. Now they ask Llama Run (llamarun.app), which checks who asked (the user, the model or the plugin on its
own) and then has this helper do it: open windows (list, bring to the front), the clipboard (honouring the
marks password managers put on private text), pasting, emptying the Recycle Bin and the icons Explorer shows.

One JSON request per line on stdin, ``{"id", "method", "params"}``; one reply per line on stdout, ``{"id",
"result"}`` or ``{"id", "error"}``. Icons are drawn on a thread of their own (COM), so a slow icon never holds
up a clipboard read. It ends when stdin closes.
"""

from __future__ import annotations

import base64
import ctypes
import json
import os
import queue
import struct
import sys
import threading
import zlib
from ctypes import wintypes
from dataclasses import asdict, dataclass
from typing import Any, Callable, Dict, List, Optional

_IS_WINDOWS = sys.platform == "win32"


@dataclass(frozen=True)
class Window:
    hwnd: int
    title: str
    process: str  # "chrome.exe"
    path: str = ""  # the program's full path, for its icon


def _dlls():
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    return user32, kernel32


# ------------------------------------------------------------------ windows

_GW_OWNER = 4
_GWL_EXSTYLE = -20
_WS_EX_TOOLWINDOW = 0x00000080
_WS_EX_APPWINDOW = 0x00040000
_DWMWA_CLOAKED = 14
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_SW_RESTORE = 9
_VK_MENU = 0x12
_KEYEVENTF_KEYUP = 0x0002


def _process_path(kernel32, user32, hwnd) -> str:
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not handle:
        return ""
    try:
        size = wintypes.DWORD(1024)
        buf = ctypes.create_unicode_buffer(size.value)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return buf.value
        return ""
    finally:
        kernel32.CloseHandle(handle)


def list_windows(skip_pid: Optional[int] = None) -> List[Window]:
    """Top-level windows the taskbar would show, front-most first."""
    if not _IS_WINDOWS:
        return []
    user32, kernel32 = _dlls()
    user32.GetWindowLongW.restype = ctypes.c_long
    try:
        dwmapi = ctypes.WinDLL("dwmapi")
    except OSError:
        dwmapi = None
    found: List[Window] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd) or user32.GetWindow(hwnd, _GW_OWNER):
            return True
        ex = user32.GetWindowLongW(hwnd, _GWL_EXSTYLE)
        if ex & _WS_EX_TOOLWINDOW and not ex & _WS_EX_APPWINDOW:
            return True
        if dwmapi is not None:
            cloaked = wintypes.DWORD()
            dwmapi.DwmGetWindowAttribute(hwnd, _DWMWA_CLOAKED, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
            if cloaked.value:
                return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        if skip_pid is not None:
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value == skip_pid:
                return True
        path = _process_path(kernel32, user32, hwnd)
        found.append(Window(int(hwnd), buf.value, os.path.basename(path), path))
        return True

    user32.EnumWindows(each, 0)
    return [w for w in found if w.title not in ("Program Manager", "Windows Input Experience")]


def focus_window(hwnd: int) -> bool:
    """Bring a window to the front (restoring it if minimised)."""
    if not _IS_WINDOWS:
        return False
    user32, _ = _dlls()
    h = wintypes.HWND(hwnd)
    if not user32.IsWindow(h):
        return False
    if user32.IsIconic(h):
        user32.ShowWindow(h, _SW_RESTORE)
    # Windows only lets the foreground app hand the foreground on; a tap of Alt lifts that lock.
    user32.keybd_event(_VK_MENU, 0, 0, 0)
    user32.keybd_event(_VK_MENU, 0, _KEYEVENTF_KEYUP, 0)
    if not user32.SetForegroundWindow(h):
        user32.SwitchToThisWindow(h, True)
    return True


def close_window(hwnd: int) -> bool:
    if not _IS_WINDOWS:
        return False
    user32, _ = _dlls()
    WM_CLOSE = 0x0010
    return bool(user32.PostMessageW(wintypes.HWND(hwnd), WM_CLOSE, 0, 0))


# ------------------------------------------------------------------ clipboard

_CF_UNICODETEXT = 13
_GMEM_MOVEABLE = 0x0002


def _clipboard_api():
    user32, kernel32 = _dlls()
    user32.GetClipboardData.restype = wintypes.HANDLE
    user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
    user32.SetClipboardData.restype = wintypes.HANDLE
    user32.OpenClipboard.argtypes = [wintypes.HWND]
    user32.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
    user32.RegisterClipboardFormatW.restype = wintypes.UINT
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
    return user32, kernel32


def clipboard_sequence() -> int:
    """Changes whenever anything is copied; cheap to poll."""
    if not _IS_WINDOWS:
        return 0
    user32, _ = _dlls()
    return int(user32.GetClipboardSequenceNumber())


def _open(user32) -> bool:
    import time
    for _ in range(10):  # another app may hold it for a moment
        if user32.OpenClipboard(None):
            return True
        time.sleep(0.02)
    return False


def read_clipboard_text(*, respect_private: bool = True) -> Optional[str]:
    """The clipboard's text, or None (no text, or an app such as a password manager marked it private)."""
    if not _IS_WINDOWS:
        return None
    user32, kernel32 = _clipboard_api()
    if respect_private:
        for name in ("ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore", "CanIncludeInClipboardHistory"):
            fmt = user32.RegisterClipboardFormatW(name)
            if fmt and user32.IsClipboardFormatAvailable(fmt):
                if name != "CanIncludeInClipboardHistory":
                    return None
                # CanIncludeInClipboardHistory = 0 means "keep out of history".
                if not _open(user32):
                    return None
                try:
                    h = user32.GetClipboardData(fmt)
                    p = kernel32.GlobalLock(h) if h else None
                    allowed = True
                    if p:
                        allowed = ctypes.c_uint32.from_address(p).value != 0
                        kernel32.GlobalUnlock(h)
                finally:
                    user32.CloseClipboard()
                if not allowed:
                    return None
    if not user32.IsClipboardFormatAvailable(_CF_UNICODETEXT):
        return None
    if not _open(user32):
        return None
    try:
        h = user32.GetClipboardData(_CF_UNICODETEXT)
        if not h:
            return None
        p = kernel32.GlobalLock(h)
        if not p:
            return None
        try:
            return ctypes.wstring_at(p)
        finally:
            kernel32.GlobalUnlock(h)
    finally:
        user32.CloseClipboard()


def write_clipboard_text(text: str) -> bool:
    if not _IS_WINDOWS:
        return False
    user32, kernel32 = _clipboard_api()
    data = ctypes.create_unicode_buffer(text)
    size = ctypes.sizeof(data)
    h = kernel32.GlobalAlloc(_GMEM_MOVEABLE, size)
    if not h:
        return False
    p = kernel32.GlobalLock(h)
    ctypes.memmove(p, data, size)
    kernel32.GlobalUnlock(h)
    if not _open(user32):
        kernel32.GlobalFree(h)
        return False
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(_CF_UNICODETEXT, h):
            kernel32.GlobalFree(h)
            return False
        return True  # the clipboard owns the memory now
    finally:
        user32.CloseClipboard()


# ------------------------------------------------------------------ recycle bin and paste

def empty_recycle_bin() -> None:
    shell32 = ctypes.WinDLL("shell32")
    shell32.SHEmptyRecycleBinW(None, None, 0)  # Windows asks the user first


def send_paste() -> None:
    """Press Ctrl+V in whatever window has focus."""
    if not _IS_WINDOWS:
        return
    user32, _ = _dlls()
    VK_CONTROL, VK_V = 0x11, 0x56
    user32.keybd_event(VK_CONTROL, 0, 0, 0)
    user32.keybd_event(VK_V, 0, 0, 0)
    user32.keybd_event(VK_V, 0, _KEYEVENTF_KEYUP, 0)
    user32.keybd_event(VK_CONTROL, 0, _KEYEVENTF_KEYUP, 0)


# ------------------------------------------------------------------ icons

def png(width: int, height: int, bgra: bytes) -> bytes:
    """Encode straight (not premultiplied) BGRA pixels, top row first, as a PNG."""
    rows = bytearray()
    stride = width * 4
    for y in range(height):
        row = bytearray(bgra[y * stride:(y + 1) * stride])
        row[0::4], row[2::4] = row[2::4], row[0::4]  # BGRA -> RGBA
        rows += b"\x00" + row

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b"")


def unpremultiply(bgra: bytes) -> bytes:
    """Windows hands back premultiplied alpha; an icon without any alpha is made opaque."""
    px = bytearray(bgra)
    alphas = px[3::4]
    if not any(alphas):
        px[3::4] = b"\xff" * len(alphas)
        return bytes(px)
    for i in range(0, len(px), 4):
        a = px[i + 3]
        if 0 < a < 255:
            px[i] = min(255, px[i] * 255 // a)
            px[i + 1] = min(255, px[i + 1] * 255 // a)
            px[i + 2] = min(255, px[i + 2] * 255 // a)
    return bytes(px)


def shell_icon(parsing_name: str, size: int = 48) -> Optional[bytes]:
    """The icon Explorer shows for ``parsing_name`` (a path, or ``shell:AppsFolder\\<app id>``), as PNG bytes.

    Call it on a thread that has initialised COM (the icon thread below does).
    """
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    class GUID(ctypes.Structure):
        _fields_ = [("a", ctypes.c_uint32), ("b", ctypes.c_uint16), ("c", ctypes.c_uint16), ("d", ctypes.c_ubyte * 8)]

    class SIZE_(ctypes.Structure):
        _fields_ = [("cx", ctypes.c_long), ("cy", ctypes.c_long)]

    class BITMAP(ctypes.Structure):
        _fields_ = [("bmType", ctypes.c_long), ("bmWidth", ctypes.c_long), ("bmHeight", ctypes.c_long),
                    ("bmWidthBytes", ctypes.c_long), ("bmPlanes", ctypes.c_ushort), ("bmBitsPixel", ctypes.c_ushort),
                    ("bmBits", ctypes.c_void_p)]

    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_long), ("biHeight", ctypes.c_long),
                    ("biPlanes", ctypes.c_ushort), ("biBitCount", ctypes.c_ushort), ("biCompression", ctypes.c_uint32),
                    ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_long), ("biYPelsPerMeter", ctypes.c_long),
                    ("biClrUsed", ctypes.c_uint32), ("biClrImportant", ctypes.c_uint32)]

    # IShellItemImageFactory {bcc18b79-ba16-442f-80c4-8a59c30c463b}
    iid = GUID(0xBCC18B79, 0xBA16, 0x442F, (ctypes.c_ubyte * 8)(0x80, 0xC4, 0x8A, 0x59, 0xC3, 0x0C, 0x46, 0x3B))
    shell32, gdi32, user32 = ctypes.WinDLL("shell32"), ctypes.WinDLL("gdi32"), ctypes.WinDLL("user32")
    shell32.SHCreateItemFromParsingName.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
    shell32.SHCreateItemFromParsingName.restype = ctypes.c_long
    gdi32.GetObjectW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p]
    gdi32.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, ctypes.c_uint, ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint]
    gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
    user32.GetDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]

    factory = ctypes.c_void_p()
    if shell32.SHCreateItemFromParsingName(parsing_name, None, ctypes.byref(iid), ctypes.byref(factory)) != 0 or not factory:
        return None
    vtable = ctypes.cast(ctypes.cast(factory, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
    release = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtable[2])
    get_image = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, SIZE_, ctypes.c_int, ctypes.POINTER(wintypes.HBITMAP))(vtable[3])
    hbm = wintypes.HBITMAP()
    try:
        SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY = 0x1, 0x4
        if get_image(factory, SIZE_(size, size), SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK, ctypes.byref(hbm)) != 0 or not hbm:
            return None
    finally:
        release(factory)
    try:
        bm = BITMAP()
        gdi32.GetObjectW(hbm, ctypes.sizeof(bm), ctypes.byref(bm))
        w, h = bm.bmWidth, abs(bm.bmHeight)
        if not 0 < w <= 256 or not 0 < h <= 256:
            return None
        info = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
        buf = (ctypes.c_ubyte * (w * h * 4))()
        dc = user32.GetDC(None)
        try:
            if not gdi32.GetDIBits(dc, hbm, 0, h, buf, ctypes.byref(info), 0):
                return None
        finally:
            user32.ReleaseDC(None, dc)
        return png(w, h, unpremultiply(bytes(buf)))
    finally:
        gdi32.DeleteObject(hbm)


def _com_init() -> None:
    if sys.platform == "win32":
        import ctypes
        ctypes.WinDLL("ole32").CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED


# ------------------------------------------------------------------ the requests

def _icon(params: Dict[str, Any]) -> Optional[str]:
    data = shell_icon(str(params["target"]), max(16, min(256, int(params.get("size") or 48))))
    return base64.b64encode(data).decode("ascii") if data else None


METHODS: Dict[str, Callable[[Dict[str, Any]], Any]] = {
    "list_windows": lambda p: [asdict(w) for w in list_windows(skip_pid=p.get("skip_pid"))],
    "focus_window": lambda p: focus_window(int(p["hwnd"])),
    "clipboard_sequence": lambda p: clipboard_sequence(),
    "clipboard_read": lambda p: read_clipboard_text(),
    "clipboard_write": lambda p: write_clipboard_text(str(p["text"])),
    "send_paste": lambda p: send_paste(),
    "empty_recycle_bin": lambda p: empty_recycle_bin(),
    "shell_icon": _icon,
}

_out = threading.Lock()


def _reply(message: Dict[str, Any]) -> None:
    line = json.dumps(message, ensure_ascii=False)
    with _out:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _handle(request: Dict[str, Any]) -> None:
    rid = request.get("id")
    try:
        method = METHODS[str(request.get("method"))]
        _reply({"id": rid, "result": method(request.get("params") or {})})
    except Exception as exc:  # noqa: BLE001 - every failure goes back to the caller
        _reply({"id": rid, "error": f"{type(exc).__name__}: {exc}"})


def _icons(jobs: "queue.Queue[Optional[Dict[str, Any]]]") -> None:
    if _IS_WINDOWS:
        try:
            ctypes.WinDLL("ole32").CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
        except Exception:  # noqa: BLE001 - without COM no icon is drawn
            pass
    while True:
        job = jobs.get()
        if job is None:
            return
        _handle(job)


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    jobs: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
    icons = threading.Thread(target=_icons, args=(jobs,), name="icons", daemon=True)
    icons.start()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if request.get("method") == "shell_icon":
            jobs.put(request)
        else:
            _handle(request)
    jobs.put(None)
    icons.join(timeout=10)


if __name__ == "__main__":
    main()
