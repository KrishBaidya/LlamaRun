"""The listen -> understand -> answer -> speak loop.

Everything with side effects (microphone, models, LlamaRun, speech) is passed
in, so the state machine can be tested with fakes.

States:
  idle       waiting to be addressed. The voice-activity detector cuts speech
             into phrases; each finished phrase is checked for her name in the
             background (or a custom wake-word model scores every frame).
  listening  recording a question, ended by silence
  busy       understanding, thinking or speaking. Saying her name (or pressing
             the shortcut) interrupts.

Answers are spoken while they stream in, one sentence at a time.
"""

from __future__ import annotations

import queue
import threading
import time
from dataclasses import dataclass
from collections import deque
from typing import Any, Callable, List, Optional

import numpy as np

from .detectors import FRAME, SAMPLE_RATE
from .speech_text import SpeechStream, split_sentences, to_speech
from .wake import hint as name_hint, match_name

FRAME_SECONDS = FRAME / SAMPLE_RATE
SPEECH_PROBABILITY = 0.5
WAKE_COOLDOWN_SECONDS = 1.5
SPOT_SECONDS = 3.0
"""How much of a phrase is transcribed to look for the name. Her name comes first, so this is plenty."""
MIN_PHRASE_SECONDS = 0.4
"""Phrases with less speech than this (a cough, a click) are never transcribed."""
SILENT_PEAK = 40  # int16 peak below this for a whole listening window: the mic is muted or blocked
MIC_SILENT = (
    "I can't hear anything from your microphone. Check that it isn't muted, and that "
    "Windows lets desktop apps use it (Settings → Privacy & security → Microphone)."
)

IDLE, LISTENING, BUSY = "idle", "listening", "busy"

# What to do when an answer job finishes.
NEXT_IDLE, NEXT_QUIET, NEXT_LISTEN, NEXT_FOLLOW_UP = "idle", "quiet", "listen", "follow_up"


@dataclass
class Timing:
    listen_timeout: float = 6.0
    follow_up: float = 6.0
    end_silence: float = 0.8
    max_utterance: float = 20.0


class Utterance:
    """Collects frames from the first speech until the speaker goes quiet."""

    PRE_ROLL = 4  # frames kept from before speech starts, so the first word isn't clipped

    def __init__(self, start_timeout: float, end_silence: float, max_length: float):
        self.start_timeout = start_timeout
        self.end_silence = end_silence
        self.max_length = max_length
        self._before: deque = deque(maxlen=self.PRE_ROLL)
        self._frames: List[np.ndarray] = []
        self._voiced_run = 0
        self._silence = 0.0
        self._waited = 0.0

    @property
    def started(self) -> bool:
        return bool(self._frames)

    @property
    def seconds(self) -> float:
        return len(self._frames) * FRAME_SECONDS

    @property
    def speech_seconds(self) -> float:
        """Length without the trailing silence that ended it."""
        return self.seconds - self._silence

    def add(self, frame: np.ndarray, speech_probability: float) -> Optional[str]:
        """Returns "done" when the utterance ended, "timeout" if nobody spoke, else None."""
        voiced = speech_probability >= SPEECH_PROBABILITY
        if not self.started:
            self._waited += FRAME_SECONDS
            self._before.append(frame)
            self._voiced_run = self._voiced_run + 1 if voiced else 0
            if self._voiced_run >= 2:  # two voiced frames in a row: a click or pop won't start recording
                self._frames = list(self._before)
            elif self._waited >= self.start_timeout:
                return "timeout"
            return None
        self._frames.append(frame)
        self._silence = 0.0 if voiced else self._silence + FRAME_SECONDS
        if self._silence >= self.end_silence or self.seconds >= self.max_length:
            return "done"
        return None

    def audio(self) -> np.ndarray:
        return np.concatenate(self._frames) if self._frames else np.zeros(0, dtype=np.int16)


class Assistant:
    def __init__(
        self,
        *,
        mic: Any,
        vad: Any,
        transcribe: Callable[[np.ndarray, str], str],
        respond: Callable[[str, Callable[[str], None]], Optional[str]],
        speaker: Any,
        chimes: Any,
        spawn: Callable[..., Any],
        log: Callable[[str, str], None],
        name: str = "Edith",
        wake: Any = None,
        wake_threshold: float = 0.5,
        status: Callable[[str, str], None] = lambda status, text: None,
        level: Callable[[np.ndarray], None] = lambda frame: None,
        on_cancel: Callable[[], None] = lambda: None,
        timing: Timing = Timing(),
        clock: Callable[[], float] = time.monotonic,
    ):
        """
        ``respond(text, on_token)`` answers a question: it streams the reply
        through ``on_token`` (spoken sentence by sentence) and returns it, or
        returns None to say nothing. ``wake`` is an optional custom wake-word
        detector; without one, Edith listens for ``name``.
        """
        self.mic, self.vad, self.wake = mic, vad, wake
        self.transcribe, self.respond = transcribe, respond
        self.speaker, self.chimes = speaker, chimes
        self.spawn, self.log = spawn, log
        self.status, self.level, self.on_cancel = status, level, on_cancel
        self.name = name
        self.hint = name_hint(name)
        self.wake_threshold = wake_threshold
        self.timing = timing
        self._clock = clock

        self.state = IDLE
        self.paused = False
        self.started = threading.Event()
        """Set once the microphone is open and the loop is running."""
        self._control: "queue.Queue[tuple]" = queue.Queue()
        self._shutdown = threading.Event()
        self._job = 0
        self._last_wake = -1e9
        self._utterance: Optional[Utterance] = None
        self._phrase: Optional[Utterance] = None
        self._checking_barge_in = False
        self._pause_after = False
        self._follow_up = False
        self._peak = 0

    # ------------------------------------------------------ thread-safe commands

    def talk(self) -> None:
        """Push-to-talk: listen now; finish the question if already listening; interrupt if busy."""
        self._control.put(("talk",))

    def interrupt(self) -> None:
        """Stop speaking/thinking and go back to waiting."""
        self._control.put(("stop",))

    def toggle_pause(self) -> None:
        self._control.put(("toggle",))

    def pause_after_reply(self) -> None:
        """Turn the microphone off once the current reply has been spoken."""
        self._control.put(("pause_after",))

    def shutdown(self) -> None:
        self._shutdown.set()
        self._job += 1
        self.speaker.stop()

    # ---------------------------------------------------------------- main loop

    def run(self) -> None:
        self.mic.start()
        self.started.set()
        try:
            while not self._shutdown.is_set():
                self._drain_control()
                if self.paused:
                    self._shutdown.wait(0.1)
                    continue
                frame = self.mic.read(timeout=0.1)
                if frame is not None:
                    self.on_frame(frame)
        finally:
            self.mic.stop()

    def on_frame(self, frame: np.ndarray) -> None:
        if self.wake is not None:
            # A custom model runs on every frame so its rolling buffers stay continuous.
            score = self.wake.process(frame)
            if self.state == LISTENING:
                self._listen(frame)
            elif score >= self.wake_threshold and self._clock() - self._last_wake >= WAKE_COOLDOWN_SECONDS:
                self._last_wake = self._clock()
                self.log("debug", f"wake word heard (score {score:.2f})")
                self._start_listening(follow_up=False)
            return
        if self.state == LISTENING:
            self._listen(frame)
        else:
            self._track_phrase(frame)

    def _drain_control(self) -> None:
        while True:
            try:
                command = self._control.get_nowait()
            except queue.Empty:
                return
            kind = command[0]
            if kind == "talk":
                if self.paused:
                    self._set_paused(False)
                if self.state == LISTENING and self._utterance is not None and self._utterance.started:
                    self._finish_utterance()
                elif self.state == LISTENING:
                    self._go_idle()
                    self.chimes.play("done")
                else:
                    self._start_listening(follow_up=False)
            elif kind == "stop":
                self._cancel_job()
                self._go_idle()
            elif kind == "toggle":
                self._set_paused(not self.paused)
            elif kind == "pause_after":
                if self.state == BUSY:
                    self._pause_after = True
                else:
                    self._set_paused(True)
            elif kind == "barge_in":
                _, job, audio = command
                if job == self._job and self.state == BUSY:
                    self.log("debug", "interrupted by name")
                    self._cancel_job()
                    self._begin_job(audio, spot=True)
            elif kind == "finished":
                _, job, next_step = command
                if job != self._job or self.state != BUSY:
                    continue
                if self._pause_after:
                    self._pause_after = False
                    self._set_paused(True)
                elif next_step == NEXT_FOLLOW_UP and self.timing.follow_up > 0:
                    self._start_listening(follow_up=True)
                elif next_step == NEXT_LISTEN:
                    self._start_listening(follow_up=False)
                elif next_step == NEXT_QUIET:
                    self.state = IDLE
                else:
                    self._go_idle()

    def _go_idle(self) -> None:
        self.state = IDLE
        self._utterance = None
        self.status("idle", "")

    def _set_paused(self, paused: bool) -> None:
        if paused == self.paused:
            return
        self.paused = paused
        if paused:
            self._cancel_job()
            self.state = IDLE
            self._phrase = self._utterance = None
            self.mic.stop()
            self.status("paused", "The microphone is off until you resume.")
        else:
            self.mic.start()
            self.vad.reset()
            if self.wake is not None:
                self.wake.reset()
            self.status("ready", f'Say "{self.name}" to talk.')

    # ------------------------------------------------------------ idle: her name

    def _track_phrase(self, frame: np.ndarray) -> None:
        """Cut speech into phrases; a finished phrase is checked for her name."""
        if self._phrase is None:
            self._phrase = Utterance(float("inf"), self.timing.end_silence, self.timing.max_utterance)
        if self._phrase.add(frame, self.vad.process(frame)) != "done":
            return
        phrase, self._phrase = self._phrase, None
        if phrase.speech_seconds < MIN_PHRASE_SECONDS:
            return
        audio = phrase.audio()
        if self.state == IDLE:
            self._begin_job(audio, spot=True)
        elif self.state == BUSY and not self._checking_barge_in:
            # One check at a time, so her own voice through the speakers can't pile up work.
            self._checking_barge_in = True
            self.spawn(self._check_barge_in, self._job, audio)

    def _check_barge_in(self, job: int, audio: np.ndarray) -> None:
        try:
            text = self.transcribe(audio[: int(SPOT_SECONDS * SAMPLE_RATE)], self.hint)
            if job == self._job and match_name(text, self.name) is not None:
                self._control.put(("barge_in", job, audio))
        except Exception as exc:
            self.log("warning", f"checking for an interruption failed: {exc}")
        finally:
            self._checking_barge_in = False

    # ---------------------------------------------------------------- listening

    def _start_listening(self, follow_up: bool) -> None:
        self._cancel_job()
        self.vad.reset()
        self._phrase = None
        self._follow_up = follow_up
        self._peak = 0
        timeout = self.timing.follow_up if follow_up else self.timing.listen_timeout
        self._utterance = Utterance(timeout, self.timing.end_silence, self.timing.max_utterance)
        self.state = LISTENING
        if follow_up:
            self.status("follow_up", "")  # the card keeps the answer on screen
        else:
            self.status("listening", "Go ahead, I'm listening.")
            self.chimes.play("listen")

    def _listen(self, frame: np.ndarray) -> None:
        assert self._utterance is not None
        self.level(frame)
        self._peak = max(self._peak, int(np.abs(frame.astype(np.int32)).max()))
        result = self._utterance.add(frame, self.vad.process(frame))
        if result == "timeout":
            self._utterance = None
            self.state = IDLE
            self.vad.reset()
            if self._peak < SILENT_PEAK:
                self.log("warning", "microphone delivered silence while listening")
                self.status("error", MIC_SILENT)
            else:
                self.status("idle", "")
            if not self._follow_up:
                self.chimes.play("done")
        elif result == "done":
            self._finish_utterance()

    def _finish_utterance(self) -> None:
        assert self._utterance is not None
        audio, self._utterance = self._utterance.audio(), None
        self.vad.reset()
        self.status("transcribing", "")
        self._begin_job(audio, spot=False)

    def _begin_job(self, audio: np.ndarray, spot: bool) -> None:
        self.state = BUSY
        self._job += 1
        self.spawn(self._answer, self._job, audio, spot)

    def _cancel_job(self) -> None:
        self._job += 1  # any reply still being worked on is dropped
        self.speaker.stop()
        if self.state == BUSY:
            self.spawn(self.on_cancel)

    # ------------------------------------------------------------------ answer

    def _answer(self, job: int, audio: np.ndarray, spot: bool) -> None:
        """Worker thread: understand, ask, speak. Stale jobs quietly give up."""
        next_step = NEXT_IDLE
        try:
            if spot:
                text = self._question_after_name(job, audio)
                if text is None:
                    next_step = NEXT_QUIET  # not for her
                    return
                if not text:
                    next_step = NEXT_LISTEN  # just her name: ask for the question
                    return
            else:
                text = self.transcribe(audio, self.hint)
                if job != self._job:
                    return
                if not text:
                    self.chimes.play("error")
                    self.status("error", "Sorry, I didn't catch that.")
                    return
            if self._speak_answer(job, text):
                next_step = NEXT_FOLLOW_UP
        except Exception as exc:
            if job == self._job:
                self.log("error", f"answering failed: {exc}")
                self.chimes.play("error")
                self.status("error", f"Something went wrong: {exc}")
        finally:
            self._control.put(("finished", job, next_step))

    def _question_after_name(self, job: int, audio: np.ndarray) -> Optional[str]:
        """What was said after her name, "" for just the name, or None if it wasn't for her."""
        head = audio[: int(SPOT_SECONDS * SAMPLE_RATE)]
        heard = self.transcribe(head, self.hint)
        rest = match_name(heard, self.name)
        if rest is None or job != self._job:
            if heard:
                self.log("debug", f"not for me: {heard}")
            return None
        self.log("debug", f"heard my name: {heard}")
        if len(audio) > len(head):  # a long question: now transcribe all of it
            self.status("transcribing", "")
            full = self.transcribe(audio, self.hint)
            again = match_name(full, self.name)
            rest = again if again is not None else full
        return rest

    def _speak_answer(self, job: int, text: str) -> bool:
        """Get the reply and speak it as it streams. True if it was spoken to the end."""
        self.log("info", f"heard: {text}")
        self.status("thinking", f"“{text}”")
        stream = SpeechStream()
        parts: List[str] = []

        def on_token(token: str) -> None:
            if job != self._job:
                return
            parts.append(token)
            sentences = stream.feed(token)
            if sentences:
                self.speaker.say(sentences)
            self.status("speaking", "".join(parts))

        reply = self.respond(text, on_token)
        if job != self._job or reply is None:
            return False
        rest = stream.flush()
        if rest:
            self.speaker.say(rest)
        if not parts and reply:  # not streamed (e.g. a fixed answer to a command)
            self.speaker.say(split_sentences(to_speech(reply)) or [reply])
        self.log("info", f"reply: {reply}")
        self.status("spoken", reply)
        while job == self._job and not self.speaker.wait(0.1):
            pass
        return job == self._job
