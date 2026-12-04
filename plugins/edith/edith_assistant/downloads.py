"""Fetches model files once into the plugin's data folder."""

from __future__ import annotations

import os
import urllib.request
from pathlib import Path
from typing import List

OPENWAKEWORD_RELEASE = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/"
VAD_FILES = ("silero_vad.onnx",)
"""Always needed: finds where speech starts and stops (about 2 MB)."""
CUSTOM_WAKE_FILES = ("melspectrogram.onnx", "embedding_model.onnx")
"""Only needed to run a custom openWakeWord model."""


def needed(custom_wake_model: bool) -> List[str]:
    return list(VAD_FILES) + (list(CUSTOM_WAKE_FILES) if custom_wake_model else [])


def missing(folder: Path, custom_wake_model: bool = False) -> List[str]:
    return [name for name in needed(custom_wake_model) if not (folder / name).is_file()]


def fetch(url: str, dest: Path, timeout: float = 60) -> Path:
    """Download ``url`` to ``dest`` atomically (a partial download never looks complete)."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "LlamaRun-Edith/1.0"})
    with urllib.request.urlopen(request, timeout=timeout) as response, tmp.open("wb") as out:
        while chunk := response.read(1 << 16):
            out.write(chunk)
    os.replace(tmp, dest)
    return dest


def ensure_models(folder: Path, custom_wake_model: bool = False) -> Path:
    for name in missing(folder, custom_wake_model):
        fetch(OPENWAKEWORD_RELEASE + name, folder / name)
    return folder
