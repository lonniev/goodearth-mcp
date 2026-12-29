"""HTTP for public parcel sources. Tests replace ``get_json`` with recorded fixtures."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

import httpx

from goodearth_mcp.parcels.errors import ParcelError

USER_AGENT = "goodearth-mcp (+https://github.com/lonniev/goodearth-mcp)"
_TIMEOUT = 30.0

GetJson = Callable[[str, dict[str, Any] | None], Awaitable[Any]]

_override: GetJson | None = None


class ParcelSourceError(ParcelError):
    """A public parcel source could not answer. Never carries raw upstream JSON."""


def configure_get_json(fn: GetJson | None) -> None:
    global _override
    _override = fn


async def get_json(url: str, params: dict[str, Any] | None = None) -> Any:
    if _override is not None:
        return await _override(url, params)
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT, headers={"User-Agent": USER_AGENT}) as client:
            response = await client.get(url, params=params)
    except httpx.HTTPError:
        raise ParcelSourceError("The public records source could not be reached. Try again shortly.") from None
    if response.status_code >= 400:
        raise ParcelSourceError("The public records source could not answer just now. Try again shortly.")
    try:
        payload = response.json()
    except ValueError:
        raise ParcelSourceError("The public records source returned an unreadable answer.") from None
    return payload
