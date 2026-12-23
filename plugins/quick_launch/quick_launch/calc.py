"""The calculator: arithmetic and unit conversion.

Nothing here runs ``eval``: expressions are parsed with :mod:`ast` and only
numbers, arithmetic and a short list of math functions are allowed.

    evaluate("2^10 + sqrt(16)")   -> 1028.0
    convert("10 km to mi")        -> Conversion(10, "km", 6.2137…, "mi")
"""

from __future__ import annotations

import ast
import math
import operator
import re
from dataclasses import dataclass
from typing import Callable, Dict, Optional

_FUNCS: Dict[str, Callable[..., float]] = {
    "sqrt": math.sqrt, "cbrt": lambda x: math.copysign(abs(x) ** (1 / 3), x),
    "sin": math.sin, "cos": math.cos, "tan": math.tan, "asin": math.asin, "acos": math.acos, "atan": math.atan,
    "sinh": math.sinh, "cosh": math.cosh, "tanh": math.tanh,
    "log": math.log10, "log10": math.log10, "log2": math.log2, "ln": math.log, "exp": math.exp,
    "abs": abs, "round": round, "floor": math.floor, "ceil": math.ceil,
    "fact": math.factorial, "factorial": math.factorial, "deg": math.degrees, "rad": math.radians,
    "min": min, "max": max,
}
_CONSTS = {"pi": math.pi, "e": math.e, "tau": math.tau}
_BINOPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow,
}
_UNARY = {ast.UAdd: operator.pos, ast.USub: operator.neg}
_MAX_POWER = 10_000
_MAX_BITS = 14_000  # about 4,200 digits: Python writes out no whole number longer than 4,300


class CalcError(ValueError):
    pass


def _join_thousands(text: str) -> str:
    """``1,000,000`` as ``1000000``, but not in ``max(5,100)``, where a comma separates two numbers."""
    out, separates = [], []
    for i, ch in enumerate(text):
        if ch == "(":
            separates.append(text[:i].rstrip().endswith(("min", "max")))
        elif ch == ")" and separates:
            separates.pop()
        elif ch == "," and not any(separates) and text[i - 1:i].isdigit() and re.match(r"\d{3}\b", text[i + 1:]):
            continue
        out.append(ch)
    return "".join(out)


def _prepare(text: str) -> str:
    s = text.strip().lower()
    s = s.replace("×", "*").replace("÷", "/").replace("−", "-").replace("^", "**")
    s = _join_thousands(s)
    s = re.sub(r"(\d+(?:\.\d+)?)\s*%\s*of\s+", r"(\1/100)*", s)  # 15% of 80
    s = re.sub(r"(\d+(?:\.\d+)?)\s*%(?!\s*[\d(.a-z])", r"(\1/100)", s)  # 20%, but 7 % 2 stays modulo
    s = re.sub(r"(\d+)\s*!", r"fact(\1)", s)
    s = re.sub(r"(?<![a-z\d.])(\d[\d.]*)\s*(\(|pi\b|e\b|sqrt|[a-z]{2,}\()", r"\1*\2", s)  # 2pi, 3(4+1), but not log10(5)
    return s


def _eval(node: ast.AST) -> float:
    if isinstance(node, ast.Expression):
        return _eval(node.body)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return node.value
    if isinstance(node, ast.Name) and node.id in _CONSTS:
        return _CONSTS[node.id]
    if isinstance(node, ast.BinOp) and type(node.op) in _BINOPS:
        left, right = _eval(node.left), _eval(node.right)
        if isinstance(node.op, ast.Pow) and (abs(right) > _MAX_POWER or (isinstance(left, int) and abs(left) > 1 and right * math.log2(abs(left)) > _MAX_BITS)):
            raise CalcError("That power is too large")
        return _BINOPS[type(node.op)](left, right)
    if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY:
        return _UNARY[type(node.op)](_eval(node.operand))
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _FUNCS and not node.keywords:
        args = [_eval(a) for a in node.args]
        if node.func.id in ("fact", "factorial") and (len(args) != 1 or args[0] > 1000):
            raise CalcError("That factorial is too large")
        return _FUNCS[node.func.id](*args)
    raise CalcError("Not a calculation")


def evaluate(text: str) -> float:
    """The value of an arithmetic expression; raises :class:`CalcError` if it isn't one."""
    s = _prepare(text) if len(text) <= 300 else ""
    if not s or len(s) > 300:
        raise CalcError("Not a calculation")
    try:
        tree = ast.parse(s, mode="eval")
    except SyntaxError as exc:
        raise CalcError("Not a calculation") from exc
    try:
        value = _eval(tree)
    except (ZeroDivisionError, OverflowError, ValueError, TypeError) as exc:
        raise CalcError(str(exc) or "Can't calculate that") from exc
    if isinstance(value, complex) or (isinstance(value, float) and (math.isnan(value) or math.isinf(value))):
        raise CalcError("Can't calculate that")
    if isinstance(value, int) and value.bit_length() > _MAX_BITS:
        raise CalcError("That number is too long")
    return value


def looks_like_math(text: str) -> bool:
    """Worth trying as a calculation: has a digit or constant, and an operator or function (not just a number)."""
    s = text.strip().lower()
    if not s or not re.search(r"\d|\bpi\b", s):
        return False
    if re.fullmatch(r"[\d.,\s]+", s):
        return False
    return bool(re.search(r"[-+*/^%!×÷()]|\b(" + "|".join(_FUNCS) + r")\b|\bpi\b", s))


def format_number(value: float) -> str:
    if isinstance(value, int) or (isinstance(value, float) and value.is_integer() and abs(value) < 1e16):
        return f"{int(value):,}"
    if abs(value) >= 1e16 or (value != 0 and abs(value) < 1e-6):
        return f"{value:.6g}"
    return f"{value:,.10f}".rstrip("0").rstrip(".")


def plain_number(value: float) -> str:
    """The number to copy: no thousands separators."""
    return format_number(value).replace(",", "")


# ------------------------------------------------------------------ units

# Each dimension maps unit aliases to how many base units one of them is.
_UNITS: Dict[str, Dict[str, float]] = {
    "length": {
        "mm": 0.001, "millimeter": 0.001, "millimetre": 0.001, "cm": 0.01, "centimeter": 0.01, "centimetre": 0.01,
        "m": 1, "meter": 1, "metre": 1, "km": 1000, "kilometer": 1000, "kilometre": 1000,
        "in": 0.0254, "inch": 0.0254, "inches": 0.0254, '"': 0.0254, "ft": 0.3048, "foot": 0.3048, "feet": 0.3048, "'": 0.3048,
        "yd": 0.9144, "yard": 0.9144, "mi": 1609.344, "mile": 1609.344, "nmi": 1852, "nautical mile": 1852,
        "um": 1e-6, "micrometer": 1e-6, "nm": 1e-9, "nanometer": 1e-9, "ly": 9.4607e15, "light year": 9.4607e15,
    },
    "mass": {
        "mg": 1e-6, "milligram": 1e-6, "g": 0.001, "gram": 0.001, "kg": 1, "kilo": 1, "kilogram": 1,
        "t": 1000, "tonne": 1000, "ton": 907.18474, "lb": 0.45359237, "lbs": 0.45359237, "pound": 0.45359237,
        "oz": 0.028349523125, "ounce": 0.028349523125, "st": 6.35029318, "stone": 6.35029318,
    },
    "volume": {
        "ml": 0.001, "milliliter": 0.001, "millilitre": 0.001, "l": 1, "liter": 1, "litre": 1,
        "cl": 0.01, "dl": 0.1, "m3": 1000, "cubic meter": 1000, "gal": 3.785411784, "gallon": 3.785411784,
        "qt": 0.946352946, "quart": 0.946352946, "pt": 0.473176473, "pint": 0.473176473,
        "cup": 0.2365882365, "floz": 0.0295735295625, "fl oz": 0.0295735295625, "tbsp": 0.01478676478125,
        "tsp": 0.00492892159375, "teaspoon": 0.00492892159375, "tablespoon": 0.01478676478125,
    },
    "speed": {
        "m/s": 1, "mps": 1, "km/h": 1 / 3.6, "kmh": 1 / 3.6, "kph": 1 / 3.6, "mph": 0.44704,
        "knot": 0.514444, "knots": 0.514444, "kn": 0.514444, "ft/s": 0.3048,
    },
    "time": {
        "ms": 0.001, "millisecond": 0.001, "s": 1, "sec": 1, "second": 1, "min": 60, "minute": 60,
        "h": 3600, "hr": 3600, "hour": 3600, "day": 86400, "d": 86400, "week": 604800, "wk": 604800,
        "month": 2629746, "year": 31556952, "yr": 31556952,
    },
    "data": {
        "b": 1, "byte": 1, "kb": 1000, "mb": 1e6, "gb": 1e9, "tb": 1e12, "pb": 1e15,
        "kib": 1024, "mib": 1024 ** 2, "gib": 1024 ** 3, "tib": 1024 ** 4,
        "bit": 0.125, "kbit": 125, "mbit": 125000, "gbit": 1.25e8,
    },
    "area": {
        "m2": 1, "sqm": 1, "square meter": 1, "km2": 1e6, "sqkm": 1e6, "ha": 1e4, "hectare": 1e4,
        "acre": 4046.8564224, "ft2": 0.09290304, "sqft": 0.09290304, "square foot": 0.09290304, "square feet": 0.09290304,
        "mi2": 2589988.110336, "sqmi": 2589988.110336, "cm2": 1e-4, "in2": 0.00064516, "sqin": 0.00064516,
    },
    "energy": {
        "j": 1, "joule": 1, "kj": 1000, "cal": 4.184, "kcal": 4184, "calorie": 4.184, "wh": 3600, "kwh": 3.6e6, "ev": 1.602176634e-19,
    },
    "pressure": {"pa": 1, "kpa": 1000, "bar": 1e5, "psi": 6894.757293168, "atm": 101325, "mmhg": 133.322387415},
    "angle": {"deg": math.pi / 180, "degree": math.pi / 180, "rad": 1, "radian": 1, "grad": math.pi / 200, "turn": 2 * math.pi},
}
_TEMPERATURE = {"c": "C", "°c": "C", "celsius": "C", "f": "F", "°f": "F", "fahrenheit": "F", "k": "K", "kelvin": "K"}

#: A Lucide icon for each kind of conversion.
KIND_ICONS = {
    "length": "ruler", "mass": "weight", "volume": "beaker", "speed": "gauge", "time": "clock", "data": "hard-drive",
    "area": "grid-2x2", "energy": "zap", "pressure": "gauge", "angle": "triangle-right", "temperature": "thermometer",
}


def _unit_key(raw: str) -> str:
    u = raw.strip().lower().replace("²", "2").replace("³", "3").replace("per hour", "/h")
    if u.endswith("s") and len(u) > 3 and u not in ("mps", "knots", "lbs") and not u.endswith("ss"):
        singular = u[:-1]
        if any(singular in table for table in _UNITS.values()):
            return singular
    return u


def _dimension(unit: str) -> Optional[str]:
    for dim, table in _UNITS.items():
        if unit in table:
            return dim
    return None


@dataclass
class Conversion:
    amount: float
    from_unit: str
    value: float
    to_unit: str
    kind: str  # a dimension or "temperature"


_SEPARATOR = re.compile(r"\s+(?:to|in|into|as|=|->)\s+", re.I)


def _temperature(value: float, src: str, dst: str) -> float:
    kelvin = {"C": value + 273.15, "F": (value - 32) * 5 / 9 + 273.15, "K": value}[src]
    return {"C": kelvin - 273.15, "F": (kelvin - 273.15) * 9 / 5 + 32, "K": kelvin}[dst]


def _splits(text: str):
    """Every way to read ``text`` as "<amount> <unit> to <unit>": (amount text, from, to)."""
    s = text.strip()
    for sep in _SEPARATOR.finditer(s):
        left, to = s[: sep.start()].rstrip(), s[sep.end():].strip()
        if not to:
            continue
        # The unit is a tail of the left side; the shortest that leaves a number before it wins.
        for i in range(len(left) - 1, 0, -1):
            unit = left[i:].strip()
            if unit and not unit[0].isdigit() and left[i - 1] != "." and not (left[i - 1].isalpha() and left[i].isalpha()):
                yield left[:i], unit, to


def convert(text: str) -> Optional[Conversion]:
    """``"10 km to mi"``, ``"72 f in c"``: the conversion, or None if it isn't one."""
    for amount_text, from_raw, to_raw in _splits(text):
        src, dst = _unit_key(from_raw), _unit_key(to_raw)
        kind = None
        if src in _TEMPERATURE and dst in _TEMPERATURE:
            kind = "temperature"
        elif _dimension(src) and _dimension(src) == _dimension(dst):
            kind = _dimension(src)
        if kind is None:
            continue
        try:
            amount = evaluate(amount_text)
        except CalcError:
            continue
        if kind == "temperature":
            a, b = _TEMPERATURE[src], _TEMPERATURE[dst]
            return Conversion(amount, "°" + a if a != "K" else "K", _temperature(amount, a, b), "°" + b if b != "K" else "K", kind)
        table = _UNITS[kind]
        return Conversion(amount, from_raw, amount * table[src] / table[dst], to_raw, kind)
    return None

