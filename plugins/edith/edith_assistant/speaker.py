"""Text-to-speech with the voices built into the operating system.

Windows uses SAPI through comtypes, macOS the ``say`` command and Linux
``espeak-ng``/``espeak``. Speech runs on its own thread and can be stopped
mid-sentence.
"""

from __future__ import annotations

import queue
import shutil
import subprocess
import sys
import threading
import time
from typing import Callable, List, Optional

_SAPI_ASYNC = 1
_SAPI_PURGE = 2


class Speaker:
    def __init__(self, voice: str = "", rate: int = 0, volume: int = 100, log: Callable[[str], None] = print):
        self.voice = voice
        self.rate = max(-10, min(10, int(rate)))
        self.volume = max(0, min(100, int(volume)))
        self._log = log
        self._queue: "queue.Queue[Optional[str]]" = queue.Queue()
        self._stop = threading.Event()
        self._idle = threading.Event()
        self._idle.set()
        self._queueing = threading.Lock()  # so "nothing left to say" is never decided while a sentence is being added
        self._thread = threading.Thread(target=self._run, name="edith-speaker", daemon=True)
        self._thread.start()

    # -- public, thread-safe

    def say(self, sentences: List[str]) -> None:
        self._stop.clear()
        for s in sentences:
            if s.strip():
                with self._queueing:
                    self._idle.clear()
                    self._queue.put(s)

    def stop(self) -> None:
        """Stop speaking now and drop anything queued."""
        self._stop.set()
        try:
            while True:
                self._queue.get_nowait()
        except queue.Empty:
            pass
        # Wake the engine thread so it marks itself idle even if it never saw the dropped items.
        self._queue.put("")

    def wait(self, timeout: Optional[float] = None) -> bool:
        """Block until everything queued has been spoken or stopped."""
        return self._idle.wait(timeout)

    def close(self) -> None:
        self.stop()
        self._queue.put(None)
        self._thread.join(timeout=2)

    # -- engine thread

    def _run(self) -> None:
        try:
            speak = self._engine()
        except Exception as exc:  # no voices available: stay silent but keep working
            self._log(f"text-to-speech unavailable: {exc}")
            speak = None
        while True:
            text = self._queue.get()
            if text is None:
                return
            if text and speak is not None and not self._stop.is_set():
                try:
                    speak(text)
                except Exception as exc:
                    self._log(f"speaking failed: {exc}")
            with self._queueing:
                if self._queue.empty():
                    self._idle.set()

    def _engine(self) -> Callable[[str], None]:
        if sys.platform == "win32":
            return self._sapi()
        if sys.platform == "darwin":
            args = ["say"] + (["-v", self.voice] if self.voice else []) + ["-r", str(int(175 * 1.08 ** self.rate))]
            return lambda text: self._run_command(args + [text])
        exe = shutil.which("espeak-ng") or shutil.which("espeak")
        if not exe:
            raise RuntimeError("install espeak-ng for spoken replies")
        args = [exe, "-s", str(int(175 * 1.08 ** self.rate)), "-a", str(self.volume * 2)]
        if self.voice:
            args += ["-v", self.voice]
        return lambda text: self._run_command(args + [text])

    def _sapi(self) -> Callable[[str], None]:
        import comtypes
        import comtypes.client

        comtypes.CoInitialize()
        engine = comtypes.client.CreateObject("SAPI.SpVoice")
        if self.voice:
            voices = engine.GetVoices()
            names = [voices.Item(i).GetDescription() for i in range(voices.Count)]
            match = next((i for i, n in enumerate(names) if self.voice.lower() in n.lower()), None)
            if match is None:
                self._log(f'voice "{self.voice}" not found; available: {", ".join(names)}')
            else:
                engine.Voice = voices.Item(match)
        engine.Rate = self.rate
        engine.Volume = self.volume

        def speak(text: str) -> None:
            engine.Speak(text, _SAPI_ASYNC)
            while not engine.WaitUntilDone(50):
                if self._stop.is_set():
                    engine.Speak("", _SAPI_ASYNC | _SAPI_PURGE)
                    return

        return speak

    def _run_command(self, args: List[str]) -> None:
        proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        while proc.poll() is None:
            if self._stop.is_set():
                proc.kill()
                return
            time.sleep(0.05)
