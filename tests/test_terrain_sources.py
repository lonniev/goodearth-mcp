"""Terrain source order: Vermont QL1, then 3DEP 1 m, then 1/3 arc-second, then GLO-30."""

from __future__ import annotations

import numpy as np
import pytest
import respx

from goodearth_mcp import rasters, terrain_sources
from tests._tiff_fixtures import DEFLATE, LZW, Served, geotiff

# A small patch of Middlebury, inside Vermont.
MID = {
    "min_lat": 44.014, "min_lon": -73.168, "max_lat": 44.016, "max_lon": -73.166,
    "centroid_lat": 44.015, "centroid_lon": -73.167,
}


@pytest.fixture(autouse=True)
def _fresh():
    rasters._PAGES.clear()
    yield
    rasters._PAGES.clear()


def _serve(url: str, blob: bytes) -> None:
    respx.get(url).mock(side_effect=Served(blob))


def _dem(epsg: int, x0: float, y0: float, dx: float, dy: float, compression: int = LZW,
         size: int = 64) -> bytes:
    data = np.full((size, size), 120.0, dtype=np.float32)
    return geotiff(data, x0=x0, y0=y0, dx=dx, dy=dy, compression=compression,
                   predictor=3 if compression == LZW and epsg != 6589 else 1,
                   tile=16, nodata=-999999, epsg=epsg)


def _around_middlebury(epsg: int, cell: float) -> tuple[float, float]:
    """Top-left so a small tile still contains the Middlebury centroid."""
    xs, ys = rasters.project_wgs84(f"EPSG:{epsg}", np.array([-73.167]), np.array([44.015]))
    return float(xs[0]) - 8 * cell, float(ys[0]) + 8 * cell


def test_middlebury_names_the_published_ql1_tile():
    names = terrain_sources.vt_tile_names(44.014, -73.168, 44.016, -73.166)
    assert "Elevation_DEMHF0p35M2023_N1687E4459.tif" in names


def test_dep13_tile_for_middlebury_is_n45w074():
    names = terrain_sources.dep13_tile_names(44.014, -73.168, 44.016, -73.166)
    assert "n45w074" in names


def test_grades_follow_resolution():
    assert terrain_sources.grade_for(0.35) == "detailed"
    assert terrain_sources.grade_for(1.0) == "detailed"
    assert terrain_sources.grade_for(10.0) == "standard"
    assert terrain_sources.grade_for(30.0) == "screening"


@respx.mock
def test_vermont_ql1_is_chosen_before_3dep():
    name = "Elevation_DEMHF0p35M2023_N1687E4459.tif"
    x0, y0 = _around_middlebury(6589, 0.35)
    blob = _dem(6589, x0, y0, 0.35, 0.35)
    respx.get(url__regex=r".*Elevation_DEMHF0p35M2023_.*\.tif").mock(
        side_effect=lambda request: (
            Served(blob)(request)
            if str(request.url).endswith(name)
            else __import__("httpx").Response(404)
        )
    )
    choice = terrain_sources.resolve_terrain(**MID)
    assert choice.source_id == "vt-ql1-2023"
    assert choice.resolution_m == 0.35
    assert choice.grade == "detailed"
    assert "VCGI" in choice.attribution


@respx.mock
def test_a_vermont_outage_does_not_fall_through_to_3dep():
    respx.get(url__regex=r".*vtopendata.*").mock(return_value=__import__("httpx").Response(503))
    with pytest.raises(terrain_sources.TerrainSourceError):
        terrain_sources.resolve_terrain(**MID)


@respx.mock
def test_no_ql1_coverage_falls_through_to_3dep_1m():
    respx.get(url__regex=r".*vtopendata.*").mock(return_value=__import__("httpx").Response(404))
    tnm = {
        "total": 1,
        "items": [{
            "downloadURL": "https://example.test/USGS_1M_18_x64y488.tif",
            "publicationDate": "2026-03-31",
        }],
    }
    respx.get(terrain_sources.DEP1_API).mock(return_value=__import__("httpx").Response(200, json=tnm))
    x0, y0 = _around_middlebury(26918, 1.0)
    _serve("https://example.test/USGS_1M_18_x64y488.tif", _dem(26918, x0, y0, 1.0, 1.0))
    choice = terrain_sources.resolve_terrain(**MID)
    assert choice.source_id == "3dep-1m"
    assert choice.grade == "detailed"


@respx.mock
def test_outside_the_united_states_uses_glo30():
    # Wageningen. US sources must not be asked.
    asked = {"us": 0}

    def refuse(request):
        asked["us"] += 1
        return __import__("httpx").Response(500)

    respx.get(url__regex=r".*vtopendata.*|.*nationalmap.*|.*prd-tnm.*").mock(side_effect=refuse)
    name = "Copernicus_DSM_COG_10_N51_00_E005_00_DEM"
    data = np.full((20, 20), 12.0, dtype=np.float32)
    _serve(f"{rasters.DEM_BASE}/{name}/{name}.tif",
           geotiff(data, x0=5.0, y0=52.0, dx=0.05, dy=0.05, compression=DEFLATE, predictor=3, tile=16))
    choice = terrain_sources.resolve_terrain(
        51.98, 5.66, 51.99, 5.67, centroid_lat=51.985, centroid_lon=5.664,
    )
    assert choice.source_id == "glo-30"
    assert choice.grade == "screening"
    assert asked["us"] == 0
