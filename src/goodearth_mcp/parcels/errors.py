"""Parcel lookup errors. Raised so a paid tool refunds a call that did nothing."""

from __future__ import annotations


class ParcelError(ValueError):
    """The request cannot be honoured as asked."""
