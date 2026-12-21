"""Web search shortcuts ("yt lofi", "wiki Pune") and opening typed URLs."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple
from urllib.parse import quote_plus


@dataclass(frozen=True)
class Engine:
    keyword: str
    name: str
    url: str  # with {q}
    icon: str = "search"


ENGINES: List[Engine] = [
    Engine("g", "Google", "https://www.google.com/search?q={q}"),
    Engine("b", "Bing", "https://www.bing.com/search?q={q}"),
    Engine("ddg", "DuckDuckGo", "https://duckduckgo.com/?q={q}"),
    Engine("yt", "YouTube", "https://www.youtube.com/results?search_query={q}", "play"),
    Engine("wiki", "Wikipedia", "https://en.wikipedia.org/w/index.php?search={q}", "book-open"),
    Engine("gh", "GitHub", "https://github.com/search?q={q}", "git-branch"),
    Engine("maps", "Google Maps", "https://www.google.com/maps/search/{q}", "map-pin"),
    Engine("amz", "Amazon", "https://www.amazon.com/s?k={q}", "shopping-cart"),
    Engine("so", "Stack Overflow", "https://stackoverflow.com/search?q={q}", "circle-question-mark"),
    Engine("r", "Reddit", "https://www.reddit.com/search/?q={q}", "message-circle"),
]
_BY_KEYWORD: Dict[str, Engine] = {e.keyword: e for e in ENGINES}


def engine(keyword_or_name: str) -> Optional[Engine]:
    k = keyword_or_name.strip().lower()
    return _BY_KEYWORD.get(k) or next((e for e in ENGINES if e.name.lower() == k), None)


def search_url(e: Engine, query: str) -> str:
    return e.url.replace("{q}", quote_plus(query.strip()))


def split_keyword(text: str) -> Optional[Tuple[Engine, str]]:
    """``"yt lofi beats"`` -> (YouTube, "lofi beats"); None when the first word isn't a keyword."""
    m = re.match(r"^\s*(\S+)\s+(.+)$", text)
    if not m:
        return None
    e = _BY_KEYWORD.get(m.group(1).lower())
    return (e, m.group(2).strip()) if e else None


_TLD = r"(?:com|org|net|io|dev|app|ai|co|in|uk|de|fr|jp|edu|gov|me|info|xyz|tv|us|ca|au|ly|gg|so|sh|to|cc|fm)"
_DOMAIN = re.compile(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+" + _TLD + r"(?::\d{1,5})?(?:[/?#]\S*)?$", re.I)
_LOCAL = re.compile(r"^(?:localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]\S*)?$", re.I)


def as_url(text: str) -> Optional[str]:
    """The link to open when the text is a URL or a bare domain ("github.com/x"), else None."""
    s = text.strip()
    if not s or " " in s:
        return None
    if re.match(r"^https?://\S+$", s, re.I):
        return s
    if _DOMAIN.match(s):
        return "https://" + s
    if _LOCAL.match(s):
        return "http://" + s
    return None
