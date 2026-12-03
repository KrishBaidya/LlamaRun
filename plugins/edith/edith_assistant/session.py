"""Which LlamaRun chat the spoken conversation is in.

Each conversation with Edith is a chat in LlamaRun, so it keeps its history
there (the model sees earlier turns) and the user can read it, or carry on
typing, in the chat window. After a few quiet minutes the next question
starts a new chat.
"""

from __future__ import annotations

import threading
import time
from typing import Callable, Optional


class ChatSession:
    def __init__(self, timeout_minutes: float = 5.0, clock: Callable[[], float] = time.monotonic):
        self.timeout = max(0.0, timeout_minutes) * 60
        self._clock = clock
        self._lock = threading.Lock()
        self._chat_id: Optional[str] = None
        self._last_chat_id: Optional[str] = None
        self._last = 0.0
        self.paused = False
        """The last reply stopped at the tool-call limit and can be continued."""
        self.generating: Optional[str] = None
        """Chat id of a reply still being written, so it can be cancelled."""

    @property
    def chat_id(self) -> Optional[str]:
        """The chat to continue, or None to start a new one."""
        with self._lock:
            if self._chat_id and self.timeout and self._clock() - self._last > self.timeout:
                self._chat_id = None
                self.paused = False
            return self._chat_id

    @property
    def last_chat_id(self) -> Optional[str]:
        """The most recent chat, even if it has gone quiet (for "open the chat")."""
        return self._last_chat_id

    def started(self, chat_id: str) -> None:
        with self._lock:
            self._chat_id = self._last_chat_id = chat_id
            self.generating = chat_id
            self._last = self._clock()

    def finished(self, chat_id: str, paused: bool = False) -> None:
        with self._lock:
            self._chat_id = self._last_chat_id = chat_id
            self.generating = None
            self.paused = paused
            self._last = self._clock()

    def reset(self) -> None:
        with self._lock:
            self._chat_id = None
            self.paused = False
