"""Access to the language models configured in LlamaRun."""

from __future__ import annotations

from typing import Callable, List, Optional

from . import _rpc


def get_selected_model() -> str:
    """Return the id of the model selected in Settings (may be empty)."""
    return str(_rpc.call("llm.get_selected_model"))


def get_available_models() -> List[str]:
    """Return ids of all usable models: cloud models plus locally installed Ollama models."""
    return [str(m) for m in _rpc.call("llm.get_available_models") or []]


def generate(
    prompt: str,
    *,
    model: Optional[str] = None,
    system: Optional[str] = None,
    think: Optional[bool] = None,
    on_token: Optional[Callable[[str], None]] = None,
) -> str:
    """Generate a complete response for ``prompt`` and return it as text.

    Runs headlessly: nothing is shown in the overlay and plugin generation
    hooks are *not* fired, so it is safe to call from inside a hook.
    ``model`` defaults to the currently selected model.

    SDK 1.10:
    - ``system``: instructions for this request, sent as its system message.
    - ``think``: ``False`` turns a thinking model's reasoning off (for a cloud
      model, its lowest level), ``True`` turns it on. Left out, the model's
      default from Model settings applies.
    - ``on_token``: gets the reply as it streams, on a worker thread.
    """
    params = {"prompt": str(prompt)}
    if model:
        params["model"] = model
    if system:
        params["system"] = str(system)
    if think is not None:
        params["think"] = bool(think)
    if on_token is None:
        return str(_rpc.call("llm.generate", params))
    from . import chats

    return str(chats._call_streaming("llm.generate", params, on_token=on_token))
