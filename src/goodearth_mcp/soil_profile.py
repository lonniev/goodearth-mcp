"""The soil under a block, as two surveys describe it, on one set of depths.

Pure: no I/O, no billing, no npub. It takes the bodies the two sources return
and gives back one shape, so the tool and its tests read the same thing.

**Two sources, never blended.** USDA NRCS SSURGO is a soil survey: people
walked the ground, dug pits and drew map units at 1:12,000–1:63,360. ISRIC
SoilGrids is a 250 m machine-learning model of the whole planet. A profile
comes from one or the other, and every number carries which one, because a
modelled pH presented as surveyed is the one mistake this module exists to
prevent. SoilGrids is used only where the survey has no map unit at all.

**Depths.** Both are put on the GlobalSoilMap bands SoilGrids already uses:
0–5, 5–15, 15–30, 30–60, 60–100 and 100–200 cm. A SSURGO horizon is mapped on
by thickness-weighted average over the part of each band it covers.

**Units on the wire are canonical and metric.** Percent by mass for
sand/silt/clay, % for organic carbon, g/cm³, cmol(+)/kg, cm³/cm³, cm of
depth and mm of water. The page converts for its US/Metric toggle; the kept
profile never depends on it.

**Every value is an envelope**, ``{value, source, derived, p05, p95, as_of,
reason}``. A missing value always says why. Zero never means unknown.

Conversions were checked against the sources themselves:

* SoilGrids — the mapped-unit table on docs.isric.org (SoilGrids FAQ, "units")
  and the ``unit_measure.d_factor`` the REST API returns, which agree. The
  water-content layers are 10⁻³ cm³/cm³ on the wire, so cm³/cm³ = mapped/1000.
* SSURGO — NRCS "Tables and Columns" and "Table Column Descriptions" reports:
  ``om_r`` weight % of the <2 mm fraction, ``awc_r`` cm/cm (a volume fraction,
  fragments included), ``dbthirdbar_r`` g/cm³, ``cec7_r`` meq/100 g (the same
  number as cmol(+)/kg), ``chfrags.fragvol_r`` volume % of the ≥2 mm fraction.
  Organic carbon is ``om_r / 1.724`` (Van Bemmelen, the factor NRCS's own Soil
  Data Access examples use) and is marked derived.
"""

from __future__ import annotations

import math
from datetime import datetime
from typing import Any

#: GlobalSoilMap depth bands, top and bottom in cm. The same six SoilGrids maps.
BANDS: tuple[tuple[int, int], ...] = ((0, 5), (5, 15), (15, 30), (30, 60), (60, 100), (100, 200))

#: The root zone the water figure is summed over: the bands through 60–100 cm.
ROOT_ZONE_CM = (0, 100)

#: Van Bemmelen: organic matter is about 1.724 × organic carbon.
OM_TO_OC = 1.724

SURVEYED = "surveyed"
MODELED = "modeled"
MEASURED = "measured"

#: Why a value is null. Every null carries exactly one of these.
NOT_PROVIDED = "not_provided_by_source"   # the source does not publish this property
NO_COVERAGE = "no_coverage"               # the source has nothing for this ground or depth
NONE_RECORDED = "none_recorded"           # the survey records no restrictive layer
NOT_SOIL = "not_soil"                     # the map unit is water, rock or urban land

#: The properties on each band, in the order the page shows them.
BAND_FIELDS = (
    "sand_pct", "silt_pct", "clay_pct", "texture_class", "ph_h2o",
    "organic_carbon_pct", "bulk_density", "cec", "coarse_fragments_pct", "awc", "total_n",
)

UNITS: dict[str, str] = {
    "sand_pct": "% by mass of the <2 mm fraction",
    "silt_pct": "% by mass of the <2 mm fraction",
    "clay_pct": "% by mass of the <2 mm fraction",
    "texture_class": "USDA texture class",
    "ph_h2o": "pH in water",
    "organic_carbon_pct": "% by mass",
    "bulk_density": "g/cm³",
    "cec": "cmol(+)/kg",
    "coarse_fragments_pct": "% by volume",
    "awc": "cm³/cm³",
    "total_n": "g/kg",
    "depth": "cm",
    "restrictive_depth_cm": "cm",
    "awc_root_zone_mm": "mm of water",
}

MODELED_NOTE = "modeled, 250 m grid, not measured on this ground"

PH_NOTE = (
    "pH over a band is the thickness-weighted mean of the pH numbers, not of the "
    "hydrogen-ion concentration."
)

SSURGO_CITATION = "Soil Survey Staff, Natural Resources Conservation Service, United States Department of Agriculture"
SOILGRIDS_CITATION = "ISRIC SoilGrids 2.0 (Poggio et al. 2021), CC BY 4.0, https://www.isric.org/explore/soilgrids"

#: SoilGrids ``d_factor`` per property, from the official mapped-unit table.
#: A response whose own d_factor disagrees is refused rather than misread.
SOILGRIDS_D_FACTOR: dict[str, int] = {
    "bdod": 100, "cec": 10, "cfvo": 10, "clay": 10, "nitrogen": 100,
    "phh2o": 10, "sand": 10, "silt": 10, "soc": 10, "wv0010": 10, "wv0033": 10, "wv1500": 10,
}

#: The properties asked of SoilGrids, in three groups so no one request runs
#: long. The full eleven-by-six request took 176 s; four by six took 10.8 s.
SOILGRIDS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("bdod", "cec", "cfvo", "nitrogen"),
    ("clay", "sand", "silt", "phh2o"),
    ("soc", "wv0033", "wv1500"),
)


class SoilProfileError(ValueError):
    """A source answered with something that cannot be read as a soil profile."""


# ── The envelope ─────────────────────────────────────────────────────────


def envelope(
    value: Any, source: str, *, derived: bool = False, p05: float | None = None,
    p95: float | None = None, as_of: str | None = None, reason: str | None = None,
) -> dict[str, Any]:
    """One value with where it came from. A null value must say why."""
    if value is None and not reason:
        raise SoilProfileError("a missing soil value needs a reason")
    return {
        "value": value,
        "source": source,
        "derived": bool(derived),
        "p05": p05,
        "p95": p95,
        "as_of": as_of,
        "reason": None if value is not None else reason,
    }


def missing(source: str, reason: str, as_of: str | None = None) -> dict[str, Any]:
    return envelope(None, source, reason=reason, as_of=as_of)


def _round(x: float | None, places: int) -> float | None:
    return None if x is None else round(x, places)


# ── USDA texture class ───────────────────────────────────────────────────


def texture_class(sand: float, silt: float, clay: float) -> str:
    """The USDA texture class for a sand/silt/clay split that sums to about 100.

    The rule set the NRCS Soil Texture Calculator uses, which is the USDA
    triangle (Soil Survey Manual) written as inequalities. A point on a shared
    edge takes the first class that claims it, in this order.
    """
    if silt + 1.5 * clay < 15:
        return "sand"
    if silt + 2 * clay < 30:
        return "loamy sand"
    if (7 <= clay < 20 and sand > 52) or (clay < 7 and silt < 50):
        return "sandy loam"
    if 7 <= clay < 27 and 28 <= silt < 50 and sand <= 52:
        return "loam"
    if (silt >= 50 and 12 <= clay < 27) or (50 <= silt < 80 and clay < 12):
        return "silt loam"
    if silt >= 80 and clay < 12:
        return "silt"
    if 20 <= clay < 35 and silt < 28 and sand > 45:
        return "sandy clay loam"
    if 27 <= clay < 40 and 20 < sand <= 45:
        return "clay loam"
    if 27 <= clay < 40 and sand <= 20:
        return "silty clay loam"
    if clay >= 35 and sand > 45:
        return "sandy clay"
    if clay >= 40 and silt >= 40:
        return "silty clay"
    return "clay"


def _texture(
    sand: dict[str, Any], silt: dict[str, Any], clay: dict[str, Any], source: str, as_of: str | None,
) -> dict[str, Any]:
    """Texture from three envelopes, renormalized when they do not quite sum to 100.

    SoilGrids maps sand, silt and clay as three independent layers, so their
    means need not add up. Between 50 and 150 they are scaled to 100 for the
    class; the percents on the band stay as the source gave them.
    """
    vals = [sand.get("value"), silt.get("value"), clay.get("value")]
    if any(v is None for v in vals):
        reason = next((e.get("reason") for e in (sand, silt, clay) if e.get("value") is None), NO_COVERAGE)
        return missing(source, reason or NO_COVERAGE, as_of)
    total = sum(vals)
    if not 50 <= total <= 150:
        return missing(source, NO_COVERAGE, as_of)
    s, si, c = (100 * v / total for v in vals)
    return envelope(texture_class(s, si, c), source, derived=True, as_of=as_of)


# ── SSURGO ───────────────────────────────────────────────────────────────


def sda_rows(body: Any) -> list[dict[str, Any]]:
    """Rows from a Soil Data Access ``JSON+COLUMNNAME`` body.

    The first row is the column names and the data starts on the second. An
    empty answer is ``{}`` with HTTP 200 — no rows, not an error.
    """
    if body in (None, {}, ""):
        return []
    if not isinstance(body, dict) or not isinstance(body.get("Table"), list):
        raise SoilProfileError("Soil Data Access answered in a shape that is not a table")
    table = body["Table"]
    if not table:
        return []
    names = table[0]
    if not isinstance(names, list):
        raise SoilProfileError("Soil Data Access sent no column names")
    return [dict(zip(names, row, strict=False)) for row in table[1:] if isinstance(row, list)]


def mukey_of(body: Any) -> str | None:
    """The map unit key at a point, or None where the survey has none.

    Only digits are let through: the key goes back into the next query.
    """
    for row in sda_rows(body):
        key = str(row.get("mukey") or "").strip()
        if key.isdigit():
            return key
    return None


def _num(v: Any) -> float | None:
    if v in (None, ""):
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def saverest_date(text: Any) -> str | None:
    """``sacatalog.saverest`` ("9/9/2026 3:17:29 PM") as an ISO date."""
    raw = str(text or "").strip()
    if not raw:
        return None
    for fmt in ("%m/%d/%Y %I:%M:%S %p", "%m/%d/%Y"):
        try:
            return datetime.strptime(raw, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def dominant_component(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The component with the greatest share of the map unit.

    A tie breaks on the major-component flag (which SDA pads, so ``"No "``),
    then on the lowest ``cokey``. The others are listed but not averaged in:
    a profile half Vergennes clay and half Covington is a soil nobody owns.
    """
    comps: dict[str, dict[str, Any]] = {}
    for r in rows:
        key = str(r.get("cokey") or "")
        if key and key not in comps:
            comps[key] = r
    if not comps:
        return None

    def rank(item: tuple[str, dict[str, Any]]) -> tuple[float, int, int]:
        key, r = item
        major = 1 if str(r.get("majcompflag") or "").strip().lower() == "yes" else 0
        cokey = int(key) if key.isdigit() else 0
        return (-(_num(r.get("comppct_r")) or 0.0), -major, cokey)

    return min(comps.items(), key=rank)[1]


def components(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every component of the map unit, once each, largest first."""
    seen: dict[str, dict[str, Any]] = {}
    for r in rows:
        key = str(r.get("cokey") or "")
        if key and key not in seen:
            seen[key] = {
                "name": r.get("compname"),
                "pct": _num(r.get("comppct_r")),
                "major": str(r.get("majcompflag") or "").strip().lower() == "yes",
            }
    return sorted(seen.values(), key=lambda c: -(c["pct"] or 0))


def _fragments_by_horizon(rows: list[dict[str, Any]]) -> dict[str, float]:
    """Volume % of the ≥2 mm fraction per horizon. Several rows on one horizon add."""
    out: dict[str, float] = {}
    for r in rows:
        key = str(r.get("chkey") or "")
        v = _num(r.get("fragvol_r"))
        if key and v is not None:
            out[key] = out.get(key, 0.0) + v
    return out


def _band_average(
    horizons: list[dict[str, Any]], top: int, bottom: int, get: Any,
) -> tuple[float | None, float]:
    """Thickness-weighted mean over the part of [top, bottom) the horizons cover.

    Returns the mean and how many cm of the band had a value. A horizon with no
    value for this property does not count toward either.
    """
    total = 0.0
    weight = 0.0
    for h in horizons:
        ht, hb = _num(h.get("hzdept_r")), _num(h.get("hzdepb_r"))
        if ht is None or hb is None or hb <= ht:
            continue
        overlap = min(hb, bottom) - max(ht, top)
        if overlap <= 0:
            continue
        v = get(h)
        if v is None:
            continue
        total += v * overlap
        weight += overlap
    if weight <= 0:
        return None, 0.0
    return total / weight, weight


def _deepest(horizons: list[dict[str, Any]]) -> float:
    return max((_num(h.get("hzdepb_r")) or 0.0 for h in horizons), default=0.0)


def ssurgo_profile(
    horizons_body: Any, fragments_body: Any = None, restrictions_body: Any = None,
    *, mukey: str | None = None,
) -> dict[str, Any]:
    """A surveyed profile from the SDA horizon, fragment and restriction tables."""
    rows = sda_rows(horizons_body)
    comp = dominant_component(rows)
    if comp is None:
        raise SoilProfileError("the map unit has no components")
    cokey = str(comp.get("cokey"))
    as_of = saverest_date(comp.get("saverest"))
    hz = [r for r in rows if str(r.get("cokey")) == cokey and r.get("chkey") not in (None, "")]
    hz.sort(key=lambda r: _num(r.get("hzdept_r")) or 0.0)

    frags = _fragments_by_horizon(sda_rows(fragments_body))
    is_soil = bool(hz)
    deepest = _deepest(hz)

    def prop(name: str, scale: float = 1.0) -> Any:
        def get(h: dict[str, Any]) -> float | None:
            v = _num(h.get(name))
            return None if v is None else v / scale
        return get

    def frag(h: dict[str, Any]) -> float | None:
        # A horizon with mineral data but no fragment rows has none recorded,
        # which the survey means as none. A horizon with no data at all (R,
        # bedrock) says nothing about fragments.
        if _num(h.get("sandtotal_r")) is None and str(h.get("chkey")) not in frags:
            return None
        return frags.get(str(h.get("chkey")), 0.0)

    getters = {
        "sand_pct": (prop("sandtotal_r"), 1, False),
        "silt_pct": (prop("silttotal_r"), 1, False),
        "clay_pct": (prop("claytotal_r"), 1, False),
        "ph_h2o": (prop("ph1to1h2o_r"), 1, False),
        "organic_carbon_pct": (prop("om_r", OM_TO_OC), 2, True),
        "bulk_density": (prop("dbthirdbar_r"), 2, False),
        "cec": (prop("cec7_r"), 1, False),
        "coarse_fragments_pct": (frag, 1, False),
        "awc": (prop("awc_r"), 3, False),
    }

    bands = []
    awc_raw: list[tuple[int, int, float | None, float]] = []
    for top, bottom in BANDS:
        band: dict[str, Any] = {"top_cm": top, "bottom_cm": bottom, "label": f"{top}-{bottom}cm"}
        covered = max(0.0, min(deepest, bottom) - top) if is_soil else 0.0
        band["covered_cm"] = round(covered, 1)
        for field, (get, places, derived) in getters.items():
            if not is_soil:
                band[field] = missing(SURVEYED, NOT_SOIL, as_of)
                continue
            mean, _w = _band_average(hz, top, bottom, get)
            if mean is None:
                band[field] = missing(SURVEYED, NO_COVERAGE if covered <= 0 else NOT_PROVIDED, as_of)
            else:
                band[field] = envelope(_round(mean, places), SURVEYED, derived=derived, as_of=as_of)
            if field == "awc":
                awc_raw.append((top, bottom, mean, _w))
        band["total_n"] = missing(SURVEYED, NOT_PROVIDED if is_soil else NOT_SOIL, as_of)
        band["texture_class"] = (
            _texture(band["sand_pct"], band["silt_pct"], band["clay_pct"], SURVEYED, as_of)
            if is_soil else missing(SURVEYED, NOT_SOIL, as_of)
        )
        bands.append(_ordered(band))

    restriction = _restriction(sda_rows(restrictions_body), cokey, as_of, is_soil)
    column = {
        "component": {"name": comp.get("compname"), "pct": _num(comp.get("comppct_r"))},
        "drainage_class": _class_value(comp.get("drainagecl"), as_of, is_soil),
        "hydrologic_group": _class_value(comp.get("hydgrp"), as_of, is_soil),
        "restrictive_depth_cm": restriction["depth"],
        "restrictive_kind": restriction["kind"],
        "awc_root_zone_mm": root_zone_mm(awc_raw, SURVEYED, as_of, is_soil),
    }
    return {
        "coverage": SURVEYED,
        "source": "ssurgo",
        "mukey": mukey,
        "as_of": as_of,
        "is_soil": is_soil,
        "components": components(rows),
        "bands": bands,
        "column": column,
    }


def _ordered(band: dict[str, Any]) -> dict[str, Any]:
    head = {k: band[k] for k in ("top_cm", "bottom_cm", "label", "covered_cm") if k in band}
    return {**head, **{f: band[f] for f in BAND_FIELDS}}


def _class_value(raw: Any, as_of: str | None, is_soil: bool) -> dict[str, Any]:
    text = str(raw or "").strip()
    if text:
        return envelope(text, SURVEYED, as_of=as_of)
    return missing(SURVEYED, NOT_PROVIDED if is_soil else NOT_SOIL, as_of)


def _restriction(rows: list[dict[str, Any]], cokey: str, as_of: str | None, is_soil: bool) -> dict[str, Any]:
    """The shallowest restrictive layer the survey records for the component."""
    if not is_soil:
        gone = missing(SURVEYED, NOT_SOIL, as_of)
        return {"depth": gone, "kind": gone}
    mine = [r for r in rows if str(r.get("cokey")) == cokey and _num(r.get("resdept_r")) is not None]
    if not mine:
        none = missing(SURVEYED, NONE_RECORDED, as_of)
        return {"depth": none, "kind": none}
    top = min(mine, key=lambda r: _num(r.get("resdept_r")) or 0.0)
    kind = str(top.get("reskind") or "").strip()
    return {
        "depth": envelope(_num(top.get("resdept_r")), SURVEYED, as_of=as_of),
        "kind": envelope(kind, SURVEYED, as_of=as_of) if kind else missing(SURVEYED, NOT_PROVIDED, as_of),
    }


def root_zone_mm(
    awc_bands: list[tuple[int, int, float | None, float]], source: str, as_of: str | None, is_soil: bool = True,
) -> dict[str, Any]:
    """Water the root zone holds between field capacity and wilting, in mm.

    Σ awc × thickness × 10 over the bands through 60–100 cm, from the unrounded
    band values. If any of those bands lacks AWC or is only partly covered,
    the total is unknown rather than an undercount.
    """
    if not is_soil:
        return missing(source, NOT_SOIL, as_of)
    lo, hi = ROOT_ZONE_CM
    total = 0.0
    for top, bottom, awc, covered in awc_bands:
        if top < lo or bottom > hi:
            continue
        if awc is None or covered + 1e-9 < bottom - top:
            return missing(source, NO_COVERAGE, as_of)
        total += awc * (bottom - top) * 10
    return envelope(round(total, 1), source, derived=True, as_of=as_of)


# ── SoilGrids ────────────────────────────────────────────────────────────


def merge_soilgrids(bodies: list[Any]) -> dict[str, Any]:
    """Several SoilGrids property queries as one response."""
    layers: list[dict[str, Any]] = []
    for b in bodies:
        if not isinstance(b, dict):
            raise SoilProfileError("SoilGrids answered in a shape that is not a feature")
        layers.extend(((b.get("properties") or {}).get("layers")) or [])
    return {"type": "Feature", "properties": {"layers": layers}}


def soilgrids_body(values: dict[tuple[str, str, str], float | None]) -> dict[str, Any]:
    """Cells read one by one (from WCS) as a REST properties answer.

    ``values`` maps ``(property, "0-5cm", "mean"|"Q0.05"|"Q0.95")`` to the
    raster's integer in mapped units, or None where it holds no data. The
    rasters are the REST service's own, so each layer carries the same
    d_factor and the same reader takes it.
    """
    layers: dict[str, dict[str, dict[str, Any]]] = {}
    for (prop, depth, stat), v in values.items():
        layers.setdefault(prop, {}).setdefault(depth, {})[stat] = v
    return {"type": "Feature", "properties": {"layers": [
        {"name": prop, "unit_measure": {"d_factor": SOILGRIDS_D_FACTOR.get(prop)},
         "depths": [{"label": d, "values": vals} for d, vals in depths.items()]}
        for prop, depths in layers.items()
    ]}}


def _soilgrids_layers(body: Any) -> dict[str, dict[str, dict[str, Any]]]:
    """``{property: {"0-5cm": values}}``, after checking each d_factor."""
    if not isinstance(body, dict):
        raise SoilProfileError("SoilGrids answered in a shape that is not a feature")
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for layer in (body.get("properties") or {}).get("layers") or []:
        name = layer.get("name")
        if name not in SOILGRIDS_D_FACTOR:
            continue
        said = (layer.get("unit_measure") or {}).get("d_factor")
        if said is not None and int(said) != SOILGRIDS_D_FACTOR[name]:
            raise SoilProfileError(
                f"SoilGrids says {name} divides by {said}, not {SOILGRIDS_D_FACTOR[name]}; "
                "its units have changed and this reader has not"
            )
        out[name] = {d.get("label"): d.get("values") or {} for d in layer.get("depths") or []}
    return out


def soilgrids_profile(body: Any, service: str = "rest") -> dict[str, Any]:
    """A modelled profile from a SoilGrids properties query (merged if split).

    ``service`` names how it was read — ``"rest"`` or ``"wcs"`` — so the
    answer can name the feed; the figures are the same model either way.
    """
    layers = _soilgrids_layers(body)

    def read(prop: str, label: str, scale: float, places: int) -> dict[str, Any]:
        vals = (layers.get(prop) or {}).get(label)
        if vals is None:
            return missing(MODELED, NO_COVERAGE if prop in layers else NOT_PROVIDED)
        mean = _num(vals.get("mean"))
        if mean is None:
            return missing(MODELED, NO_COVERAGE)
        lo, hi = _num(vals.get("Q0.05")), _num(vals.get("Q0.95"))
        return envelope(
            _round(mean / scale, places), MODELED,
            p05=_round(None if lo is None else lo / scale, places),
            p95=_round(None if hi is None else hi / scale, places),
        )

    bands = []
    awc_raw: list[tuple[int, int, float | None, float]] = []
    any_value = False
    for top, bottom in BANDS:
        label = f"{top}-{bottom}cm"
        band: dict[str, Any] = {"top_cm": top, "bottom_cm": bottom, "label": label}
        band["sand_pct"] = read("sand", label, 10, 1)
        band["silt_pct"] = read("silt", label, 10, 1)
        band["clay_pct"] = read("clay", label, 10, 1)
        band["ph_h2o"] = read("phh2o", label, 10, 1)
        # soc is dg/kg: ÷10 is g/kg, ÷10 again is percent.
        oc = read("soc", label, 100, 2)
        band["organic_carbon_pct"] = oc
        band["bulk_density"] = read("bdod", label, 100, 2)
        band["cec"] = read("cec", label, 10, 1)
        band["coarse_fragments_pct"] = read("cfvo", label, 10, 1)
        band["total_n"] = read("nitrogen", label, 100, 2)

        # Available water: field capacity minus wilting point, both 10⁻³ cm³/cm³.
        # The quantiles of a difference are not the difference of quantiles,
        # so no range is invented for it.
        fc = _num(((layers.get("wv0033") or {}).get(label) or {}).get("mean"))
        wp = _num(((layers.get("wv1500") or {}).get(label) or {}).get("mean"))
        if fc is None or wp is None:
            band["awc"] = missing(MODELED, NO_COVERAGE)
            awc_raw.append((top, bottom, None, 0.0))
        else:
            awc = max(fc - wp, 0.0) / 1000
            band["awc"] = envelope(round(awc, 3), MODELED, derived=True)
            awc_raw.append((top, bottom, awc, float(bottom - top)))
        band["texture_class"] = _texture(band["sand_pct"], band["silt_pct"], band["clay_pct"], MODELED, None)
        any_value = any_value or any(
            band[f]["value"] is not None for f in BAND_FIELDS if f != "texture_class"
        )
        bands.append(_ordered(band))

    not_published = missing(MODELED, NOT_PROVIDED)
    column = {
        "component": None,
        "drainage_class": not_published,
        "hydrologic_group": not_published,
        "restrictive_depth_cm": not_published,
        "restrictive_kind": not_published,
        "awc_root_zone_mm": root_zone_mm(awc_raw, MODELED, None),
    }
    return {
        "coverage": MODELED if any_value else "none",
        "source": "soilgrids",
        "soilgrids_service": service,
        "mukey": None,
        "as_of": None,
        "is_soil": any_value,
        "components": [],
        "bands": bands,
        "column": column,
    }


def no_coverage_profile() -> dict[str, Any]:
    """Neither source has this ground: every value null, and why."""
    bands = []
    for top, bottom in BANDS:
        band = {"top_cm": top, "bottom_cm": bottom, "label": f"{top}-{bottom}cm"}
        band.update({f: missing("none", NO_COVERAGE) for f in BAND_FIELDS})
        bands.append(_ordered(band))
    gone = missing("none", NO_COVERAGE)
    return {
        "coverage": "none", "source": None, "mukey": None, "as_of": None, "is_soil": False,
        "components": [], "bands": bands,
        "column": {
            "component": None, "drainage_class": gone, "hydrologic_group": gone,
            "restrictive_depth_cm": gone, "restrictive_kind": gone, "awc_root_zone_mm": gone,
        },
    }


def note_for(profile: dict[str, Any]) -> str:
    """The one honest sentence about what kind of answer this is."""
    cov = profile.get("coverage")
    if cov == SURVEYED and not profile.get("is_soil"):
        name = ((profile.get("column") or {}).get("component") or {}).get("name") or "not soil"
        return (
            f"The USDA soil survey maps this point as {name}, which has no soil profile. "
            "That is the survey's answer, not a gap in it."
        )
    if cov == SURVEYED:
        name = ((profile.get("column") or {}).get("component") or {}).get("name")
        return (
            f"From the USDA soil survey (SSURGO): the dominant component here is {name}. "
            "A map unit spans about 1–10 acres, so a field can differ from it. " + PH_NOTE
        )
    if cov == MODELED:
        return (
            f"SoilGrids, {MODELED_NOTE}. The USDA survey has no map unit here. "
            "Each value carries the model's 5–95% range."
        )
    return "Neither the USDA soil survey nor SoilGrids has soil data for this ground."


# ── The grower's own lab tests ───────────────────────────────────────────
#
# A survey describes a soil series; a lab test describes THIS ground on the day
# it was sampled. The latest test of each metric overrides the bands its
# sampled depth covers, marked measured. P, K and nitrate are in neither
# source, so they are reported beside the profile rather than on a band, and
# flagged when they are old enough to have moved.

#: Metrics a lab test may carry, with the band field each overrides (None:
#: reported beside the bands, not on them).
TEST_METRICS: dict[str, str | None] = {
    "ph": "ph_h2o",
    "om_pct": "organic_carbon_pct",
    "cec": "cec",
    "p_ppm": None,
    "k_ppm": None,
    "nitrate_ppm": None,
}

#: How long a result stays a fair reading of the ground. Nitrate moves with
#: every rain and every crop, within weeks; P and K are retested on a two- to
#: three-year cycle. pH, organic matter and CEC drift too slowly to flag.
STALE_AFTER_DAYS: dict[str, int] = {"nitrate_ppm": 30, "p_ppm": 3 * 365, "k_ppm": 3 * 365}

LAB_UNITS = {"p_ppm": "mg/kg (ppm)", "k_ppm": "mg/kg (ppm)", "nitrate_ppm": "mg/kg (ppm) NO₃-N as reported"}


def bands_covered(depth_cm: float) -> list[tuple[int, int]]:
    """The bands a sample from the surface down to ``depth_cm`` speaks for.

    A band counts when at least half of it lies within the sampled depth: a
    0–20 cm sample speaks for 0–5 and 5–15, not for 15–30.
    """
    return [(t, b) for t, b in BANDS if min(b, depth_cm) - t >= (b - t) / 2]


def _test_day(test: dict[str, Any]) -> str:
    return str(test.get("tested_on") or "")[:10]


def latest_by_metric(tests: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """For each metric, the latest test that measured it. Ties go to the later write."""
    out: dict[str, dict[str, Any]] = {}
    for t in tests:
        for metric in TEST_METRICS:
            if _num(t.get(metric)) is None:
                continue
            cur = out.get(metric)
            if cur is None or _test_day(t) >= _test_day(cur):
                out[metric] = t
    return out


def apply_tests(
    profile: dict[str, Any], tests: list[dict[str, Any]], today: str,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """The profile with the grower's latest lab results laid over it.

    Returns the new profile and what was applied, test by test. The profile
    passed in is not changed.
    """
    latest = latest_by_metric(tests)
    bands = [dict(b) for b in profile.get("bands") or []]
    by_label = {b["label"]: b for b in bands}
    applied: dict[str, dict[str, Any]] = {}

    for metric, test in latest.items():
        tid = str(test.get("item_id") or test.get("test_id") or "")
        day = _test_day(test)
        value = _num(test.get(metric))
        entry = applied.setdefault(tid, {
            "test_id": tid, "tested_on": day, "depth_cm": _num(test.get("depth_cm")),
            "metrics": [], "bands": [],
        })
        entry["metrics"].append(metric)
        field = TEST_METRICS[metric]
        if field is None:
            continue
        if metric == "om_pct":
            shown, derived = round(value / OM_TO_OC, 2), True
        else:
            shown, derived = round(value, 2), False
        for top, bottom in bands_covered(_num(test.get("depth_cm")) or 0):
            label = f"{top}-{bottom}cm"
            if label in by_label:
                by_label[label][field] = envelope(shown, MEASURED, derived=derived, as_of=day)
                if label not in entry["bands"]:
                    entry["bands"].append(label)

    lab: dict[str, Any] = {}
    for metric in ("p_ppm", "k_ppm", "nitrate_ppm"):
        test = latest.get(metric)
        if test is None:
            lab[metric] = {**missing(MEASURED, NOT_PROVIDED), "stale": False}
            continue
        day = _test_day(test)
        lab[metric] = {
            **envelope(_num(test.get(metric)), MEASURED, as_of=day),
            "stale": is_stale(metric, day, today),
        }

    out = {**profile, "bands": bands, "column": {**(profile.get("column") or {}), "lab": lab}}
    return out, sorted(applied.values(), key=lambda e: e["tested_on"], reverse=True)


def is_stale(metric: str, tested_on: str, today: str) -> bool:
    """True when a result is older than its metric can be trusted for."""
    limit = STALE_AFTER_DAYS.get(metric)
    if limit is None:
        return False
    try:
        age = (datetime.fromisoformat(today[:10]) - datetime.fromisoformat(tested_on[:10])).days
    except ValueError:
        return True
    return age > limit
