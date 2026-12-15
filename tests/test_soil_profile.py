"""The soil normalizer, against bodies recorded from the live sources.

No network: every body here was captured once from Soil Data Access or
SoilGrids and saved under ``tests/fixtures/soil``. The expected figures are
read straight off those bodies, so a wrong conversion cannot hide behind a
number the test also computed.
"""

from __future__ import annotations

import json
import pathlib

import pytest

from goodearth_mcp import soil_profile as sp

FIX = pathlib.Path(__file__).parent / "fixtures" / "soil"


def load(name: str):
    return json.loads((FIX / name).read_text())


@pytest.fixture(scope="module")
def panton():
    return sp.ssurgo_profile(
        load("panton_vt_horizons.json"), load("panton_vt_fragments.json"), {}, mukey="281316",
    )


@pytest.fixture(scope="module")
def wageningen():
    return sp.soilgrids_profile(load("wageningen_soilgrids.json"))


def band(profile, label):
    return next(b for b in profile["bands"] if b["label"] == label)


def every_envelope(profile):
    for b in profile["bands"]:
        for f in sp.BAND_FIELDS:
            yield f"{b['label']}.{f}", b[f]
    for k, v in profile["column"].items():
        if isinstance(v, dict) and "value" in v:
            yield k, v


# ── Soil Data Access plumbing ────────────────────────────────────────────


def test_mukey_is_read_from_the_second_row():
    assert sp.mukey_of(load("panton_vt_mukey.json")) == "281316"
    assert sp.mukey_of(load("lake_champlain_mukey.json")) == "281323"


def test_an_empty_intersection_is_no_map_unit_not_an_error():
    assert sp.mukey_of(load("wageningen_mukey.json")) is None


def test_only_a_digit_mukey_goes_back_into_a_query():
    assert sp.mukey_of({"Table": [["mukey"], ["1; DROP TABLE x"]]}) is None


def test_saverest_becomes_a_date():
    assert sp.saverest_date("9/9/2026 3:17:29 PM") == "2026-09-09"
    assert sp.saverest_date("") is None


def test_a_body_that_is_not_a_table_is_refused():
    with pytest.raises(sp.SoilProfileError):
        sp.sda_rows({"error": "boom"})


# ── Panton, Vermont: Vergennes clay ──────────────────────────────────────


def test_the_dominant_component_is_vergennes(panton):
    assert panton["column"]["component"] == {"name": "Vergennes", "pct": 88.0}
    assert panton["coverage"] == "surveyed"
    assert panton["as_of"] == "2026-09-09"
    assert panton["components"][0]["name"] == "Vergennes"
    assert {c["name"] for c in panton["components"]} >= {"Covington", "Livingston", "Panton"}


def test_vergennes_top_band_is_read_straight_off_the_horizon(panton):
    top = band(panton, "0-5cm")
    assert top["sand_pct"]["value"] == 15.9
    assert top["silt_pct"]["value"] == 25.6
    assert top["clay_pct"]["value"] == 58.5
    assert top["ph_h2o"]["value"] == 5.9
    assert top["bulk_density"]["value"] == 1.3
    assert top["cec"]["value"] == 31.1
    assert top["awc"]["value"] == 0.16
    assert top["organic_carbon_pct"]["value"] == round(4 / 1.724, 2)
    assert top["organic_carbon_pct"]["derived"] is True
    assert top["texture_class"]["value"] == "clay"
    assert top["texture_class"]["derived"] is True


def test_surveyed_values_carry_no_invented_percentiles(panton):
    top = band(panton, "0-5cm")
    assert top["clay_pct"]["source"] == "surveyed"
    assert top["clay_pct"]["p05"] is None and top["clay_pct"]["p95"] is None


def test_a_band_crossing_two_horizons_is_thickness_weighted(panton):
    # 15–30 lies wholly in H2 (15–41); 30–60 is 11 cm of H2 and 19 cm of H3.
    assert band(panton, "15-30cm")["ph_h2o"]["value"] == 5.9
    assert band(panton, "30-60cm")["ph_h2o"]["value"] == round((5.9 * 11 + 7.0 * 19) / 30, 1)
    assert band(panton, "30-60cm")["cec"]["value"] == round((32 * 11 + 26.5 * 19) / 30, 1)


def test_vergennes_has_no_fragment_rows_which_the_survey_means_as_none(panton):
    assert band(panton, "0-5cm")["coarse_fragments_pct"]["value"] == 0


def test_drainage_and_hydrologic_group_come_from_the_component(panton):
    assert panton["column"]["drainage_class"]["value"] == "Moderately well drained"
    assert panton["column"]["hydrologic_group"]["value"] == "D"


def test_root_zone_water_is_summed_over_the_first_metre(panton):
    # 15 cm × .16 + 26 × .10 + 33 × .10 + 26 × .09, × 10 mm/cm.
    assert panton["column"]["awc_root_zone_mm"]["value"] == 106.4
    assert panton["column"]["awc_root_zone_mm"]["derived"] is True


def test_the_deepest_band_says_how_much_of_it_the_survey_reaches(panton):
    deep = band(panton, "100-200cm")
    assert deep["covered_cm"] == 65
    assert deep["clay_pct"]["value"] == 75.0


def test_no_restriction_on_record_is_said_rather_than_zeroed(panton):
    depth = panton["column"]["restrictive_depth_cm"]
    assert depth["value"] is None and depth["reason"] == "none_recorded"


def test_the_shallowest_restriction_is_reported():
    # Constructed: Soil Data Access was not reachable from the build machine to
    # record corestrictions. The rows have the shape SDA returns for that table.
    rows = {"Table": [["cokey", "reskind", "resdept_r", "resdepb_r"],
                      ["28501588", "Densic material", "90", "120"],
                      ["28501588", "Lithic bedrock", "150", None]]}
    p = sp.ssurgo_profile(load("panton_vt_horizons.json"), load("panton_vt_fragments.json"), rows)
    assert p["column"]["restrictive_depth_cm"]["value"] == 90
    assert p["column"]["restrictive_kind"]["value"] == "Densic material"


def test_total_nitrogen_is_not_in_the_survey(panton):
    n = band(panton, "0-5cm")["total_n"]
    assert n["value"] is None and n["reason"] == "not_provided_by_source"


def test_no_value_is_a_bare_null(panton):
    for where, env in every_envelope(panton):
        assert set(env) == {"value", "source", "derived", "p05", "p95", "as_of", "reason"}, where
        if env["value"] is None:
            assert env["reason"], f"{where} is null with no reason"


def test_a_tie_breaks_on_the_major_flag_then_the_lowest_cokey():
    rows = [
        {"cokey": "9", "comppct_r": "40", "majcompflag": "No "},
        {"cokey": "7", "comppct_r": "40", "majcompflag": "Yes"},
        {"cokey": "5", "comppct_r": "40", "majcompflag": "Yes"},
    ]
    assert sp.dominant_component(rows)["cokey"] == "5"


# ── Lake Champlain: water is an answer ───────────────────────────────────


def test_water_is_the_surveys_answer_and_has_no_profile():
    p = sp.ssurgo_profile(load("lake_champlain_horizons.json"), load("lake_champlain_fragments.json"), {})
    assert p["coverage"] == "surveyed"
    assert p["is_soil"] is False
    assert p["column"]["component"]["name"] == "Water"
    for where, env in every_envelope(p):
        assert env["value"] is None and env["reason"] == "not_soil", where
    assert "Water" in sp.note_for(p)


# ── Wageningen: the SoilGrids fallback ───────────────────────────────────


def test_every_recorded_d_factor_matches_the_official_table():
    for body in (load("wageningen_soilgrids.json"), load("wageningen_soilgrids_0_5cm_units.json")):
        for layer in body["properties"]["layers"]:
            assert layer["unit_measure"]["d_factor"] == sp.SOILGRIDS_D_FACTOR[layer["name"]], layer["name"]


def test_a_changed_d_factor_is_refused_rather_than_misread():
    body = load("wageningen_soilgrids_0_5cm_units.json")
    body["properties"]["layers"][0]["unit_measure"]["d_factor"] = 1000
    with pytest.raises(sp.SoilProfileError):
        sp.soilgrids_profile(body)


def test_wageningen_top_band_conversions(wageningen):
    top = band(wageningen, "0-5cm")
    assert top["clay_pct"]["value"] == 17.5
    assert top["sand_pct"]["value"] == 57.6
    assert top["silt_pct"]["value"] == 24.9
    assert top["ph_h2o"]["value"] == 5.4
    assert top["bulk_density"]["value"] == 1.04
    assert top["cec"]["value"] == 24.7
    assert top["coarse_fragments_pct"]["value"] == 5.1
    assert top["total_n"]["value"] == 3.51
    assert top["organic_carbon_pct"]["value"] == 8.12
    assert top["awc"]["value"] == 0.300
    assert top["texture_class"]["value"] == "sandy loam"


def test_modeled_values_carry_the_models_range(wageningen):
    clay = band(wageningen, "0-5cm")["clay_pct"]
    assert clay["source"] == "modeled"
    assert (clay["p05"], clay["p95"]) == (0.5, 78.4)


def test_no_range_is_invented_for_available_water(wageningen):
    awc = band(wageningen, "0-5cm")["awc"]
    assert awc["p05"] is None and awc["p95"] is None and awc["derived"] is True


def test_soilgrids_publishes_no_drainage_or_restriction(wageningen):
    for k in ("drainage_class", "hydrologic_group", "restrictive_depth_cm"):
        assert wageningen["column"][k]["reason"] == "not_provided_by_source"


def test_soilgrids_root_zone_is_summed_from_its_own_bands(wageningen):
    body = load("wageningen_soilgrids.json")
    layers = {layer["name"]: {d["label"]: d["values"]["mean"] for d in layer["depths"]}
              for layer in body["properties"]["layers"]}
    want = sum(
        (layers["wv0033"][f"{t}-{b}cm"] - layers["wv1500"][f"{t}-{b}cm"]) / 1000 * (b - t) * 10
        for t, b in sp.BANDS if b <= 100
    )
    assert wageningen["column"]["awc_root_zone_mm"]["value"] == round(want, 1)


def test_wageningen_is_modeled_and_says_so(wageningen):
    assert wageningen["coverage"] == "modeled"
    assert "modeled, 250 m grid, not measured on this ground" in sp.note_for(wageningen)
    for where, env in every_envelope(wageningen):
        if env["value"] is not None:
            assert env["source"] == "modeled", where


def test_split_requests_merge_into_the_same_profile(wageningen):
    body = load("wageningen_soilgrids.json")
    layers = body["properties"]["layers"]
    parts = []
    for group in sp.SOILGRIDS_GROUPS:
        parts.append({"type": "Feature", "properties": {"layers": [la for la in layers if la["name"] in group]}})
    assert sp.soilgrids_profile(sp.merge_soilgrids(parts)) == wageningen


def test_soilgrids_with_nothing_for_the_point_is_no_coverage():
    body = load("wageningen_soilgrids.json")
    for layer in body["properties"]["layers"]:
        for d in layer["depths"]:
            d["values"] = {"mean": None, "Q0.05": None, "Q0.95": None}
    p = sp.soilgrids_profile(body)
    assert p["coverage"] == "none"
    assert band(p, "0-5cm")["clay_pct"]["reason"] == "no_coverage"


# ── USDA texture triangle ────────────────────────────────────────────────


@pytest.mark.parametrize(("sand", "silt", "clay", "want"), [
    (92, 5, 3, "sand"),
    (82, 12, 6, "loamy sand"),
    (65, 25, 10, "sandy loam"),
    (40, 40, 20, "loam"),
    (20, 65, 15, "silt loam"),
    (5, 88, 7, "silt"),
    (60, 13, 27, "sandy clay loam"),
    (33, 34, 33, "clay loam"),
    (10, 57, 33, "silty clay loam"),
    (50, 5, 45, "sandy clay"),
    (5, 45, 50, "silty clay"),
    (20, 20, 60, "clay"),
])
def test_texture_triangle(sand, silt, clay, want):
    assert sp.texture_class(sand, silt, clay) == want


def test_a_null_without_a_reason_cannot_be_made():
    with pytest.raises(sp.SoilProfileError):
        sp.envelope(None, "surveyed")
