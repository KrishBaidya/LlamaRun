"""Scoring names against what the user typed, the way launchers rank apps.

``score(query, name)`` is 0 for no match and up to 100 for an exact one:
exact > prefix > a word starts with it > initials ("vsc" for Visual Studio
Code) > a substring > the letters in order.
"""

from __future__ import annotations

import re
from functools import lru_cache
from typing import Callable, Iterable, List, Tuple, TypeVar

T = TypeVar("T")

_WORD = re.compile(r"[a-z0-9]+")
_NOT_WORD = re.compile(r"[^a-z0-9]")
_HUMP = re.compile(r"([a-z])([A-Z])")

#: The least a name scores that holds what was typed, other than as letters spread over it.
CLOSE = 50


def _words(text: str) -> List[str]:
    # "VisualStudioCode" and "visual-studio_code" both give visual, studio, code.
    return _WORD.findall(_HUMP.sub(r"\1 \2", text).lower())


@lru_cache(maxsize=8)
def _typed(query: str) -> Tuple[str, str, Tuple[str, ...]]:
    """The query lowercased, without spaces, and in words: worked out once, not again for every name it's scored against."""
    q = query.strip().lower()
    return q, q.replace(" ", ""), tuple(q.split())


def score(query: str, name: str) -> float:
    q, compact, parts = _typed(query)
    n = name.strip().lower()
    if not q or not n:
        return 0.0
    if q == n:
        return 100.0
    if n.startswith(q):
        return 90.0 - min(10.0, (len(n) - len(q)) / 4)
    words = _words(name)
    if any(w.startswith(q) for w in words):
        return 75.0 - min(10.0, (len(n) - len(q)) / 6)
    initials = "".join(w[0] for w in words)
    if len(compact) >= 2 and initials.startswith(compact):
        return 70.0
    if q in n:
        return 55.0 - min(10.0, n.index(q) / 3)
    # Ignoring punctuation and spaces: "wifi" finds "Wi-Fi settings".
    squashed = _NOT_WORD.sub("", n)
    if len(compact) >= 3 and squashed.startswith(compact):
        return 80.0
    if len(compact) >= 3 and compact in squashed:
        return 55.0
    # Every typed word starts some word of the name ("stu cod").
    if len(parts) > 1 and all(any(w.startswith(p) for w in words) for p in parts):
        return 65.0
    # The letters in order, closer together scoring higher.
    pos, gaps = -1, 0
    for ch in compact:
        found = n.find(ch, pos + 1)
        if found < 0:
            return 0.0
        if pos >= 0:
            gaps += found - pos - 1
        pos = found
    if len(compact) < 3:
        return 0.0
    return max(5.0, 40.0 - gaps * 1.5)


def search_key(name: str) -> str:
    """A name as :func:`matcher` looks at it: in lower case, then without its punctuation, then its words' initials."""
    lowered = name.lower()
    return f"{lowered}\n{_NOT_WORD.sub('', lowered)}\n{''.join(w[0] for w in _words(name))}"


def matcher(query: str) -> Callable[[str], bool]:
    """A quick test of names by their :func:`search_key`: only those that pass can score :data:`CLOSE` or more."""
    q, compact, parts = _typed(query)
    if len(parts) > 1:
        return lambda key: q in key or compact in key or all(p in key for p in parts)
    return lambda key: q in key


def rank(query: str, items: Iterable[T], key: Callable[[T], str], *, limit: int = 10,
         minimum: float = 1.0) -> List[Tuple[float, T]]:
    """The best matches for ``query``, best first, as (score, item)."""
    scored = [(score(query, key(item)), item) for item in items]
    scored = [pair for pair in scored if pair[0] >= minimum]
    scored.sort(key=lambda pair: -pair[0])
    return scored[:limit]
