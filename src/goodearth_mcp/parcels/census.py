"""US Census geocoder: address to coordinates plus state and county FIPS."""

from __future__ import annotations

from typing import Any

from goodearth_mcp.parcels.httputil import get_json

CENSUS_ONELINE = "https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress"
CENSUS_COORDS = "https://geocoding.geo.census.gov/geocoder/geographies/coordinates"
BENCHMARK = "Public_AR_Current"
VINTAGE = "Current_Current"


def _geo(match_or_result: dict[str, Any]) -> dict[str, Any]:
    geos = match_or_result.get("geographies") or {}
    states = geos.get("States") or []
    counties = geos.get("Counties") or []
    state = states[0] if states else {}
    county = counties[0] if counties else {}
    return {
        "state": str(state.get("STUSAB") or ""),
        "state_fips": str(state.get("STATE") or state.get("GEOID") or ""),
        "state_name": str(state.get("NAME") or ""),
        "county": str(county.get("NAME") or ""),
        "county_fips": str(county.get("GEOID") or ""),
    }


async def geocode_address(address: str) -> dict[str, Any] | None:
    payload = await get_json(CENSUS_ONELINE, {
        "address": address,
        "benchmark": BENCHMARK,
        "vintage": VINTAGE,
        "format": "json",
    })
    matches = ((payload or {}).get("result") or {}).get("addressMatches") or []
    if not matches:
        return None
    match = matches[0]
    coords = match.get("coordinates") or {}
    try:
        lon = float(coords["x"])
        lat = float(coords["y"])
    except (KeyError, TypeError, ValueError):
        return None
    return {
        "matched_address": str(match.get("matchedAddress") or address),
        "lon": lon,
        "lat": lat,
        **_geo(match),
        "source_name": "US Census Geocoder",
        "source_url": CENSUS_ONELINE,
    }


async def geographies_at(lon: float, lat: float) -> dict[str, Any]:
    payload = await get_json(CENSUS_COORDS, {
        "x": str(lon),
        "y": str(lat),
        "benchmark": BENCHMARK,
        "vintage": VINTAGE,
        "format": "json",
    })
    result = (payload or {}).get("result") or {}
    return {
        "lon": lon,
        "lat": lat,
        **_geo(result),
        "source_name": "US Census Geocoder",
        "source_url": CENSUS_COORDS,
    }
