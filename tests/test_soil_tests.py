"""A grower's lab soil test: what is accepted, and how it lays over the survey."""

from __future__ import annotations

import json
import pathlib
from datetime import UTC, datetime, timedelta

import pytest

from goodearth_mcp import block_store
from goodearth_mcp import soil_profile as sp

FIX = pathlib.Path(__file__).parent / "fixtures" / "soil"


def load(name):
    return json.loads((FIX / name).read_text())


@pytest.fixture(scope="module")
def panton():
    return sp.ssurgo_profile(load("panton_vt_horizons.json"), load("panton_vt_fragments.json"), {})


def band(profile, label):
    return next(b for b in profile["bands"] if b["label"] == label)


# ── What is accepted ─────────────────────────────────────────────────────


GOOD = {"tested_on": "2026-04-02", "depth_cm": 15, "ph": 6.4}


def test_a_good_test_passes():
    block_store.check_item_shape("soil_test", dict(GOOD))


@pytest.mark.parametrize(("field", "bad"), [
    ("ph", 2.5), ("ph", 11.5), ("om_pct", 140), ("p_ppm", -1), ("k_ppm", 9000),
    ("cec", 500), ("nitrate_ppm", 5000), ("depth_cm", 0), ("depth_cm", 250),
    ("ph", "six"), ("ph", True), ("ph", float("nan")),
])
def test_a_figure_out_of_its_honest_range_is_refused(field, bad):
    with pytest.raises(block_store.BlockError):
        block_store.check_item_shape("soil_test", {**GOOD, field: bad})


def test_a_test_needs_a_day_a_depth_and_a_result():
    for missing in ("tested_on", "depth_cm"):
        with pytest.raises(block_store.BlockError):
            block_store.check_item_shape("soil_test", {k: v for k, v in GOOD.items() if k != missing})
    with pytest.raises(block_store.BlockError):
        block_store.check_item_shape("soil_test", {"tested_on": "2026-04-02", "depth_cm": 15})


def test_a_test_from_the_future_is_refused():
    later = (datetime.now(UTC).date() + timedelta(days=3)).isoformat()
    with pytest.raises(block_store.BlockError):
        block_store.check_item_shape("soil_test", {**GOOD, "tested_on": later})


def test_the_test_day_is_the_rows_start():
    assert block_store.clear_columns(dict(GOOD))["starts_on"] == "2026-04-02"


# ── How it lays over the survey ──────────────────────────────────────────


def test_a_band_counts_when_half_of_it_was_sampled():
    assert sp.bands_covered(15) == [(0, 5), (5, 15)]
    assert sp.bands_covered(20) == [(0, 5), (5, 15)]
    assert sp.bands_covered(23) == [(0, 5), (5, 15), (15, 30)]
    assert sp.bands_covered(2) == []


def test_the_latest_result_of_each_metric_overrides_the_bands_it_covers(panton):
    tests = [
        {"item_id": "t1", "tested_on": "2024-05-01", "depth_cm": 15, "ph": 6.0, "om_pct": 5.0},
        {"item_id": "t2", "tested_on": "2026-04-02", "depth_cm": 15, "ph": 6.6},
    ]
    out, applied = sp.apply_tests(panton, tests, "2026-12-15")
    top = band(out, "0-5cm")
    assert top["ph_h2o"] == {"value": 6.6, "source": "measured", "derived": False,
                             "p05": None, "p95": None, "as_of": "2026-04-02", "reason": None}
    # The older test is still the latest organic matter there is.
    assert top["organic_carbon_pct"]["value"] == round(5.0 / 1.724, 2)
    assert top["organic_carbon_pct"]["derived"] is True
    assert top["organic_carbon_pct"]["as_of"] == "2024-05-01"
    # Below the sampled depth the survey stands.
    assert band(out, "15-30cm")["ph_h2o"]["source"] == "surveyed"
    assert [a["test_id"] for a in applied] == ["t2", "t1"]
    assert applied[0]["bands"] == ["0-5cm", "5-15cm"]


def test_the_survey_profile_passed_in_is_not_changed(panton):
    before = json.dumps(panton, sort_keys=True)
    sp.apply_tests(panton, [{"item_id": "t", "tested_on": "2026-01-01", "depth_cm": 15, "ph": 7}], "2026-12-15")
    assert json.dumps(panton, sort_keys=True) == before


def test_nutrients_ride_beside_the_bands_and_go_stale(panton):
    tests = [
        {"item_id": "a", "tested_on": "2026-11-30", "depth_cm": 20, "nitrate_ppm": 12},
        {"item_id": "b", "tested_on": "2022-06-01", "depth_cm": 20, "p_ppm": 30, "k_ppm": 180},
    ]
    out, _ = sp.apply_tests(panton, tests, "2026-12-15")
    lab = out["column"]["lab"]
    assert lab["nitrate_ppm"]["value"] == 12 and lab["nitrate_ppm"]["stale"] is False
    assert lab["p_ppm"]["stale"] is True and lab["k_ppm"]["stale"] is True
    out, _ = sp.apply_tests(panton, tests, "2027-01-15")
    assert out["column"]["lab"]["nitrate_ppm"]["stale"] is True


def test_no_test_leaves_nutrients_unknown_with_a_reason(panton):
    out, applied = sp.apply_tests(panton, [], "2026-12-15")
    assert applied == []
    assert out["column"]["lab"]["p_ppm"]["value"] is None
    assert out["column"]["lab"]["p_ppm"]["reason"] == "not_provided_by_source"


def test_ph_and_om_and_cec_never_go_stale():
    for m in ("ph", "om_pct", "cec"):
        assert sp.is_stale(m, "1990-01-01", "2026-12-15") is False
