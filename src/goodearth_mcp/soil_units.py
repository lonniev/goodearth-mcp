"""Soil figures in the grower's units, on the way out of a tool.

Soil is kept and computed in metric — cm of depth, mm of water, g/cm³ — and
that never changes: the record must not depend on a preference. A tool's
ANSWER is converted at the last step to the grower's choice, the ``units``
patron property ("F" for US units, "C" for metric), so an agent that never
opens the page still reads a US grower's soil in inches.

A converted figure changes its key with its unit (``awc_root_zone_mm`` →
``awc_root_zone_in``, ``top_cm`` → ``top_in``), so no key ever names a unit
its value is not in. Every answer says which system it is in, and its
``units`` map names each unit. Percentages, pH, CEC, cm³/cm³ (the same number
as in/in) and g/kg are the same in both systems and are left alone.

The site asks for metric explicitly and converts for its own toggle.
"""

from __future__ import annotations

from typing import Any

US = "US"
METRIC = "metric"

CM_PER_IN = 2.54
MM_PER_IN = 25.4
#: 1 g/cm³ = 62.428 lb/ft³.
LBFT3_PER_GCM3 = 62.428


class UnitsError(ValueError):
    """A units choice that is neither US nor metric."""


def system_of(preference: Any) -> str:
    """The unit system for a ``units`` property value, or an explicit ask.

    "F" (the property's default) and "US" are US units; "C" and "metric" are
    metric. Anything else is refused rather than guessed.
    """
    p = str(preference if preference not in (None, "") else "F").strip().lower()
    if p in ("f", "us", "imperial"):
        return US
    if p in ("c", "metric", "si"):
        return METRIC
    raise UnitsError('units must be "US" or "metric" (or leave it out for the grower\'s preference)')


def _in_from_cm(v: Any) -> Any:
    return round(v / CM_PER_IN, 1) if isinstance(v, int | float) else v


def _in_from_mm(v: Any, places: int = 2) -> Any:
    return round(v / MM_PER_IN, places) if isinstance(v, int | float) else v


def _lbft3(v: Any) -> Any:
    return round(v * LBFT3_PER_GCM3, 1) if isinstance(v, int | float) else v


def _envelope(env: Any, fn: Any) -> Any:
    """An envelope with its value and range converted; source and reason untouched."""
    if not isinstance(env, dict) or "value" not in env:
        return env
    return {**env, "value": fn(env.get("value")), "p05": fn(env.get("p05")), "p95": fn(env.get("p95"))}


def _rekey(d: dict[str, Any], old: str, new: str, fn: Any, *, envelope: bool = False) -> None:
    if old in d:
        v = d.pop(old)
        d[new] = _envelope(v, fn) if envelope else fn(v)


US_UNITS: dict[str, str] = {
    "depth": "in",
    "bulk_density": "lb/ft³",
    "restrictive_depth_in": "in",
    "awc_root_zone_in": "in of water",
}


def profile(answer: dict[str, Any], system: str) -> dict[str, Any]:
    """A ``soil_profile`` answer in ``system``. Metric passes through, labelled."""
    if system != US or not answer.get("success", True):
        return {**answer, "unit_system": METRIC} if answer.get("success", True) else answer
    out = dict(answer)
    bands = []
    for b in answer.get("bands") or []:
        nb = dict(b)
        for k in ("top_cm", "bottom_cm", "covered_cm"):
            _rekey(nb, k, k.replace("_cm", "_in"), _in_from_cm)
        if "bulk_density" in nb:
            nb["bulk_density"] = _envelope(nb["bulk_density"], _lbft3)
        bands.append(nb)
    out["bands"] = bands
    col = dict(answer.get("column") or {})
    _rekey(col, "restrictive_depth_cm", "restrictive_depth_in", _in_from_cm, envelope=True)
    _rekey(col, "awc_root_zone_mm", "awc_root_zone_in", _in_from_mm, envelope=True)
    out["column"] = col
    _rekey(out, "depth_bands_cm", "depth_bands_in", lambda bs: [[_in_from_cm(t), _in_from_cm(b)] for t, b in bs])
    _rekey(out, "root_zone_cm", "root_zone_in", lambda rz: [_in_from_cm(x) for x in rz])
    out["tests_applied"] = [
        {**{k: v for k, v in t.items() if k != "depth_cm"}, "depth_in": _in_from_cm(t.get("depth_cm"))}
        for t in answer.get("tests_applied") or []
    ]
    units = {k: v for k, v in (answer.get("units") or {}).items()
             if k not in ("depth", "bulk_density", "restrictive_depth_cm", "awc_root_zone_mm")}
    out["units"] = {**units, **US_UNITS,
                    "band_label": "labels stay in cm (0-5cm …): they name the GlobalSoilMap bands"}
    out["unit_system"] = US
    return out


def test_answer(answer: dict[str, Any], system: str) -> dict[str, Any]:
    """A ``record_soil_test`` answer in ``system``."""
    if system != US or "depth_cm" not in answer:
        return {**answer, "unit_system": METRIC} if answer.get("success") else answer
    out = {k: v for k, v in answer.items() if k != "depth_cm"}
    out["depth_in"] = _in_from_cm(answer.get("depth_cm"))
    out["unit_system"] = US
    return out


def soil_block(answer: dict[str, Any], system: str) -> dict[str, Any]:
    """The ``soil`` block another tool added, in ``system``. Unused blocks are left alone."""
    soil = answer.get("soil")
    if not isinstance(soil, dict) or not soil.get("used"):
        return answer
    s = dict(soil)
    if system == US:
        _rekey(s, "restrictive_depth_cm", "restrictive_depth_in", _in_from_cm)
        _rekey(s, "awc_root_zone_mm", "awc_root_zone_in", _in_from_mm)
        _rekey(s, "left_mm", "left_in", _in_from_mm)
        _rekey(s, "recent_et0_mm_per_day", "recent_et0_in_per_day", lambda v: _in_from_mm(v, 3))
    s["unit_system"] = system
    return {**answer, "soil": s}


def water_amount(mm: float, system: str) -> str:
    """A depth of water for a sentence: "106 mm" or "4.19 in"."""
    return f"{mm / MM_PER_IN:.2f} in" if system == US else f"{mm:.0f} mm"


def depth_words(cm: float, system: str) -> str:
    """A soil depth for a sentence: "45 cm" or "17.7 in"."""
    return f"{cm / CM_PER_IN:.1f} in" if system == US else f"{cm:g} cm"
