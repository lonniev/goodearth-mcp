"""When snow ends and begins, for the work that waits on it."""

from __future__ import annotations

from datetime import date, timedelta

import pytest

from goodearth_mcp import record_cache, snow_window, sources
from goodearth_mcp.region import parse_region

PIN = {"lat": 44.5, "lon": -73.2, "radius_m": 200}


def _days(start: str, end: str) -> list[str]:
    d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    return [(d0 + timedelta(days=i)).isoformat() for i in range((d1 - d0).days + 1)]


def _north(day: str) -> float:
    """Three inches a day Dec to March; a half inch on Apr 10 plus the year's
    last digit, and on Nov 5."""
    if int(day[5:7]) in (12, 1, 2, 3):
        return 3.0
    return 0.5 if day[5:] in (f"04-{10 + int(day[3]):02d}", "11-05") else 0.0


DAYS = _days("2017-01-01", "2026-12-31")


def test_the_dates_are_the_next_ones_due():
    got = snow_window.snow_dates(DAYS, [_north(d) for d in DAYS], date(2027, 1, 1))
    last = got["last"]
    assert last["measurable"]["earliest"] == "2027-04-10"
    assert last["measurable"]["latest"] == "2027-04-19"
    assert last["measurable"]["by_season"][-1] == "2026-04-16"
    assert last["measurable"]["seasons_on_record"] == 10
    assert last["plowable"]["median"] == "2027-03-31"
    # This winter's first snow has been and gone, so the next one is planned.
    assert got["first"]["measurable"]["median"] == "2027-11-05"
    assert got["first"]["plowable"]["median"] == "2027-12-01"


def test_once_spring_has_passed_the_last_snow_is_next_years():
    got = snow_window.snow_dates(DAYS, [_north(d) for d in DAYS], date(2027, 5, 20))
    assert got["last"]["measurable"]["median"].startswith("2028-04")
    got = snow_window.snow_dates(DAYS, [_north(d) for d in DAYS], date(2027, 4, 15))
    assert got["last"]["measurable"]["latest"] == "2027-04-19"


def test_south_of_the_equator_spring_is_the_same_year():
    fell = [3.0 if 6 <= int(d[5:7]) <= 8 else 0.0 for d in DAYS]
    got = snow_window.snow_dates(DAYS, fell, date(2027, 2, 1))
    assert got["last"]["measurable"]["median"] == "2027-08-31"
    assert got["first"]["measurable"]["median"] == "2027-06-01"


def test_a_season_the_feed_never_covered_is_not_counted():
    fell = [None if d < "2018-06-01" else _north(d) for d in DAYS]
    got = snow_window.snow_dates(DAYS, fell, date(2027, 1, 1))
    assert got["last"]["measurable"]["seasons_on_record"] == 8


def test_ground_without_snow_says_so():
    got = snow_window.snow_dates(DAYS, [0.0] * len(DAYS), date(2027, 1, 1))
    assert got == {"snow_free": True, "last": None, "first": None}


async def test_centimetres_are_read_as_inches(monkeypatch):
    async def history(lat, lon, start, end):
        assert (start, end) == ("2017-01-01", "2026-12-31")
        return {"daily_units": {"snowfall_sum": "cm"},
                "daily": {"time": DAYS, "snowfall_sum": [_north(d) * 2.54 for d in DAYS]}}

    monkeypatch.setattr(record_cache, "almanac_history", history)
    got = await snow_window.region_snow(parse_region(PIN), today=date(2027, 1, 1))
    assert got["last"]["plowable"]["median"] == "2027-03-31"


@pytest.mark.parametrize("answer", [None, {"daily": {"time": DAYS, "snowfall_sum": []}}])
async def test_a_silent_record_is_null_and_not_a_snowless_winter(monkeypatch, answer):
    async def history(*_a):
        if answer is None:
            raise sources.UpstreamError("down")
        return answer

    monkeypatch.setattr(record_cache, "almanac_history", history)
    assert await snow_window.region_snow(parse_region(PIN), today=date(2027, 1, 1)) is None
