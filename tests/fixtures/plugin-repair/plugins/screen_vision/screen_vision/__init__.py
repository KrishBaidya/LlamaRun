import os
import sys
import json
import base64
import tempfile
import subprocess
from pathlib import Path
import ctypes
from ctypes import wintypes

import llamarun
from llamarun import app, ui

try:
    from PIL import ImageGrab
    HAS_PIL = True
except ImportError:
    HAS_PIL = False


def _get_active_window_info() -> dict:
    user32 = ctypes.windll.user32
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return {"title": "None", "hwnd": 0, "bounds": None}

    length = user32.GetWindowTextLengthW(hwnd)
    buff = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buff, length + 1)
    title = buff.value.strip()

    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    width = rect.right - rect.left
    height = rect.bottom - rect.top

    return {
        "title": title or "Untitled Window",
        "hwnd": hwnd,
        "bounds": {
            "x": rect.left,
            "y": rect.top,
            "width": width,
            "height": height
        }
    }


def _get_visible_windows() -> list[str]:
    user32 = ctypes.windll.user32
    windows = []

    def enum_proc(hwnd, lParam):
        if user32.IsWindowVisible(hwnd):
            length = user32.GetWindowTextLengthW(hwnd)
            if length > 0:
                buff = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buff, length + 1)
                title = buff.value.strip()
                if title:
                    rect = wintypes.RECT()
                    user32.GetWindowRect(hwnd, ctypes.byref(rect))
                    w = rect.right - rect.left
                    h = rect.bottom - rect.top
                    # Exclude invisible or tiny background utility windows
                    if w > 100 and h > 100 and title not in ("Program Manager", "Default IME", "MSCTFIME UI"):
                        if title not in windows:
                            windows.append(title)
        return True

    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    proc = WNDENUMPROC(enum_proc)
    user32.EnumWindows(proc, 0)
    return windows


def _capture_screen_to_file(dest_path: Path) -> str:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    # Method 1: Try Pillow ImageGrab if installed
    if HAS_PIL:
        try:
            img = ImageGrab.grab(all_screens=True)
            img.save(str(dest_path), format="PNG")
            return str(dest_path)
        except Exception as e:
            app.log("warning", f"PIL capture failed, trying PowerShell: {e}")

    # Method 2: High-reliability PowerShell .NET System.Drawing capture
    ps_cmd = (
        "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; "
        "$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen; "
        "$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height; "
        "$g = [System.Drawing.Graphics]::FromImage($bmp); "
        "$g.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bounds.Size); "
        f"$bmp.Save('{str(dest_path).replace(chr(92), '/')}', [System.Drawing.Imaging.ImageFormat]::Png); "
        "$g.Dispose(); $bmp.Dispose();"
    )

    proc = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
        capture_output=True,
        text=True,
        timeout=15
    )
    if proc.returncode != 0:
        raise llamarun.ToolError(f"Failed to capture screen: {proc.stderr.strip() or 'Unknown PowerShell error'}")

    return str(dest_path)


class ScreenVisionPlugin(llamarun.Plugin):
    def on_load(self):
        app.log("info", "Screen Vision plugin loaded successfully.")

    @llamarun.tool
    def capture_screen(self, save_to_file: bool = True) -> dict:
        """Capture a screenshot of the user's desktop, get the active window, and list all visible applications.

        Args:
            save_to_file: Whether to save the full-resolution screenshot image to disk.
        """
        active = _get_active_window_info()
        open_windows = _get_visible_windows()

        screenshot_path = ""
        if save_to_file:
            data_dir = app.get_data_dir()
            target_path = data_dir / "latest_screenshot.png"
            screenshot_path = _capture_screen_to_file(target_path)

        return {
            "status": "success",
            "active_window": active,
            "open_windows_count": len(open_windows),
            "open_windows": open_windows,
            "screenshot_path": screenshot_path,
            "message": f"Active window: '{active['title']}'. Captured {len(open_windows)} visible application windows."
        }

    @llamarun.tool
    def get_active_window(self) -> dict:
        """Get the title, bounds, and details of the currently focused foreground window on the screen."""
        return _get_active_window_info()

    @llamarun.tool
    def list_open_windows(self) -> list[str]:
        """List all visible application window titles currently open on the user's desktop."""
        return _get_visible_windows()
