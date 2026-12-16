"""The soil profile for one block: asked once, kept, and asked again only for cause.

Soil does not change on a weather clock, so it is not kept in the weather
cache — that one is pruned at 200 rows a patron and would throw a farm's soil
away to make room for this week's forecasts. It is kept as a ``soil_profile``
item on the block: one live row per block, the previous one retired rather
than deleted, so what the record said last year is still answerable.

**When it is asked again.**

* The block's centre moved (its point hash changed): at once. Serving the old
  point's soil would be a false profile.
* ``refresh=True`` on an unmoved block: only if the kept profile is at least
  30 days old. A survey is revised yearly at most; a refresh more often than
  this asks a free public service for the same answer.
* Otherwise: never. The kept profile is the answer.

**What is kept.** The bands, the column, which source, the map unit, the
components, when it was fetched and a keyed hash of the point. Never the clear
coordinates — those stay sealed in the block's geometry.

**An outage is not a gap.** Soil Data Access failing is a reason to refund the
call, never a reason to fall back to the model. SoilGrids is asked only when
the survey answers that it has no map unit here.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import Any

from goodearth_mcp import block_store, sources
from goodearth_mcp import soil_profile as sp
from goodearth_mcp.region import Region

logger = logging.getLogger(__name__)

KIND = "soil_profile"
TEST_KIND = "soil_test"
REFRESH_FLOOR = timedelta(days=30)

#: The worked example has no row to keep its profile in, so it is kept here,
#: per point, for the life of the process.
_example_memo: dict[str, dict[str, Any]] = {}


class SoilProfileWindowError(ValueError):
    """A source answered, but with something that cannot be read as soil."""


def _feeds(profile: dict[str, Any]) -> list[dict[str, Any]]:
    """Provenance for the answer: which survey, under which terms."""
    out: list[dict[str, Any]] = []
    if profile.get("source") == "ssurgo":
        out.append({
            **sources.SSURGO_FEED,
            "role": "surveyed soil map unit, components and horizons",
            "citation": sp.SSURGO_CITATION,
            "license": "public domain (US Government work)",
        })
    elif profile.get("source") == "soilgrids":
        out.append({
            **sources.SSURGO_FEED,
            "role": "asked first; has no map unit at this point",
            "citation": sp.SSURGO_CITATION,
            "license": "public domain (US Government work)",
        })
        wcs = profile.get("soilgrids_service") == "wcs"
        if wcs:
            out.append({
                **sources.SOILGRIDS_FEED,
                "role": "asked second; did not answer",
                "citation": sp.SOILGRIDS_CITATION,
                "license": "CC BY 4.0",
            })
        out.append({
            **(sources.SOILGRIDS_WCS_FEED if wcs else sources.SOILGRIDS_FEED),
            "role": f"modelled soil properties by depth — {sp.MODELED_NOTE}",
            "citation": sp.SOILGRIDS_CITATION,
            "license": "CC BY 4.0",
        })
    out.append({
        "name": "computed",
        "role": "GlobalSoilMap depth bands, USDA texture class, root-zone available water",
        "resolution_m": 0,
    })
    return out


async def fetch_profile(lat: float, lon: float) -> dict[str, Any]:
    """Ask the survey, and the model only where the survey has no map unit.

    The survey first: where it answers — open water and rock included — its
    answer stands, and where it cannot be asked the fetch fails rather than
    putting a model in its place. Where it has no map unit, SoilGrids' REST
    service; where that does not answer (it was paused on 2026-12-15), the
    same SoilGrids maps from ISRIC's WCS map server.

    Raises ``sources.UpstreamError`` when a source cannot be asked, and
    ``SoilProfileWindowError`` when it answers with something unreadable.
    """
    surveyed = await sources.fetch_ssurgo_point(lat, lon)
    try:
        if surveyed.get("mukey"):
            return sp.ssurgo_profile(
                surveyed.get("horizons"), surveyed.get("fragments"), surveyed.get("restrictions"),
                mukey=surveyed["mukey"],
            )
        try:
            return sp.soilgrids_profile(await sources.fetch_soilgrids(lat, lon))
        except (sources.UpstreamError, sp.SoilProfileError) as exc:
            logger.info("SoilGrids REST did not answer (%s); asking its WCS service", exc)
        return sp.soilgrids_profile(await sources.fetch_soilgrids_wcs(lat, lon), service="wcs")
    except sp.SoilProfileError as exc:
        raise SoilProfileWindowError(f"the soil source answered with something unreadable: {exc}") from exc


def _age(kept: dict[str, Any], now: datetime) -> timedelta | None:
    try:
        when = datetime.fromisoformat(str(kept.get("fetched_at")))
    except (TypeError, ValueError):
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return now - when


async def _kept(npub: str, block_id: str) -> dict[str, Any] | None:
    """The live soil profile row for this block, if there is one."""
    if block_id == block_store.EXAMPLE_BLOCK_ID:
        return None
    try:
        page = await block_store.list_items(
            npub, block_id, KIND, sort_col="created", sort_dir="desc", page_size=1,
        )
    except OSError as exc:
        logger.warning("soil profile: the record is unreadable (%s); asking the source", exc)
        return None
    items = page.get("items") or []
    return items[0] if items else None


async def _keep(npub: str, block_id: str, profile: dict[str, Any], old: dict[str, Any] | None) -> None:
    """Write the new profile and retire the old one. A failure to keep is logged, not fatal."""
    if block_id == block_store.EXAMPLE_BLOCK_ID:
        _example_memo[profile["point_hash"]] = profile
        return
    try:
        await block_store.save_items(npub, block_id, KIND, [{**profile, "source": profile.get("source") or "none"}])
        if old and old.get("item_id"):
            await block_store.retire_items(npub, [old["item_id"]])
    except OSError as exc:
        logger.warning("soil profile: could not keep the profile (%s)", exc)


async def soil_tests(npub: str, block_id: str) -> list[dict[str, Any]]:
    """The grower's live lab tests on this block. Unreadable is read as none."""
    if block_id == block_store.EXAMPLE_BLOCK_ID:
        return []
    try:
        page = await block_store.list_items(npub, block_id, TEST_KIND, page_size=block_store.MAX_PAGE_SIZE)
    except OSError as exc:
        logger.warning("soil profile: lab tests unreadable (%s)", exc)
        return []
    return list(page.get("items") or [])


def answer(
    profile: dict[str, Any], *, block_id: str, block_name: str, region: Region | None,
    cached: bool, next_refresh_on: str | None, refresh_note: str = "",
    tests: list[dict[str, Any]] | None = None, today: str = "",
) -> dict[str, Any]:
    """The tool's answer from a profile, fresh or kept, with lab tests laid over it."""
    applied: list[dict[str, Any]] = []
    if tests:
        profile, applied = sp.apply_tests(profile, tests, today or datetime.now(UTC).date().isoformat())
    note = sp.note_for(profile)
    if applied:
        note = f"{note} Your lab tests replace the survey where they measured, marked measured."
    if refresh_note:
        note = f"{note} {refresh_note}"
    out = {
        "success": True,
        "block_id": block_id,
        "block_name": block_name,
        "as_of": profile.get("as_of"),
        "fetched_at": profile.get("fetched_at"),
        "coverage": profile.get("coverage"),
        "source": profile.get("source"),
        "mukey": profile.get("mukey"),
        "components": profile.get("components") or [],
        "bands": profile.get("bands") or [],
        "column": profile.get("column") or {},
        "tests_applied": applied,
        "cached": cached,
        "next_refresh_on": next_refresh_on,
        "units": {**sp.UNITS, **({"lab": sp.LAB_UNITS} if applied else {})},
        "depth_bands_cm": [list(b) for b in sp.BANDS],
        "root_zone_cm": list(sp.ROOT_ZONE_CM),
        "note": note,
        "sources": _feeds(profile),
    }
    if region is not None:
        out["region"] = region.describe()
    return out


async def block_soil_profile(
    npub: str, region: Region, found: dict[str, Any], *,
    refresh: bool = False, now: datetime | None = None,
) -> dict[str, Any]:
    """The block's soil profile: kept if it is still good, fetched if not."""
    now = now or datetime.now(UTC)
    block_id = str(found.get("block_id") or "")
    name = str(found.get("name") or "")
    lat, lon = region.centroid.lat, region.centroid.lon
    point = block_store.point_key(npub, lat, lon)

    kept = await _kept(npub, block_id)
    tests = await soil_tests(npub, block_id)
    today = now.date().isoformat()
    if kept is None and block_id == block_store.EXAMPLE_BLOCK_ID:
        kept = _example_memo.get(point)
    moved = kept is not None and kept.get("point_hash") != point
    age = _age(kept, now) if kept else None

    def next_on(fetched: dict[str, Any]) -> str | None:
        a = _age(fetched, now)
        if a is None:
            return None
        return (now + max(REFRESH_FLOOR - a, timedelta(0))).date().isoformat()

    if kept is not None and not moved:
        if not refresh:
            return answer(kept, block_id=block_id, block_name=name, region=region,
                          cached=True, next_refresh_on=next_on(kept), tests=tests, today=today)
        if age is not None and age < REFRESH_FLOOR:
            when = next_on(kept)
            return answer(
                kept, block_id=block_id, block_name=name, region=region, cached=True,
                next_refresh_on=when, tests=tests, today=today,
                refresh_note=(
                    f"This profile was fetched {max(age.days, 0)} days ago; soil surveys change "
                    f"slowly, so a refresh is taken at most every 30 days (next on {when})."
                ),
            )

    profile = await fetch_profile(lat, lon)
    profile = {**profile, "point_hash": point, "fetched_at": now.isoformat(timespec="seconds")}
    await _keep(npub, block_id, profile, kept)
    return answer(profile, block_id=block_id, block_name=name, region=region,
                  cached=False, next_refresh_on=(now + REFRESH_FLOOR).date().isoformat(),
                  tests=tests, today=today)



async def kept_site(
    npub: str, found: dict[str, Any], region: Region | None = None, *, now: datetime | None = None,
) -> tuple[dict[str, Any] | None, str]:
    """The kept profile's figures for the other tools, or why there are none.

    Reads the record only: a weather tool must never add a soil-survey call.
    Never raises — soil is an addition to those answers, and a record that
    cannot be read must not take a forecast down with it.
    """
    from goodearth_mcp import soil_inputs
    from goodearth_mcp.region import parse_region

    now = now or datetime.now(UTC)
    block_id = str(found.get("block_id") or "")
    try:
        if region is None:
            region = parse_region(found.get("geometry") or {})
        point = block_store.point_key(npub, region.centroid.lat, region.centroid.lon)
        kept = _example_memo.get(point) if block_id == block_store.EXAMPLE_BLOCK_ID else await _kept(npub, block_id)
        if kept is None:
            return None, soil_inputs.NO_PROFILE
        if kept.get("point_hash") != point:
            return None, soil_inputs.OUT_OF_DATE
        tests = await soil_tests(npub, block_id)
        profile = sp.apply_tests(kept, tests, now.date().isoformat())[0] if tests else kept
    except Exception as exc:  # noqa: BLE001 — soil must not take a forecast down
        logger.warning("soil for another tool: unreadable (%s: %s)", type(exc).__name__, exc)
        return None, soil_inputs.UNREADABLE
    if profile.get("coverage") == "none" or (not profile.get("is_soil") and not tests):
        return None, soil_inputs.NO_SOIL
    return soil_inputs.site(profile), ""
