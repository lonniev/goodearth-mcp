"""Parcel geometry as GeoJSON Polygon in WGS84."""

from __future__ import annotations

from typing import Any

from goodearth_mcp.parcels.errors import ParcelError


def _ring_area(ring: list[list[float]]) -> float:
    area = 0.0
    for i in range(len(ring) - 1):
        x1, y1 = float(ring[i][0]), float(ring[i][1])
        x2, y2 = float(ring[i + 1][0]), float(ring[i + 1][1])
        area += x1 * y2 - x2 * y1
    return abs(area) / 2.0


def _close(ring: list[Any]) -> list[list[float]]:
    out = [[float(pt[0]), float(pt[1])] for pt in ring if isinstance(pt, (list, tuple)) and len(pt) >= 2]
    if len(out) >= 3 and out[0] != out[-1]:
        out.append(out[0])
    return out


def esri_rings_to_geojson(rings: list[Any]) -> dict[str, Any] | None:
    cleaned = [_close(ring) for ring in rings if isinstance(ring, list)]
    cleaned = [ring for ring in cleaned if len(ring) >= 4]
    if not cleaned:
        return None
    if len(cleaned) == 1:
        return {"type": "Polygon", "coordinates": cleaned}
    # Esri rings: first is outer, subsequent may be holes or extra parts.
    # Keep the largest ring as the GoodEarth-ready outer boundary.
    outer = max(cleaned, key=_ring_area)
    return {"type": "Polygon", "coordinates": [outer]}


def as_polygon(geometry: Any) -> dict[str, Any] | None:
    if not isinstance(geometry, dict):
        return None
    gtype = geometry.get("type")
    coords = geometry.get("coordinates")
    if gtype == "Polygon" and isinstance(coords, list) and coords:
        ring = _close(coords[0] if coords else [])
        if len(ring) < 4:
            return None
        holes = [_close(hole) for hole in coords[1:] if isinstance(hole, list)]
        return {"type": "Polygon", "coordinates": [ring, *[h for h in holes if len(h) >= 4]]}
    if gtype == "MultiPolygon" and isinstance(coords, list) and coords:
        polygons = [as_polygon({"type": "Polygon", "coordinates": part}) for part in coords]
        polygons = [p for p in polygons if p]
        if not polygons:
            return None
        best = max(polygons, key=lambda p: _ring_area(p["coordinates"][0]))
        return best
    rings = geometry.get("rings")
    if isinstance(rings, list):
        return esri_rings_to_geojson(rings)
    return None


def require_polygon(geometry: Any) -> dict[str, Any]:
    polygon = as_polygon(geometry)
    if polygon is None:
        raise ParcelError("This parcel has no usable boundary geometry.")
    return polygon
