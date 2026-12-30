"""Lidar terrain of one block: heights, slope, hillshade, contours, low spots.

The grid is capped at about 1 000 000 cells. A larger window is resampled to a
coarser cell and the answer reports the cell size used. Depression figures are
capacity — the volume a hollow holds up to its spill — not storm ponding.
"""

from __future__ import annotations

import base64
import heapq
import math
import time
from datetime import UTC, datetime
from typing import Any

import numpy as np

from goodearth_mcp import soil_profile as sp
from goodearth_mcp import terrain_sources
from goodearth_mcp.region import M_PER_DEG_LAT, Region, m_per_deg_lon

CELL_CAP = 1_000_000
TIME_LIMIT_S = 25.0
IMAGE_MAX = 512
# The 3D cutaway's grid: at most this many cells on a side, a few tens of KB.
MESH_MAX = 96
CAVEAT = "Screening model, not an engineered drainage design. Survey before digging."


class TerrainViewError(ValueError):
    """The terrain view cannot be computed as asked."""


def _cell_size(region: Region, native_m: float) -> float:
    min_lat, min_lon, max_lat, max_lon = region.bbox
    height_m = max((max_lat - min_lat) * M_PER_DEG_LAT, native_m)
    width_m = max((max_lon - min_lon) * m_per_deg_lon(region.centroid.lat), native_m)
    cell = native_m
    while (height_m / cell) * (width_m / cell) > CELL_CAP:
        cell *= 1.25
    return cell


def _grid(region: Region, cell_m: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    min_lat, min_lon, max_lat, max_lon = region.bbox
    lat0 = region.centroid.lat
    rows = max(2, math.ceil((max_lat - min_lat) * M_PER_DEG_LAT / cell_m))
    cols = max(2, math.ceil((max_lon - min_lon) * m_per_deg_lon(lat0) / cell_m))
    # Sample at cell centres.
    lats = max_lat - (np.arange(rows) + 0.5) * (max_lat - min_lat) / rows
    lons = min_lon + (np.arange(cols) + 0.5) * (max_lon - min_lon) / cols
    lon_g, lat_g = np.meshgrid(lons, lats)
    return lat_g, lon_g, np.array([rows, cols])


def _inside_mask(geometry: dict[str, Any], lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
    from shapely.geometry import Point, Polygon

    from goodearth_mcp.region import ring_of

    ring = ring_of(geometry)
    poly = Polygon([(lon, lat) for lat, lon in ring])
    inside = [
        poly.contains(Point(float(lon), float(lat)))
        for lon, lat in zip(lons.ravel(), lats.ravel(), strict=True)
    ]
    return np.asarray(inside, dtype=bool).reshape(lats.shape)


def _fill_depressions(dem: np.ndarray) -> np.ndarray:
    """Priority-flood: the elevation water would reach before it spills."""
    h, w = dem.shape
    filled = dem.copy()
    seen = np.zeros((h, w), dtype=bool)
    heap: list[tuple[float, int, int]] = []
    for r in range(h):
        for c in (0, w - 1):
            if np.isfinite(dem[r, c]):
                heapq.heappush(heap, (float(dem[r, c]), r, c))
                seen[r, c] = True
    for c in range(w):
        for r in (0, h - 1):
            if not seen[r, c] and np.isfinite(dem[r, c]):
                heapq.heappush(heap, (float(dem[r, c]), r, c))
                seen[r, c] = True
    while heap:
        elev, r, c = heapq.heappop(heap)
        for dr, dc in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            rr, cc = r + dr, c + dc
            if rr < 0 or cc < 0 or rr >= h or cc >= w or seen[rr, cc]:
                continue
            seen[rr, cc] = True
            if not np.isfinite(dem[rr, cc]):
                continue
            filled[rr, cc] = max(float(dem[rr, cc]), elev)
            heapq.heappush(heap, (float(filled[rr, cc]), rr, cc))
    return filled


def _low_spots(dem: np.ndarray, filled: np.ndarray, cell_m: float) -> list[dict[str, Any]]:
    depth = filled - dem
    wet = np.isfinite(depth) & (depth > 0.05)
    h, w = dem.shape
    seen = np.zeros((h, w), dtype=bool)
    spots: list[dict[str, Any]] = []
    area = cell_m * cell_m
    for r in range(h):
        for c in range(w):
            if not wet[r, c] or seen[r, c]:
                continue
            stack = [(r, c)]
            seen[r, c] = True
            cells = 0
            volume = 0.0
            max_depth = 0.0
            sum_r = 0.0
            sum_c = 0.0
            while stack:
                rr, cc = stack.pop()
                cells += 1
                d = float(depth[rr, cc])
                volume += d * area
                max_depth = max(max_depth, d)
                sum_r += rr
                sum_c += cc
                for dr, dc in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    nr, nc = rr + dr, cc + dc
                    if 0 <= nr < h and 0 <= nc < w and wet[nr, nc] and not seen[nr, nc]:
                        seen[nr, nc] = True
                        stack.append((nr, nc))
            spots.append({
                "cells": cells,
                "capacity_m3": round(volume, 2),
                "max_depth_m": round(max_depth, 3),
                "row": round(sum_r / cells, 1),
                "col": round(sum_c / cells, 1),
                "kind": "capacity",
            })
    spots.sort(key=lambda s: s["capacity_m3"], reverse=True)
    return spots


def _hillshade(dem: np.ndarray, cell_m: float) -> np.ndarray:
    z = np.where(np.isfinite(dem), dem, np.nanmedian(dem))
    dy, dx = np.gradient(z, cell_m, cell_m)
    slope = np.arctan(np.hypot(dx, dy))
    aspect = np.arctan2(-dx, dy)
    az = math.radians(315.0)
    alt = math.radians(45.0)
    shade = (
        math.sin(alt) * np.cos(slope)
        + math.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    )
    shade = np.clip(shade, 0, 1)
    shade[~np.isfinite(dem)] = 0
    return (shade * 255).astype(np.uint8)


def _contours(dem: np.ndarray) -> np.ndarray:
    finite = dem[np.isfinite(dem)]
    out = np.full(dem.shape, 255, dtype=np.uint8)
    if finite.size == 0:
        return out
    lo, hi = float(finite.min()), float(finite.max())
    span = max(hi - lo, 1.0)
    step = 1.0 if span < 20 else (2.0 if span < 50 else 5.0)
    level = math.floor(lo / step) * step
    while level <= hi:
        band = np.isfinite(dem) & (np.abs(dem - level) <= step * 0.15)
        out[band] = 0
        level += step
    out[~np.isfinite(dem)] = 200
    return out


def _png(gray: np.ndarray) -> str:
    import imagecodecs

    img = gray
    if img.shape[0] > IMAGE_MAX or img.shape[1] > IMAGE_MAX:
        rs = max(1, math.ceil(img.shape[0] / IMAGE_MAX))
        cs = max(1, math.ceil(img.shape[1] / IMAGE_MAX))
        img = img[::rs, ::cs]
    # A column step leaves a strided view, which the PNG encoder refuses
    # ("invalid data shape, strides, or dtype"). Copy it into a contiguous array.
    img = np.ascontiguousarray(img)
    return base64.b64encode(bytes(imagecodecs.png_encode(img))).decode()


def _mesh(dem: np.ndarray, cell_m: float) -> dict[str, Any]:
    """A coarse copy of the heights for the 3D cutaway.

    One stride for both axes keeps the cells square, so the block keeps the
    plot's shape. Each mesh cell is the mean of the finite heights it covers;
    a cell with none is outside the plot and is `None`. Mesh cell `(r, c)`
    covers grid rows `r*step` to `(r+1)*step` (columns likewise).
    """
    rows, cols = dem.shape
    step = max(1, math.ceil(rows / MESH_MAX), math.ceil(cols / MESH_MAX))
    out_r, out_c = math.ceil(rows / step), math.ceil(cols / step)
    padded = np.full((out_r * step, out_c * step), np.nan, dtype=np.float64)
    padded[:rows, :cols] = dem
    blocks = padded.reshape(out_r, step, out_c, step)
    finite = np.isfinite(blocks)
    counts = finite.sum(axis=(1, 3))
    sums = np.where(finite, blocks, 0.0).sum(axis=(1, 3))
    with np.errstate(invalid="ignore", divide="ignore"):
        means = np.where(counts > 0, sums / np.maximum(counts, 1), np.nan)
    valid = means[np.isfinite(means)]
    return {
        "rows": out_r,
        "cols": out_c,
        "step": step,
        "cell_m": round(cell_m * step, 3),
        "min_m": round(float(valid.min()), 2) if valid.size else None,
        "max_m": round(float(valid.max()), 2) if valid.size else None,
        "heights": [None if not math.isfinite(v) else round(float(v), 2) for v in means.ravel()],
    }


def _envelope_stat(values: np.ndarray, source: str, as_of: str, *, derived: bool) -> dict[str, Any]:
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return sp.missing(source, "no elevation sample fell inside this block", as_of)
    return sp.envelope(
        round(float(np.mean(finite)), 3),
        source,
        derived=derived,
        p05=round(float(np.percentile(finite, 5)), 3),
        p95=round(float(np.percentile(finite, 95)), 3),
        as_of=as_of or None,
    )


def build_view(
    region: Region,
    geometry: dict[str, Any] | None = None,
    *,
    page: int = 0,
    page_size: int = 20,
) -> dict[str, Any]:
    started = time.monotonic()
    min_lat, min_lon, max_lat, max_lon = region.bbox
    choice = terrain_sources.resolve_terrain(
        min_lat, min_lon, max_lat, max_lon,
        centroid_lat=region.centroid.lat,
        centroid_lon=region.centroid.lon,
    )
    cell = _cell_size(region, choice.resolution_m)
    lat_g, lon_g, _shape = _grid(region, cell)
    heights = choice.mosaic.sample_bilinear(lat_g, lon_g)
    # Declared nodata is already NaN from sample(); bilinear can still mix a
    # nodata neighbour into a finite value. Drop anything absurdly low.
    heights = np.where(heights < -1000, np.nan, heights)

    if geometry:
        heights = np.where(_inside_mask(geometry, lat_g, lon_g), heights, np.nan)

    if time.monotonic() - started > TIME_LIMIT_S:
        raise TerrainViewError("This terrain view took too long and was stopped. Nothing was charged.")

    finite = heights[np.isfinite(heights)]
    as_of = choice.as_of or datetime.now(UTC).date().isoformat()
    source = choice.name
    dy, dx = np.gradient(np.where(np.isfinite(heights), heights, np.nan), cell, cell)
    slope = np.degrees(np.arctan(np.hypot(dx, dy)))

    filled = _fill_depressions(heights)
    spots = _low_spots(heights, filled, cell)
    size = max(1, min(int(page_size or 20), 100))
    pg = max(0, int(page or 0))
    start = pg * size
    page_rows = spots[start:start + size]

    elev_min = float(finite.min()) if finite.size else None
    elev_max = float(finite.max()) if finite.size else None

    return {
        "success": True,
        "elevation_m": _envelope_stat(heights, source, as_of, derived=cell > choice.resolution_m),
        "elevation_min_m": (
            sp.envelope(round(elev_min, 3), source, as_of=as_of)
            if elev_min is not None
            else sp.missing(source, "no elevation sample fell inside this block", as_of)
        ),
        "elevation_max_m": (
            sp.envelope(round(elev_max, 3), source, as_of=as_of)
            if elev_max is not None
            else sp.missing(source, "no elevation sample fell inside this block", as_of)
        ),
        "relief_m": (
            sp.envelope(round(elev_max - elev_min, 3), source, derived=True, as_of=as_of)
            if elev_min is not None and elev_max is not None
            else sp.missing(source, "no elevation sample fell inside this block", as_of)
        ),
        "slope_deg": _envelope_stat(slope, source, as_of, derived=True),
        "cell_m": round(cell, 3),
        "native_resolution_m": choice.resolution_m,
        "rows": int(heights.shape[0]),
        "cols": int(heights.shape[1]),
        "layers": {
            "terrain": {
                "source": choice.name,
                "resolution_m": choice.resolution_m,
                "grade": choice.grade,
            },
        },
        "feeds": [{
            "name": choice.name,
            "role": "bare-earth elevation" if choice.source_id != "glo-30" else "surface elevation",
            "resolution_m": choice.resolution_m,
            "attribution": choice.attribution,
            "license": choice.license,
        }],
        "grade": choice.grade,
        "note": choice.note,
        "caveat": CAVEAT,
        "hillshade_png": _png(_hillshade(heights, cell)),
        "contour_png": _png(_contours(heights)),
        "mesh": _mesh(heights, cell),
        "low_spots": {
            "items": page_rows,
            "total": len(spots),
            "page": pg,
            "page_size": size,
            "pages": (len(spots) + size - 1) // size if size else 0,
            "label": "capacity, not storm ponding",
        },
        "as_of": as_of,
    }
