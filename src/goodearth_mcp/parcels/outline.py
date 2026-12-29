"""GoodEarth's parcel_outline answer, built on the shared lookup.

A completed lookup is charged even when nothing matches. A source outage
raises, so the fare is refunded. Where no free source covers the place, a
boundary the caller drew is returned labelled user-drawn.
"""

from __future__ import annotations

from typing import Any

from goodearth_mcp.parcels.errors import ParcelError
from goodearth_mcp.parcels.geometry import as_polygon
from goodearth_mcp.parcels.httputil import ParcelSourceError
from goodearth_mcp.parcels.lookup import lookup_parcel
from goodearth_mcp.parcels.validate import clip

CAVEAT = "Survey before digging."


def _page_to_limit_offset(page: int, page_size: int) -> tuple[int, int]:
    size = int(page_size or 20)
    pg = int(page or 0)
    if pg < 0:
        raise ParcelError("page must be 0 or greater")
    return size, pg * size


def _drawn(boundary: Any) -> dict[str, Any]:
    polygon = as_polygon(boundary)
    if polygon is None:
        raise ParcelError("boundary must be a GeoJSON Polygon or MultiPolygon")
    return {
        "candidate_id": "user-drawn",
        "source_id": "user-drawn",
        "source_name": "User-drawn boundary",
        "parcel_id": "",
        "geometry": polygon,
        "label": "user-drawn",
    }


async def parcel_outline(
    *,
    address: str = "",
    parcel_id: str = "",
    owner: str = "",
    town: str = "",
    state: str = "",
    description: str = "",
    page: int = 0,
    page_size: int = 20,
    boundary: Any = None,
) -> dict[str, Any]:
    limit, offset = _page_to_limit_offset(page, page_size)
    text = clip(description, field="description", limit=300)
    if not text:
        bits = [clip(address, field="address", limit=200),
                clip(parcel_id, field="parcel_id", limit=80),
                clip(owner, field="owner", limit=120),
                clip(town, field="town", limit=80),
                clip(state, field="state", limit=2)]
        text = ", ".join(b for b in bits if b)
    if not text and boundary is None:
        raise ParcelError("Name an address, a parcel id, or an owner and town.")

    if text:
        result = await lookup_parcel(text, limit=limit, offset=offset, state=state)
    else:
        result = {
            "success": False,
            "status": "no_source",
            "message": "No parcel description was given.",
            "total": 0,
            "limit": limit,
            "offset": offset,
            "rows": [],
        }

    status = result.get("status")
    if status == "unavailable":
        raise ParcelSourceError(result.get("message") or "The public records source could not answer.")

    # A finished lookup is charged, including one that found nothing.
    out = dict(result)
    out["success"] = True
    out["page"] = max(0, int(page or 0))
    out["page_size"] = limit
    out["pages"] = (
        (int(result.get("total") or 0) + limit - 1) // limit if limit else 0
    )
    out["caveat"] = CAVEAT

    if status == "no_source":
        out["fallback"] = "draw_boundary"
        if boundary is not None:
            drawn = _drawn(boundary)
            out["rows"] = [drawn]
            out["total"] = 1
            out["status"] = "user_drawn"
            out["message"] = (
                "No free parcel source covers this place. The boundary you drew is returned "
                "labelled user-drawn. Save it as the block with block_save if you want terrain for it."
            )
        else:
            out["message"] = (
                (result.get("message") or "No free parcel source covers this place.")
                + " Draw the boundary and save it with block_save."
            )
    return out
