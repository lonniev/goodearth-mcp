"""SoilGrids from ISRIC's WCS map server, the third soil source.

The order is the USDA survey, then SoilGrids' REST service, then the same
SoilGrids maps by WCS. Nothing here reaches the network: the WCS answers are
one-pixel GeoTIFFs CONSTRUCTED in the test from the values the REST service
published for Wageningen (tests/fixtures/soil/wageningen_soilgrids.json),
because the maps are the same rasters in the same mapped units. They are not
recordings of the WCS service.
"""

from __future__ import annotations

import io
import json
import pathlib
from datetime import UTC, datetime
from urllib.parse import parse_qs, urlsplit

import httpx
import numpy as np
import pytest
import respx
import tifffile

from goodearth_mcp import soil_profile as sp
from goodearth_mcp import soil_profile_window as w
from goodearth_mcp import sources
from goodearth_mcp.region import parse_region

FIX = pathlib.Path(__file__).parent / "fixtures" / "soil"
NPUB = "npub1wcstester"
NOW = datetime(2026, 12, 16, 12, 0, tzinfo=UTC)
WAGENINGEN = parse_region({"lat": 51.9851, "lon": 5.6638, "radius_m": 50})
FOUND = {"block_id": "pin-wcs", "name": "Dutch trial"}


def load(name):
    return json.loads((FIX / name).read_text())


def tiff(value: int | None, *, nodata_tag: bool = True) -> bytes:
    """A one-pixel INT16 GeoTIFF, as the WCS answers a 1×1 GetCoverage."""
    buf = io.BytesIO()
    pixel = np.array([[sources.SOILGRIDS_NODATA if value is None else value]], dtype=np.int16)
    extra = [(42113, "s", 0, f"{sources.SOILGRIDS_NODATA}\x00", True)] if nodata_tag else []
    tifffile.imwrite(buf, pixel, extratags=extra)
    return buf.getvalue()


def rest_values() -> dict[tuple[str, str, str], int | None]:
    out = {}
    for layer in load("wageningen_soilgrids.json")["properties"]["layers"]:
        for d in layer["depths"]:
            for stat, v in d["values"].items():
                out[(layer["name"], d["label"], stat)] = v
    return out


# ── Reading one pixel ────────────────────────────────────────────────────


def test_a_pixel_is_read_as_its_mapped_integer():
    assert sources.wcs_pixel(tiff(104)) == 104


def test_the_no_data_value_reads_as_none():
    assert sources.wcs_pixel(tiff(None)) is None
    assert sources.wcs_pixel(tiff(None, nodata_tag=False)) is None


def test_a_map_server_exception_is_an_upstream_failure():
    xml = b'<?xml version="1.0"?><ServiceExceptionReport><ServiceException>msWCSGetCoverage(): no such coverage'
    with pytest.raises(sources.UpstreamError, match="no GeoTIFF"):
        sources.wcs_pixel(xml)


# ── The same reader as REST ──────────────────────────────────────────────


def test_cells_read_one_by_one_make_the_rest_profile():
    rest = sp.soilgrids_profile(load("wageningen_soilgrids.json"))
    wcs = sp.soilgrids_profile(sp.soilgrids_body(rest_values()), service="wcs")
    assert wcs["bands"] == rest["bands"] and wcs["column"] == rest["column"]
    assert wcs["soilgrids_service"] == "wcs" and rest["soilgrids_service"] == "rest"
    assert wcs["coverage"] == "modeled"


def test_the_body_carries_the_official_d_factors():
    body = sp.soilgrids_body({("bdod", "0-5cm", "mean"): 104})
    assert body["properties"]["layers"][0]["unit_measure"]["d_factor"] == 100


# ── Asking the map server ────────────────────────────────────────────────


@pytest.fixture
def map_server():
    values = rest_values()
    seen: list[dict[str, list[str]]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        q = parse_qs(urlsplit(str(request.url)).query)
        seen.append(q)
        prop, depth, stat = q["COVERAGE"][0].split("_")
        assert q["map"] == [f"/map/{prop}.map"]
        return httpx.Response(200, content=tiff(values[(prop, depth, stat)]),
                              headers={"Content-Type": "image/tiff"})

    with respx.mock(assert_all_called=False) as mock:
        mock.get(url__startswith="https://maps.isric.org/mapserv").mock(side_effect=answer)
        yield seen


async def test_the_wcs_fetch_asks_small_coverages_around_the_point(map_server):
    body = await sources.fetch_soilgrids_wcs(51.9851, 5.6638)
    # Nine properties × six depths × three statistics, and water's mean only.
    assert len(map_server) == 9 * 6 * 3 + 2 * 6
    q = map_server[0]
    assert q["SERVICE"] == ["WCS"] and q["VERSION"] == ["1.0.0"] and q["REQUEST"] == ["GetCoverage"]
    assert q["CRS"] == ["EPSG:4326"] and q["FORMAT"] == ["GEOTIFF_INT16"]
    assert q["WIDTH"] == ["1"] and q["HEIGHT"] == ["1"]
    minx, miny, maxx, maxy = (float(v) for v in q["BBOX"][0].split(","))
    assert minx < 5.6638 < maxx and miny < 51.9851 < maxy  # longitude first
    assert maxx - minx < 0.0025  # well inside one 250 m cell
    assert body["_feed"]["name"] == "ISRIC SoilGrids 2.0 (WCS)"
    profile = sp.soilgrids_profile(body, service="wcs")
    assert profile["bands"] == sp.soilgrids_profile(load("wageningen_soilgrids.json"))["bands"]


async def test_one_failed_coverage_fails_the_fetch():
    with respx.mock() as mock:
        mock.get(url__startswith="https://maps.isric.org/mapserv").mock(return_value=httpx.Response(503))
        with pytest.raises(sources.UpstreamError, match="HTTP 503"):
            await sources.fetch_soilgrids_wcs(51.9851, 5.6638)


async def test_a_rest_answer_with_no_soil_is_not_an_answer(monkeypatch):
    async def paused(lat, lon, props):
        return {"type": "Feature", "properties": {"layers": []}}

    monkeypatch.setattr(sources, "_soilgrids_group", paused)
    sources._soilgrids_calls.clear()
    with pytest.raises(sources.UpstreamError, match="no soil layers"):
        await sources.fetch_soilgrids(51.9851, 5.6638)
    sources._soilgrids_calls.clear()


# ── The order of the three sources ───────────────────────────────────────


class Record:
    def __init__(self):
        self.rows: list[dict] = []

    async def list_items(self, npub, block_id, kind, **kw):
        return {"items": [r for r in reversed(self.rows) if r["block_id"] == block_id and r["kind"] == kind]}

    async def save_items(self, npub, block_id, kind, items, **kw):
        ids = []
        for it in items:
            iid = f"row{len(self.rows)}"
            self.rows.append({**it, "item_id": iid, "block_id": block_id, "kind": kind})
            ids.append(iid)
        return ids

    async def retire_items(self, npub, ids):
        return len(ids)


@pytest.fixture
def staggered(monkeypatch):
    from goodearth_mcp import block_store

    r = Record()
    monkeypatch.setattr(block_store, "list_items", r.list_items)
    monkeypatch.setattr(block_store, "save_items", r.save_items)
    monkeypatch.setattr(block_store, "retire_items", r.retire_items)
    calls = {"ssurgo": 0, "rest": 0, "wcs": 0}
    state = {"ssurgo": "none", "rest": "down"}

    async def ssurgo(lat, lon):
        calls["ssurgo"] += 1
        if state["ssurgo"] == "down":
            raise sources.UpstreamError("Soil Data Access unreachable")
        if state["ssurgo"] == "water":
            return {"mukey": "281323", "horizons": load("lake_champlain_horizons.json"),
                    "fragments": load("lake_champlain_fragments.json"), "restrictions": {},
                    "_feed": dict(sources.SSURGO_FEED)}
        return {"mukey": None, "_feed": dict(sources.SSURGO_FEED)}

    async def rest(lat, lon):
        calls["rest"] += 1
        if state["rest"] == "down":
            raise sources.UpstreamError("SoilGrids returned HTTP 503")
        return load("wageningen_soilgrids.json")

    async def wcs(lat, lon):
        calls["wcs"] += 1
        return {**sp.soilgrids_body(rest_values()), "_feed": dict(sources.SOILGRIDS_WCS_FEED)}

    monkeypatch.setattr(sources, "fetch_ssurgo_point", ssurgo)
    monkeypatch.setattr(sources, "fetch_soilgrids", rest)
    monkeypatch.setattr(sources, "fetch_soilgrids_wcs", wcs)
    return calls, state


async def test_with_rest_paused_a_non_us_plot_gets_wcs(staggered):
    calls, _ = staggered
    out = await w.block_soil_profile(NPUB, WAGENINGEN, FOUND, now=NOW)
    assert out["success"] and out["coverage"] == "modeled"
    assert calls == {"ssurgo": 1, "rest": 1, "wcs": 1}
    names = [(f["name"], f["role"]) for f in out["sources"]]
    assert names[1] == ("ISRIC SoilGrids 2.0 (REST, beta)", "asked second; did not answer")
    assert names[2][0] == "ISRIC SoilGrids 2.0 (WCS)" and "modelled" in names[2][1]
    assert all(b["sand_pct"]["source"] == "modeled" for b in out["bands"])


async def test_rest_answering_means_wcs_is_not_asked(staggered):
    calls, state = staggered
    state["rest"] = "up"
    out = await w.block_soil_profile(NPUB, WAGENINGEN, FOUND, now=NOW)
    assert calls["wcs"] == 0 and out["sources"][1]["name"] == "ISRIC SoilGrids 2.0 (REST, beta)"


async def test_a_survey_outage_still_fails_rather_than_modelling(staggered):
    calls, state = staggered
    state["ssurgo"] = "down"
    with pytest.raises(sources.UpstreamError):
        await w.fetch_profile(44.146, -73.25)
    assert calls["rest"] == 0 and calls["wcs"] == 0


async def test_open_water_in_the_survey_is_the_answer(staggered):
    calls, state = staggered
    state["ssurgo"] = "water"
    profile = await w.fetch_profile(44.5, -73.3)
    assert profile["source"] == "ssurgo" and calls["rest"] == 0 and calls["wcs"] == 0
