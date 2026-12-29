"""Query a public ArcGIS FeatureServer or MapServer layer."""

from __future__ import annotations

import json
from typing import Any

from goodearth_mcp.parcels.geometry import as_polygon
from goodearth_mcp.parcels.httputil import get_json
from goodearth_mcp.parcels.validate import page_bounds


def sql_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def like_fragment(value: str) -> str:
    cleaned = " ".join(value.replace("%", " ").replace("_", " ").split())
    return sql_quote(f"%{cleaned}%")


def _features(payload: Any) -> tuple[list[dict[str, Any]], bool]:
    if not isinstance(payload, dict):
        return [], False
    exceeded = bool(payload.get("exceededTransferLimit") or (payload.get("properties") or {}).get("exceededTransferLimit"))
    raw = payload.get("features") or []
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "Feature" or "properties" in item:
            props = dict(item.get("properties") or {})
            geom = item.get("geometry")
            fid = item.get("id")
        else:
            props = dict(item.get("attributes") or {})
            geom = item.get("geometry")
            fid = props.get("OBJECTID") or props.get("objectid")
        polygon = as_polygon(geom) if geom else None
        out.append({"id": fid, "properties": props, "geometry": polygon})
    return out, exceeded


async def query_layer(
    url: str,
    *,
    where: str = "1=1",
    geometry: dict[str, Any] | None = None,
    limit: int = 20,
    offset: int = 0,
    distance_m: float | None = None,
    out_fields: str = "*",
) -> dict[str, Any]:
    size, skip = page_bounds(limit, offset)
    params: dict[str, Any] = {
        "where": where,
        "outFields": out_fields,
        "returnGeometry": "true",
        "outSR": "4326",
        "f": "geojson",
        "resultRecordCount": str(size),
        "resultOffset": str(skip),
    }
    if geometry is not None:
        params.update({
            "geometry": json.dumps(geometry),
            "geometryType": "esriGeometryPoint",
            "inSR": "4326",
            "spatialRel": "esriSpatialRelIntersects",
        })
        if distance_m:
            params["distance"] = str(distance_m)
            params["units"] = "esriSRUnit_Meter"
    payload = await get_json(url, params)
    # Some layers only speak Esri JSON.
    if isinstance(payload, dict) and (payload.get("error") or "features" not in payload):
        params["f"] = "json"
        payload = await get_json(url, params)
    features, exceeded = _features(payload)
    return {
        "features": features,
        "exceeded": exceeded,
        "limit": size,
        "offset": skip,
        "query_url": url,
    }


async def query_table(
    url: str,
    *,
    where: str,
    limit: int = 20,
    offset: int = 0,
) -> list[dict[str, Any]]:
    size, skip = page_bounds(limit, offset)
    payload = await get_json(url, {
        "where": where,
        "outFields": "*",
        "returnGeometry": "false",
        "f": "json",
        "resultRecordCount": str(size),
        "resultOffset": str(skip),
    })
    features, _ = _features(payload)
    return [row["properties"] for row in features]
