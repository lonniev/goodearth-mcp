"""Public parcel lookup, Addison County VT fixtures, and GoodEarth's outline tool."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import pytest

from goodearth_mcp.parcels.httputil import ParcelSourceError, configure_get_json
from goodearth_mcp.parcels.lookup import lookup_parcel, parse_description
from goodearth_mcp.parcels.outline import parcel_outline

FIXTURES = Path(__file__).parent / "fixtures" / "parcels"


def _load(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def _params(params: dict[str, Any] | None) -> dict[str, str]:
    return {str(k): str(v) for k, v in (params or {}).items()}


async def fixture_get_json(url: str, params: dict[str, Any] | None = None) -> Any:
    parsed = urlparse(url)
    query = _params(params)
    host = parsed.netloc
    path = parsed.path

    if "geocoding.geo.census.gov" in host:
        address = (query.get("address") or "").lower()
        if "coordinates" in path:
            return _load("census_addison_county_reverse.json")
        if "4029 case" in address:
            return _load("census_middlebury_vt.json")
        if "xyzzy" in address or "not a real" in address:
            return _load("census_nomatch.json")
        if "baldwin" in address:
            return _load("census_baldwin_montpelier.json")
        if "concord" in address and "nh" in address:
            return _load("census_concord_nh.json")
        if "hartford" in address:
            return _load("census_hartford_ct.json")
        if "madison" in address and "wi" in address:
            return _load("census_madison_wi.json")
        if "newport" in address:
            return _load("census_nomatch.json")
        return _load("census_nomatch.json")

    if "FS_VCGI_VTPARCELS" in path or "FS_VCGI_VTPARCELS" in url:
        where = query.get("where") or ""
        offset = query.get("resultOffset") or "0"
        if "NO-SUCH" in where:
            return _load("vt_empty.geojson")
        if "387-120-11531" in where or "38712011531" in where or "124038" in where:
            return _load("vt_addison_span.geojson")
        if "4029 CASE" in where.upper():
            return _load("vt_addison_address.geojson")
        if "WATSON" in where.upper():
            return _load("vt_addison_owner.geojson")
        if query.get("geometry"):
            geom = json.loads(query["geometry"])
            # Interior point of the Addison fixture parcel.
            if abs(float(geom.get("x", 0)) + 73.0979) < 0.01:
                return _load("vt_addison_interior_point.geojson")
            return _load("vt_addison_point.geojson")
        if "MIDDLEBURY" in where and "PROPTYPE" in where and "LIKE" not in where and "SPAN" not in where:
            return _load("vt_addison_page1.geojson" if offset == "2" else "vt_addison_page0.geojson")
        return _load("vt_empty.geojson")

    if "PTTR" in path or "PTTR" in url:
        return _load("vt_addison_pttr.json")

    if "CAD_ParcelMosaic" in path and path.rstrip("/").endswith("/3/query"):
        return _load("nh_cama_concord.json")
    if "CAD_ParcelMosaic" in path:
        return _load("nh_concord.geojson")
    if "MassachusettsPropertyTaxParcels" in path and "/4/" in path:
        return _load("ma_assess.json")
    if "MassachusettsPropertyTaxParcels" in path:
        return _load("ma_poly.json")
    if "Maine_Parcels_Organized_Towns" in path and "/9/" in path:
        return _load("me_adb.json")
    if "Maine_Parcels_Organized_Towns" in path:
        return _load("me_augusta.geojson")
    if "Connecticut_CAMA" in path:
        return _load("ct_hartford.geojson")
    if "NYS_Tax_Parcels" in path:
        return _load("ny_albany.geojson")
    if "NC1Map_Parcels" in path:
        return _load("nc_raleigh.geojson")
    if "Florida_Statewide_Cadastral" in path:
        return _load("fl_one.geojson")
    if "Wisconsin_Statewide_Parcels" in path:
        return _load("wi_madison.geojson")
    if "Current_Parcels" in path:
        return _load("wa_olympia.geojson")
    raise AssertionError(f"unexpected fixture URL {url} {query}")


@pytest.fixture
def parcel_http():
    configure_get_json(fixture_get_json)
    yield
    configure_get_json(None)


def test_parse_addison_span_and_address():
    span = parse_description("387-120-11531, Middlebury, VT")
    assert span["state"] == "VT"
    assert span["span"] == "387-120-11531"
    address = parse_description("4029 Case Street, Middlebury, VT")
    assert address["kind"] == "address"
    assert address["state"] == "VT"


async def test_addison_county_span_lookup_returns_grand_list_geometry_and_deed(parcel_http):
    result = await lookup_parcel("SPAN 387-120-11531, Middlebury, VT", limit=5, offset=0)
    assert result["status"] == "ok"
    assert result["total"] >= 1
    row = result["rows"][0]
    assert row["parcel_id"] == "387-120-11531"
    assert row["town"] == "MIDDLEBURY"
    assert row["county"] == "Addison County"
    assert row["state"] == "VT"
    assert row["acreage"] == 2
    assert row["assessed_total"] == 234200
    assert row["assessed_year"] == 2025
    assert row["owner"] == "WATSON JOSHUA L"
    assert row["address"] == "4029 CASE STREET"
    assert row["deed_book"] == "318"
    assert row["deed_page"] == "456"
    assert row["geometry"]["type"] == "Polygon"
    assert row["geometry"]["coordinates"][0][0][0] < -73
    sources = {item["source_name"] for item in row["provenance"]}
    assert "Vermont VCGI statewide parcels" in sources
    assert row["retrieved_at"]


async def test_addison_address_lookup_uses_census_and_vcgi(parcel_http):
    result = await lookup_parcel("4029 Case Street, Middlebury, VT")
    assert result["success"] is True
    assert result["geocode"]["county"] == "Addison County"
    assert result["rows"][0]["parcel_id"] == "387-120-11531"


async def test_lookup_not_found_and_no_source_are_plain_outcomes(parcel_http):
    missing = await lookup_parcel("SPAN NO-SUCH, Middlebury, VT")
    assert missing["status"] == "not_found"
    assert "No public parcel matched" in missing["message"]
    rhode = await lookup_parcel("12 Main Street, Newport, RI")
    assert rhode["status"] == "no_source"
    assert "Rhode Island" in rhode["message"]
    nowhere = await lookup_parcel("not a real address xyzzy 99999")
    assert nowhere["status"] in {"need_place", "not_found"}


async def test_lookup_page_bounds_are_the_sdk_helper(parcel_http):
    """tollbooth-dpyc 0.150.0 exports page_bounds from tollbooth.groups.

    The parcel lookup uses that helper rather than a local copy. A limit
    outside 1..100 is refused the way the groups tools refuse it.
    """
    from tollbooth.groups import page_bounds

    assert page_bounds(2, 0) == (2, 0)
    with pytest.raises(ValueError, match="limit must be between 1 and 100"):
        await lookup_parcel("WATSON JOSHUA, Middlebury, VT", limit=101, offset=0)


async def test_lookup_honors_limit_and_offset(parcel_http):
    first = await lookup_parcel("Middlebury, VT parcels", limit=2, offset=0)
    page = await lookup_parcel("WATSON JOSHUA, Middlebury, VT", limit=2, offset=0)
    assert page["limit"] == 2
    assert page["offset"] == 0
    assert len(page["rows"]) <= 2
    assert first["limit"] == 2


@pytest.mark.parametrize("description,state", [
    ("parcel, Concord, NH", "NH"),
    ("parcel, Boston, MA", "MA"),
    ("parcel, Augusta, ME", "ME"),
    ("parcel, Hartford, CT", "CT"),
    ("parcel, Albany, NY", "NY"),
    ("parcel, Raleigh, NC", "NC"),
    ("parcel, Miami, FL", "FL"),
    ("parcel, Madison, WI", "WI"),
    ("parcel, Olympia, WA", "WA"),
])
async def test_each_covered_state_answers_from_its_public_layer(parcel_http, description, state):
    result = await lookup_parcel(description, state=state)
    assert result["status"] in {"ok", "ambiguous"}
    assert result["rows"]
    assert result["rows"][0]["state"] == state
    assert result["rows"][0]["geometry"]["type"] == "Polygon"


async def test_parcel_outline_pages_and_charges_a_miss(parcel_http):
    found = await parcel_outline(parcel_id="387-120-11531", town="Middlebury", state="VT", page=0, page_size=5)
    assert found["success"] is True
    assert found["rows"][0]["parcel_id"] == "387-120-11531"
    assert found["page"] == 0 and found["page_size"] == 5
    assert "Survey before digging." in found["caveat"]

    missing = await parcel_outline(parcel_id="NO-SUCH", town="Middlebury", state="VT")
    assert missing["success"] is True
    assert missing["status"] == "not_found"


async def test_parcel_outline_offers_a_drawn_boundary_when_no_source_covers(parcel_http):
    drawn = {
        "type": "Polygon",
        "coordinates": [[
            [-71.4, 41.5], [-71.39, 41.5], [-71.39, 41.51], [-71.4, 41.51], [-71.4, 41.5],
        ]],
    }
    bare = await parcel_outline(address="12 Main Street, Newport, RI")
    assert bare["status"] == "no_source"
    assert bare["fallback"] == "draw_boundary"
    assert bare["success"] is True

    outlined = await parcel_outline(address="12 Main Street, Newport, RI", boundary=drawn)
    assert outlined["status"] == "user_drawn"
    assert outlined["rows"][0]["label"] == "user-drawn"
    assert outlined["rows"][0]["geometry"]["type"] == "Polygon"


async def test_parcel_outline_raises_when_the_source_is_down(parcel_http):
    async def down(url, params=None):
        raise ParcelSourceError("The public records source could not be reached. Try again shortly.")

    configure_get_json(down)
    with pytest.raises(ParcelSourceError):
        await parcel_outline(parcel_id="387-120-11531", town="Middlebury", state="VT")
