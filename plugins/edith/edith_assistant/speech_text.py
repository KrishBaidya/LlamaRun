"""Turning model output into something pleasant to hear, and spotting spoken commands."""

from __future__ import annotations

import re
from typing import List, Optional

_CODE_BLOCK = re.compile(r"```.*?(?:```|$)", re.S)
_INLINE_CODE = re.compile(r"`([^`]*)`")
_IMAGE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_URL = re.compile(r"https?://\S+")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s*", re.M)
_BULLET = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+", re.M)
_QUOTE = re.compile(r"^\s*>\s?", re.M)
_TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{3,}.*$", re.M)
_EMPHASIS = re.compile(r"(\*{1,3}|_{2,3}|~~)(.+?)\1")
_SENTENCE_END = re.compile(r"(?<=[.!?])[\"')\]]*\s+")
CODE_NOTE = " I've left out the code here; it's in the chat. "


def to_speech(text: str) -> str:
    """Strip markdown so a speech engine doesn't read out symbols or code."""
    text = _CODE_BLOCK.sub(CODE_NOTE, text)
    text = _IMAGE.sub(r"\1", text)
    text = _LINK.sub(r"\1", text)
    text = _URL.sub("this link", text)
    text = _INLINE_CODE.sub(r"\1", text)
    text = _TABLE_RULE.sub("", text)
    text = _HEADING.sub("", text)
    text = _QUOTE.sub("", text)
    # Bullet items become sentences so the voice pauses between them.
    text = _BULLET.sub("", text)
    text = re.sub(r"(?<![.!?:;,])\n(?=\S)", ".\n", text)
    text = _EMPHASIS.sub(r"\2", text)
    text = text.replace("|", ", ")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\s*\n\s*", " ", text)
    text = re.sub(r"\s+([.,!?;:])", r"\1", text)
    text = re.sub(r"([.!?])\.+", r"\1", text)
    return text.strip()


def split_sentences(text: str) -> List[str]:
    """Split speech text into sentences, so speaking can be stopped between them."""
    return [s.strip() for s in _SENTENCE_END.split(text) if s.strip()]


# A place a streamed reply can be cut and spoken: the end of a sentence, or of a line.
_BREAK = re.compile(r"(?<=[.!?])[\"')\]*_]*[ \t]+(?=\S)|\n+")


class SpeechStream:
    """Turns a reply streaming in as markdown into sentences ready to speak.

    Each complete sentence comes out as soon as it has arrived, so speaking
    starts while the model is still writing. A code block is held back until
    it closes and then spoken as a short note instead of being read out.
    """

    def __init__(self) -> None:
        self._buffer = ""

    def feed(self, text: str) -> List[str]:
        self._buffer += text
        out: List[str] = []
        while True:
            cut = self._next_break()
            if cut is None:
                return out
            chunk, self._buffer = self._buffer[:cut], self._buffer[cut:]
            out += split_sentences(to_speech(chunk))

    def flush(self) -> List[str]:
        chunk, self._buffer = self._buffer, ""
        return split_sentences(to_speech(chunk))

    def _next_break(self) -> Optional[int]:
        text = self._buffer
        # Only look before an unclosed code fence; a closed block is one unit.
        fences = [m.start() for m in re.finditer(r"```", text)]
        limit = fences[-1] if len(fences) % 2 else len(text)
        blocks = [(fences[i], fences[i + 1] + 3) for i in range(0, len(fences) - 1, 2)]
        for m in _BREAK.finditer(text, 0, limit):
            if any(start <= m.start() < end for start, end in blocks):
                continue
            if m.end() >= len(text):  # might be the middle of "3.14" or "e.g." still arriving
                return None
            if to_speech(text[: m.end()]):
                return m.end()
        return None


# ------------------------------------------------------------------- commands

_STOP = {"stop", "cancel", "never mind", "nevermind", "nothing", "forget it", "be quiet", "shut up", "that's all",
         "thats all", "quiet"}
_RESET = {"new conversation", "start over", "start a new conversation", "reset", "forget everything",
          "clear the conversation", "new chat", "start a new chat", "fresh start"}
_CONTINUE = {"continue", "keep going", "go on", "carry on", "go ahead", "yes continue", "please continue"}
_OPEN = {"open the chat", "open chat", "show me the chat", "show the chat", "show me", "open the conversation",
         "show the conversation", "show me the conversation", "open it", "show it"}
_PAUSE = {"stop listening", "go to sleep", "pause listening", "sleep", "mute yourself", "take a break"}

COMMANDS = {"stop": _STOP, "reset": _RESET, "continue": _CONTINUE, "open": _OPEN, "pause": _PAUSE}


def normalize(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s']", " ", text.lower())).strip()


def command_for(text: str, name: str = "") -> Optional[str]:
    """Return the command ("stop", "reset", "continue", "open", "pause") when the
    whole utterance is one, else None."""
    said = normalize(text)
    if name:
        said = re.sub(rf"^(?:hey |ok |okay )?{re.escape(normalize(name))}\s*", "", said).strip()
    said = re.sub(r"^(?:please |ok |okay )", "", said)
    said = re.sub(r"\s*please$", "", said).strip()
    for command, phrases in COMMANDS.items():
        if said in phrases:
            return command
    return None
