"""When the soil profile is asked again, and what an outage does.

The record is an in-memory stand-in for the item table and the two sources
answer with the recorded bodies; nothing reaches the network.
"""

from __future__ import annotations

import json
import pathlib
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import respx

from goodearth_mcp import block_store, sources
from goodearth_mcp import soil_profile_window as w
from goodearth_mcp.region import parse_region

FIX = pathlib.Path(__file__).parent / "fixtures" / "soil"
NPUB = "npub1soiltester"
NOW = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)


def load(name):
    return json.loads((FIX / name).read_text())


PANTON = parse_region({"lat": 44.146, "lon": -73.25, "radius_m": 50})
WAGENINGEN = parse_region({"lat": 51.9851, "lon": 5.6638, "radius_m": 50})
FOUND = {"block_id": "pin-soil", "name": "Lower field"}


class Record:
    """The item table, as far as the soil window uses it."""

    def __init__(self):
        self.rows: list[dict] = []
        self.retired: list[str] = []

    async def list_items(self, npub, block_id, kind, **kw):
        live = [r for r in self.rows if r["block_id"] == block_id and r["kind"] == kind
                and r["item_id"] not in self.retired]
        return {"items": list(reversed(live))[: kw.get("page_size", 50)]}

    async def save_items(self, npub, block_id, kind, items, **kw):
        ids = []
        for it in items:
            iid = f"row{len(self.rows)}"
            self.rows.append({**it, "item_id": iid, "block_id": block_id, "kind": kind})
            ids.append(iid)
        return ids

    async def retire_items(self, npub, ids):
        self.retired.extend(ids)
        return len(ids)


@pytest.fixture
def record(monkeypatch):
    r = Record()
    monkeypatch.setattr(block_store, "list_items", r.list_items)
    monkeypatch.setattr(block_store, "save_items", r.save_items)
    monkeypatch.setattr(block_store, "retire_items", r.retire_items)
    return r


@pytest.fixture
def asked(monkeypatch):
    calls = {"ssurgo": 0, "soilgrids": 0}

    async def ssurgo(lat, lon):
        calls["ssurgo"] += 1
        if lat > 50:
            return {"mukey": None, "_feed": dict(sources.SSURGO_FEED)}
        return {"mukey": "281316", "horizons": load("panton_vt_horizons.json"),
                "fragments": load("panton_vt_fragments.json"), "restrictions": {},
                "_feed": dict(sources.SSURGO_FEED)}

    async def soilgrids(lat, lon):
        calls["soilgrids"] += 1
        return load("wageningen_soilgrids.json")

    monkeypatch.setattr(sources, "fetch_ssurgo_point", ssurgo)
    monkeypatch.setattr(sources, "fetch_soilgrids", soilgrids)
    return calls


async def test_first_ask_fetches_and_keeps_one_row(record, asked):
    out = await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    assert out["success"] and out["coverage"] == "surveyed" and out["cached"] is False
    assert out["column"]["awc_root_zone_mm"]["value"] == 106.4
    assert len(record.rows) == 1 and asked["ssurgo"] == 1


async def test_the_kept_row_holds_no_clear_coordinates(record, asked):
    await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    kept = json.dumps(record.rows[0])
    assert "44.146" not in kept and "-73.25" not in kept
    assert len(record.rows[0]["point_hash"]) == 32


async def test_a_second_ask_is_served_from_the_record(record, asked):
    await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    out = await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW + timedelta(days=200))
    assert out["cached"] is True and asked["ssurgo"] == 1


async def test_refresh_inside_thirty_days_serves_the_kept_profile_and_says_when(record, asked):
    await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    out = await w.block_soil_profile(NPUB, PANTON, FOUND, refresh=True, now=NOW + timedelta(days=10))
    assert out["cached"] is True and asked["ssurgo"] == 1
    assert out["next_refresh_on"] == "2027-01-14"
    assert "at most every 30 days" in out["note"]


async def test_refresh_after_thirty_days_asks_again_and_retires_the_old_row(record, asked):
    await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    out = await w.block_soil_profile(NPUB, PANTON, FOUND, refresh=True, now=NOW + timedelta(days=31))
    assert out["cached"] is False and asked["ssurgo"] == 2
    assert record.retired == ["row0"] and len(record.rows) == 2


async def test_a_moved_centre_is_asked_again_at_once(record, asked):
    await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    moved = parse_region({"lat": 44.15, "lon": -73.25, "radius_m": 50})
    out = await w.block_soil_profile(NPUB, moved, FOUND, now=NOW + timedelta(days=1))
    assert out["cached"] is False and asked["ssurgo"] == 2
    assert record.retired == ["row0"]


async def test_soilgrids_only_where_the_survey_has_no_map_unit(record, asked):
    out = await w.block_soil_profile(NPUB, WAGENINGEN, FOUND, now=NOW)
    assert out["coverage"] == "modeled" and asked["soilgrids"] == 1
    assert "not measured on this ground" in out["note"]
    licenses = {s.get("license") for s in out["sources"]}
    assert "CC BY 4.0" in licenses


async def test_water_does_not_fall_back_to_the_model(record, monkeypatch):
    async def water(lat, lon):
        return {"mukey": "281323", "horizons": load("lake_champlain_horizons.json"),
                "fragments": {}, "restrictions": {}, "_feed": dict(sources.SSURGO_FEED)}

    async def never(lat, lon):
        raise AssertionError("SoilGrids must not be asked for a surveyed point")

    monkeypatch.setattr(sources, "fetch_ssurgo_point", water)
    monkeypatch.setattr(sources, "fetch_soilgrids", never)
    out = await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    assert out["coverage"] == "surveyed" and out["column"]["component"]["name"] == "Water"


async def test_a_survey_outage_raises_and_never_falls_back(record, monkeypatch):
    async def down(lat, lon):
        raise sources.UpstreamError("Soil Data Access returned HTTP 500")

    async def never(lat, lon):
        raise AssertionError("an outage must not be filled with the model")

    monkeypatch.setattr(sources, "fetch_ssurgo_point", down)
    monkeypatch.setattr(sources, "fetch_soilgrids", never)
    with pytest.raises(sources.UpstreamError):
        await w.block_soil_profile(NPUB, PANTON, FOUND, now=NOW)
    assert record.rows == []


async def test_the_example_block_is_answered_without_a_row(record, asked):
    example = {"block_id": block_store.EXAMPLE_BLOCK_ID, "name": "Champlain Valley"}
    w._example_memo.clear()
    await w.block_soil_profile(NPUB, PANTON, example, now=NOW)
    again = await w.block_soil_profile(NPUB, PANTON, example, now=NOW)
    assert record.rows == [] and again["cached"] is True and asked["ssurgo"] == 1


# ── The fetchers, against a mocked transport ─────────────────────────────


@respx.mock
async def test_ssurgo_point_asks_for_the_mukey_then_the_tables():
    bodies = iter([load("panton_vt_mukey.json")])

    def answer(request):
        q = dict(httpx.QueryParams(request.content.decode()))["query"]
        if "SDA_Get_Mukey_from_intersection_with_WktWgs84('POINT(-73.250000 44.146000)')" in q:
            return httpx.Response(200, json=next(bodies))
        if "FROM chfrags" in q:
            return httpx.Response(200, json=load("panton_vt_fragments.json"))
        if "FROM corestrictions" in q:
            return httpx.Response(200, text="")
        assert "m.mukey = '281316'" in q
        return httpx.Response(200, json=load("panton_vt_horizons.json"))

    respx.post(sources._SDA).mock(side_effect=answer)
    got = await sources.fetch_ssurgo_point(44.146, -73.25)
    assert got["mukey"] == "281316" and got["restrictions"] == {}
    assert got["horizons"]["Table"][1][1] == "Vergennes"


@respx.mock
async def test_ssurgo_with_no_map_unit_says_so():
    respx.post(sources._SDA).mock(return_value=httpx.Response(200, json={}))
    assert (await sources.fetch_ssurgo_point(51.9851, 5.6638))["mukey"] is None


@respx.mock
async def test_ssurgo_outage_raises():
    respx.post(sources._SDA).mock(return_value=httpx.Response(500))
    with pytest.raises(sources.UpstreamError):
        await sources.fetch_ssurgo_point(44.146, -73.25)


@respx.mock
async def test_soilgrids_is_asked_in_three_groups_and_merged(monkeypatch):
    monkeypatch.setattr(sources, "_soilgrids_calls", [])
    full = load("wageningen_soilgrids.json")

    def answer(request):
        props = request.url.params.get_list("property")
        assert request.url.params.get_list("depth") == list(sources._SOILGRIDS_DEPTHS)
        layers = [la for la in full["properties"]["layers"] if la["name"] in props]
        return httpx.Response(200, json={"type": "Feature", "properties": {"layers": layers}})

    route = respx.get(sources._SOILGRIDS).mock(side_effect=answer)
    got = await sources.fetch_soilgrids(51.9851, 5.6638)
    assert route.call_count == 3
    assert {la["name"] for la in got["properties"]["layers"]} == {la["name"] for la in full["properties"]["layers"]}


def test_soilgrids_fair_use_is_kept_before_asking(monkeypatch):
    monkeypatch.setattr(sources, "_soilgrids_calls", [])
    sources._soilgrids_budget(3, now=100.0)
    with pytest.raises(sources.RateLimited):
        sources._soilgrids_budget(3, now=120.0)
    sources._soilgrids_budget(3, now=161.0)


@respx.mock
async def test_soilgrids_refusal_is_not_retried(monkeypatch):
    monkeypatch.setattr(sources, "_soilgrids_calls", [])
    route = respx.get(sources._SOILGRIDS).mock(return_value=httpx.Response(429))
    with pytest.raises(sources.UpstreamError):
        await sources.fetch_soilgrids(51.9851, 5.6638)
    assert route.call_count == 3


# ── The tool ─────────────────────────────────────────────────────────────


def _bare(fn):
    """The tool body under `paid_tool`, without the fare."""
    while hasattr(fn, "__wrapped__"):
        fn = fn.__wrapped__
    return fn


@pytest.fixture
def plot(monkeypatch):
    from goodearth_mcp import server

    async def found(npub, block):
        return PANTON, dict(FOUND)

    monkeypatch.setattr(server, "_block_region", found)
    return server


async def test_the_tool_answers_with_the_contract(plot, record, asked):
    out = await _bare(plot.soil_profile)(block="Lower field", npub=NPUB)
    for key in ("success", "block_id", "as_of", "coverage", "bands", "column",
                "tests_applied", "units", "note", "sources"):
        assert key in out, key
    assert out["tests_applied"] == [] and len(out["bands"]) == 6


async def test_an_outage_answers_unavailable_so_the_fare_comes_back(plot, record, monkeypatch):
    async def down(lat, lon):
        raise sources.UpstreamError("Soil Data Access unreachable")

    monkeypatch.setattr(sources, "fetch_ssurgo_point", down)
    out = await _bare(plot.soil_profile)(block="Lower field", npub=NPUB)
    assert out["success"] is False and out["error_code"] == "upstream_unavailable"


async def test_a_soil_profile_cannot_be_saved_by_hand(plot):
    with pytest.raises(block_store.BlockError):
        await _bare(plot.block_item_save)(block="Lower field", kind="soil_profile",
                                          items=[{"bands": []}], npub=NPUB)


# ── Lab tests ────────────────────────────────────────────────────────────


@pytest.fixture
def resolves(monkeypatch):
    async def resolve(npub, block):
        return dict(FOUND)

    monkeypatch.setattr(block_store, "resolve", resolve)


async def test_a_recorded_test_shows_in_the_profile(plot, record, asked, resolves, monkeypatch):
    real_save = record.save_items

    async def save(npub, block_id, kind, items, **kw):
        for it in items:
            block_store.check_item_shape(kind, it)
        return await real_save(npub, block_id, kind, items, **kw)

    monkeypatch.setattr(block_store, "save_items", save)
    rec = await _bare(plot.record_soil_test)(block="Lower field", tested_on="2026-04-02",
                                             depth_cm=15, ph=6.6, p_ppm=25, npub=NPUB)
    assert rec["success"] and rec["bands_covered"] == ["0-5cm", "5-15cm"]
    out = await _bare(plot.soil_profile)(block="Lower field", npub=NPUB)
    top = out["bands"][0]
    assert top["ph_h2o"]["source"] == "measured" and top["ph_h2o"]["value"] == 6.6
    assert out["bands"][2]["ph_h2o"]["source"] == "surveyed"
    assert out["tests_applied"][0]["test_id"] == rec["test_id"]
    assert out["column"]["lab"]["p_ppm"]["value"] == 25


async def test_a_test_can_be_retired(plot, record, resolves):
    record.rows.append({"item_id": "t9", "block_id": FOUND["block_id"], "kind": "soil_test",
                        "tested_on": "2026-04-02", "depth_cm": 15, "ph": 6.0})
    out = await _bare(plot.record_soil_test)(block="Lower field", test_id="t9", retire=True, npub=NPUB)
    assert out["retired_count"] == 1 and record.retired == ["t9"]


async def test_an_id_that_is_not_a_soil_test_here_is_refused(plot, record, resolves):
    record.rows.append({"item_id": "p1", "block_id": FOUND["block_id"], "kind": "planting", "crop": "Zinnia"})
    with pytest.raises(block_store.BlockError):
        await _bare(plot.record_soil_test)(block="Lower field", test_id="p1", tested_on="2026-04-02",
                                           depth_cm=15, ph=6.0, npub=NPUB)


async def test_soil_tests_are_not_saved_through_block_item_save(plot):
    with pytest.raises(block_store.BlockError, match="record_soil_test"):
        await _bare(plot.block_item_save)(block="Lower field", kind="soil_test",
                                          items=[{"tested_on": "2026-04-02", "depth_cm": 15, "ph": 6}], npub=NPUB)
