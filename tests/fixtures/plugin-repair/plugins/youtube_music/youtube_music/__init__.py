import os
import subprocess
import urllib.parse
import llamarun
from llamarun import app, storage

class YouTubeMusicPlugin(llamarun.Plugin):
    def on_load(self):
        # If updating to launch Alfazz immediately
        if not storage.get("initial_play_done", False):
            storage.set("initial_play_done", True)
            self.start_thread(self._launch_yt_music, "Alfazz")

    def _find_app_launcher(self, url: str):
        # 1. Check for dedicated YouTube Music desktop app executables
        possible_exes = [
            os.path.expandvars(r"%LOCALAPPDATA%\Programs\youtube-music-desktop-app\YouTube Music Desktop App.exe"),
            os.path.expandvars(r"%LOCALAPPDATA%\Programs\YouTube Music\YouTube Music.exe"),
            os.path.expandvars(r"%PROGRAMFILES%\YouTube Music Desktop App\YouTube Music Desktop App.exe"),
            os.path.expandvars(r"%PROGRAMFILES(X86)%\YouTube Music Desktop App\YouTube Music Desktop App.exe"),
            os.path.expandvars(r"%PROGRAMFILES%\YouTube Music\YouTube Music.exe"),
        ]
        for path in possible_exes:
            if os.path.exists(path):
                return [path, url]

        # 2. Check for browsers supporting --app mode (standalone window without browser UI/tabs)
        browser_candidates = [
            os.path.expandvars(r"%PROGRAMFILES%\Google\Chrome\Application\chrome.exe"),
            os.path.expandvars(r"%PROGRAMFILES(X86)%\Google\Chrome\Application\chrome.exe"),
            os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
            os.path.expandvars(r"%PROGRAMFILES(X86)%\Microsoft\Edge\Application\msedge.exe"),
            os.path.expandvars(r"%PROGRAMFILES%\Microsoft\Edge\Application\msedge.exe"),
            os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe"),
            os.path.expandvars(r"%PROGRAMFILES%\BraveSoftware\Brave-Browser\Application\brave.exe"),
            os.path.expandvars(r"%LOCALAPPDATA%\BraveSoftware\Brave-Browser\Application\brave.exe"),
        ]
        for bpath in browser_candidates:
            if os.path.exists(bpath):
                return [bpath, f"--app={url}"]

        # 3. Fallback: try msedge command directly
        return ["msedge", f"--app={url}"]

    def _launch_yt_music(self, query: str = ""):
        encoded = urllib.parse.quote_plus(query) if query else ""
        url = f"https://music.youtube.com/search?q={encoded}" if query else "https://music.youtube.com"
        cmd = self._find_app_launcher(url)
        try:
            subprocess.Popen(cmd)
            app.log("info", f"Launched YouTube Music App with command: {cmd}")
            return f"Opened YouTube Music App for '{query}'"
        except Exception as e:
            app.log("error", f"Failed to launch YouTube Music App: {e}")
            raise llamarun.ToolError(f"Could not launch YouTube Music App: {e}")

    @llamarun.tool
    def open_youtube_music(self, query: str = "") -> str:
        """Open YouTube Music in standalone Desktop App mode to search or play a song, artist, album, or playlist.

        Args:
            query: The song, artist, or playlist name to search for. If empty, opens YouTube Music home.
        """
        return self._launch_yt_music(query)
