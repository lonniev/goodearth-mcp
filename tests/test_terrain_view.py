"""terrain_view envelopes, cell cap, low-spot capacity and the digging caveat."""

from __future__ import annotations

import numpy as np

from goodearth_mcp import terrain_sources, terrain_view
from goodearth_mcp.region import parse_region


class _Flat:
    def __init__(self, height: float = 100.0):
        self.height = height

    def sample_bilinear(self, lats, lons):
        return np.full(np.shape(lats), self.height, dtype=np.float32)

    def sample(self, lats, lons):
        return self.sample_bilinear(lats, lons)


def test_a_flat_block_reports_envelopes_grade_and_the_caveat(monkeypatch):
    choice = terrain_sources.TerrainChoice(
        source_id="vt-ql1-2023",
        name="Vermont VCGI 2023 QL1 DEM",
        resolution_m=0.35,
        grade="detailed",
        attribution=terrain_sources.VCGI_ATTRIBUTION,
        license="Public Domain with Attribution",
        as_of="2023",
        mosaic=_Flat(112.5),
        note="Hydro-flattened bare earth.",
    )
    monkeypatch.setattr(terrain_sources, "resolve_terrain", lambda *a, **k: choice)
    region = parse_region({"lat": 44.015, "lon": -73.167, "radius_m": 20})
    out = terrain_view.build_view(region, {"lat": 44.015, "lon": -73.167, "radius_m": 20})
    assert out["success"] is True
    for key in ("value", "source", "derived", "p05", "p95", "as_of", "reason"):
        assert key in out["elevation_m"]
    assert out["elevation_m"]["value"] == 112.5
    assert out["layers"]["terrain"]["grade"] == "detailed"
    assert out["feeds"][0]["attribution"].startswith("Vermont Center")
    assert "Survey before digging." in out["caveat"]
    assert out["low_spots"]["label"] == "capacity, not storm ponding"
    assert out["hillshade_png"] and out["contour_png"]
    assert out["cell_m"] == 0.35


def test_a_hollow_is_reported_as_capacity_not_ponding():
    dem = np.full((9, 9), 10.0)
    dem[3:6, 3:6] = 8.0
    filled = terrain_view._fill_depressions(dem)
    spots = terrain_view._low_spots(dem, filled, 1.0)
    assert spots
    assert spots[0]["kind"] == "capacity"
    assert spots[0]["capacity_m3"] > 0
    assert spots[0]["max_depth_m"] == 2.0


def test_cell_size_grows_when_the_native_grid_would_exceed_the_cap():
    region = parse_region({"lat": 44.0, "lon": -73.0, "radius_m": 2000})
    cell = terrain_view._cell_size(region, 0.35)
    assert cell > 0.35
    _lats, _lons, shape = terrain_view._grid(region, cell)
    assert int(shape[0]) * int(shape[1]) <= terrain_view.CELL_CAP


def _png_size(encoded: str) -> tuple[int, int]:
    """Width and height from a base64 PNG's IHDR chunk."""
    import base64
    import struct

    raw = base64.b64decode(encoded)
    assert raw[:8] == b"\x89PNG\r\n\x1a\n"
    width, height = struct.unpack(">II", raw[16:24])
    return width, height


def test_images_wider_than_the_limit_still_encode():
    """Downsampling by columns leaves a strided view; the encoder needs it contiguous.

    Before the fix a grid wider than IMAGE_MAX failed with
    "invalid data shape, strides, or dtype" once the terrain had been read.
    """
    for shape in ((300, 600), (512, 513), (900, 1100), (40, 1500)):
        rows, cols = shape
        dem = (np.arange(rows * cols, dtype=np.float32).reshape(shape) % 97) / 10
        for image in (terrain_view._hillshade(dem, 1.0), terrain_view._contours(dem)):
            width, height = _png_size(terrain_view._png(image))
            assert width <= terrain_view.IMAGE_MAX and height <= terrain_view.IMAGE_MAX
            assert width < cols or cols <= terrain_view.IMAGE_MAX


def test_images_within_the_limit_keep_their_size():
    dem = np.arange(200 * 300, dtype=np.float32).reshape(200, 300) / 50
    assert _png_size(terrain_view._png(terrain_view._hillshade(dem, 1.0))) == (300, 200)


class _Slope:
    def sample_bilinear(self, lats, lons):
        return (np.asarray(lats) * 1000 + np.asarray(lons) * 700).astype(np.float32)

    def sample(self, lats, lons):
        return self.sample_bilinear(lats, lons)


def test_a_wide_block_returns_its_hillshade_and_contours(monkeypatch):
    """A block whose grid is wider than IMAGE_MAX columns (Frogdale Farm's case)."""
    choice = terrain_sources.TerrainChoice(
        source_id="vt-ql1-2023",
        name="Vermont VCGI 2023 QL1 DEM",
        resolution_m=0.35,
        grade="detailed",
        attribution=terrain_sources.VCGI_ATTRIBUTION,
        license="Public Domain with Attribution",
        as_of="2023",
        mosaic=_Slope(),
        note="Hydro-flattened bare earth.",
    )
    monkeypatch.setattr(terrain_sources, "resolve_terrain", lambda *a, **k: choice)
    region = parse_region({"lat": 44.015, "lon": -73.167, "radius_m": 150})
    out = terrain_view.build_view(region)
    assert out["success"] is True
    assert out["cols"] > terrain_view.IMAGE_MAX
    assert out["cols"] >= out["rows"]
    for key in ("hillshade_png", "contour_png"):
        width, height = _png_size(out[key])
        assert 0 < width <= terrain_view.IMAGE_MAX and 0 < height <= terrain_view.IMAGE_MAX
    mesh = out["mesh"]
    assert mesh["rows"] <= terrain_view.MESH_MAX and mesh["cols"] == terrain_view.MESH_MAX
    assert mesh["step"] == -(-out["cols"] // terrain_view.MESH_MAX)
    assert len(mesh["heights"]) == mesh["rows"] * mesh["cols"]


def _trapezoid_dem(rows: int, cols: int) -> np.ndarray:
    """A sloping slanted-trapezoid plot, NaN outside, like Frogdale Farm."""
    r, c = np.mgrid[0:rows, 0:cols].astype(np.float64)
    dem = 120.0 + 22.0 * (r / rows) + 3.0 * np.sin(c / 37.0)
    left = (rows - r) * 0.25
    right = cols - r * 0.15
    dem[(c < left) | (c > right)] = np.nan
    return dem


def test_the_mesh_is_capped_square_celled_and_keeps_the_shape():
    for shape in ((900, 1100), (1100, 300), (40, 1500), (96, 96), (50, 70)):
        rows, cols = shape
        mesh = terrain_view._mesh(_trapezoid_dem(rows, cols), 0.35)
        assert mesh["rows"] <= terrain_view.MESH_MAX and mesh["cols"] <= terrain_view.MESH_MAX
        assert len(mesh["heights"]) == mesh["rows"] * mesh["cols"]
        step = mesh["step"]
        assert mesh["rows"] == -(-rows // step) and mesh["cols"] == -(-cols // step)
        assert mesh["cell_m"] == round(0.35 * step, 3)
        # One stride both ways: the block's aspect is the plot's, to within a cell.
        assert abs(mesh["cols"] / mesh["rows"] - cols / rows) <= cols / rows / min(mesh["rows"], mesh["cols"]) + 1e-9


def test_a_grid_within_the_cap_is_not_resampled():
    dem = _trapezoid_dem(50, 70)
    mesh = terrain_view._mesh(dem, 1.0)
    assert (mesh["rows"], mesh["cols"], mesh["step"]) == (50, 70, 1)
    flat = dem.ravel()
    for got, want in zip(mesh["heights"], flat, strict=True):
        assert (got is None) == bool(np.isnan(want))
        if got is not None:
            assert got == round(float(want), 2)


def test_the_mesh_is_null_outside_the_plot_and_its_range_is_its_own():
    dem = _trapezoid_dem(900, 1100)
    mesh = terrain_view._mesh(dem, 0.35)
    heights = mesh["heights"]
    cols = mesh["cols"]
    # The trapezoid's corners are outside the plot; its middle is inside.
    assert heights[0] is None and heights[mesh["rows"] * cols - 1] is None
    assert heights[(mesh["rows"] // 2) * cols + cols // 2] is not None
    inside = [h for h in heights if h is not None]
    assert mesh["min_m"] == min(inside) and mesh["max_m"] == max(inside)
    finite = dem[np.isfinite(dem)]
    assert float(finite.min()) - 0.01 <= mesh["min_m"] <= mesh["max_m"] <= float(finite.max()) + 0.01


def test_an_empty_plot_has_a_mesh_of_nulls():
    mesh = terrain_view._mesh(np.full((10, 12), np.nan), 1.0)
    assert mesh["min_m"] is None and mesh["max_m"] is None
    assert mesh["heights"] == [None] * 120


def test_the_mesh_stays_small_on_the_wire():
    import json

    for shape in ((900, 1100), (1100, 300), (2000, 2000)):
        mesh = terrain_view._mesh(_trapezoid_dem(*shape), 0.35)
        assert len(json.dumps(mesh, separators=(",", ":"))) < 64_000
