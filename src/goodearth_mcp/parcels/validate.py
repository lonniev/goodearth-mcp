"""Text checks for the parcel lookup. Page bounds come from tollbooth-dpyc."""

from __future__ import annotations

from goodearth_mcp.parcels.errors import ParcelError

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
