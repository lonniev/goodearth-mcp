"""Pick the best elevation source that covers a block, and read it.

Order, finest first:

1. Vermont VCGI 2023 QL1 hydro-flattened tiles, 0.35 m, EPSG:6589.
2. USGS 3DEP 1 m bare earth, found through The National Map.
3. USGS 3DEP 1/3 arc-second bare earth, about 10 m, NAD83 geographic.
4. Copernicus GLO-30, 30 m, the surface model the rest of Good Earth already reads.

A source that is down is an outage: the call fails and the fare is refunded.
A coarser source is used only when the better one reports no coverage there.
Outside the United States the US sources are skipped and GLO-30 answers.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from typing import Any

import httpx
import numpy as np

from goodearth_mcp import rasters

logger = logging.getLogger(__name__)

VT_TILE_BASE = (
    "https://vtopendata-prd.s3.us-east-2.amazonaws.com/"
    "Elevation/_Tiles/LIDAR/0_35M/2023/DEMHF/"
)
VT_TILE_M = 1400.0
#: Tile names sit on a 100 m grid, offset by 7 from the 1 400 m cell origin.
VT_NAME_STEP = 100.0
VT_NAME_OFFSET = 7

DEP1_API = "https://tnmaccess.nationalmap.gov/api/v1/products"
DEP1_DATASET = "Digital Elevation Model (DEM) 1 meter"
DEP13_BASE = "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current"

#: Coarse boxes. A block outside every one of them is not asked of a US source.
_US_BOXES = (
    (24.0, -125.0, 50.0, -66.0),   # contiguous
    (51.0, -180.0, 72.0, -129.0),  # Alaska
    (18.0, -161.0, 23.0, -154.0),  # Hawaii
    (17.5, -67.5, 18.6, -65.2),    # Puerto Rico
)
_VT_BOX = (42.72, -73.45, 45.02, -71.46)

VCGI_ATTRIBUTION = "Vermont Center for Geographic Information (VCGI)"
USGS_ATTRIBUTION = "U.S. Geological Survey"
COPERNICUS_ATTRIBUTION = "Copernicus GLO-30"


class TerrainSourceError(ValueError):
    """A terrain source could not answer. Raised so the fare is refunded."""


@dataclass(frozen=True)
class TerrainChoice:
    """The source that answered, and the mosaic of windows it returned."""

    source_id: str
    name: str
    resolution_m: float
    grade: str
    attribution: str
    license: str
    as_of: str
    mosaic: rasters.Mosaic
    note: str = ""


def grade_for(resolution_m: float) -> str:
    if resolution_m <= 2.0:
        return "detailed"
    if resolution_m <= 10.0:
        return "standard"
    return "screening"


def in_united_states(lat: float, lon: float) -> bool:
    return any(a <= lat <= c and b <= lon <= d for a, b, c, d in _US_BOXES)


def in_vermont(lat: float, lon: float) -> bool:
    a, b, c, d = _VT_BOX
    return a <= lat <= c and b <= lon <= d


def _miss(exc: rasters.RasterError) -> bool:
    return getattr(exc, "status", None) == 404


def _windows_from_urls(
    urls: list[str],
    min_lat: float, min_lon: float, max_lat: float, max_lon: float,
) -> list[rasters.Window]:
    windows: list[rasters.Window] = []
    for url in urls:
        try:
            page = rasters.open_page(url, crs=None)
            window = rasters.window_for(page, min_lat, min_lon, max_lat, max_lon)
        except rasters.RasterError as exc:
            if _miss(exc):
                continue
            raise TerrainSourceError(str(exc)) from exc
        if window is not None:
            windows.append(window)
    return windows


def vt_tile_names(min_lat: float, min_lon: float, max_lat: float, max_lon: float) -> list[str]:
    """QL1 tile names whose 1 400 m cell overlaps a WGS84 box."""
    corners_lon = np.array([min_lon, max_lon, min_lon, max_lon])
    corners_lat = np.array([min_lat, min_lat, max_lat, max_lat])
    xs, ys = rasters.project_wgs84("EPSG:6589", corners_lon, corners_lat)
    minx, maxx = float(xs.min()), float(xs.max())
    miny, maxy = float(ys.min()), float(ys.max())
    # Pad one cell so a block on a tile edge still sees its neighbour.
    minx -= VT_TILE_M
    maxx += VT_TILE_M
    miny -= VT_TILE_M
    maxy += VT_TILE_M
    names: list[str] = []
    x = math.floor(minx / VT_TILE_M) * VT_TILE_M
    while x <= maxx:
        y = math.floor(miny / VT_TILE_M) * VT_TILE_M
        while y <= maxy:
            east = int(x / VT_NAME_STEP + VT_NAME_OFFSET)
            north = int((y + VT_TILE_M) / VT_NAME_STEP - VT_NAME_OFFSET)
            names.append(f"Elevation_DEMHF0p35M2023_N{north}E{east}.tif")
            y += VT_TILE_M
        x += VT_TILE_M
    return names


def _read_vermont(min_lat, min_lon, max_lat, max_lon) -> rasters.Mosaic | None:
    urls = [VT_TILE_BASE + name for name in vt_tile_names(min_lat, min_lon, max_lat, max_lon)]
    windows = _windows_from_urls(urls, min_lat, min_lon, max_lat, max_lon)
    if not windows:
        return None
    return rasters.Mosaic(windows)


def _tnm_products(min_lat: float, min_lon: float, max_lat: float, max_lon: float) -> list[dict[str, Any]]:
    """Every 1 m product The National Map lists for this box, newest kept per tile."""
    bbox = f"{min_lon},{min_lat},{max_lon},{max_lat}"
    offset = 0
    items: list[dict[str, Any]] = []
    total = None
    try:
        client = rasters._http()
        while total is None or offset < total:
            response = client.get(DEP1_API, params={
                "datasets": DEP1_DATASET,
                "bbox": bbox,
                "max": "50",
                "offset": str(offset),
                "outputFormat": "JSON",
            })
            if response.status_code >= 400:
                raise TerrainSourceError(
                    f"The National Map answered {response.status_code} for 1 m elevation"
                )
            payload = response.json()
            batch = payload.get("items") or []
            total = int(payload.get("total") or 0)
            items.extend(batch)
            if not batch:
                break
            offset += len(batch)
            if offset > 500:
                break
    except TerrainSourceError:
        raise
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        raise TerrainSourceError(f"The National Map did not answer: {exc.__class__.__name__}") from exc

    newest: dict[str, dict[str, Any]] = {}
    for item in items:
        url = str(item.get("downloadURL") or "")
        if not url.lower().endswith(".tif"):
            continue
        # One tile cell can have several vintages; keep the newest publication.
        key = url.rsplit("/", 1)[-1]
        # Group by the x/y cell in the filename when present, else by URL.
        marker = ""
        for part in key.replace("-", "_").split("_"):
            if part.startswith("x") and "y" in part:
                marker = part
                break
        slot = marker or key
        prev = newest.get(slot)
        if prev is None or str(item.get("publicationDate") or "") >= str(prev.get("publicationDate") or ""):
            newest[slot] = item
    return list(newest.values())


def _read_3dep_1m(min_lat, min_lon, max_lat, max_lon) -> rasters.Mosaic | None:
    products = _tnm_products(min_lat, min_lon, max_lat, max_lon)
    if not products:
        return None
    urls = [str(p["downloadURL"]) for p in products]
    windows: list[rasters.Window] = []
    for url in urls:
        try:
            page = rasters.open_page(url, crs=None)
            window = rasters.window_for(page, min_lat, min_lon, max_lat, max_lon)
        except rasters.RasterError as exc:
            # The National Map named this tile. A miss after that is an outage,
            # not a report of no coverage.
            raise TerrainSourceError(str(exc)) from exc
        if window is not None:
            windows.append(window)
    if not windows:
        return None
    return rasters.Mosaic(windows)


def dep13_tile_names(min_lat: float, min_lon: float, max_lat: float, max_lon: float) -> list[str]:
    """1/3 arc-second tiles named by their northwest corner, n44w073."""
    names: list[str] = []
    lat = math.floor(min_lat)
    while lat < max_lat + 1e-9:
        lon = math.floor(min_lon)
        while lon < max_lon + 1e-9:
            north = lat + 1
            west = -lon if lon < 0 else lon
            ns = "n" if north >= 0 else "s"
            ew = "w" if lon < 0 else "e"
            names.append(f"{ns}{abs(north):02d}{ew}{west:03d}")
            lon += 1
        lat += 1
    # A box that ends exactly on a degree line still needs the tile that starts there
    # when max is on the boundary of the next tile's south or east edge. The loop
    # above uses floor(max) which is included when max is not integer; when max
    # is integer, floor(max) == max and `lat < max` stops one short. Include it.
    return names


def _read_3dep_13(min_lat, min_lon, max_lat, max_lon) -> rasters.Mosaic | None:
    # Include the tile that contains the max corner.
    names = dep13_tile_names(min_lat, min_lon, max_lat, max_lon)
    # Also the tiles of the max corner itself.
    extra = dep13_tile_names(max_lat, max_lon, max_lat, max_lon)
    urls = []
    seen = set()
    for name in names + extra:
        if name in seen:
            continue
        seen.add(name)
        urls.append(f"{DEP13_BASE}/{name}/USGS_13_{name}.tif")
    windows = _windows_from_urls(urls, min_lat, min_lon, max_lat, max_lon)
    if not windows:
        return None
    return rasters.Mosaic(windows)


def _covers_centroid(mosaic: rasters.Mosaic, lat: float, lon: float) -> bool:
    value = mosaic.sample(np.array([lat]), np.array([lon]))[0]
    # sample() already turns declared nodata into NaN.
    return bool(np.isfinite(value))


def resolve_terrain(
    min_lat: float, min_lon: float, max_lat: float, max_lon: float,
    *,
    centroid_lat: float,
    centroid_lon: float,
) -> TerrainChoice:
    """The best source that covers this ground. Raises ``TerrainSourceError`` on an outage."""
    if in_united_states(centroid_lat, centroid_lon):
        if in_vermont(centroid_lat, centroid_lon) or in_vermont(min_lat, min_lon) or in_vermont(max_lat, max_lon):
            mosaic = _read_vermont(min_lat, min_lon, max_lat, max_lon)
            if mosaic is not None and _covers_centroid(mosaic, centroid_lat, centroid_lon):
                return TerrainChoice(
                    source_id="vt-ql1-2023",
                    name="Vermont VCGI 2023 QL1 DEM",
                    resolution_m=0.35,
                    grade="detailed",
                    attribution=VCGI_ATTRIBUTION,
                    license="Public Domain with Attribution",
                    as_of="2023",
                    mosaic=mosaic,
                    note="Hydro-flattened bare earth.",
                )
        mosaic = _read_3dep_1m(min_lat, min_lon, max_lat, max_lon)
        if mosaic is not None and _covers_centroid(mosaic, centroid_lat, centroid_lon):
            return TerrainChoice(
                source_id="3dep-1m",
                name="USGS 3DEP 1 m DEM",
                resolution_m=1.0,
                grade="detailed",
                attribution=USGS_ATTRIBUTION,
                license="public domain (US Government work)",
                as_of="",
                mosaic=mosaic,
                note="Bare earth.",
            )
        mosaic = _read_3dep_13(min_lat, min_lon, max_lat, max_lon)
        if mosaic is not None and _covers_centroid(mosaic, centroid_lat, centroid_lon):
            return TerrainChoice(
                source_id="3dep-13",
                name="USGS 3DEP 1/3 arc-second DEM",
                resolution_m=10.0,
                grade="standard",
                attribution=USGS_ATTRIBUTION,
                license="public domain (US Government work)",
                as_of="",
                mosaic=mosaic,
                note="Bare earth, about 10 m.",
            )

    try:
        mosaic = rasters.terrain(min_lat, min_lon, max_lat, max_lon)
    except rasters.RasterError as exc:
        raise TerrainSourceError(str(exc)) from exc
    if not _covers_centroid(mosaic, centroid_lat, centroid_lon):
        raise TerrainSourceError("no elevation source covers this ground")
    return TerrainChoice(
        source_id="glo-30",
        name="Copernicus GLO-30",
        resolution_m=30.0,
        grade="screening",
        attribution=COPERNICUS_ATTRIBUTION,
        license="free, attribution required",
        as_of="",
        mosaic=mosaic,
        note="Surface model: under canopy it includes tree tops, so flow paths are less reliable.",
    )
