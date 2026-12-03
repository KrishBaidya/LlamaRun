"""Voice-activity and (optional) wake-word detection on 80 ms frames of 16 kHz, 16-bit mono audio.

Edith recognises her name with Whisper (see ``wake.py``), so these models only
do two jobs: Silero VAD finds where speech starts and ends, and, if the user
supplies a custom openWakeWord model, that model scores every frame instead.

The openWakeWord pipeline (melspectrogram -> speech embedding -> classifier)
runs directly on onnxruntime rather than through the ``openwakeword`` package,
which would pull in scipy and scikit-learn (~180 MB) that are only needed for
training.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000
FRAME = 1280  # 80 ms, the step openWakeWord models are trained on
_MEL_CONTEXT = 160 * 3  # extra samples so consecutive melspectrogram windows line up
_WINDOW = 76  # melspectrogram frames per embedding
_WARMUP_FRAMES = 5  # openWakeWord ignores the first predictions while buffers fill


def _session(path: Path):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = 1
    options.log_severity_level = 3
    return ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])


class WakeWordDetector:
    """Scores each frame between 0 and 1 for a custom openWakeWord model."""

    def __init__(self, models_dir: Path, wake_model: Path):
        self._mel = _session(models_dir / "melspectrogram.onnx")
        self._embed = _session(models_dir / "embedding_model.onnx")
        self._wake = _session(wake_model)
        self._wake_input = self._wake.get_inputs()[0]
        self._n_features = int(self._wake_input.shape[1])
        self.reset()

    def reset(self) -> None:
        self._tail = np.zeros(0, dtype=np.int16)
        self._mels = np.ones((_WINDOW, 32), dtype=np.float32)
        noise = np.random.default_rng(0).integers(-1000, 1000, SAMPLE_RATE * 4).astype(np.int16)
        self._features = self._embed_clip(noise)
        self._frames = 0

    def process(self, frame: np.ndarray) -> float:
        if frame.shape != (FRAME,):
            raise ValueError(f"expected {FRAME} samples, got {frame.shape}")
        audio = np.concatenate((self._tail, frame))
        self._tail = audio[-_MEL_CONTEXT:]
        self._mels = np.vstack((self._mels, self._melspectrogram(audio)))[-970:]
        window = self._mels[-_WINDOW:][None, :, :, None]
        embedding = self._embed.run(None, {"input_1": window})[0].reshape(1, 96)
        self._features = np.vstack((self._features, embedding))[-120:]

        self._frames += 1
        if self._frames <= _WARMUP_FRAMES:
            return 0.0
        x = self._features[-self._n_features:][None].astype(np.float32)
        return float(self._wake.run(None, {self._wake_input.name: x})[0].reshape(-1)[0])

    def _melspectrogram(self, audio: np.ndarray) -> np.ndarray:
        out = self._mel.run(None, {"input": audio[None].astype(np.float32)})[0]
        return (np.squeeze(out) / 10 + 2).astype(np.float32)

    def _embed_clip(self, audio: np.ndarray) -> np.ndarray:
        mels = self._melspectrogram(audio)
        windows = [mels[i:i + _WINDOW] for i in range(0, len(mels) - _WINDOW + 1, 8)]
        batch = np.asarray(windows, dtype=np.float32)[..., None]
        return self._embed.run(None, {"input_1": batch})[0].reshape(-1, 96)


class VoiceActivityDetector:
    """Silero VAD: probability that a frame contains speech."""

    def __init__(self, models_dir: Path):
        self._model = _session(models_dir / "silero_vad.onnx")
        self._sr = np.array(SAMPLE_RATE, dtype=np.int64)
        self.reset()

    def reset(self) -> None:
        self._h = np.zeros((2, 1, 64), dtype=np.float32)
        self._c = np.zeros((2, 1, 64), dtype=np.float32)

    def process(self, frame: np.ndarray) -> float:
        scores = []
        for i in range(0, len(frame), 640):
            chunk = (frame[i:i + 640] / 32767).astype(np.float32)[None]
            out, self._h, self._c = self._model.run(None, {"input": chunk, "sr": self._sr, "h": self._h, "c": self._c})
            scores.append(float(out.reshape(-1)[0]))
        return sum(scores) / len(scores)
