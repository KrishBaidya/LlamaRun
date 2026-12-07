"""3D Studio: a three.js scene in a TSX panel, laid out by you or by your model.

The panel draws the scene with react-three-fiber and drei (npm libraries).
Python keeps the scene in storage and, when asked, turns a description into
objects with ``llm.generate``.
"""

import json
import re

import llamarun
from llamarun import llm, storage, ui

SHAPES = ["box", "sphere", "torus", "cone", "cylinder", "knot", "icosahedron"]
START = [
    {"shape": "knot", "color": "#e0752d", "position": [0, 1.2, 0], "scale": 0.8, "wobble": 0.3},
    {"shape": "sphere", "color": "#3b82f6", "position": [-2, 0.6, 1], "scale": 0.6, "wobble": 0},
    {"shape": "box", "color": "#10b981", "position": [2, 0.5, -0.5], "scale": 0.7, "wobble": 0},
]

PROMPT = """Lay out a small 3D scene for this description: {description}

Answer with JSON only: a list of 1 to 12 objects, each
{{"shape": one of {shapes}, "color": "#rrggbb", "position": [x, y, z], "scale": 0.2 to 2, "wobble": 0 to 1}}.
Keep x and z between -4 and 4 and y between 0 and 4 (the floor is y = 0)."""


def _clean(objects):
    """Keeps only well-formed objects, whatever the model returned."""
    out = []
    for o in objects if isinstance(objects, list) else []:
        if not isinstance(o, dict) or o.get("shape") not in SHAPES:
            continue
        color = o.get("color") if re.fullmatch(r"#[0-9a-fA-F]{6}", str(o.get("color", ""))) else "#cccccc"
        try:
            pos = [max(-4.0, min(4.0, float(v))) for v in list(o.get("position", [0, 0.5, 0]))[:3]]
            pos[1] = max(0.0, pos[1])
            scale = max(0.2, min(2.0, float(o.get("scale", 1))))
            wobble = max(0.0, min(1.0, float(o.get("wobble", 0))))
        except (TypeError, ValueError):
            continue
        if len(pos) == 3:
            out.append({"shape": o["shape"], "color": color, "position": pos, "scale": scale, "wobble": wobble})
    return out[:12]


class Studio3D(llamarun.Plugin):
    def on_load(self):
        self.panel = None

    def open(self):
        if self.panel is None:
            objects = _clean(storage.get("objects")) or START
            self.panel = ui.panel("3D Studio", tsx="Studio", state={"objects": objects, "shapes": SHAPES}, width=1000, height=640)
            self.panel.on("save", self._save)
            self.panel.on("design", self._design)
        self.panel.show()

    def _save(self, objects):
        objects = _clean(objects)
        storage.set("objects", objects)
        self.panel.set_state(objects=objects)

    def _design(self, description):
        """call('design', text) in the panel resolves with the new objects."""
        reply = llm.generate(PROMPT.format(description=str(description)[:500], shapes=SHAPES))
        match = re.search(r"\[.*\]", reply, re.S)
        objects = _clean(json.loads(match.group(0))) if match else []
        if not objects:
            raise ValueError("The model didn't describe any objects. Try again, or describe it differently.")
        self._save(objects)
        return objects
