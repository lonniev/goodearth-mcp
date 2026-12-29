"""Text and page checks for the parcel lookup, with FolioSteward's limits."""

from __future__ import annotations

from goodearth_mcp.parcels.errors import ParcelError

MAX_PAGE = 100
MAX_TEXT = 500


def clip(value: str | None, *, field: str, limit: int = MAX_TEXT, required: bool = False) -> str:
    if value is None:
        text = ""
    elif not isinstance(value, str):
        raise ParcelError(f"{field} must be a string")
    else:
        text = value.strip()
    if required and not text:
        raise ParcelError(f"{field} is required")
    if len(text) > limit:
        raise ParcelError(f"{field} must be at most {limit} characters")
    return text


def page_bounds(limit: int, offset: int) -> tuple[int, int]:
    try:
        size = int(limit)
        skip = int(offset)
    except (TypeError, ValueError) as exc:
        raise ParcelError("limit and offset must be integers") from exc
    if size < 1 or size > MAX_PAGE:
        raise ParcelError(f"limit must be between 1 and {MAX_PAGE}")
    if skip < 0:
        raise ParcelError("offset must be 0 or greater")
    return size, skip
