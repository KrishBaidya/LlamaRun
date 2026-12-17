"""Stillglass Relay's model calls, arena validation and persistent profile."""

import json
import math
import re
from pathlib import Path
from threading import Lock

import llamarun
from llamarun import llm, storage, ui


DEFAULT_ARENA = json.loads(Path(__file__).with_name("arena.json").read_text(encoding="utf-8"))
DRONES = ("needle", "vane", "ballast")
TACTICS = ("press", "crossfire", "hold")
SLOTS = (-12, -4, 4, 12)
HEIGHTS = {"wall": (2.7, 5.0), "cover": (1.55, 2.2), "platform": (0.45, 1.1)}
DAMAGE_ZONES = ("NW", "NE", "SW", "SE")

DESIGN_PROMPT = """Design a Stillglass Relay arena, an original game about defending
a signal relay from autonomous survey drones. Interpret the mission below as a
theme, using the geometry and lighting described here. Return only a JSON object.

Required keys:
- title (max 48 characters) and brief (max 180 characters).
- palette: sky, floor, structure, accent and light, each a #rrggbb color.
  The sky is also the fog color. Choose a bright accent and readable surfaces.
- fog (0.014 to 0.055) and lighting (0.8 to 2.5).
- blocks: 6 to 16 objects, including walls, cover and jumpable platforms.
  Each has kind ("wall", "cover" or "platform"), x, z, width, depth and height.
  x and z must each be one of -12, -4, 4, 12. Use each (x,z) pair at most once.
  Leave the lanes between these slots open. Width and depth are 1.4 to 5.6.
  Heights: wall 2.7 to 5, cover 1.55 to 2.2, platform 0.45 to 1.1.
  A 36-by-36 floor, border, and a player spawn in the south are provided.
- waves: five objects with roster and tactic. Each roster is an array of
  drone types, with exactly 2, 3, 4, 5 and 6 drones respectively. Include
  at least one needle in each wave and at most one ballast per three drones.
  needle is a skirmisher, vane is a fast flanker, ballast is a slow heavy.
  Tactics: "press" closes distance, "crossfire" spreads the drones to the
  sides, and "hold" uses cover and takes short firing passes.

Mission theme as a JSON string: """

COMMAND_PROMPT = """You are the opposing drone commander in the fictional game
Stillglass Relay. Return only a JSON object with tactic, roster and radio.
Adapt the next wave to the report. Keep the same number of drones as planned,
with at least one needle and at most one ballast per three drones. Drone types
are needle (skirmisher), vane (flanker) and ballast (heavy). Use "press",
"crossfire" or "hold" for tactic. Write radio as one or two short in-universe
lines (140 characters total). Damage zones are the map quadrants where the
player was hit. The player started on the south edge.

Report as JSON: """


def _object(value):
    return value if isinstance(value, dict) else {}


def _number(value, low, high, default):
    # Bound integers before converting so arbitrarily large JSON integers are safe.
    if type(value) not in (int, float) or (type(value) is float and not math.isfinite(value)):
        return default
    return min(high, max(low, value))


def _text(value, limit, lines=1):
    if not isinstance(value, str):
        return ""
    # Remove control characters, including unpaired surrogates, before the RPC.
    cleaned = [" ".join("".join(c for c in line if c.isprintable()).split())
               for line in value[:limit * 4].splitlines()]
    return "\n".join([line for line in cleaned if line][:lines])[:limit].strip()


def _reply_object(reply):
    if not isinstance(reply, str) or len(reply) > 16000:
        return {}
    raw = reply.strip()
    fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", raw, re.I | re.S)
    try:
        return _object(json.loads(fenced[1] if fenced else raw))
    except (ValueError, RecursionError):
        return {}


def _color(value, minimum, default):
    if not isinstance(value, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", value):
        return default
    red, green, blue = (int(value[i:i + 2], 16) for i in (1, 3, 5))
    brightness = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    return value if brightness >= minimum else default


def _wave(raw, base):
    raw = _object(raw)
    roster = raw.get("roster")
    count = len(base["roster"])
    if (not isinstance(roster, list) or len(roster) != count
            or any(drone not in DRONES for drone in roster)
            or "needle" not in roster or roster.count("ballast") > count // 3):
        roster = base["roster"]
    tactic = raw.get("tactic")
    return {"roster": roster, "tactic": tactic if tactic in TACTICS else base["tactic"]}


def _arena(raw):
    raw = _object(raw)
    blocks = raw.get("blocks")
    if not isinstance(blocks, list):
        return None
    clean_blocks = []
    used = set()
    for value in blocks[:32]:
        block = _object(value)
        kind = block.get("kind")
        x, z = block.get("x"), block.get("z")
        if (not isinstance(kind, str) or kind not in HEIGHTS
                or type(x) not in (int, float) or type(z) not in (int, float)
                or x not in SLOTS or z not in SLOTS or (x, z) in used):
            continue
        used.add((x, z))
        low, high = HEIGHTS[kind]
        clean_blocks.append({
            "kind": kind, "x": x, "z": z,
            "width": _number(block.get("width"), 1.4, 5.6, 3.2),
            "depth": _number(block.get("depth"), 1.4, 5.6, 3.2),
            "height": _number(block.get("height"), low, high, low),
        })
    if len(clean_blocks) < 6 or {block["kind"] for block in clean_blocks} != HEIGHTS.keys():
        return None

    palette = _object(raw.get("palette"))
    minimums = {"sky": 0, "floor": 28, "structure": 35, "accent": 92, "light": 105}
    colors = {key: _color(palette.get(key), minimums[key], default)
              for key, default in DEFAULT_ARENA["palette"].items()}
    waves = raw.get("waves")
    waves = waves if isinstance(waves, list) else []
    return {
        "title": _text(raw.get("title"), 48) or "Uncharted Relay",
        "brief": _text(raw.get("brief"), 180) or DEFAULT_ARENA["brief"],
        "palette": colors, "blocks": clean_blocks,
        "fog": _number(raw.get("fog"), 0.014, 0.055, DEFAULT_ARENA["fog"]),
        "lighting": _number(raw.get("lighting"), 0.8, 2.5, DEFAULT_ARENA["lighting"]),
        "waves": [_wave(waves[i] if i < len(waves) else {}, base)
                  for i, base in enumerate(DEFAULT_ARENA["waves"])],
    }


class StillglassRelay(llamarun.Plugin):
    def on_load(self):
        self.panel = None
        self.model_lock = Lock()
        self.profile_lock = Lock()

    def open(self):
        if self.panel is None:
            saved = _arena(storage.get("last_arena"))
            best = int(_number(storage.get("high_score"), 0, 100000, 0))
            self.panel = ui.panel("Stillglass Relay", tsx="Arena", width=1120, height=740,
                                  state={"lastArena": saved, "highScore": best})
            self.panel.on("design", self._design)
            self.panel.on("command", self._command)
            self.panel.on("remember", self._remember)
            self.panel.on("score", self._score)
        self.panel.show()

    def _ask(self, prompt):
        # Panel reloads and bridge timeouts can outlive a single UI session.
        if not self.model_lock.acquire(blocking=False):
            return {}
        try:
            return _reply_object(llm.generate(prompt))
        except (llamarun.PluginError, PermissionError):
            return {}
        finally:
            self.model_lock.release()

    def _design(self, theme):
        theme = _text(theme, 240)
        arena = _arena(self._ask(DESIGN_PROMPT + json.dumps(theme))) if theme else None
        return {"arena": arena or DEFAULT_ARENA, "designed": arena is not None}

    def _command(self, report):
        report = _object(report)
        index = _number(report.get("nextIndex"), 1, len(DEFAULT_ARENA["waves"]) - 1, 1)
        index = int(index)
        planned = _wave(report.get("planned"), DEFAULT_ARENA["waves"][index])
        zones = _object(report.get("damageZones"))
        summary = {
            "arena": _text(report.get("arena"), 48),
            "nextWave": index + 1,
            "accuracyPercent": round(_number(report.get("accuracy"), 0, 100, 0)),
            "clearSeconds": round(_number(report.get("seconds"), 0, 1800, 0), 1),
            "damageZones": {zone: int(_number(zones.get(zone), 0, 100, 0)) for zone in DAMAGE_ZONES},
            "planned": planned,
        }
        reply = self._ask(COMMAND_PROMPT + json.dumps(summary, separators=(",", ":")))
        radio = _text(reply.get("radio"), 140, lines=2)
        # Apply changes with a matching radio transmission. An empty reply keeps the plan.
        return {"wave": _wave(reply, planned), "radio": radio} if radio else None

    def _remember(self, value):
        arena = _arena(value)
        if arena is None:
            return
        with self.profile_lock:
            storage.set("last_arena", arena)
            self.panel.set_state(lastArena=arena)

    def _score(self, value):
        score = int(_number(value, 0, 100000, 0))
        with self.profile_lock:
            best = int(_number(storage.get("high_score"), 0, 100000, 0))
            if score > best:
                storage.set("high_score", score)
                self.panel.set_state(highScore=score)
