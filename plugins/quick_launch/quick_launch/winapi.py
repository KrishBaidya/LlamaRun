"""The few Windows calls the launcher needs, through ctypes (the ``native`` permission).

Open windows (to switch between them), the clipboard (history and copying
results) and the lock/sleep calls. Everything is looked up on first use, so
importing this module does nothing on its own.
"""

from __future__ import annotations

import ctypes
import os
import sys
from ctypes import wintypes
from dataclasses import dataclass
from typing import List, Optional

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


# ------------------------------------------------------------------ power

def lock() -> None:
    user32, _ = _dlls()
    user32.LockWorkStation()


def suspend(hibernate: bool = False) -> None:
    powrprof = ctypes.WinDLL("powrprof")
    powrprof.SetSuspendState(bool(hibernate), False, False)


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
