"""Real icons for results: the ones Explorer and the Start menu show.

Windows draws an app's, a program's or a file type's icon through
``IShellItemImageFactory`` (ctypes, the ``native`` permission). Icons are
turned into small PNG data URLs on one background thread, kept in memory and
in the plugin's data folder, so a search never waits for one: a result shows
its fallback Lucide icon until its real one is ready.
"""

from __future__ import annotations

import base64
import hashlib
import queue
import struct
import sys
import threading
import zlib
from pathlib import Path
from typing import Callable, Dict, Optional, Tuple

SIZE = 48  # drawn at 24px, sharp on 200% displays


# ------------------------------------------------------------------ PNG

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


def data_url(png_bytes: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")


# ------------------------------------------------------------------ Windows

def shell_icon(parsing_name: str, size: int = SIZE) -> Optional[bytes]:
    """The icon Explorer shows for ``parsing_name`` (a path, or ``shell:AppsFolder\\<app id>``), as PNG bytes.

    Call it on a thread that has initialised COM (:class:`IconCache` does).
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


# ------------------------------------------------------------------ cache

class IconCache:
    """Icons by key, made on one background thread and saved in ``folder``.

    ``get(key, source)`` returns the data URL when it's ready, and otherwise
    queues ``source`` (what to ask Windows for) and returns None.
    """

    def __init__(self, folder: Optional[Path], extract: Callable[[str], Optional[bytes]] = shell_icon,
                 init: Callable[[], None] = _com_init) -> None:
        self.folder = folder
        self._extract = extract
        self._init = init
        self._icons: Dict[str, Optional[str]] = {}  # None: tried, Windows has none
        self._queued: set = set()
        self._queue: "queue.Queue[Tuple[str, str]]" = queue.Queue()
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    def _file(self, key: str) -> Optional[Path]:
        if self.folder is None:
            return None
        return self.folder / (hashlib.sha1(key.encode("utf-8")).hexdigest()[:20] + ".png")

    def get(self, key: str, source: Optional[str] = None) -> Optional[str]:
        with self._lock:
            if key in self._icons:
                return self._icons[key]
        cached = self._file(key)
        if cached is not None and cached.is_file():
            try:
                url = data_url(cached.read_bytes())
            except OSError:
                url = None
            if url:
                with self._lock:
                    self._icons[key] = url
                return url
        self.request(key, source or key)
        return None

    def request(self, key: str, source: str) -> None:
        with self._lock:
            if key in self._icons or key in self._queued:
                return
            self._queued.add(key)
        self._queue.put((key, source))
        self._start()

    def _start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._run, name="quick-launch-icons", daemon=True)
            self._thread.start()

    def _run(self) -> None:
        try:
            self._init()
        except Exception:  # noqa: BLE001 - without COM every icon falls back to Lucide
            pass
        while True:
            try:
                key, source = self._queue.get(timeout=30)
            except queue.Empty:
                with self._lock:  # idle: the thread ends, and starts again when needed
                    if self._queue.empty():
                        self._thread = None
                        return
                continue
            try:
                data = self._extract(source)
            except Exception:  # noqa: BLE001 - one broken icon must not stop the rest
                data = None
            url = data_url(data) if data else None
            with self._lock:
                self._icons[key] = url
                self._queued.discard(key)
            target = self._file(key)
            if data and target is not None:
                try:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
                except OSError:
                    pass

    def wait(self, timeout: float = 5.0) -> None:
        """Until everything queued is done (for tests)."""
        import time
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            with self._lock:
                if not self._queued:
                    return
            time.sleep(0.01)
