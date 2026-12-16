"""Interrupted Goode Homolosine, the grid SoilGrids is published on.

ISRIC serves SoilGrids in its native Interrupted Goode Homolosine
(ESRI:54052, which ISRIC writes as EPSG:152160: ``+proj=igh +datum=WGS84
+units=m``), 250 m cells. Subsetting the WCS coverages in their own
coordinates needs no reprojection on ISRIC's side, so a point is projected
here: the forward projection only, spherical on the WGS84 major axis as PROJ
computes ``igh``, checked against PROJ in the tests.

The globe is cut into lobes. Between ±40°44'11.8" each lobe is sinusoidal,
poleward of that Mollweide, shifted so the two meet; each lobe has its own
central meridian.
"""

from __future__ import annotations

import math

#: WGS84 semi-major axis: PROJ's igh is spherical on it.
R = 6378137.0
#: Where sinusoidal gives way to Mollweide.
BOUNDARY = math.radians(40 + 44 / 60 + 11.8 / 3600)

_D = math.radians


def _sinu(lam: float, phi: float) -> tuple[float, float]:
    return lam * math.cos(phi), phi


def _moll(lam: float, phi: float) -> tuple[float, float]:
    k = math.pi * math.sin(phi)
    theta = phi
    for _ in range(30):
        f = 2 * theta + math.sin(2 * theta) - k
        d = 2 + 2 * math.cos(2 * theta)
        if abs(d) < 1e-15:
            break
        step = f / d
        theta -= step
        if abs(step) < 1e-12:
            break
    return 2 * math.sqrt(2) / math.pi * lam * math.cos(theta), math.sqrt(2) * math.sin(theta)


#: Mollweide's y at the boundary falls short of the sinusoid's; its lobes are
#: raised (north) or lowered (south) by the difference so they meet.
_DY = BOUNDARY - _moll(0.0, BOUNDARY)[1]


def _central(lon: float, lat: float) -> float:
    """The central meridian of the lobe holding this point, in degrees."""
    if lat >= 0:
        return -100.0 if lon <= -40 else 30.0
    if lon <= -100:
        return -160.0
    if lon <= -20:
        return -60.0
    if lon <= 80:
        return 20.0
    return 140.0


def forward(lon: float, lat: float) -> tuple[float, float]:
    """Longitude and latitude in degrees to Goode Homolosine metres (x, y)."""
    lam0 = _central(lon, lat)
    lam, phi = _D(lon - lam0), _D(lat)
    if abs(phi) <= BOUNDARY:
        x, y = _sinu(lam, phi)
    else:
        x, y = _moll(lam, phi)
        y += _DY if phi > 0 else -_DY
    return R * (x + _D(lam0)), R * y
