"""When snow normally ends and begins on this ground.

The frost dates answer a crop. These answer the machinery and the driveway:
when a snowblower can come off the tractor, and when it has to be back on.
Two depths are counted, because a dusting that melts by noon and a fall that
has to be moved are different events for whoever does the moving.

Snow is read from the almanac's own record, over the same span, so a block
whose almanac has been opened pays for no second decade of weather.
"""

from __future__ import annotations

from datetime import date
from typing import Any

from goodearth_mcp import frost, gdd, reader_clock, record_cache, sources
from goodearth_mcp.almanac_window import NORMALS_SPAN_YEARS
from goodearth_mcp.region import Region

#: The depth a weather observer calls measurable, in inches.
MEASURABLE_IN = 0.1
#: A fall deep enough to be moved rather than left to melt, in inches.
PLOWABLE_IN = 2.0
_CM_PER_IN = 2.54

NOTE = (
    "Snowfall at the region's centroid from a gridded record, not a gauge on this "
    "ground: a hill above the centroid can take snow later in spring and earlier "
    "in autumn. `latest` is the safest day to plan spring work after, and "
    "`by_season` shows how often the median would have been too soon. Snow beyond "
    "the record's latest date is possible; read the forecast before acting."
)


def _inches(record: dict[str, Any]) -> tuple[list[str], list[float | None]]:
    """The day's new snow in inches, whichever unit the feed answered in."""
    dates, fell = sources.daily_field(record, "snowfall_sum")
    unit = str((record.get("daily_units") or {}).get("snowfall_sum") or "inch")
    if unit.startswith("cm"):
        fell = [None if v is None else v / _CM_PER_IN for v in fell]
    return dates, fell


def _as_lows(fell: list[float | None], depth: float) -> list[float | None]:
    """Snow days written as freezing nights, so the frost module's season and
    first-and-last reading serve snow without a second copy of either."""
    return [None if v is None else (frost.FROST_F if v >= depth else frost.FROST_F + 1) for v in fell]


def _covered(dates: list[str], fell: list[float | None], begin: date, end: date) -> bool:
    """Whether the record holds the season from ``begin`` to ``end``: at least
    nine days in ten, so a season half read is not counted as an early spring."""
    held = sum(1 for d, v in zip(dates, fell, strict=False)
               if v is not None and begin.isoformat() <= d < end.isoformat())
    return held >= 0.9 * (end - begin).days


def _typical(anchor: date, today: date, by_season: list[tuple[date, str | None]]) -> dict[str, Any] | None:
    """One event across the seasons, placed on the next time it is due.

    ``anchor`` is the midsummer before today. An event whose latest date has
    gone by is the next year's to plan for.
    """
    days = [gdd.season_offset(date.fromisoformat(d), mid) for mid, d in by_season if d]
    got = frost.typical_around(anchor, days)
    for later in (1, 2):
        if got is None or got["latest"] >= today.isoformat():
            break
        got = frost.typical_around(gdd.on_year(anchor.year + later, anchor.month, anchor.day), days)
    if got is None:
        return None
    return {**got, "seasons_with_snow": len(days), "seasons_on_record": len(by_season),
            "by_season": [d for _mid, d in by_season if d]}


def snow_dates(dates: list[str], fell: list[float | None], today: date) -> dict[str, Any]:
    """Last and first snow of each season on record, at both depths."""
    start = frost.season_start(dates, _as_lows(fell, MEASURABLE_IN))
    if start is None:
        return {"snow_free": any(v is not None for v in fell), "last": None, "first": None}
    begin = frost.season_of(today, start)
    years = range(int(dates[0][:4]), begin.year + 1)
    half = lambda y: date.fromordinal((gdd.on_year(y, *start).toordinal() + gdd.on_year(y + 1, *start).toordinal()) // 2)
    springs = [y for y in years if _covered(dates, fell, half(y - 1), gdd.on_year(y, *start))]
    falls = [y for y in years if _covered(dates, fell, gdd.on_year(y, *start), half(y))]

    def at(depth: float, which: str) -> dict[str, Any] | None:
        lows = _as_lows(fell, depth)
        find, seasons = ((frost.last_spring_frost, springs) if which == "last"
                         else (frost.first_fall_frost, falls))
        return _typical(begin, today, [(gdd.on_year(y, *start), find(dates, lows, y, start)) for y in seasons])

    return {
        "snow_free": False,
        "last": {"measurable": at(MEASURABLE_IN, "last"), "plowable": at(PLOWABLE_IN, "last")},
        "first": {"measurable": at(MEASURABLE_IN, "first"), "plowable": at(PLOWABLE_IN, "first")},
    }


async def region_snow(region: Region, today: date | None = None) -> dict[str, Any] | None:
    """The ground's last and first snow, or ``None`` when the record is silent."""
    today = today or reader_clock.today()
    try:
        record = await record_cache.almanac_history(
            region.centroid.lat, region.centroid.lon,
            date(today.year - NORMALS_SPAN_YEARS, 1, 1).isoformat(),
            date(today.year - 1, 12, 31).isoformat(),
        )
        dates, fell = _inches(record)
    except sources.UpstreamError:
        return None
    if not any(v is not None for v in fell):
        return None
    return {
        **snow_dates(dates, fell, today),
        "thresholds_in": {"measurable": MEASURABLE_IN, "plowable": PLOWABLE_IN},
        "note": NOTE,
        "source": sources.feed_of(record),
    }


__all__ = ["region_snow", "snow_dates"]
