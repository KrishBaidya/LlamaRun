import datetime as dt
import sys
import threading
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from edith_assistant.assistant import BUSY, FRAME, IDLE, LISTENING, Assistant, Timing, Utterance  # noqa: E402
from edith_assistant.config import Config, config_from_settings, instructions_for, settings_form  # noqa: E402
from edith_assistant.session import ChatSession  # noqa: E402
from edith_assistant.speech_text import SpeechStream, command_for, split_sentences, to_speech  # noqa: E402
from edith_assistant.wake import match_name, similar  # noqa: E402

# ------------------------------------------------------------------ her name


@pytest.mark.parametrize("heard,rest", [
    ("Edith, what's the time?", "what's the time?"),
    ("Hey Edith. What's the weather in Delhi?", "What's the weather in Delhi?"),
    ("Okay, edith turn off the lights", "turn off the lights"),
    ("Edith.", ""),
    ("Hey, Edie!", ""),  # Whisper's spellings of an unusual name vary
    ("E dith, open Blender", "open Blender"),
    ("Edith's here? Good.", "here? Good."),
])
def test_name_is_found_at_the_start(heard, rest):
    assert match_name(heard, "Edith") == rest


@pytest.mark.parametrize("heard", [
    "I told Edith about it yesterday",  # the name, but not addressed to her
    "What's the time?",
    "Hey there, how are you",
    "",
])
def test_other_speech_is_not_for_her(heard):
    assert match_name(heard, "Edith") is None


def test_any_name_works_but_short_names_must_be_exact():
    assert match_name("Friday, lights on", "Friday") == "lights on"
    assert match_name("Mary Jane, hello", "Mary Jane") == "hello"
    assert similar("Max", "Max") and not similar("Mac", "Max")


# ---------------------------------------------------------------- speech text


def test_markdown_is_made_speakable():
    spoken = to_speech("## Answer\nHere is **bold** and `code`:\n```py\nprint(1)\n```\n- first\n- second\nSee [docs](https://x.y).")
    assert "#" not in spoken and "*" not in spoken and "print" not in spoken
    assert "it's in the chat" in spoken and "first. second." in spoken and "See docs." in spoken


def test_sentences_split_but_not_decimals():
    assert split_sentences("Pi is 3.14. Nice! Right?") == ["Pi is 3.14.", "Nice!", "Right?"]


def test_streamed_reply_is_spoken_sentence_by_sentence():
    stream = SpeechStream()
    out = []
    for token in ["It's ", "**22", "°C**", " and sun", "ny. Pi is 3", ".14", ", roughly. ", "Here:\n```py\npri", "nt(1)", "\n```", "\nDone"]:
        out.append(stream.feed(token))
    out.append(stream.flush())
    spoken = [s for chunk in out for s in chunk]
    assert spoken == ["It's 22°C and sunny.", "Pi is 3.14, roughly.", "Here:", "I've left out the code here; it's in the chat.", "Done"]
    # The first sentence is ready before the rest of the reply has arrived.
    assert out[4] == ["It's 22°C and sunny."]


@pytest.mark.parametrize("said,expected", [
    ("Stop.", "stop"), ("Never mind", "stop"), ("Edith, stop please", "stop"),
    ("Start over.", "reset"), ("Keep going", "continue"), ("Show me the chat", "open"),
    ("Stop listening", "pause"), ("Stop the music in five minutes", None), ("What time is it?", None),
])
def test_spoken_commands(said, expected):
    assert command_for(said, "Edith") == expected


# ------------------------------------------------------------ session, config


def test_conversation_continues_until_it_goes_quiet():
    now = [0.0]
    session = ChatSession(timeout_minutes=1, clock=lambda: now[0])
    assert session.chat_id is None
    session.started("c1")
    assert session.generating == "c1"
    session.finished("c1", paused=True)
    assert session.chat_id == "c1" and session.paused and session.generating is None
    now[0] = 61
    assert session.chat_id is None and not session.paused and session.last_chat_id == "c1"


def test_settings_form_covers_the_config():
    from llamarun import ui

    nodes = settings_form(["mock:latest"])
    names = {n.props["name"] for n in nodes if "name" in n.props}
    assert names == set(Config.__dataclass_fields__)
    assert all(isinstance(n, ui.Node) for n in nodes)
    cfg = config_from_settings({"rate": 4.0, "input_device": "2", "name": "  ", "use_tools": 0})
    assert cfg.rate == 4 and cfg.input_device == 2 and cfg.display_name == "Edith" and cfg.use_tools is False


def test_instructions_name_her_and_give_the_time():
    text = instructions_for(Config(name="Friday"), dt.datetime(2026, 9, 28, 14, 5))
    assert text.startswith("You are Friday,") and "Monday, 28 September 2026, 02:05 PM" in text
    assert "transcribed" in text


# -------------------------------------------------------------- state machine

SPEECH, SILENCE = 0.9, 0.0


def test_utterance_endpoints():
    u = Utterance(start_timeout=1.0, end_silence=0.24, max_length=10)
    frame = np.ones(FRAME, dtype=np.int16)
    assert u.add(frame, SPEECH) is None and not u.started  # a single voiced frame is not enough
    assert u.add(frame, SPEECH) is None and u.started
    assert [u.add(frame, p) for p in (SPEECH, SILENCE, SILENCE, SILENCE)] == [None, None, None, "done"]
    assert len(u.audio()) == 6 * FRAME  # pre-roll included


class Fakes:
    """Scripted speech probabilities and transcripts, synchronous 'threads'."""

    def __init__(self, tokens=("Paris is the capital ", "of France. ", "Anything else?")):
        self.speech, self.transcripts = [], []
        self.spoken, self.chimes, self.statuses = [], [], []
        self.heard, self.hints = [], []
        self.tokens = tokens
        self.cancelled = 0
        fakes = self

        class Vad:
            def process(self, frame):
                return fakes.speech.pop(0) if fakes.speech else 0.0

            def reset(self):
                pass

        class Speaker:
            def say(self, sentences):
                fakes.spoken.extend(sentences)

            def stop(self):
                pass

            def wait(self, timeout=None):
                return True

        class Chimes:
            def play(self, name):
                fakes.chimes.append(name)

        class Mic:
            running = True

            def start(self):
                self.running = True

            def stop(self):
                self.running = False

        self.mic = Mic()
        self.assistant = Assistant(
            mic=self.mic, vad=Vad(), name="Edith",
            transcribe=self._transcribe, respond=self._respond, speaker=Speaker(), chimes=Chimes(),
            spawn=lambda fn, *args: fn(*args),
            log=lambda level, msg: None,
            status=lambda status, text: self.statuses.append(status),
            on_cancel=self._cancel,
            timing=Timing(listen_timeout=0.4, follow_up=0.4, end_silence=0.16, max_utterance=5),
            clock=lambda: 100.0,
        )

    def _transcribe(self, audio, hint):
        self.hints.append(hint)
        return self.transcripts.pop(0) if self.transcripts else ""

    def _respond(self, text, on_token):
        self.heard.append(text)
        if self.tokens is None:
            return None
        for token in self.tokens:
            on_token(token)
        return "".join(self.tokens)

    def _cancel(self):
        self.cancelled += 1

    def say(self, frames=8):
        """A short phrase: speech, then enough silence to end it."""
        self.speech = [SPEECH] * (frames - 2) + [SILENCE, SILENCE]
        self.feed(frames)

    def feed(self, n=1, loudness=500):
        for _ in range(n):
            self.assistant.on_frame(np.full(FRAME, loudness, dtype=np.int16))
            self.assistant._drain_control()


def test_name_and_question_in_one_breath_is_answered_while_streaming():
    f = Fakes()
    f.transcripts = ["Hey Edith, what's the capital of France?"]
    f.say()
    assert f.heard == ["what's the capital of France?"]
    assert f.hints[0] == "Hey Edith."  # Whisper is primed with her name
    assert f.spoken == ["Paris is the capital of France.", "Anything else?"]
    assert f.statuses[:2] == ["thinking", "speaking"] and "spoken" in f.statuses
    # Follow-up window opens without her name, then quietly times out.
    assert f.assistant.state == LISTENING and f.statuses[-1] == "follow_up"
    f.feed(5)
    assert f.assistant.state == IDLE and f.statuses[-1] == "idle" and f.chimes == []


def test_speech_that_isnt_for_her_is_ignored_quietly():
    f = Fakes()
    f.transcripts = ["pass me the salt"]
    f.say()
    assert f.assistant.state == IDLE and not f.heard and not f.statuses and not f.chimes


def test_short_noises_are_never_transcribed():
    f = Fakes()
    f.say(frames=5)  # a cough: 0.24 s
    assert f.hints == [] and f.assistant.state == IDLE


def test_just_her_name_then_the_question():
    f = Fakes()
    f.transcripts = ["Edith?", "what's the capital of France"]
    f.say()
    assert f.assistant.state == LISTENING and f.chimes == ["listen"]
    f.say()
    assert f.heard == ["what's the capital of France"] and f.spoken


def test_push_to_talk_listens_and_a_second_press_ends_the_question():
    f = Fakes()
    f.transcripts = ["how far is the moon"]
    f.assistant.talk()
    f.assistant._drain_control()
    assert f.assistant.state == LISTENING
    f.speech = [SPEECH] * 4
    f.feed(4)  # still talking...
    f.assistant.talk()  # ...pressed again: answer what was said so far
    f.assistant._drain_control()
    assert f.heard == ["how far is the moon"]


def test_stop_command_gets_no_reply():
    f = Fakes(tokens=None)
    f.transcripts = ["Edith, never mind"]
    f.say()
    assert f.heard and not f.spoken and f.assistant.state == IDLE


def test_saying_her_name_interrupts_a_reply_in_progress():
    f = Fakes()
    release, started = threading.Event(), threading.Event()
    workers = []

    def slow_respond(text, on_token):
        f.heard.append(text)
        if len(f.heard) == 1:
            started.set()
            release.wait(5)
            on_token("This answer arrives too late.")
            return "This answer arrives too late."
        on_token("Sure.")
        return "Sure."

    def spawn(fn, *args):
        workers.append(threading.Thread(target=fn, args=args, daemon=True))
        workers[-1].start()

    f.assistant.respond = slow_respond
    f.assistant.spawn = spawn
    f.transcripts = ["Edith, write me a long story"]
    f.say()
    assert started.wait(5) and f.assistant.state == BUSY

    f.transcripts = ["Edith, stop that and tell me a joke"] * 2
    f.say()  # her name while she's working: checked in the background...
    workers[1].join(5)
    f.assistant._drain_control()  # ...and it interrupts
    assert f.cancelled >= 1
    for w in workers[2:]:
        w.join(5)
    release.set()
    workers[0].join(5)
    f.assistant._drain_control()
    assert "This answer arrives too late." not in f.spoken
    assert f.heard[-1] == "stop that and tell me a joke" and f.spoken == ["Sure."]


def test_pause_stops_the_microphone():
    f = Fakes()
    f.assistant.toggle_pause()
    f.assistant._drain_control()
    assert f.assistant.paused and not f.mic.running
    f.assistant.talk()  # talking resumes listening
    f.assistant._drain_control()
    assert not f.assistant.paused and f.mic.running and f.assistant.state == LISTENING


def test_custom_wake_word_model_still_works():
    f = Fakes()
    scores = [0.1, 0.9]

    class Wake:
        def process(self, frame):
            return scores.pop(0) if scores else 0.0

        def reset(self):
            pass

    f.assistant.wake = Wake()
    f.feed(2)
    assert f.assistant.state == LISTENING and f.chimes == ["listen"]


# ------------------------------------------------------------ the plugin itself


@pytest.fixture
def plugin(tmp_path, monkeypatch):
    """Edith's answering code against a fake LlamaRun."""
    from llamarun import _rpc, chats

    from edith_assistant.plugin import Edith

    calls = []
    replies = []

    def transport(method, params):
        calls.append((method, dict(params)))
        if method in ("chats.send", "chats.continue"):
            result = replies.pop(0)
            for i, token in enumerate(result.pop("_tokens", [])):
                chats._deliver({"stream": params["stream"], "seq": i, "type": "token", "text": token})
            return result
        return None

    _rpc.set_transport(transport, lambda m, p: None)
    edith = Edith()
    edith.config = Config(notifications=False)
    edith.session = ChatSession()

    class Assistant:
        paused_after = False

        def pause_after_reply(self):
            self.paused_after = True

    edith.assistant = Assistant()
    yield edith, calls, replies
    _rpc.set_transport(None)


def test_questions_go_to_one_chat_with_voice_instructions(plugin):
    edith, calls, replies = plugin
    replies += [
        {"chat_id": "c1", "message_id": "m1", "text": "It's sunny.", "status": "done", "_tokens": ["It's ", "sunny."]},
        {"chat_id": "c1", "message_id": "m2", "text": "Yes.", "status": "done"},
    ]
    tokens = []
    assert edith._respond("what's the weather", tokens.append) == "It's sunny."
    assert tokens == ["It's ", "sunny."]
    assert edith._respond("will it rain", tokens.append) == "Yes."
    sends = [p for m, p in calls if m == "chats.send"]
    assert "chat_id" not in sends[0] and sends[1]["chat_id"] == "c1"
    assert sends[0]["voice"] is True and sends[0]["tools"] is True and "You are Edith" in sends[0]["instructions"]


def test_tool_limit_can_be_continued_by_voice(plugin):
    edith, calls, replies = plugin
    replies += [
        {"chat_id": "c1", "message_id": "m1", "text": "Working on it.", "status": "done", "paused": True},
        {"chat_id": "c1", "message_id": "m1", "text": "Working on it. All done.", "status": "done"},
    ]
    tokens = []
    first = edith._respond("build a castle in blender", tokens.append)
    assert "Say continue" in first and edith.session.paused
    edith._respond("keep going", tokens.append)
    assert [m for m, _ in calls if m.startswith("chats.")] == ["chats.send", "chats.continue"]
    assert not edith.session.paused


def test_model_errors_are_spoken(plugin):
    edith, calls, replies = plugin
    replies.append({"chat_id": "c1", "message_id": "m1", "text": "", "status": "error", "error": "Ollama is not running."})
    tokens = []
    reply = edith._respond("hello", tokens.append)
    assert reply == "Sorry, that didn't work. Ollama is not running." and tokens == [reply]


def test_voice_commands_reach_the_app(plugin):
    edith, calls, replies = plugin
    assert edith._respond("Edith, never mind", lambda t: None) is None
    edith.session.finished("c9")
    assert edith._respond("show me the chat", lambda t: None) == "Here it is."
    assert ("chats.open", {"chat_id": "c9"}) in calls
    assert edith._respond("start over", lambda t: None) == "Okay, fresh start." and edith.session.chat_id is None
    assert "stop listening" in edith._respond("stop listening", lambda t: None) and edith.assistant.paused_after
