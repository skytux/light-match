"""Noise killer: keep a lamp out of brightness and colour ranges where it buzzes.

Some bulbs whine or buzz at certain PWM duties: a band of low brightness, a
colour temperature where the two white channels are mixed in a certain ratio,
or a hue. A lamp's *avoid* ranges are applied to the command Light Match
actually sends to the real lamp (after calibration), because that is what
sets the duty that makes the noise. A value inside a range moves to the
nearest value just outside it.

The ranges are stored with the lamp (``{"brightness": [[1, 8]], "kelvin":
[[2700, 2900]], "hue": [[350, 10]], "min_sat": 30}``):

- brightness: % of the lamp's own brightness (0-255 = 0-100 %); the lowest
  step counts as 1 %, so a range from 1 % starts at the lowest level and
  moves up. A brightness is never moved to 0 (off).
- kelvin: the colour temperature sent to the lamp, kept inside its range.
- hue: degrees (0-360) of a colour sent to the lamp; ``[350, 10]`` wraps
  through red. Only colours at least ``min_sat`` % saturated are moved.

This module holds no Home Assistant state so it can be tested on its own.
"""

from __future__ import annotations

import math
from typing import Any

from homeassistant.util import color as color_util

MAX_RANGES = 10
# accepted bounds of each kind of range
LIMITS: dict[str, tuple[float, float]] = {
    "brightness": (0.0, 100.0),
    "kelvin": (1000.0, 12000.0),
    "hue": (0.0, 360.0),
}
CHANNEL_ATTRS = ("rgb_color", "rgbw_color", "rgbww_color")
HUE_STEP = 0.5  # how far outside a hue range a moved hue lands (degrees)


def _number(value: Any, what: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError(f"{what} must be a number")
    try:
        number = float(value)
    except ValueError as err:
        raise ValueError(f"{what} must be a number") from err
    if not math.isfinite(number):
        raise ValueError(f"{what} must be a number")
    return number


def clean_avoid(data: Any) -> dict[str, Any]:
    """Validated avoid ranges; ValueError if not acceptable. Empty means none."""
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ValueError("avoid ranges must be an object")
    unknown = set(data) - {*LIMITS, "min_sat"}
    if unknown:
        raise ValueError(f"unknown avoid keys: {', '.join(sorted(unknown))}")
    out: dict[str, Any] = {}
    for kind, (low, high) in LIMITS.items():
        ranges = data.get(kind) or []
        if not isinstance(ranges, list):
            raise ValueError(f"{kind} ranges must be a list")
        if len(ranges) > MAX_RANGES:
            raise ValueError(f"at most {MAX_RANGES} {kind} ranges")
        clean = []
        for item in ranges:
            if not isinstance(item, (list, tuple)) or len(item) != 2:
                raise ValueError(f"a {kind} range is [from, to]")
            a, b = (_number(v, f"{kind} range") for v in item)
            if not (low <= a <= high and low <= b <= high):
                raise ValueError(f"{kind} ranges must be within {low:g}-{high:g}")
            if kind != "hue":  # a hue range from > to wraps through 0 (350-10)
                a, b = min(a, b), max(a, b)
            digits = 0 if kind == "kelvin" else 1
            clean.append([round(a, digits), round(b, digits)])
        if clean:
            out[kind] = sorted(clean) if kind != "hue" else clean
    if "hue" in out:
        sat = _number(data.get("min_sat") or 0, "min_sat")
        if not 0 <= sat <= 100:
            raise ValueError("min_sat must be within 0-100")
        if sat:
            out["min_sat"] = round(sat, 1)
    return out


# -- brightness ---------------------------------------------------------------


def _brightness_bounds(low_pct: float, high_pct: float) -> tuple[int, int]:
    """The 1-255 brightness steps a % range covers (the lowest step counts as 1 %)."""
    low = 1 if low_pct <= 1 else round(low_pct * 255 / 100)
    return max(1, low), min(255, round(high_pct * 255 / 100))


def avoid_brightness(value: int, ranges: list[list[float]]) -> int:
    """The nearest brightness (1-255) outside every range; never 0, ties go up."""
    bounds = [_brightness_bounds(a, b) for a, b in ranges]

    def bad(x: int) -> bool:
        return any(lo <= x <= hi for lo, hi in bounds)

    if not bad(value):
        return value
    for d in range(1, 255):
        if value + d <= 255 and not bad(value + d):
            return value + d
        if value - d >= 1 and not bad(value - d):
            return value - d
    return value  # every level avoided: leave it


# -- colour temperature ---------------------------------------------------------


def avoid_kelvin(value: float, ranges: list[list[float]], low: float, high: float) -> float:
    """The nearest colour temperature within low-high outside every range; ties go up."""

    def bad(k: float) -> bool:
        return any(a <= k <= b for a, b in ranges)

    if not bad(value):
        return value
    edges = [e for a, b in ranges for e in (a - 1, b + 1) if low <= e <= high and not bad(e)]
    if not edges:
        return value
    return min(edges, key=lambda e: (abs(e - value), -e))


# -- hue --------------------------------------------------------------------


def _in_hue(h: float, a: float, b: float) -> bool:
    return a <= h <= b if a <= b else (h >= a or h <= b)


def _hue_gap(h0: float, h1: float) -> float:
    return abs(((h0 - h1 + 180) % 360) - 180)


def avoid_hue(hue: float, ranges: list[list[float]]) -> float:
    """The nearest hue outside every range (ranges may wrap through 0); ties go up."""
    hue %= 360

    def bad(h: float) -> bool:
        return any(_in_hue(h, a, b) for a, b in ranges)

    if not bad(hue):
        return hue
    edges = [
        e
        for a, b in ranges
        for e in ((a - HUE_STEP) % 360, (b + HUE_STEP) % 360)
        if not bad(e)
    ]
    if not edges:
        return hue
    return min(edges, key=lambda e: (_hue_gap(e, hue), (e - hue) % 360))


# -- commands -----------------------------------------------------------------


def apply_avoid(
    command: dict[str, Any], avoid: dict[str, Any], min_kelvin: float = 1000, max_kelvin: float = 12000
) -> dict[str, Any]:
    """The source command moved out of the lamp's avoid ranges (unchanged without ranges)."""
    if not avoid or not command:
        return command
    out = dict(command)
    if (ranges := avoid.get("brightness")) and out.get("brightness") is not None:
        out["brightness"] = avoid_brightness(int(out["brightness"]), ranges)
    if (ranges := avoid.get("kelvin")) and out.get("color_temp_kelvin") is not None:
        out["color_temp_kelvin"] = round(avoid_kelvin(float(out["color_temp_kelvin"]), ranges, min_kelvin, max_kelvin))
    if ranges := avoid.get("hue"):
        min_sat = float(avoid.get("min_sat", 0))
        if out.get("hs_color") is not None:
            hue, sat = (float(v) for v in out["hs_color"])
            if sat >= min_sat:
                moved = avoid_hue(hue, ranges)
                if moved != hue % 360:
                    out["hs_color"] = [round(moved, 2), sat]
        for attr in CHANNEL_ATTRS:
            if out.get(attr) is None:
                continue
            channels = [int(c) for c in out[attr]]
            hue, sat, val = color_util.color_RGB_to_hsv(*channels[:3])
            if sat < min_sat or val <= 0 or sat <= 0:
                continue
            moved = avoid_hue(hue, ranges)
            if moved != hue % 360:
                channels[:3] = color_util.color_hsv_to_RGB(moved, sat, val)
                out[attr] = channels
    return out
