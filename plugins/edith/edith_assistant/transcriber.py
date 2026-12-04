"""Speech-to-text with faster-whisper, running locally on the CPU."""

from __future__ import annotations

import os
import threading
from pathlib import Path

import numpy as np

# Whisper tends to "hear" these in near-silence.
_HALLUCINATIONS = {"", "you", "thank you", "thanks for watching", "thank you for watching", "bye"}


class Transcriber:
    def __init__(self, model_size: str, language: str, download_root: Path):
        self.model_size = model_size
        self.language = language or None
        self.download_root = download_root
        self._model = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._model is not None

    @property
    def downloaded(self) -> bool:
        """Whether a standard model (e.g. "base.en") is already in the download folder."""
        return any(self.download_root.glob(f"models--*--faster-whisper-{self.model_size}/snapshots/*/model.bin"))

    def load(self) -> None:
        """Load the model, downloading it on first use (base.en is about 150 MB)."""
        with self._lock:
            if self._model is not None:
                return
            os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
            os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
            os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
            os.environ.setdefault("HF_HUB_VERBOSITY", "error")
            from faster_whisper import WhisperModel

            self._model = WhisperModel(
                self.model_size, device="cpu", compute_type="int8", download_root=str(self.download_root)
            )

    def transcribe(self, audio: np.ndarray, hint: str = "") -> str:
        """``audio`` is 16 kHz mono int16. Returns the recognised text, or "" for none.

        ``hint`` primes Whisper with words it should expect, such as the
        assistant's name, which it would otherwise often spell differently.
        """
        self.load()
        samples = audio.astype(np.float32) / 32768.0
        with self._lock:  # the model isn't safe to share between the wake check and an answer
            segments, _ = self._model.transcribe(
                samples,
                language=self.language,
                beam_size=1,
                condition_on_previous_text=False,
                initial_prompt=hint or None,
                vad_filter=False,
            )
            text = " ".join(s.text.strip() for s in segments if s.no_speech_prob < 0.6).strip()
        if text.lower().strip(" .!?,") in _HALLUCINATIONS:
            return ""
        return text
