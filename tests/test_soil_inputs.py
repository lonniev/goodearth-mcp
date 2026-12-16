"""What the kept soil profile adds to the tools that answered without it.

The other tools read the KEPT profile only; these tests hold them to that,
and to leaving their own verdicts and models alone.
"""

from __future__ import annotations

import json
import pathlib

import pytest

from goodearth_mcp import block_store, sources
from goodearth_mcp import soil_inputs as si
from goodearth_mcp import soil_profile as sp
from goodearth_mcp import soil_profile_window as w
from goodearth_mcp.region import parse_region

FIX = pathlib.Path(__file__).parent / "fixtures" / "soil"
NPUB = "npub1soiltester"


def load(name):
    return json.loads((FIX / name).read_text())


@pytest.fixture(scope="module")
def vergennes_site():
    return si.site(sp.ssurgo_profile(load("panton_vt_horizons.json"), load("panton_vt_fragments.json"), {}))


def test_the_site_figures_come_from_the_profile(vergennes_site):
    # 0–30 cm: 15 cm of H1 at 5.9 and 15 cm of H2 at 5.9.
    assert vergennes_site["ph_0_30cm"] == 5.9
    assert vergennes_site["ph_source"] == "surveyed"
    assert vergennes_site["drainage_class"] == "Moderately well drained"
    assert vergennes_site["hydrologic_group"] == "D"
    assert vergennes_site["awc_root_zone_mm"] == 106.4


def test_a_lab_ph_outranks_the_survey_in_the_site():
    p = sp.ssurgo_profile(load("panton_vt_horizons.json"), load("panton_vt_fragments.json"), {})
    p, _ = sp.apply_tests(p, [{"item_id": "t", "tested_on": "2026-04-02", "depth_cm": 30, "ph": 6.8}], "2026-12-15")
    s = si.site(p)
    assert s["ph_0_30cm"] == 6.8 and s["ph_source"] == "measured"


# ── Water ────────────────────────────────────────────────────────────────


WATER = {
    "success": True, "note": "Neither is measured on the ground.",
    "today": {"date": "2026-12-15", "since": "2026-12-02", "balance_mm": -30.0},
    "days": [{"date": f"2026-12-{d:02d}", "et0_mm": 2.0, "forecast": False} for d in range(2, 16)]
    + [{"date": "2026-12-16", "et0_mm": 9.0, "forecast": True}],
}


def test_water_turns_the_profile_into_a_bucket(vergennes_site):
    out = si.water(dict(WATER), vergennes_site, "")
    soil = out["soil"]
    assert out["soil_adjusted"] is True
    assert soil["left_mm"] == 76.4 and soil["pct_full"] == 72
    # The forecast day's 9 mm is not "recent".
    assert soil["recent_et0_mm_per_day"] == 2.0 and soil["days_to_empty"] == 38
    assert "assumes" in soil
    assert "Adjusted for your soil" in out["note"]
    assert "irrigat" not in out["note"].lower() and "water it" not in out["note"].lower()


def test_without_a_kept_profile_water_is_unchanged_but_says_why():
    out = si.water(dict(WATER), None, si.NO_PROFILE)
    assert out["soil"] == {"used": False, "reason": "no_soil_profile_kept"}
    assert out["note"] == WATER["note"] and out["soil_adjusted"] is False


# ── Crops and trees ──────────────────────────────────────────────────────


def test_a_crop_that_wants_sweeter_ground_is_flagged_and_its_verdict_kept(vergennes_site):
    answer = {"crops": [{"crop": "Lettuce", "verdict": "comfortable"}, {"crop": "Blueberry", "verdict": "tight"}]}
    entries = [{"crop": "Blueberry", "ph_min": 4.5, "ph_max": 5.5},
               {"crop": "Lettuce", "ph_min": 6.0, "drainage_min": "well drained"}]
    out = si.judge_rows(answer, "crops", "crop", entries, ("crop",), vergennes_site, "")
    lettuce, blueberry = out["crops"]
    assert lettuce["verdict"] == "comfortable"
    assert {f["flag"] for f in lettuce["soil_flags"]} == {"ph_low", "drainage"}
    assert [f["flag"] for f in blueberry["soil_flags"]] == ["ph_high"]
    assert out["soil_adjusted"] is True and out["soil"]["used"] is True


def test_no_requirement_means_no_soil_was_used(vergennes_site):
    answer = {"crops": [{"crop": "Lettuce", "verdict": "comfortable"}]}
    out = si.judge_rows(answer, "crops", "crop", [{"crop": "Lettuce"}], ("crop",), vergennes_site, "")
    assert out["soil"] == {"used": False, "reason": "no_soil_requirements_given"}
    assert "soil_flags" not in out["crops"][0]


def test_a_tree_uses_the_restrictive_depth():
    s = {"ph_0_30cm": 6.5, "drainage_class": "Well drained", "hydrologic_group": "B",
         "restrictive_depth_cm": 45, "awc_root_zone_mm": 90}
    out = si.judge_rows({"trees": [{"tree": "Apple"}]}, "trees", "tree",
                        [{"tree": "Apple", "root_depth_cm": 90}], ("tree",), s, "")
    assert out["trees"][0]["soil_flags"][0]["flag"] == "rooting_depth"


@pytest.mark.parametrize("bad", [
    {"crop": "X", "ph_min": 2}, {"crop": "X", "ph_min": 7, "ph_max": 6},
    {"crop": "X", "drainage_min": "soggy"}, {"crop": "X", "ph_max": "acid"},
])
def test_a_requirement_that_cannot_be_read_is_refused(bad):
    with pytest.raises(si.SoilRequirementError):
        si.requirements(bad, ("crop",))


# ── Annotations ──────────────────────────────────────────────────────────


def test_disease_is_annotated_and_the_model_left_alone(vergennes_site):
    answer = {"models": [{"model": "late_blight", "status": "clear"}]}
    out = si.disease(answer, vergennes_site, "")
    assert out["models"] == answer["models"] and out["soil_adjusted"] is False
    assert "hydrologic group D" in out["soil"]["note"]


def test_free_draining_ground_gets_no_wet_caution():
    s = {"ph_0_30cm": 6.5, "drainage_class": "Well drained", "hydrologic_group": "A",
         "restrictive_depth_cm": None, "awc_root_zone_mm": 60}
    assert "caution" not in si.sowing({"success": True}, s, "")["soil"]


def test_slow_ground_gets_a_wet_sowing_caution(vergennes_site):
    assert "wet" in si.sowing({"success": True}, vergennes_site, "")["soil"]["caution"]


# ── Reading the kept profile, and only the kept profile ──────────────────


PANTON = parse_region({"lat": 44.146, "lon": -73.25, "radius_m": 50})


@pytest.fixture
def never_fetch(monkeypatch):
    async def boom(*a, **k):
        raise AssertionError("another tool must never fetch soil inline")

    monkeypatch.setattr(sources, "fetch_ssurgo_point", boom)
    monkeypatch.setattr(sources, "fetch_soilgrids", boom)


async def test_a_cache_miss_reads_nothing_remote(monkeypatch, never_fetch):
    async def empty(*a, **k):
        return {"items": []}

    monkeypatch.setattr(block_store, "list_items", empty)
    site, why = await w.kept_site(NPUB, {"block_id": "pin-x"}, PANTON)
    assert site is None and why == "no_soil_profile_kept"


async def test_a_moved_block_does_not_use_the_old_point(monkeypatch, never_fetch):
    kept = {**sp.ssurgo_profile(load("panton_vt_horizons.json"), {}, {}), "point_hash": "elsewhere"}

    async def items(npub, block_id, kind, **k):
        return {"items": [kept] if kind == "soil_profile" else []}

    monkeypatch.setattr(block_store, "list_items", items)
    site, why = await w.kept_site(NPUB, {"block_id": "pin-x"}, PANTON)
    assert site is None and why == "soil_profile_out_of_date"


async def test_a_kept_profile_is_used(monkeypatch, never_fetch):
    point = block_store.point_key(NPUB, PANTON.centroid.lat, PANTON.centroid.lon)
    kept = {**sp.ssurgo_profile(load("panton_vt_horizons.json"), {}, {}), "point_hash": point}

    async def items(npub, block_id, kind, **k):
        return {"items": [kept] if kind == "soil_profile" else []}

    monkeypatch.setattr(block_store, "list_items", items)
    site, why = await w.kept_site(NPUB, {"block_id": "pin-x"}, PANTON)
    assert why == "" and site["awc_root_zone_mm"] == 106.4


async def test_an_unreadable_record_never_takes_the_tool_down(monkeypatch, never_fetch):
    async def broken(*a, **k):
        raise RuntimeError("vault not configured")

    monkeypatch.setattr(block_store, "list_items", broken)
    site, why = await w.kept_site(NPUB, {"block_id": "pin-x"}, PANTON)
    assert site is None and why == "record_unreadable"


async def test_water_balance_tool_adds_soil_without_changing_its_figures(monkeypatch, never_fetch):
    from goodearth_mcp import server

    async def found(npub, block):
        return PANTON, {"block_id": "pin-x", "name": "Lower field"}

    async def water(region):
        return json.loads(json.dumps(WATER))

    async def site(npub, f, region=None):
        return {"ph_0_30cm": 5.9, "drainage_class": "Poorly drained", "hydrologic_group": "D",
                "restrictive_depth_cm": None, "awc_root_zone_mm": 100.0, "coverage": "surveyed"}, ""

    monkeypatch.setattr(server, "_block_region", found)
    monkeypatch.setattr(server, "water_impl", water)
    monkeypatch.setattr(server, "kept_soil", site)
    fn = server.water_balance
    while hasattr(fn, "__wrapped__"):
        fn = fn.__wrapped__
    out = await fn(block="Lower field", npub=NPUB)
    assert out["today"] == WATER["today"] and out["soil"]["pct_full"] == 70
