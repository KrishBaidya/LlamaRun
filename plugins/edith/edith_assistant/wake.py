"""Recognising the assistant's name at the start of what was said.

There is no ready-made "Hey Edith" wake-word model, so Edith listens a
different way: the voice-activity detector cuts speech into phrases, Whisper
transcribes the start of each phrase, and this module checks whether it
begins with her name. That works for any name the user picks, and lets people
say the name and the question in one breath ("Edith, what's the weather?").

Whisper spells unusual names inconsistently ("Edith", "Edit", "Edie",
"E-dith"), so the name is matched loosely: the word, or two words run
together, must be close to the name.
"""

from __future__ import annotations

import re
from difflib import SequenceMatcher
from typing import List, Optional, Tuple

GREETINGS = {"hey", "hi", "hello", "ok", "okay", "yo", "oi", "hay", "a", "uh", "um", "so", "and"}
"""Words allowed before the name. Whisper often writes "hey" as "a" or "hay"."""
MAX_LEADING = 2
"""How many greeting words may come before the name."""
SIMILARITY = 0.75
SAME_START_SIMILARITY = 0.6
"""A looser bar when the first three letters agree ("Edie", "Edyth")."""

_WORD = re.compile(r"[\w']+")


def _norm(word: str) -> str:
    return re.sub(r"[^a-z0-9]", "", word.lower())


def similar(word: str, name: str) -> bool:
    word, name = _norm(word), _norm(name)
    if not word or not name:
        return False
    if word == name or (len(word) > len(name) and word.startswith(name) and word[len(name):] in {"s", "a"}):
        return True  # "Edith's", Whisper's occasional "Editha"
    if len(name) <= 3:  # short names must be exact, or everything matches
        return False
    ratio = SequenceMatcher(None, word, name).ratio()
    return ratio >= SIMILARITY or (word[:3] == name[:3] and ratio >= SAME_START_SIMILARITY)


def _words(text: str) -> List[Tuple[str, int, int]]:
    return [(m.group(), m.start(), m.end()) for m in _WORD.finditer(text)]


def match_name(text: str, name: str) -> Optional[str]:
    """If ``text`` starts with ``name`` (after at most two greeting words),
    return what follows it, with the joining punctuation removed; else None.

    >>> match_name("Hey Edith, what's the time?", "Edith")
    "what's the time?"
    >>> match_name("Edith.", "Edith")
    ''
    >>> match_name("I need to edit this", "Edith") is None
    True
    """
    words = _words(text)
    name_words = len(_WORD.findall(name)) or 1
    for i in range(min(MAX_LEADING, len(words)) + 1):
        if i and _norm(words[i - 1][0]) not in GREETINGS:
            break
        # The name as spoken may come out as one word or be split in two ("E dith", "Mary Jane").
        for span in {name_words, name_words + 1} if name_words == 1 else {name_words}:
            if i + span > len(words):
                continue
            heard = "".join(w for w, _, _ in words[i:i + span])
            if similar(heard, "".join(_WORD.findall(name))):
                rest = text[words[i + span - 1][2]:]
                return re.sub(r"^[\s,.:;!?\-–—]+", "", rest).strip()
    return None


def hint(name: str) -> str:
    """Primes Whisper so it spells the name the way we expect."""
    return f"Hey {name}."
