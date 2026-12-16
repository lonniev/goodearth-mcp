"""Soil figures in the grower's units on the way out of a tool.

The record stays metric; only answers convert, and a converted figure carries
its unit in its key so no key ever names the wrong unit.
"""

from __future__ import annotations

import json
import pathlib

import pytest

from goodearth_mcp import soil_inputs as si
from goodearth_mcp import soil_profile as sp
from goodearth_mcp import soil_profile_window as w
from goodearth_mcp import soil_units as su
from goodearth_mcp.region import parse_region

FIX = pathlib.Path(__file__).parent / "fixtures" / "soil"
NPUB = "npub1soilunits"
PANTON = parse_region({"lat": 44.146, "lon": -73.25, "radius_m": 50})


def load(name):
    return json.loads((FIX / name).read_text())


@pytest.fixture
def panton_answer():
    profile = sp.ssurgo_profile(load("panton_vt_horizons.json"), load("panton_vt_fragments.json"), {})
    tests = [{"item_id": "t1", "tested_on": "2026-04-02", "depth_cm": 15, "ph": 6.8}]
    return w.answer(profile, block_id="pin-soil", block_name="Lower field", region=PANTON,
                    cached=False, next_refresh_on=None, tests=tests, today="2026-12-15")


# ── The choice ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(("pref", "want"), [
    ("F", su.US), ("", su.US), (None, su.US), ("US", su.US), ("us", su.US),
    ("C", su.METRIC), ("metric", su.METRIC), ("Metric", su.METRIC),
])
def test_the_units_property_names_the_system(pref, want):
    assert su.system_of(pref) == want


def test_a_units_ask_that_is_neither_is_refused():
    with pytest.raises(su.UnitsError):
        su.system_of("furlongs")


# ── soil_profile ─────────────────────────────────────────────────────────


def test_metric_passes_through_labelled(panton_answer):
    out = su.profile(panton_answer, su.METRIC)
    assert out["unit_system"] == "metric"
    assert out["column"]["awc_root_zone_mm"]["value"] == 106.4
    assert out["bands"][0]["top_cm"] == 0 and out["units"]["depth"] == "cm"


def test_us_units_convert_the_depths_water_and_density(panton_answer):
    out = su.profile(panton_answer, su.US)
    assert out["unit_system"] == "US"
    col = out["column"]
    assert "awc_root_zone_mm" not in col
    assert col["awc_root_zone_in"]["value"] == round(106.4 / 25.4, 2)
    assert col["awc_root_zone_in"]["source"] == panton_answer["column"]["awc_root_zone_mm"]["source"]
    assert "restrictive_depth_cm" not in col and "restrictive_depth_in" in col
    last = out["bands"][-1]
    assert "top_cm" not in last and last["top_in"] == round(100 / 2.54, 1) and last["bottom_in"] == round(200 / 2.54, 1)
    bd_m = panton_answer["bands"][0]["bulk_density"]["value"]
    assert out["bands"][0]["bulk_density"]["value"] == round(bd_m * 62.428, 1)
    assert out["units"]["depth"] == "in" and out["units"]["bulk_density"] == "lb/ft³"
    assert out["units"]["awc_root_zone_in"] == "in of water"
    assert "awc_root_zone_mm" not in out["units"] and "restrictive_depth_cm" not in out["units"]
    assert out["depth_bands_in"][1] == [round(5 / 2.54, 1), round(15 / 2.54, 1)]
    assert "depth_bands_cm" not in out and "root_zone_in" in out


def test_us_units_leave_unitless_figures_and_labels_alone(panton_answer):
    out = su.profile(panton_answer, su.US)
    for m, b in zip(panton_answer["bands"], out["bands"], strict=True):
        assert b["label"] == m["label"]
        for key in ("sand_pct", "clay_pct", "ph_h2o", "cec", "awc", "organic_carbon_pct"):
            assert b[key] == m[key], key


def test_a_lab_test_depth_converts_too(panton_answer):
    out = su.profile(panton_answer, su.US)
    assert out["tests_applied"] and all("depth_cm" not in t for t in out["tests_applied"])
    assert out["tests_applied"][0]["depth_in"] == round(15 / 2.54, 1)


def test_the_metric_answer_is_not_changed_in_place(panton_answer):
    before = json.dumps(panton_answer, sort_keys=True)
    su.profile(panton_answer, su.US)
    assert json.dumps(panton_answer, sort_keys=True) == before


def test_a_failed_answer_is_left_alone():
    failed = {"success": False, "error": "down", "error_code": "upstream_unavailable"}
    assert su.profile(failed, su.US) == failed


# ── The soil block other tools add ───────────────────────────────────────


SITE = {"ph_0_30cm": 5.9, "drainage_class": "Poorly drained", "hydrologic_group": "D",
        "restrictive_depth_cm": 45.0, "awc_root_zone_mm": 101.6, "coverage": "surveyed"}

WATER = {
    "success": True, "note": "Neither is measured on the ground.",
    "today": {"date": "2026-12-15", "since": "2026-12-02", "balance_mm": -30.0},
    "days": [{"date": f"2026-12-{d:02d}", "et0_mm": 2.0, "forecast": False} for d in range(2, 16)],
}


def test_the_water_bucket_reads_in_inches_for_a_us_grower():
    out = su.soil_block(si.water(WATER, dict(SITE), "", system=su.US), su.US)
    soil = out["soil"]
    assert soil["unit_system"] == "US"
    assert soil["awc_root_zone_in"] == 4.0 and soil["left_in"] == round((101.6 - 30) / 25.4, 2)
    assert "left_mm" not in soil and "awc_root_zone_mm" not in soil and "restrictive_depth_cm" not in soil
    assert soil["restrictive_depth_in"] == round(45 / 2.54, 1)
    assert soil["pct_full"] == 70  # a share is the same in either system
    assert "holds about 4.00 in" in out["note"] and "mm" not in out["note"].split("Adjusted")[1]


def test_the_water_bucket_reads_in_mm_for_a_metric_grower():
    out = su.soil_block(si.water(WATER, dict(SITE), "", system=su.METRIC), su.METRIC)
    assert out["soil"]["left_mm"] == 71.6 and out["soil"]["unit_system"] == "metric"
    assert "holds about 102 mm" in out["note"]


def test_a_rooting_flag_speaks_the_growers_units():
    answer = {"success": True, "crops": [{"crop": "asparagus", "verdict": "fits"}]}
    entries = [{"crop": "asparagus", "root_depth_cm": 120}]
    us = si.judge_rows(answer, "crops", "crop", entries, ("crop",), dict(SITE), "", system=su.US)
    note = us["crops"][0]["soil_flags"][0]["note"]
    assert "17.7 in" in note and "47.2 in" in note and "cm" not in note
    metric = si.judge_rows(answer, "crops", "crop", entries, ("crop",), dict(SITE), "")
    assert "45 cm" in metric["crops"][0]["soil_flags"][0]["note"]


def test_an_unused_soil_block_is_left_alone():
    answer = {"success": True, "soil": si.unused(si.NO_PROFILE), "soil_adjusted": False}
    assert su.soil_block(answer, su.US) == answer


def test_a_lab_test_reply_gives_its_depth_back_in_inches():
    out = su.test_answer({"success": True, "test_id": "t", "depth_cm": 15, "recorded": {"ph": 6.8}}, su.US)
    assert out["depth_in"] == 5.9 and "depth_cm" not in out and out["unit_system"] == "US"
    assert su.test_answer({"success": True, "depth_cm": 15}, su.METRIC)["depth_cm"] == 15


# ── The tools ────────────────────────────────────────────────────────────


class Props:
    def __init__(self, units):
        self.units = units

    async def values(self, npub, cached=True):
        return {"units": (self.units, "2026-12-01")} if self.units is not None else {}


@pytest.fixture
def grower(monkeypatch):
    from goodearth_mcp import server

    def prefer(units):
        async def store():
            return Props(units)

        monkeypatch.setattr(server.runtime, "property_store", store)

    return prefer


async def test_the_preference_decides_and_an_ask_overrides_it(grower):
    from goodearth_mcp import server

    grower("C")
    assert await server._unit_system(NPUB) == "metric"
    assert await server._unit_system(NPUB, "US") == "US"
    grower("F")
    assert await server._unit_system(NPUB) == "US"
    grower(None)
    assert await server._unit_system(NPUB) == "US"  # the property's own default


async def test_an_unreadable_preference_falls_back_to_us(monkeypatch):
    from goodearth_mcp import server

    async def broken():
        raise RuntimeError("vault not configured")

    monkeypatch.setattr(server.runtime, "property_store", broken)
    assert await server._unit_system(NPUB) == "US"


async def test_soil_profile_follows_the_grower_and_the_page_asks_for_metric(grower, monkeypatch, panton_answer):
    from goodearth_mcp import server

    async def found(npub, block):
        return PANTON, {"block_id": "pin-soil", "name": "Lower field"}

    async def impl(npub, region, f, refresh=False):
        return json.loads(json.dumps(panton_answer))

    monkeypatch.setattr(server, "_block_region", found)
    monkeypatch.setattr(server, "soil_profile_impl", impl)
    fn = server.soil_profile
    while hasattr(fn, "__wrapped__"):
        fn = fn.__wrapped__
    grower("F")
    us = await fn(block="Lower field", npub=NPUB)
    assert us["unit_system"] == "US" and "awc_root_zone_in" in us["column"]
    page = await fn(block="Lower field", units="metric", npub=NPUB)
    assert page["unit_system"] == "metric" and page["column"]["awc_root_zone_mm"]["value"] == 106.4
    with pytest.raises(ValueError):
        await fn(block="Lower field", units="cubits", npub=NPUB)


async def test_water_balance_reads_the_preference_only_when_soil_was_used(grower, monkeypatch):
    from goodearth_mcp import server

    asked = []

    async def found(npub, block):
        return PANTON, {"block_id": "pin-x", "name": "Lower field"}

    async def water(region):
        return json.loads(json.dumps(WATER))

    async def no_site(npub, f, region=None):
        return None, si.NO_PROFILE

    real = server._unit_system

    async def counting(npub, asked_units=""):
        asked.append(npub)
        return await real(npub, asked_units)

    monkeypatch.setattr(server, "_block_region", found)
    monkeypatch.setattr(server, "water_impl", water)
    monkeypatch.setattr(server, "kept_soil", no_site)
    monkeypatch.setattr(server, "_unit_system", counting)
    fn = server.water_balance
    while hasattr(fn, "__wrapped__"):
        fn = fn.__wrapped__
    out = await fn(block="Lower field", npub=NPUB)
    assert out["soil"]["used"] is False and asked == []
