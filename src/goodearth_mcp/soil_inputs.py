"""What the kept soil profile adds to the tools that were answering without it.

Pure. Each function takes a tool's finished answer and the block's KEPT soil
profile (never a fresh fetch — these tools must not add a soil-survey call to
every forecast) and returns the answer with a ``soil`` block added. Where the
soil changes what the answer says, ``soil_adjusted`` is true and the note says
how in one line. Nothing here changes a published model's output or a heat
verdict: soil sits beside them.

Where there is no kept profile the answer is unchanged but for
``soil: {"used": False, "reason": ...}``, so a caller can tell "no soil was
considered" from "the soil changed nothing".
"""

from __future__ import annotations

import math
from typing import Any

from goodearth_mcp.soil_units import METRIC, depth_words, water_amount

#: USDA drainage classes, from wettest to driest.
DRAINAGE_ORDER = (
    "very poorly drained", "poorly drained", "somewhat poorly drained",
    "moderately well drained", "well drained", "somewhat excessively drained",
    "excessively drained",
)

#: Hydrologic groups whose wet spells last: slow infiltration when wet, or a
#: high water table (a dual group's undrained half).
SLOW_GROUPS = ("C", "D", "A/D", "B/D", "C/D")

#: No profile is kept for the block yet.
NO_PROFILE = "no_soil_profile_kept"
#: A profile is kept, but for where the block's centre used to be.
OUT_OF_DATE = "soil_profile_out_of_date"
#: The kept profile says there is no soil here (water) or nothing covers it.
NO_SOIL = "no_soil_data"
#: The figure this tool would use is not in the profile.
NO_FIGURE = "figure_not_in_profile"
#: The caller gave no soil requirement to judge against.
NO_REQUIREMENT = "no_soil_requirements_given"
#: The record could not be read.
UNREADABLE = "record_unreadable"


class SoilRequirementError(ValueError):
    """A crop's or tree's soil requirement cannot be read."""


def unused(reason: str) -> dict[str, Any]:
    return {"used": False, "reason": reason}


def _value(env: Any) -> Any:
    return env.get("value") if isinstance(env, dict) else None


def site(profile: dict[str, Any]) -> dict[str, Any]:
    """The few figures the other tools use, from a profile with lab tests laid over it.

    pH is the thickness-weighted mean over 0–30 cm, where a seedling's roots
    are, of whatever each band carries (a measured test where there is one).
    """
    col = profile.get("column") or {}
    total = weight = 0.0
    sources: set[str] = set()
    for b in profile.get("bands") or []:
        top, bottom = b.get("top_cm", 0), b.get("bottom_cm", 0)
        if bottom > 30:
            continue
        env = b.get("ph_h2o") or {}
        v = _value(env)
        if v is None:
            continue
        total += v * (bottom - top)
        weight += bottom - top
        sources.add(str(env.get("source")))
    drainage = _value(col.get("drainage_class"))
    return {
        "coverage": profile.get("coverage"),
        "ph_0_30cm": round(total / weight, 1) if weight else None,
        "ph_source": "measured" if "measured" in sources else (sources.pop() if len(sources) == 1 else None),
        "drainage_class": drainage,
        "hydrologic_group": _value(col.get("hydrologic_group")),
        "restrictive_depth_cm": _value(col.get("restrictive_depth_cm")),
        "awc_root_zone_mm": _value(col.get("awc_root_zone_mm")),
    }


def drainage_rank(name: Any) -> int | None:
    key = str(name or "").strip().lower()
    return DRAINAGE_ORDER.index(key) if key in DRAINAGE_ORDER else None


def slow_draining(s: dict[str, Any]) -> bool:
    """Ground where wet spells last: a slow hydrologic group, or poorly drained or worse."""
    group = str(s.get("hydrologic_group") or "").strip().upper()
    rank = drainage_rank(s.get("drainage_class"))
    return group in SLOW_GROUPS or (rank is not None and rank <= DRAINAGE_ORDER.index("somewhat poorly drained"))


def _describe_slow(s: dict[str, Any]) -> str:
    parts = []
    if s.get("hydrologic_group"):
        parts.append(f"hydrologic group {s['hydrologic_group']}")
    if s.get("drainage_class"):
        parts.append(str(s["drainage_class"]).lower())
    return ", ".join(parts) or "slow-draining"


# ── Requirements a grower states for a crop or tree ──────────────────────


def _req_number(raw: Any, name: str, field: str, lo: float, hi: float) -> float | None:
    if raw in (None, ""):
        return None
    if isinstance(raw, bool):
        raise SoilRequirementError(f"{name}: {field} must be a number")
    try:
        n = float(raw)
    except (TypeError, ValueError) as exc:
        raise SoilRequirementError(f"{name}: {field} must be a number") from exc
    if not math.isfinite(n) or not lo <= n <= hi:
        raise SoilRequirementError(f"{name}: {field} must be between {lo:g} and {hi:g}")
    return n


def requirements(entry: Any, name_keys: tuple[str, ...]) -> dict[str, Any]:
    """A crop's or tree's optional soil requirements, checked. Empty when it states none."""
    if not isinstance(entry, dict):
        return {}
    name = next((str(entry.get(k)).strip() for k in name_keys if entry.get(k)), "this crop")
    out: dict[str, Any] = {}
    lo = _req_number(entry.get("ph_min"), name, "ph_min", 3, 11)
    hi = _req_number(entry.get("ph_max"), name, "ph_max", 3, 11)
    if lo is not None and hi is not None and lo > hi:
        raise SoilRequirementError(f"{name}: ph_min is above ph_max")
    if lo is not None:
        out["ph_min"] = lo
    if hi is not None:
        out["ph_max"] = hi
    if entry.get("drainage_min") not in (None, ""):
        if drainage_rank(entry["drainage_min"]) is None:
            raise SoilRequirementError(
                f"{name}: drainage_min must be a USDA drainage class: {', '.join(DRAINAGE_ORDER)}"
            )
        out["drainage_min"] = str(entry["drainage_min"]).strip().lower()
    depth = _req_number(entry.get("root_depth_cm"), name, "root_depth_cm", 1, 500)
    if depth is not None:
        out["root_depth_cm"] = depth
    return out


def flags_for(req: dict[str, Any], s: dict[str, Any], system: str = METRIC) -> list[dict[str, str]]:
    """Where this ground misses a stated requirement. Nothing for a requirement not stated.

    The notes give depths in ``system``; the comparison is always in cm.
    """
    out: list[dict[str, str]] = []
    ph = s.get("ph_0_30cm")
    if ph is not None and "ph_min" in req and ph < req["ph_min"]:
        out.append({"flag": "ph_low", "note": f"topsoil pH {ph} is below this crop's {req['ph_min']:g}"})
    if ph is not None and "ph_max" in req and ph > req["ph_max"]:
        out.append({"flag": "ph_high", "note": f"topsoil pH {ph} is above this crop's {req['ph_max']:g}"})
    have, want = drainage_rank(s.get("drainage_class")), drainage_rank(req.get("drainage_min"))
    if have is not None and want is not None and have < want:
        out.append({"flag": "drainage", "note": f"{s['drainage_class'].lower()} is wetter than {req['drainage_min']}"})
    depth = s.get("restrictive_depth_cm")
    if depth is not None and "root_depth_cm" in req and depth < req["root_depth_cm"]:
        out.append({"flag": "rooting_depth",
                    "note": f"a restrictive layer at {depth_words(depth, system)} is shallower than the "
                            f"{depth_words(req['root_depth_cm'], system)} roots need"})
    return out


def judge_rows(
    answer: dict[str, Any], rows_key: str, name_key: str,
    entries: list[Any], name_keys: tuple[str, ...], s: dict[str, Any] | None, reason: str,
    system: str = METRIC,
) -> dict[str, Any]:
    """Add ``soil_flags`` to each row whose entry stated soil requirements.

    Rows are matched to the entries they came from by name, in order, since
    the tool sorts its rows by verdict.
    """
    reqs = [(next((str(e.get(k)).strip() for k in name_keys if isinstance(e, dict) and e.get(k)), ""),
             requirements(e, name_keys)) for e in entries]
    if not any(r for _, r in reqs):
        return {**answer, "soil": unused(NO_REQUIREMENT), "soil_adjusted": False}
    if s is None:
        return {**answer, "soil": unused(reason), "soil_adjusted": False}
    pending = list(reqs)
    rows = []
    flagged = 0
    for row in answer.get(rows_key) or []:
        idx = next((i for i, (n, _) in enumerate(pending) if n == str(row.get(name_key) or "").strip()), None)
        req = pending.pop(idx)[1] if idx is not None else {}
        if not req:
            rows.append(row)
            continue
        flags = flags_for(req, s, system)
        flagged += bool(flags)
        rows.append({**row, "soil_flags": flags})
    out = {**answer, rows_key: rows, "soil": {"used": True, **s}, "soil_adjusted": flagged > 0}
    if flagged:
        out["soil_note"] = (
            f"Adjusted for your soil: {flagged} of these miss a soil requirement you gave. "
            "The heat verdicts are unchanged."
        )
    return out


# ── Water ────────────────────────────────────────────────────────────────


#: Days of recent reference evapotranspiration the "days to empty" figure uses.
RECENT_ET0_DAYS = 7


def water(
    answer: dict[str, Any], s: dict[str, Any] | None, reason: str, system: str = METRIC,
) -> dict[str, Any]:
    """The root zone's water as a bucket: how full, and roughly how long it lasts.

    The bucket is the profile's available water over the first metre. How
    full it is comes from the fortnight's balance, on the stated assumption
    that the root zone was full when the fortnight began; how long it lasts
    is what is left divided by the past week's mean ET0. Rough on purpose,
    and it says so. It never says to water.
    """
    if s is None:
        return {**answer, "soil": unused(reason), "soil_adjusted": False}
    bucket = s.get("awc_root_zone_mm")
    if not bucket:
        return {**answer, "soil": unused(NO_FIGURE), "soil_adjusted": False}
    balance = float(((answer.get("today") or {}).get("balance_mm")) or 0.0)
    left = max(0.0, bucket - max(0.0, -balance))
    recent = [d.get("et0_mm") for d in answer.get("days") or [] if not d.get("forecast") and d.get("et0_mm") is not None]
    recent = recent[-RECENT_ET0_DAYS:]
    et0 = sum(recent) / len(recent) if recent else None
    days = round(left / et0) if et0 and et0 > 0 else None
    pct = round(100 * left / bucket)
    soil = {
        "used": True, **s,
        "pct_full": pct,
        "left_mm": round(left, 1),
        "recent_et0_mm_per_day": round(et0, 2) if et0 is not None else None,
        "days_to_empty": days,
        "assumes": "the root zone was full when the 14-day window began",
    }
    line = (f"Adjusted for your soil: its first metre holds about {water_amount(bucket, system)}; "
            f"by the balance it is about {pct}% full")
    line += f", which lasts roughly {days} days at the past week's ET0 without rain." if days is not None else "."
    return {**answer, "soil": soil, "soil_adjusted": True,
            "note": f"{answer.get('note') or ''} {line}".strip()}


# ── Annotations: disease, sowing, the station's probe ────────────────────


def disease(answer: dict[str, Any], s: dict[str, Any] | None, reason: str) -> dict[str, Any]:
    """Say when the ground holds water longer. The published models are not touched."""
    if s is None:
        return {**answer, "soil": unused(reason), "soil_adjusted": False}
    soil: dict[str, Any] = {"used": True, **s}
    if slow_draining(s):
        soil["note"] = f"Slow-draining soil ({_describe_slow(s)}): wet spells last longer here than the weather alone shows."
    return {**answer, "soil": soil, "soil_adjusted": False}


def sowing(answer: dict[str, Any], s: dict[str, Any] | None, reason: str) -> dict[str, Any]:
    """A wet-soil caution for early direct sowing on slow-draining ground."""
    if s is None:
        return {**answer, "soil": unused(reason), "soil_adjusted": False}
    soil: dict[str, Any] = {"used": True, **s}
    if slow_draining(s):
        soil["caution"] = (
            f"Slow-draining soil ({_describe_slow(s)}) stays wet longer after spring rain, "
            "so seed sown direct early sits in cold, wet ground for longer."
        )
    return {**answer, "soil": soil, "soil_adjusted": False}


def probe(answer: dict[str, Any], s: dict[str, Any] | None, reason: str) -> dict[str, Any]:
    """The plot's root-zone water beside its station's soil probe."""
    if s is None:
        return {**answer, "soil": unused(reason), "soil_adjusted": False}
    return {**answer, "soil": {
        "used": True, **s,
        "note": "The probe reads water at one point and one depth; the soil profile's figure is what the "
                "first metre can hold between field capacity and wilting point.",
    }, "soil_adjusted": False}
