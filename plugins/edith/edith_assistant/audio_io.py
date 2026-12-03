"""Microphone input in 80 ms frames, and short feedback chimes."""

from __future__ import annotations

import queue
from typing import Any, Optional

import numpy as np

from .detectors import FRAME, SAMPLE_RATE


class Microphone:
    """Delivers 16 kHz mono int16 frames of exactly ``FRAME`` samples.

    Opens the device at 16 kHz when it supports that, otherwise at its native
    rate with simple resampling.
    """

    def __init__(self, device: Optional[Any] = None):
        self.device = device if device not in ("", None) else None
        self._frames: "queue.Queue[np.ndarray]" = queue.Queue(maxsize=200)
        self._pending = np.zeros(0, dtype=np.int16)
        self._stream = None
        self._rate = SAMPLE_RATE

    @property
    def running(self) -> bool:
        return self._stream is not None

    def start(self) -> None:
        if self._stream is not None:
            return
        import sounddevice as sd

        try:
            sd.check_input_settings(device=self.device, channels=1, dtype="int16", samplerate=SAMPLE_RATE)
            self._rate = SAMPLE_RATE
        except Exception:
            self._rate = int(sd.query_devices(self.device, "input")["default_samplerate"])
        blocksize = int(FRAME * self._rate / SAMPLE_RATE)
        self._stream = sd.InputStream(
            device=self.device, channels=1, dtype="int16", samplerate=self._rate,
            blocksize=blocksize, callback=self._callback,
        )
        self._stream.start()

    def stop(self) -> None:
        stream, self._stream = self._stream, None
        if stream is not None:
            stream.stop()
            stream.close()
        self._pending = np.zeros(0, dtype=np.int16)
        with self._frames.mutex:
            self._frames.queue.clear()

    def read(self, timeout: float) -> Optional[np.ndarray]:
        try:
            return self._frames.get(timeout=timeout)
        except queue.Empty:
            return None

    def _callback(self, indata, frames, time_info, status) -> None:  # PortAudio thread
        audio = indata[:, 0].copy()
        if self._rate != SAMPLE_RATE:
            audio = resample(audio, self._rate, SAMPLE_RATE)
        self._pending = np.concatenate((self._pending, audio))
        while len(self._pending) >= FRAME:
            frame, self._pending = self._pending[:FRAME], self._pending[FRAME:]
            try:
                self._frames.put_nowait(frame)
            except queue.Full:  # the consumer is stuck; drop the oldest audio
                try:
                    self._frames.get_nowait()
                except queue.Empty:
                    pass
                self._frames.put_nowait(frame)


def resample(audio: np.ndarray, src: int, dst: int) -> np.ndarray:
    if src == dst or len(audio) == 0:
        return audio
    n = int(round(len(audio) * dst / src))
    x = np.linspace(0, len(audio) - 1, n)
    return np.interp(x, np.arange(len(audio)), audio.astype(np.float32)).astype(np.int16)


def _tone(freqs, seconds: float = 0.09, rate: int = 44100, volume: float = 0.18) -> np.ndarray:
    parts = []
    for f in freqs:
        t = np.arange(int(rate * seconds)) / rate
        envelope = np.minimum(1, np.minimum(t, t[::-1]) / 0.01)  # 10 ms fades avoid clicks
        parts.append(np.sin(2 * np.pi * f * t) * envelope * volume)
    return np.concatenate(parts).astype(np.float32)


class Chimes:
    def __init__(self, enabled: bool = True):
        self.enabled = enabled
        self._sounds = {
            "listen": _tone((660, 990)),
            "done": _tone((990, 660)),
            "error": _tone((330, 220), seconds=0.14),
            "tool": _tone((880,), seconds=0.05, volume=0.08),
        }

    def play(self, name: str) -> None:
        if not self.enabled:
            return
        try:
            import sounddevice as sd

            sd.play(self._sounds[name], 44100)
        except Exception:
            pass  # no output device: feedback is optional
