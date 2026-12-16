"""Upstream feeds. Pure I/O — no billing, no npubs, no domain judgement.

Every function here records the feed's **native resolution**, because that
number decides what Good Earth may honestly claim. The reanalysis archive
resolves about 9 km: two sample points on the same farm land in the same
cell and come back byte-identical. Terrain resolves at 30 m. So the coarse
feed supplies the region's signal and the elevation field supplies the
variation across it — see ``downscale`` in ``gdd.py``.

Sources (all free, no API key):
  - Daymet v4 (NASA ORNL) — daily observed max/min, **1 km**, North America,
    history only (it lags the current year)
  - Open-Meteo archived runs — daily observed max/min, ~2 km, from 2018
  - Open-Meteo forecast      — 7-day daily max/min, ~2-11 km by model
  - Copernicus GLO-30        — terrain height, 30 m, read from its own COGs
                               (the same tiles the Sun page reads, see ``rasters``)

The running season used to come from the ERA5 reanalysis archive at ~9 km, and
that was the wrong instrument for this service. Measured at Frogdale over one
week, ERA5 put the daily swing at 15.5 °F where the archived model runs put it
at 20.7 °F — almost the whole difference in the MINIMUM, which is what decides
a frost date. And it snapped a request 4.6 km east, returning a single cell
across 6.4 km of longitude: on a service whose claim is the spread across your
own ground, the two ends of a farm cannot differ if they are one grid cell.

Daymet still supplies the deep history, where the normals come from. It is
finer still at 1 km, but it lags: it carries nothing after the previous year,
so it cannot see the running season at all.
"""

from __future__ import annotations

import asyncio
import io
import logging
import math
import random
import time
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit

import httpx
import numpy as np
import tifffile

from goodearth_mcp import rasters

# The season's record comes from Open-Meteo's archived high-resolution model
# runs, not from ERA5.
#
# ERA5 is a ~9 km reanalysis and it SMOOTHS: measured on one week at Frogdale it
# put the daily swing at 15.5 °F against this feed's 20.7 °F, almost all of the
# difference in the minimum — and the minimum is what decides a frost date. It
# also snapped a request 4.6 km east, giving one cell across 6.4 km of
# longitude, which is fatal to a service whose whole claim is the spread across
# YOUR ground: two ends of a farm cannot differ if they are the same grid cell.
#
# This feed snapped 1.4 km and gave four distinct cells over that same span.
logger = logging.getLogger(__name__)

_HISTORY = "https://historical-forecast-api.open-meteo.com/v1/forecast"

#: Kept as the fallback. It is coarser and it smooths, but it answers when the
#: other does not — and the two fail independently, which is the whole point.
_ARCHIVE_ERA5 = "https://archive-api.open-meteo.com/v1/archive"
_FORECAST = "https://api.open-meteo.com/v1/forecast"
#: What the same forecast said one and three days before each hour. Open-Meteo
#: keeps every run, so how good our forecast has been is read, never stored.
_PREVIOUS_RUNS = "https://previous-runs-api.open-meteo.com/v1/forecast"
_DAYMET = "https://daymet.ornl.gov/single-pixel/api/data"

_TIMEOUT = 30.0

# Metres. What each feed can actually distinguish — quoted in tool responses
# so a grower is never sold precision the data does not contain.
# Measured, not quoted: four distinct cells across 0.08° of longitude at 44°N
# is ~1.6 km. Rounded up, because a resolution claim should err coarse.
HISTORY_RESOLUTION_M = 2_000
ERA5_RESOLUTION_M = 9_000

#: The first season this feed carries. 2017 answers with nulls, 2018 with data,
#: so a request reaching further back does not fail — it quietly returns
#: nothing, which is the shape that gets read as "no frost that year".
HISTORY_FROM_YEAR = 2018
FORECAST_RESOLUTION_M = 11_000
ELEVATION_RESOLUTION_M = rasters.DEM_RESOLUTION_M
#: Names the terrain model in every cache key that holds its heights, so a
#: change of model is a change of question rather than a stale answer.
ELEVATION_SOURCE = rasters.DEM_VERSION
#: Widest window, in pixels a side, read for one block's terrain. A block wider
#: than this many full-resolution pixels (~15 km) reads a coarser overview —
#: its sample grid has widened far past 30 m by then, so nothing is lost.
#: Measured 2026-11-06 on a 50 km region: 7.0 s at 1024 px, 2.7 s at 512 px,
#: relief 1134 m against 1130 m.
_TERRAIN_MAX_PX = 512
#: The GLO-30 tiles carry overviews 1–3 (60, 120, 240 m) and no level 4.
_TERRAIN_MAX_LEVEL = 3
DAYMET_RESOLUTION_M = 1_000

_US_UNITS = {"temperature_unit": "fahrenheit", "windspeed_unit": "mph"}
_DAILY = "temperature_2m_max,temperature_2m_min"
# Frost is a radiative process, so the night's wind and sky decide whether
# cold air stratifies at all. Without them a forecast low is just a number.
_DAILY_FROST = (
    "temperature_2m_min,temperature_2m_max,wind_speed_10m_max,"
    "cloud_cover_mean,dew_point_2m_min"
)

# The almanac's own field set. The archived model runs carry the sun times too,
# where ERA5 did not, so the record and the outlook share these measures.
_DAILY_ALMANAC_HISTORY = (
    "temperature_2m_max,temperature_2m_min,dew_point_2m_mean,precipitation_sum,"
    "rain_sum,snowfall_sum,sunrise,sunset,daylight_duration,sunshine_duration,"
    "wind_speed_10m_max,wind_direction_10m_dominant,weather_code,"
    "precipitation_probability_max,relative_humidity_2m_mean,pressure_msl_mean"
)
# What only the outlook shows. The archive answers uv_index_max with nulls, and
# the charts read none of these, so the cached record never asks for them.
_DAILY_ALMANAC_FORECAST = (
    _DAILY_ALMANAC_HISTORY + ",precipitation_hours,shortwave_radiation_sum,uv_index_max"
)


def record_start_year(this_year: int, want_years: int) -> int:
    """The earliest season the record can honestly reach.

    The feed carries 2018 onward. Asking for 2016 does not fail — it answers
    with nulls, which is exactly the shape that gets counted as "no frost that
    year" and drags a ten-season median toward a date nothing observed. So the
    span is clamped to what exists, and callers report the span they actually
    got rather than the one they asked for.
    """
    return max(this_year - want_years, HISTORY_FROM_YEAR)


class UpstreamError(RuntimeError):
    """An upstream feed failed or answered in a shape we don't recognise."""


class RateLimited(UpstreamError):
    """The feed is not broken — we asked for too much of it, too fast.

    Kept apart from every other upstream failure because the right response is
    the opposite one. A timeout or a 502 is a reason to ask SOMEWHERE ELSE, and
    that is what ``_history_any_feed`` does. A 429 is a reason to ask nowhere
    for a moment: Open-Meteo counts a free caller's quota against their IP
    across its endpoints, so the sibling host shares the budget that was just
    exhausted. Failing over to it spends the quota twice and reports the
    second refusal — which is exactly the error a grower saw.
    """

    def __init__(self, message: str, retry_after: float | None = None):
        super().__init__(message)
        self.retry_after = retry_after


def _why(exc: Exception) -> str:
    """Why a feed did not answer, in words.

    Every httpx transport error stringifies to the empty string — a timeout, a
    refused connection and a DNS failure all render as "". So the message read
    "archive-api.open-meteo.com/v1/archive unreachable:" and stopped, which
    tells a grower nothing and tells whoever is debugging it less: they cannot
    distinguish "the service is down" from "we have no network" from "the
    address is wrong", which are three different days' work.

    The exception CLASS always carries the answer, so it is used when the
    message is empty, and timeouts say how long they waited.
    """
    said = str(exc).strip()
    if isinstance(exc, httpx.TimeoutException):
        kind = {
            httpx.ConnectTimeout: "did not accept a connection",
            httpx.ReadTimeout: "accepted the connection but sent nothing back",
            httpx.WriteTimeout: "would not accept the request",
            httpx.PoolTimeout: "had no free connection",
        }.get(type(exc), "timed out")
        return f"{kind} within {_TIMEOUT:g}s"
    if isinstance(exc, httpx.ConnectError):
        return said or "the connection was refused or the host could not be found"
    return said or type(exc).__name__


#: How many times a rate-refused request is asked again. Only a 429 is retried:
#: every other failure already has somewhere else to go.
_RETRIES = 2

#: The longest this service will wait on backpressure before giving up and
#: letting the caller serve what it already has. A grower staring at a spinner
#: for a minute is a worse answer than this morning's reading, so the cap is
#: short even when upstream asks for longer.
_MAX_BACKOFF = 8.0

#: How long to hold off after a refusal when upstream does not say.
_BACKOFF = (1.0, 3.0)

#: When each provider may be asked again, on the monotonic clock.
#:
#: A quota is per CALLER, not per request, so one page load's twenty requests
#: share one budget and a refusal is news for all of them. Without this, the
#: first 429 turns into twenty retries arriving together — the burst that
#: caused it, repeated, which is how a polite retry becomes a denial of service
#: against the feed we depend on.
#:
#: Held per PROVIDER rather than per host, because that is the shape of the
#: budget: Open-Meteo's forecast, archive and historical-forecast subdomains
#: draw on one quota, so a refusal from any of them is a refusal from all
#: three. Daymet is somebody else's service entirely and keeps its own clock —
#: one provider's busy minute must not stall a feed that is answering fine.
_cooloff_until: dict[str, float] = {}


def _provider(url: str) -> str:
    """Who owns the quota this URL spends — the registrable domain."""
    host = urlsplit(url).hostname or url
    return ".".join(host.rsplit(".", 2)[-2:])


def _hold_for(url: str) -> float:
    """Seconds to wait before asking again, jittered so waiters do not sync.

    Jitter is not decoration. Twenty requests held by the same deadline wake on
    the same millisecond and rebuild the burst exactly.
    """
    left = _cooloff_until.get(_provider(url), 0.0) - time.monotonic()
    if left <= 0:
        return 0.0
    return min(left, _MAX_BACKOFF) + random.uniform(0, 0.4)


def _start_cooloff(url: str, seconds: float) -> None:
    """Tell every other request to this provider to wait too. Never shortens one."""
    who = _provider(url)
    _cooloff_until[who] = max(
        _cooloff_until.get(who, 0.0), time.monotonic() + min(seconds, _MAX_BACKOFF)
    )


def _retry_after(resp: httpx.Response, attempt: int) -> float:
    """How long upstream asked us to wait, or our own growing guess."""
    said = resp.headers.get("retry-after", "").strip()
    try:
        # Open-Meteo sends the delta-seconds form. An HTTP-date is legal too,
        # and unparseable here — falling through to our own guess is right,
        # since the guess is bounded and a misread date might not be.
        return max(float(said), 0.0)
    except ValueError:
        return _BACKOFF[min(attempt, len(_BACKOFF) - 1)]


#: One pooled client for the whole service, rebuilt if the loop underneath it
#: changes.
#:
#: Every fetcher here used to open its own ``AsyncClient`` and close it again,
#: which meant a fresh TCP connection and a fresh TLS handshake for each of the
#: twenty requests one Dashboard load makes — to four hosts, most of them
#: several times over. Pooled, the handshake is paid once per host and the rest
#: of the page rides the open connection.
#:
#: The loop is tracked because a client's pool belongs to the loop that opened
#: it. A serverless host that starts a new loop between requests would
#: otherwise hand the second request a pool of sockets nobody is watching.
_client: httpx.AsyncClient | None = None
_client_loop: Any = None


def _shared_client() -> httpx.AsyncClient:
    """The pooled client, made on first use and reused after."""
    global _client, _client_loop
    loop = asyncio.get_running_loop()
    if _client is None or _client.is_closed or _client_loop is not loop:
        _client = httpx.AsyncClient(
            timeout=_TIMEOUT,
            # Bounded so this service cannot become the reason a free feed
            # rate-limits it: twenty requests queue through six connections
            # rather than arriving as twenty.
            limits=httpx.Limits(max_connections=6, max_keepalive_connections=6),
            headers={"user-agent": "goodearth-mcp (+https://github.com/lonniev/goodearth-mcp)"},
        )
        _client_loop = loop
    return _client


#: Requests asked for while an identical one is already in flight.
#:
#: One Dashboard load asks for the same terrain twice — the season wants it and
#: so does the frost window — and for the same wetness forecast twice, once for
#: disease and once for drying. They are started within milliseconds of each
#: other by five concurrent tools, so neither is in the cache yet when the
#: other goes out. Coalescing them here is invisible to the callers: both get
#: the same answer, one request pays for it.
_inflight: dict[str, asyncio.Task[Any]] = {}


def _request_key(url: str, params: dict[str, Any]) -> str:
    """Two requests are the same request when they ask the same thing."""
    return f"{url}?{sorted((str(k), str(v)) for k, v in params.items())}"


def _forget(key: str, task: asyncio.Task[Any]) -> None:
    """Drop a finished request, and read its failure so nobody logs it later.

    If every caller has walked away — a cancelled tool call, a closed page —
    an unretrieved exception surfaces at loop teardown as a stray traceback
    about weather nobody is waiting for any more.
    """
    _inflight.pop(key, None)
    if not task.cancelled():
        task.exception()


async def _once(
    client: httpx.AsyncClient, url: str, params: dict[str, Any], attempt: int, *, text: bool = False,
) -> Any:
    try:
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        return resp.text if text else resp.json()
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 429:
            wait = _retry_after(exc.response, attempt)
            raise RateLimited(
                f"{url} is rate-limiting this service (HTTP 429)", wait
            ) from exc
        raise UpstreamError(f"{url} returned HTTP {exc.response.status_code}") from exc
    except httpx.HTTPError as exc:
        raise UpstreamError(f"{url} unreachable: {_why(exc)}") from exc
    except ValueError as exc:
        raise UpstreamError(f"{url} returned malformed JSON") from exc


async def _get(url: str, params: dict[str, Any], *, text: bool = False) -> Any:
    """One request — or a share of one already going out for the same thing.

    A caller that asks for something already in flight waits on that request
    rather than making a second. It gets the same answer and the same failure,
    which is the point: the duplicates this removes are two tools asking one
    question at the same moment, and there was never a reason for the feed to
    hear it twice.

    ``text`` returns the body as it came rather than parsed as JSON — for the
    one feed that publishes a table on a page and no API.
    """
    key = _request_key(url, params) + ("#text" if text else "")
    task = _inflight.get(key)
    if task is None:
        task = asyncio.create_task(_get_now(url, params, text=text))
        _inflight[key] = task
        task.add_done_callback(lambda t, k=key: _forget(k, t))
    # Shielded: a caller who gives up must not cancel the request the others
    # are still waiting on.
    return await asyncio.shield(task)


async def _get_now(url: str, params: dict[str, Any], *, text: bool = False) -> Any:
    """One request, with backpressure honoured rather than reported.

    A 429 is the only failure retried here. It is also the only one that is
    ever WORTH retrying without moving hosts: the minute-quota it usually
    means has recovered by the time the second attempt goes out, and the
    caller's alternative — failing over to a feed on the same exhausted
    budget — cannot.
    """
    client = _shared_client()
    last: RateLimited | None = None
    for attempt in range(_RETRIES + 1):
        held = _hold_for(url)
        if held:
            await asyncio.sleep(held)
        try:
            return await _once(client, url, params, attempt, text=text)
        except RateLimited as exc:
            last = exc
            _start_cooloff(url, exc.retry_after or _BACKOFF[0])
            if attempt == _RETRIES:
                break
            logger.warning(
                "upstream is busy: %s — waiting %.1fs and asking again",
                exc, exc.retry_after or _BACKOFF[0],
            )
    raise last if last else UpstreamError(f"{url} was never asked")


def _as_list(payload: Any) -> list[dict[str, Any]]:
    """Open-Meteo returns a bare object for one location, a list for many."""
    if isinstance(payload, list):
        return [p for p in payload if isinstance(p, dict)]
    if isinstance(payload, dict):
        return [payload]
    raise UpstreamError("expected a JSON object or array from Open-Meteo")


def _join(values: list[float]) -> str:
    return ",".join(f"{v:.5f}" for v in values)


async def fetch_elevations(lats: list[float], lons: list[float]) -> list[float]:
    """Terrain height in metres for each point, from Copernicus GLO-30 (30 m).

    This is the only feed that resolves within a single farm, so it carries
    the whole burden of region spread. A failure here is not fatal — the
    caller degrades to a flat-terrain answer and says so.

    The heights come from one windowed read of the GLO-30 tiles under the
    points' bounding box, however many points there are, so a dense grid
    costs no more requests than a sparse one. Two tools asking for the same
    ground at the same moment share one read.
    """
    if not lats:
        return []
    key = f"{ELEVATION_SOURCE}|{_join(lats)}|{_join(lons)}"
    task = _inflight.get(key)
    if task is None:
        task = asyncio.create_task(asyncio.to_thread(_sample_terrain, list(lats), list(lons)))
        _inflight[key] = task
        task.add_done_callback(lambda t, k=key: _forget(k, t))
    return await asyncio.shield(task)


def _terrain_level(lats: np.ndarray, lons: np.ndarray) -> int:
    """The finest GLO-30 overview that keeps the window within ``_TERRAIN_MAX_PX``."""
    mid = float(lats.mean())
    span_m = max(
        float(lats.max() - lats.min()) * 111_320.0,
        float(lons.max() - lons.min()) * 111_320.0 * max(np.cos(np.radians(mid)), 0.01),
    )
    level = 0
    while level < _TERRAIN_MAX_LEVEL and span_m / (ELEVATION_RESOLUTION_M * 2**level) > _TERRAIN_MAX_PX:
        level += 1
    return level


def _sample_terrain(lats: list[float], lons: list[float]) -> list[float]:
    """Blocking: read the tiles and sample them. Run in a worker thread."""
    la = np.asarray(lats, dtype=np.float64)
    lo = np.asarray(lons, dtype=np.float64)
    try:
        heights = rasters.terrain(
            float(la.min()), float(lo.min()), float(la.max()), float(lo.max()),
            level=_terrain_level(la, lo),
        ).sample_bilinear(la, lo)
    except (rasters.RasterError, OSError, ValueError) as exc:
        raise UpstreamError(f"terrain could not be read: {exc}") from exc
    if np.isnan(heights).any():
        raise UpstreamError("terrain has no height for part of this ground")
    return [round(float(h), 1) for h in heights]


async def fetch_daily_forecast(lat: float, lon: float, days: int = 7) -> dict[str, Any]:
    """Forecast daily max/min °F at the region centroid.

    Deliberately centroid-only: the forecast grid is coarser than the region
    itself, so sampling it per point would return the same numbers several
    times and dress a single value up as a spread.
    """
    days = max(1, min(days, 16))
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat,
            "longitude": lon,
            "daily": _DAILY,
            "forecast_days": days,
            "timezone": "auto",
            **_US_UNITS,
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("forecast returned no locations")
    return results[0]


def daily_series(record: dict[str, Any]) -> tuple[list[str], list[float | None], list[float | None]]:
    """Pull (dates, tmax, tmin) out of one Open-Meteo daily record.

    Missing days come back as ``None`` rather than being dropped, so the
    caller can tell a gap in the record from a shorter season.
    """
    daily = record.get("daily")
    if not isinstance(daily, dict):
        raise UpstreamError("record has no daily block")
    dates = daily.get("time") or []
    tmax = daily.get("temperature_2m_max") or []
    tmin = daily.get("temperature_2m_min") or []
    if not isinstance(dates, list) or not isinstance(tmax, list) or not isinstance(tmin, list):
        raise UpstreamError("daily block is not in the expected array shape")
    n = min(len(dates), len(tmax), len(tmin))

    def num(v: Any) -> float | None:
        return float(v) if isinstance(v, (int, float)) else None

    return (
        [str(d) for d in dates[:n]],
        [num(v) for v in tmax[:n]],
        [num(v) for v in tmin[:n]],
    )


async def fetch_frost_forecast(lat: float, lon: float, days: int = 10) -> dict[str, Any]:
    """Nightly lows with the wind and sky that decide whether frost forms.

    Centroid only, like the temperature forecast: the forecast grid is coarser
    than the region, so the terrain spread is applied afterwards rather than
    pretended to be resolved upstream.
    """
    days = max(1, min(days, 16))
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat,
            "longitude": lon,
            "daily": _DAILY_FROST,
            "forecast_days": days,
            "timezone": "auto",
            **_US_UNITS,
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("frost forecast returned no locations")
    return results[0]


def frost_series(record: dict[str, Any]) -> list[dict[str, Any]]:
    """Flatten a frost-forecast record into one dict per night.

    Nights missing a low are dropped rather than defaulted — a night we cannot
    assess must not appear as a night that is safe.
    """
    daily = record.get("daily")
    if not isinstance(daily, dict):
        raise UpstreamError("frost forecast has no daily block")

    dates = daily.get("time") or []
    lows = daily.get("temperature_2m_min") or []
    highs = daily.get("temperature_2m_max") or []
    wind = daily.get("wind_speed_10m_max") or []
    cloud = daily.get("cloud_cover_mean") or []
    dew = daily.get("dew_point_2m_min") or []

    def num(seq: Any, i: int) -> float | None:
        if isinstance(seq, list) and i < len(seq) and isinstance(seq[i], (int, float)):
            return float(seq[i])
        return None

    out: list[dict[str, Any]] = []
    for i, d in enumerate(dates):
        low = num(lows, i)
        if low is None:
            continue
        out.append(
            {
                "date": str(d),
                "low_f": low,
                # The day's high, which is the temperature that decides whether
                # anything is FLYING. A night-time low answers a frost question,
                # not a foraging one.
                "high_f": num(highs, i),
                "wind_mph": num(wind, i),
                "cloud_pct": num(cloud, i),
                "dew_point_f": num(dew, i),
            }
        )
    return out


async def fetch_soil_forecast(lat: float, lon: float, hourly_field: str, days: int = 16) -> dict[str, Any]:
    """Hourly soil temperature at the given band, for as far as the model runs.

    The DAILY soil aggregates come back null from this endpoint — only the
    hourly series is populated — so this asks hourly and the caller collapses
    it to daily means. Worth knowing: a daily request looks like the feed has
    no soil data at all.
    """
    days = max(1, min(days, 16))
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat,
            "longitude": lon,
            "hourly": hourly_field,
            "forecast_days": days,
            "timezone": "auto",
            **_US_UNITS,
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("soil forecast returned no locations")
    return results[0]


#: The hourly variables a wetness model needs. One list, so the cache key can
#: fingerprint it the way `_field_fingerprint` already fingerprints the almanac's.
_HOURLY_WETNESS = "temperature_2m,relative_humidity_2m,dew_point_2m,precipitation"

#: The wetness fields plus what decides how fast a wet thing DRIES: evaporative
#: demand (FAO-56 reference evapotranspiration, mm), how thirsty the air is
#: (vapour-pressure deficit, kPa), sun and wind. Asked of the FORECAST only —
#: the drying line looks at today and ahead, and the forecast covers today from
#: midnight — so the season's cached wetness record is untouched by it.
_HOURLY_DRYING = (
    _HOURLY_WETNESS
    + ",et0_fao_evapotranspiration,vapour_pressure_deficit,shortwave_radiation,wind_speed_10m"
)


async def fetch_wetness_history(lat: float, lon: float, start: str, end: str) -> dict[str, Any]:
    """Hourly temperature, humidity, dew point and rain, for counting wet hours.

    PINNED TO THE 2 km FEED, deliberately, where every other history call goes
    through `_history_any_feed`. That helper reverses its feed order for spans
    over DEEP_SPAN_DAYS, on the sound reasoning that a decade wants to arrive at
    all — but a wet hour is a THRESHOLD reading, and the two feeds do not agree
    near the threshold.

    Measured at Panton over 28 Aug - 6 Sep 2026, same coordinates, same hours:
    the archived model runs gave 30 hours at or above 90% humidity and a mean
    dew-point depression of 8.4 F; the reanalysis gave 86 hours and 6.5 F. A
    1.9 F bias, with a quarter of all hours sitting within five points of the
    line, is the whole difference between "no late-blight period this week" and
    "four days running".

    So a season counted half on one feed and half on the other would report a
    change in the weather that was really a change in the grid. ERA5 remains the
    fallback for an outage — a coarse reading beats no reading — and `_feed`
    records which one answered so the answer can say.
    """
    params = {
        "latitude": lat,
        "longitude": lon,
        "hourly": _HOURLY_WETNESS,
        "start_date": start,
        "end_date": end,
        "timezone": "auto",
        **_US_UNITS,
    }
    last: UpstreamError | None = None
    for url, name, res in _HISTORY_FEEDS:
        try:
            payload = await _get(url, params)
        except UpstreamError as exc:
            last = exc
            logger.warning("wetness history: %s did not answer (%s)", name, exc)
            continue
        results = _as_list(payload)
        if not results:
            last = UpstreamError(f"{name} returned no locations")
            continue
        return _stamp(results[0], name, res)
    raise last if last else UpstreamError("no history feed is configured")


async def fetch_wetness_forecast(
    lat: float, lon: float, days: int = 16, hourly: str = _HOURLY_WETNESS,
) -> dict[str, Any]:
    """The same hourly variables ahead, for the period the forecast implies.

    The forecast endpoint runs the SAME model as the archived runs above, so the
    series does not step at today — which matters, because "the last qualifying
    period" and "the next one" are read across that boundary.

    `hourly` widens the field list for a caller that needs more than wetness —
    the drying line passes `_HOURLY_DRYING`.
    """
    days = max(1, min(days, 16))
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat,
            "longitude": lon,
            "hourly": hourly,
            "forecast_days": days,
            "timezone": "auto",
            **_US_UNITS,
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("wetness forecast returned no locations")
    return _stamp(results[0], "Open-Meteo forecast", FORECAST_RESOLUTION_M)


#: The water balance: two weeks behind, one ahead. Rain and the air's pull are
#: daily sums in mm, the provider's default unit; soil moisture is hourly
#: volumetric water (m³ of water per m³ of soil) at five depths.
WATER_PAST_DAYS = 14
WATER_FORECAST_DAYS = 7
_DAILY_WATER = "precipitation_sum,et0_fao_evapotranspiration"
_HOURLY_SOIL_MOISTURE = (
    "soil_moisture_0_to_1cm,soil_moisture_1_to_3cm,soil_moisture_3_to_9cm,"
    "soil_moisture_9_to_27cm,soil_moisture_27_to_81cm"
)


async def fetch_water(lat: float, lon: float) -> dict[str, Any]:
    """Rain, evapotranspiration and modelled soil moisture around today, in one request."""
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat,
            "longitude": lon,
            "daily": _DAILY_WATER,
            "hourly": _HOURLY_SOIL_MOISTURE,
            "past_days": WATER_PAST_DAYS,
            "forecast_days": WATER_FORECAST_DAYS,
            "timezone": "auto",
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("water forecast returned no locations")
    return _stamp(results[0], "Open-Meteo forecast", FORECAST_RESOLUTION_M)


#: How far back and ahead the barometer is read. Two days back so a 24-hour
#: change exists for every hour from now on; three ahead because a forecast's
#: pressure tendency loses its skill beyond that.
PRESSURE_PAST_DAYS = 2
PRESSURE_FORECAST_DAYS = 4


async def fetch_pressure_hourly(lat: float, lon: float) -> dict[str, Any]:
    """Hourly sea-level pressure (hPa) around now, for the storm signal.

    Its own small request rather than a field on the wetness forecast, so the
    wetness record's cache fingerprint is untouched and every tool that reads
    the barometer reads the same hours.
    """
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat,
            "longitude": lon,
            "hourly": "pressure_msl",
            "past_days": PRESSURE_PAST_DAYS,
            "forecast_days": PRESSURE_FORECAST_DAYS,
            "timezone": "auto",
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("pressure forecast returned no locations")
    return _stamp(results[0], "Open-Meteo forecast", FORECAST_RESOLUTION_M)


def local_now(record: dict[str, Any], now: datetime) -> str:
    """This hour on the block's own clock, in the feed's timestamp form.

    The feed answers in local time (`timezone=auto`); the server runs in UTC.
    Comparing a UTC "now" with local hours puts the next rain five hours off.
    """
    offset = record.get("utc_offset_seconds")
    shift = timedelta(seconds=offset if isinstance(offset, (int, float)) else 0)
    return (now.astimezone(UTC) + shift).strftime("%Y-%m-%dT%H:00")


def hourly_block(record: dict[str, Any]) -> dict[str, Any]:
    """The whole hourly block, for a caller that needs several fields at once.

    `hourly_series` takes one field at a time; wetness needs four of them
    aligned hour for hour, and re-reading the record four times to zip them back
    together is how two of them end up off by one.
    """
    hourly = record.get("hourly")
    if not isinstance(hourly, dict):
        raise UpstreamError("record has no hourly block")
    if not isinstance(hourly.get("time"), list):
        raise UpstreamError("hourly block is not in the expected array shape")
    return hourly


def hourly_series(record: dict[str, Any], field: str) -> tuple[list[str], list[float | None]]:
    """Pull one hourly field out of a forecast record."""
    hourly = record.get("hourly")
    if not isinstance(hourly, dict):
        raise UpstreamError("record has no hourly block")
    times = hourly.get("time") or []
    vals = hourly.get(field) or []
    if not isinstance(times, list) or not isinstance(vals, list):
        raise UpstreamError("hourly block is not in the expected array shape")
    n = min(len(times), len(vals))
    return (
        [str(t) for t in times[:n]],
        [float(v) if isinstance(v, (int, float)) else None for v in vals[:n]],
    )


#: The season's record, best first. Each entry is (url, name, resolution).
#:
#: Order is quality, not preference for its own sake: the archived model runs
#: resolve ~2 km and keep the daily swing, where the reanalysis smooths it into
#: a ~9 km cell. The reanalysis is the fallback because a coarse reading of the
#: right ground beats no reading at all.
_HISTORY_FEEDS: tuple[tuple[str, str, int], ...] = (
    (_HISTORY, "Open-Meteo archived model runs", HISTORY_RESOLUTION_M),
    (_ARCHIVE_ERA5, "Open-Meteo archive (ERA5)", ERA5_RESOLUTION_M),
)


async def fetch_daily_history(
    lats: list[float],
    lons: list[float],
    start: str,
    end: str,
) -> list[dict[str, Any]]:
    """Observed daily max/min °F for each point, from whichever feed answers.

    Open-Meteo's services fail independently and they fail from SOMEWHERE: on
    2026-09-03 the reanalysis archive stalled for an operator on Horizon while
    answering a laptop in under half a second, and hours later the archived
    model runs did the same. Reading one feed made the season's record a single
    point of failure, and the grower saw a page with no season on it.

    So the feeds are tried in order of quality and the answer degrades in
    resolution rather than disappearing — the pattern fetch_normals_history
    already uses for Daymet. The feed that actually answered is stamped onto
    each record, because a provenance block that names the preferred source
    while showing the fallback's numbers is worse than one that says nothing.
    """
    # No points, no request. Asking a feed about nowhere costs a round trip and
    # a rate-limit slot to be told nothing.
    if not lats or not lons:
        return []

    # A multi-season record of max/min is exactly what Daymet is for, and it is
    # both the finest and the fastest source we have for it: 1 km, and ten
    # years in 0.8 s against 3.5 s from the reanalysis and 25.4 s from the
    # model runs. It also keeps the diurnal range sharp, which matters here
    # more than anywhere — a frost record is a record of MINIMA, and a source
    # that smooths them dates the first frost late.
    #
    # One point only: Daymet is a single-pixel service, so a multi-point
    # request still goes to Open-Meteo, which answers them in one call.
    if len(lats) == 1 and _span_days({"start_date": start, "end_date": end}) > DEEP_SPAN_DAYS:
        try:
            record = await fetch_daymet_history(lats[0], lons[0], start, end)
            return [_stamp(record, "Daymet v4 (NASA ORNL)", DAYMET_RESOLUTION_M)]
        except UpstreamError as exc:
            logger.warning("history: Daymet did not answer (%s)", exc)
    payload, name, res = await _history_any_feed({
        "latitude": ",".join(f"{v:.6f}" for v in lats),
        "longitude": ",".join(f"{v:.6f}" for v in lons),
        "start_date": start,
        "end_date": end,
        "daily": _DAILY,
        "timezone": "UTC",
        **_US_UNITS,
    })
    return [_stamp(r, name, res) for r in _as_list(payload)]


#: Set on a record that came out of the cache because upstream would not
#: answer. Its value is when those numbers were actually read.
AS_OF = "_as_of"


def feed_of(records: Any) -> dict[str, Any]:
    """Which feed answered for these records, for a provenance block.

    Takes anything, because callers gather with ``return_exceptions=True`` and
    the variable holding a record may hold the failure instead. A provenance
    line must never be the thing that raises: it is the part of the answer that
    says how much to trust the rest.

    Names the preferred feed only when nothing was stamped — an empty or failed
    read, where there are no numbers to misattribute anyway.

    Carries ``as_of`` when these numbers were served from the record rather
    than read fresh. Every window module builds its provenance through here, so
    one line puts the true reading time on all of them — and an answer that
    says "read 9:14" over figures fetched at 6:12 is the kind of small lie this
    service does not get to tell.
    """
    if isinstance(records, dict):
        records = [records]
    if isinstance(records, (list, tuple)):
        stale: str | None = None
        found: dict[str, Any] | None = None
        for r in records:
            if not isinstance(r, dict):
                continue
            # The answer is only as fresh as its oldest part.
            when = r.get(AS_OF)
            if isinstance(when, str) and (stale is None or when < stale):
                stale = when
            if found is None and r.get("_feed"):
                found = dict(r["_feed"])
        if found is not None:
            return {**found, **({"as_of": stale} if stale else {})}
        if stale:
            name, res = _HISTORY_FEEDS[0][1], _HISTORY_FEEDS[0][2]
            return {"name": name, "resolution_m": res, "as_of": stale}
    _, name, res = _HISTORY_FEEDS[0]
    return {"name": name, "resolution_m": res}


#: A span longer than this is "deep history" — a record or a normal, not the
#: running season. Measured on the same ten-year request: the archived model
#: runs took 25.4 s where the reanalysis took 3.5 s, against a 30 s timeout. The
#: model-run feed reconstructs deep history and is slow at it; the reanalysis is
#: built for exactly that query. Which feed is "best" depends on the SPAN, and
#: sending every span to the same one is what made this look like an outage.
DEEP_SPAN_DAYS = 400


def _span_days(params: dict[str, Any]) -> int:
    """How many days this request covers, or 0 if it does not say."""
    try:
        a = date.fromisoformat(str(params["start_date"])[:10])
        b = date.fromisoformat(str(params["end_date"])[:10])
    except (KeyError, TypeError, ValueError):
        return 0
    return max((b - a).days, 0)


async def _history_any_feed(params: dict[str, Any]) -> tuple[Any, str, int]:
    """Ask each history feed in turn; return the first answer and who gave it.

    Open-Meteo's services fail independently and they fail FROM SOMEWHERE: on
    2026-09-03 the reanalysis archive stalled for an operator on Horizon while
    answering a laptop in under half a second, and hours later the archived
    model runs did the same to the Almanac. Reading one feed made every dated
    answer a single point of failure.

    The parameters are identical for both feeds — the archive has caught up and
    now serves the sun times and the soil fields it once lacked — so this is a
    plain retry against a different host, not a translation layer.
    """
    # Order by what the span needs. A season wants resolution: its minima decide
    # frost dates and its cells decide whether one farm's ends differ. A decade
    # wants to arrive at all — a ten-year read that takes 25 s against a 30 s
    # timeout is a coin toss dressed as a service.
    feeds = _HISTORY_FEEDS
    if _span_days(params) > DEEP_SPAN_DAYS:
        feeds = tuple(reversed(feeds))

    last: UpstreamError | None = None
    for url, name, res in feeds:
        try:
            return await _get(url, params), name, res
        except RateLimited:
            # Not a failure of THIS feed, so the next one is no answer. Both
            # hosts bill the same caller's quota, and asking the second only
            # spends what is left and reports its refusal instead of the
            # first's — which is how a busy minute came back to a grower as
            # "archive-api.open-meteo.com returned HTTP 429". Let it out: the
            # cache above this knows how to serve what it already has.
            raise
        except UpstreamError as exc:
            last = exc
            logger.warning("history: %s did not answer (%s)", name, exc)
    raise last if last else UpstreamError("no history feed is configured")


def _stamp(record: Any, name: str, res: int) -> Any:
    """Record which feed answered, so provenance cannot name the wrong one."""
    if isinstance(record, dict):
        record["_feed"] = {"name": name, "resolution_m": res}
    return record


async def fetch_soil_history(
    lat: float, lon: float, archive_field: str, start: str, end: str,
) -> dict[str, Any]:
    """Daily mean soil temperature from the archive, for the climatology."""
    payload, name, res = await _history_any_feed({
        "latitude": lat,
        "longitude": lon,
        "start_date": start,
        "end_date": end,
        "daily": archive_field,
        "timezone": "auto",
        **_US_UNITS,
    })
    results = _as_list(payload)
    if not results:
        raise UpstreamError("the soil record returned no locations")
    return _stamp(results[0], name, res)


def daily_field(record: dict[str, Any], field: str) -> tuple[list[str], list[float | None]]:
    """Pull one daily field out of an archive record."""
    daily = record.get("daily")
    if not isinstance(daily, dict):
        raise UpstreamError("record has no daily block")
    times = daily.get("time") or []
    vals = daily.get(field) or []
    if not isinstance(times, list) or not isinstance(vals, list):
        raise UpstreamError("daily block is not in the expected array shape")
    n = min(len(times), len(vals))
    return (
        [str(t) for t in times[:n]],
        [float(v) if isinstance(v, (int, float)) else None for v in vals[:n]],
    )


async def fetch_almanac_forecast(
    lat: float, lon: float, days: int = 14, timezone: str = "auto",
) -> dict[str, Any]:
    """Everything the sky is about to do, at the region centroid.

    ``timezone`` is the IANA zone whose midnights cut the days; ``auto`` cuts
    them at the ground's own.
    """
    days = max(1, min(days, 16))
    payload = await _get(
        _FORECAST,
        {
            "latitude": lat, "longitude": lon,
            "daily": _DAILY_ALMANAC_FORECAST,
            "forecast_days": days, "timezone": timezone,
            "precipitation_unit": "inch",
            **_US_UNITS,
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("almanac forecast returned no locations")
    return results[0]


#: The hourly fields scored, each with the leads asked for. The plain field is
#: the latest run's reading for that hour — the truth a forecast is held to.
PREVIOUS_RUN_FIELDS = (
    "temperature_2m", "dew_point_2m", "precipitation",
    "wind_speed_10m", "relative_humidity_2m", "pressure_msl",
)
PREVIOUS_RUN_LEADS = (1, 3)


async def fetch_previous_runs(lat: float, lon: float, start: str, end: str) -> dict[str, Any]:
    """Each hour from ``start`` to ``end`` (YYYY-MM-DD), as it turned out and as
    the forecast said it would one and three days before, in local time.

    The same model the almanac's forecast reads (no ``models``, so best match),
    so the score is the score of what the grower was shown.
    """
    hourly = ",".join(
        [*PREVIOUS_RUN_FIELDS,
         *(f"{f}_previous_day{n}" for f in PREVIOUS_RUN_FIELDS for n in PREVIOUS_RUN_LEADS)]
    )
    payload = await _get(
        _PREVIOUS_RUNS,
        {
            "latitude": lat, "longitude": lon, "hourly": hourly,
            "start_date": start, "end_date": end, "timezone": "auto",
            "precipitation_unit": "inch",
            **_US_UNITS,
        },
    )
    results = _as_list(payload)
    if not results:
        raise UpstreamError("previous runs returned no locations")
    return results[0]


async def fetch_time_zone(lat: float, lon: float) -> str:
    """The IANA zone a place keeps its clock in, e.g. ``America/New_York``.

    The smallest forecast request there is, asked only for the zone the feed
    resolves with ``timezone=auto``; Daymet, which serves North American
    normals, names none. A zone is a fact about a place, so callers remember it.
    """
    payload = await _get(
        _FORECAST,
        {"latitude": lat, "longitude": lon, "daily": "sunrise", "forecast_days": 1, "timezone": "auto"},
    )
    results = _as_list(payload)
    zone = str((results[0] if results else {}).get("timezone") or "").strip()
    if not zone or zone.upper() == "GMT" and abs(lon) > 7.5:
        raise UpstreamError("the forecast feed named no time zone")
    return zone


async def fetch_almanac_history(lat: float, lon: float, start: str, end: str) -> dict[str, Any]:
    """The same measures from the record, for actuals and for normals."""
    payload, name, res = await _history_any_feed({
        "latitude": lat, "longitude": lon,
        "start_date": start, "end_date": end,
        "daily": _DAILY_ALMANAC_HISTORY,
        "timezone": "auto",
        "precipitation_unit": "inch",
        **_US_UNITS,
    })
    results = _as_list(payload)
    if not results:
        raise UpstreamError("the almanac record returned no locations")
    return _stamp(results[0], name, res)


#: The hourly radiation terms the solar estimate integrates: beam normal to
#: the sun, diffuse from the sky, and global on the flat.
_HOURLY_RADIATION = "direct_normal_irradiance,diffuse_radiation,shortwave_radiation"
RADIATION_RESOLUTION_M = ERA5_RESOLUTION_M


async def fetch_radiation_year(lat: float, lon: float, year: int) -> dict[str, Any]:
    """One calendar year of hourly radiation from the ERA5 archive, in W/m², UTC.

    Ten of these make a typical year for a solar estimate. Each is asked for
    separately because one ten-year hourly request is a 90 MB answer that
    would not fit the timeout; a caller reduces each year as it lands.
    """
    payload = await _get(_ARCHIVE_ERA5, {
        "latitude": lat, "longitude": lon,
        "start_date": f"{year}-01-01", "end_date": f"{year}-12-31",
        "hourly": _HOURLY_RADIATION,
        "timezone": "UTC",
    })
    results = _as_list(payload)
    if not results or not isinstance(results[0].get("hourly"), dict):
        raise UpstreamError(f"the radiation archive returned nothing for {year}")
    return _stamp(results[0], "Open-Meteo archive (ERA5)", ERA5_RESOLUTION_M)


def daily_block(record: dict[str, Any]) -> dict[str, list[Any]]:
    """The whole daily block as-is, for callers reading many fields at once."""
    daily = record.get("daily")
    if not isinstance(daily, dict):
        raise UpstreamError("record has no daily block")
    return {k: (v if isinstance(v, list) else []) for k, v in daily.items()}


# ── Daymet (NASA ORNL), 1 km daily history ───────────────────────────────
#
# Two properties of this feed will produce confidently wrong numbers if they
# are not guarded, and neither announces itself as an error.


def daymet_date(year: int, yday: int) -> str:
    """Daymet's ``yday`` as a civil date.

    Every Daymet year is 365 days: it drops **December 31** from leap years
    rather than carrying a 366th record. February 29 is present and is day
    60, so ``yday`` is the true civil day-of-year and this is a plain offset
    from January 1 in every year.

    That is worth stating because the obvious "fix" — special-casing leap
    years to shift days after February — is wrong, and would silently slide
    a whole leap season by one day. Verified against the live feed: 2024
    returns 58,59,60,61 for Feb 27, Feb 28, Feb 29, Mar 1.
    """
    return (date(year, 1, 1) + timedelta(days=yday - 1)).isoformat()


def parse_daymet_csv(text: str, start: str, end: str) -> tuple[list[str], list[float], list[float]]:
    """Daymet's CSV as dates and °F, or raise if it is not what we asked for.

    **Daymet fails by over-returning.** A request outside its coverage does
    not error: it answers 200 with the entire 1980-onward record, roughly
    16,800 rows. Code that trusted the response would build "this season"
    out of forty-odd concatenated years and report a plausible number with
    no sign anything went wrong.

    So the span is checked rather than assumed, and the check is a
    containment test rather than a row count: it stays correct as Daymet
    publishes new years, where a hardcoded cutoff would rot.
    """
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.startswith("year,yday"):
            header, rows = line, lines[i + 1:]
            break
    else:
        raise UpstreamError("Daymet returned no data header")

    cols = [c.strip() for c in header.split(",")]
    try:
        i_max = next(i for i, c in enumerate(cols) if c.startswith("tmax"))
        i_min = next(i for i, c in enumerate(cols) if c.startswith("tmin"))
    except StopIteration as exc:
        raise UpstreamError(f"Daymet is missing tmax/tmin: {header}") from exc

    dates: list[str] = []
    tmax: list[float] = []
    tmin: list[float] = []
    for row in rows:
        parts = row.split(",")
        if len(parts) <= max(i_max, i_min):
            continue
        try:
            iso = daymet_date(int(float(parts[0])), int(float(parts[1])))
            hi, lo = float(parts[i_max]), float(parts[i_min])
        except (ValueError, IndexError):
            continue
        dates.append(iso)
        tmax.append(_c_to_f(hi))
        tmin.append(_c_to_f(lo))

    if not dates:
        raise UpstreamError("Daymet returned a header but no rows")
    if dates[0] < start or dates[-1] > end:
        raise UpstreamError(
            f"Daymet answered {dates[0]}..{dates[-1]} for a request of {start}..{end} — "
            "this is how it reports a span it does not cover, and the extra years "
            "must not be read as data"
        )
    return dates, tmax, tmin


def _c_to_f(c: float) -> float:
    """Daymet publishes Celsius; every other feed here is already °F."""
    return c * 9.0 / 5.0 + 32.0


async def fetch_daymet_history(lat: float, lon: float, start: str, end: str) -> dict[str, Any]:
    """Observed daily max/min °F for one point at 1 km, ``start``..``end``.

    One point per request — unlike Open-Meteo this feed takes no coordinate
    list, so a region costs one round trip per sampled cell. Cluster before
    calling.
    """
    params = {
        "lat": f"{lat:.5f}",
        "lon": f"{lon:.5f}",
        "vars": "tmax,tmin",
        "start": start,
        "end": end,
    }
    try:
        resp = await _shared_client().get(_DAYMET, params=params)
        resp.raise_for_status()
    except httpx.HTTPStatusError as exc:
        # Say WHICH point and WHICH span. A bare status is unfalsifiable:
        # Daymet answers 400 for a coordinate it has no tile for, and
        # without the coordinate there is no way to tell a point outside
        # North America from one a few km too far out to sea from a fault
        # of ours. Two decimal places is about a kilometre — the grid this
        # feed works at, and coarser than the ground it describes.
        raise UpstreamError(
            f"Daymet returned HTTP {exc.response.status_code} "
            f"for {lat:.2f},{lon:.2f} over {start}..{end}"
        ) from exc
    except httpx.HTTPError as exc:
        raise UpstreamError(f"Daymet unreachable: {_why(exc)}") from exc

    dates, tmax, tmin = parse_daymet_csv(resp.text, start, end)
    return {
        "source": "Daymet v4 (NASA ORNL)",
        "resolution_m": DAYMET_RESOLUTION_M,
        "daily": {"time": dates, "temperature_2m_max": tmax, "temperature_2m_min": tmin},
    }


async def fetch_normals_history(
    lat: float,
    lon: float,
    start: str,
    end: str,
) -> tuple[list[dict[str, Any]], str, int]:
    """Multi-season history for one point, preferring the 1 km feed.

    Returns ``(records, source_name, resolution_m)`` so the caller can say
    which feed actually answered rather than naming a source it did not use.

    Normals are where this choice pays: one point, one span, entirely in the
    past — the shape Daymet serves best and the number frost dates and the
    ahead-of-normal comparison are built from. When Daymet cannot answer, and
    it will not be able to for the current year until ORNL publishes it, the
    reanalysis archive still can, so the answer degrades in resolution rather
    than disappearing.
    """
    try:
        record = await fetch_daymet_history(lat, lon, start, end)
        return [record], "Daymet v4 (NASA ORNL)", DAYMET_RESOLUTION_M
    except UpstreamError:
        records = await fetch_daily_history([lat], [lon], start, end)
        return records, "Open-Meteo archived model runs", HISTORY_RESOLUTION_M


# ── What a kW costs and what a kWh sells for ─────────────────────────────

#: DOE's Solar Energy Technologies Office publishes the national PV system
#: cost benchmarks — residential, commercial and utility, $/W dc — as a table
#: on this page each year. There is no API; the dataset behind it is a
#: spreadsheet. The page is read and the table parsed in ``kw_prices``.
_PV_BENCHMARKS = "https://www.energy.gov/cmei/systems/solar-photovoltaic-system-cost-benchmarks"

#: EIA's Open Data API: the average retail price of electricity by state and
#: sector, monthly (Electric Power Monthly, Table 5.6.A). A free key, which
#: the API only accepts in the query string.
_EIA_RETAIL = "https://api.eia.gov/v2/electricity/retail-sales/data"

#: Nominatim reverse geocoding at state zoom, for the ISO 3166-2 code EIA
#: keys its states by. One request per place, remembered for good.
_NOMINATIM_REVERSE = "https://nominatim.openstreetmap.org/reverse"


async def fetch_pv_benchmark_page() -> str:
    """The benchmark page as HTML, for ``kw_prices.parse_benchmark``."""
    page = await _get(_PV_BENCHMARKS, {}, text=True)
    if not isinstance(page, str) or not page:
        raise UpstreamError("the PV cost benchmark page was empty")
    return page


async def fetch_retail_price(state_id: str, api_key: str) -> dict[str, Any]:
    """EIA's latest monthly residential retail price for a state, ¢/kWh.

    The key goes in the query, where EIA insists on it; the url that an
    error names carries no query, and the key is never logged.
    """
    if not api_key:
        raise UpstreamError("no EIA key on file")
    return await _get(_EIA_RETAIL, {
        "api_key": api_key,
        "frequency": "monthly",
        "data[]": "price",
        "facets[sectorid][]": "RES",
        "facets[stateid][]": state_id,
        "sort[0][column]": "period",
        "sort[0][direction]": "desc",
        "length": 1,
    })


async def fetch_reverse_place(lat: float, lon: float) -> dict[str, Any]:
    """Nominatim's address for a point at state zoom — country and state codes."""
    payload = await _get(_NOMINATIM_REVERSE, {
        "format": "jsonv2", "lat": f"{lat:.4f}", "lon": f"{lon:.4f}", "zoom": 5,
    })
    if not isinstance(payload, dict):
        raise UpstreamError("Nominatim returned something other than an address")
    return payload


# ── Soil: USDA Soil Data Access and ISRIC SoilGrids ──────────────────────
#
# Two soil sources, asked in that order and never blended (see soil_profile).
# Neither goes through ``_get``: SDA is a POST of SQL, and SoilGrids must not be
# retried — its fair-use policy is five calls a minute, and ``_get`` asks again
# on a 429, which would spend the budget twice and earn the same refusal.

_SDA = "https://sdmdataaccess.sc.egov.usda.gov/Tabular/post.rest"
_SOILGRIDS = "https://rest.isric.org/soilgrids/v2.0/properties/query"

#: SSURGO map units are drawn at 1:12,000–1:63,360: the smallest is about
#: 1–10 acres, call it 100 m across.
SSURGO_RESOLUTION_M = 100
SOILGRIDS_RESOLUTION_M = 250

SSURGO_FEED = {"name": "USDA NRCS SSURGO (Soil Data Access)", "resolution_m": SSURGO_RESOLUTION_M}
SOILGRIDS_FEED = {"name": "ISRIC SoilGrids 2.0 (REST, beta)", "resolution_m": SOILGRIDS_RESOLUTION_M}
SOILGRIDS_WCS_FEED = {"name": "ISRIC SoilGrids 2.0 (WCS)", "resolution_m": SOILGRIDS_RESOLUTION_M}

#: ISRIC's map server: one WCS service per property, named by its map file
#: (docs.isric.org/globaldata/soilgrids/wcs.html, WCS_from_Python.html).
_SOILGRIDS_WCS = "https://maps.isric.org/mapserv"
#: Coverages asked of the WCS service at a point. Water content is read as the
#: mean only: available water is a difference of means and carries no range.
SOILGRIDS_WCS_STATS: dict[str, tuple[str, ...]] = {
    **{p: ("mean", "Q0.05", "Q0.95") for p in
       ("bdod", "cec", "cfvo", "nitrogen", "clay", "sand", "silt", "phh2o", "soc")},
    "wv0033": ("mean",),
    "wv1500": ("mean",),
}
#: SoilGrids' native grid, Interrupted Goode Homolosine in metres, named as
#: ISRIC's WCS examples name it. Subsetting in it means no reprojection.
SOILGRIDS_CRS = "http://www.opengis.net/def/crs/EPSG/0/152160"
#: Half the side of the box asked around the projected point, in metres: one
#: 250 m cell each way, so the cell under the point is always inside it.
_WCS_HALF_M = 250
#: Requests to ISRIC's map server in flight at once.
_WCS_IN_FLIGHT = 6
#: SoilGrids' integer no-data value, used when a GeoTIFF does not name its own.
SOILGRIDS_NODATA = -32768

#: ISRIC's published fair use: 5 API calls per 1 minute period.
SOILGRIDS_CALLS_PER_MINUTE = 5
_soilgrids_calls: list[float] = []

_SOILGRIDS_DEPTHS = ("0-5cm", "5-15cm", "15-30cm", "30-60cm", "60-100cm", "100-200cm")

_SDA_HORIZONS = (
    "SELECT c.cokey, c.compname, c.comppct_r, c.majcompflag, c.drainagecl, c.hydgrp, "
    "h.chkey, h.hzname, h.hzdept_r, h.hzdepb_r, h.sandtotal_r, h.silttotal_r, h.claytotal_r, "
    "h.om_r, h.ph1to1h2o_r, h.dbthirdbar_r, h.cec7_r, h.awc_r, h.frag3to10_r, h.fraggt10_r, s.saverest "
    "FROM mapunit m "
    "INNER JOIN legend l ON l.lkey = m.lkey "
    "INNER JOIN sacatalog s ON s.areasymbol = l.areasymbol "
    "INNER JOIN component c ON c.mukey = m.mukey "
    "LEFT OUTER JOIN chorizon h ON h.cokey = c.cokey "
    "WHERE m.mukey = '{mukey}' ORDER BY c.cokey, h.hzdept_r"
)
_SDA_FRAGMENTS = (
    "SELECT f.chkey, f.fragvol_r, f.fragkind FROM chfrags f "
    "INNER JOIN chorizon h ON h.chkey = f.chkey "
    "INNER JOIN component c ON c.cokey = h.cokey "
    "WHERE c.mukey = '{mukey}'"
)
_SDA_RESTRICTIONS = (
    "SELECT r.cokey, r.reskind, r.resdept_r, r.resdepb_r FROM corestrictions r "
    "INNER JOIN component c ON c.cokey = r.cokey "
    "WHERE c.mukey = '{mukey}' ORDER BY r.cokey, r.resdept_r"
)


async def _sda(query: str) -> Any:
    """One Soil Data Access query. ``{}`` is an empty answer, not a failure."""
    client = _shared_client()
    try:
        resp = await client.post(_SDA, data={"query": query, "format": "JSON+COLUMNNAME"})
        resp.raise_for_status()
        text = resp.text.strip()
        return {} if not text else resp.json()
    except httpx.HTTPStatusError as exc:
        raise UpstreamError(f"Soil Data Access returned HTTP {exc.response.status_code}") from exc
    except httpx.HTTPError as exc:
        raise UpstreamError(f"Soil Data Access unreachable: {_why(exc)}") from exc
    except ValueError as exc:
        raise UpstreamError("Soil Data Access returned malformed JSON") from exc


async def fetch_ssurgo_point(lat: float, lon: float) -> dict[str, Any]:
    """The survey's map unit at a point, with its components, horizons and more.

    ``{"mukey": None}`` where the survey has no map unit — outside the US and
    its territories, or a gap. Any failure to ASK raises: an outage is not a
    gap, and must never be filled with the model.
    """
    from goodearth_mcp import soil_profile  # local: soil_profile is pure and imports nothing back

    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise UpstreamError("a soil point must be a real latitude and longitude")
    point = f"POINT({lon:.6f} {lat:.6f})"
    found = await _sda(f"SELECT * FROM SDA_Get_Mukey_from_intersection_with_WktWgs84('{point}')")
    try:
        mukey = soil_profile.mukey_of(found)
    except soil_profile.SoilProfileError as exc:
        raise UpstreamError(str(exc)) from exc
    if mukey is None:
        return {"mukey": None, "_feed": dict(SSURGO_FEED)}
    horizons, fragments, restrictions = await asyncio.gather(
        _sda(_SDA_HORIZONS.format(mukey=mukey)),
        _sda(_SDA_FRAGMENTS.format(mukey=mukey)),
        _sda(_SDA_RESTRICTIONS.format(mukey=mukey)),
    )
    return {
        "mukey": mukey,
        "horizons": horizons,
        "fragments": fragments,
        "restrictions": restrictions,
        "_feed": dict(SSURGO_FEED),
    }


def _soilgrids_budget(calls: int, now: float | None = None) -> None:
    """Spend ``calls`` of the minute's fair-use budget, or refuse before asking."""
    t = time.monotonic() if now is None else now
    _soilgrids_calls[:] = [c for c in _soilgrids_calls if t - c < 60]
    if len(_soilgrids_calls) + calls > SOILGRIDS_CALLS_PER_MINUTE:
        wait = 60 - (t - _soilgrids_calls[0]) if _soilgrids_calls else 60
        raise RateLimited(
            f"SoilGrids allows {SOILGRIDS_CALLS_PER_MINUTE} calls a minute and this service has used them; "
            f"ask again in about {max(1, round(wait))} s",
            wait,
        )
    _soilgrids_calls.extend([t] * calls)


async def _soilgrids_group(lat: float, lon: float, props: tuple[str, ...]) -> Any:
    client = _shared_client()
    params: list[tuple[str, str]] = [("lon", f"{lon:.5f}"), ("lat", f"{lat:.5f}")]
    params += [("property", p) for p in props]
    params += [("depth", d) for d in _SOILGRIDS_DEPTHS]
    params += [("value", v) for v in ("mean", "Q0.05", "Q0.95")]
    try:
        resp = await client.get(_SOILGRIDS, params=params, timeout=_TIMEOUT)
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 429:
            raise RateLimited("SoilGrids is rate-limiting this service (HTTP 429)") from exc
        raise UpstreamError(f"SoilGrids returned HTTP {exc.response.status_code}") from exc
    except httpx.HTTPError as exc:
        raise UpstreamError(f"SoilGrids unreachable: {_why(exc)}") from exc
    except ValueError as exc:
        raise UpstreamError("SoilGrids returned malformed JSON") from exc


async def fetch_soilgrids(lat: float, lon: float) -> dict[str, Any]:
    """SoilGrids at a point, as a few short requests merged into one response.

    The whole eleven-property, six-depth request took 176 s on the beta API;
    three groups of three or four properties come back in about ten seconds
    each and are asked side by side. No retry: a refusal is passed up, and the
    fare with it.
    """
    from goodearth_mcp import soil_profile

    groups = soil_profile.SOILGRIDS_GROUPS
    _soilgrids_budget(len(groups))
    bodies = await asyncio.gather(*(_soilgrids_group(lat, lon, g) for g in groups))
    try:
        merged = soil_profile.merge_soilgrids(list(bodies))
    except soil_profile.SoilProfileError as exc:
        raise UpstreamError(str(exc)) from exc
    if not merged["properties"]["layers"]:
        # A paused service can answer 200 with a notice and no soil in it;
        # that is not an answer about this ground.
        raise UpstreamError("SoilGrids REST answered with no soil layers")
    return {**merged, "_feed": dict(SOILGRIDS_FEED)}


def wcs_pixel(raw: bytes, x: float, y: float) -> float | None:
    """The cell of a SoilGrids WCS GeoTIFF under (x, y), or None where it holds no data.

    (x, y) is in the GeoTIFF's own coordinates; its tie point and pixel scale
    place the cell. Raises ``UpstreamError`` for anything that is not a
    GeoTIFF holding that point: the map server answers a bad request with an
    XML exception and HTTP 200.
    """
    if raw[:4] not in (b"II*\x00", b"MM\x00*"):
        head = raw[:200].decode("utf-8", "replace")
        raise UpstreamError(f"SoilGrids WCS answered with no GeoTIFF: {head.strip()[:120]}")
    try:
        with tifffile.TiffFile(io.BytesIO(raw)) as tf:
            page = tf.pages[0]
            arr = np.asarray(page.asarray())
            tags = page.tags
            nodata_tag = tags.get(42113)  # GDAL_NODATA
            nodata = float(str(nodata_tag.value).strip("\x00 ")) if nodata_tag is not None else SOILGRIDS_NODATA
            scale = tags.get(33550)  # ModelPixelScale
            tie = tags.get(33922)  # ModelTiepoint
            scale_v = tuple(scale.value) if scale is not None else None
            tie_v = tuple(tie.value) if tie is not None else None
    except (tifffile.TiffFileError, ValueError, IndexError) as exc:
        raise UpstreamError(f"SoilGrids WCS answered with an unreadable GeoTIFF: {exc}") from exc
    if arr.ndim == 3 and arr.shape[0] == 1:
        arr = arr[0]
    if arr.ndim != 2 or arr.size == 0:
        raise UpstreamError(f"SoilGrids WCS answered with a GeoTIFF of shape {arr.shape}, not one band")
    if scale_v is None or tie_v is None:
        raise UpstreamError("SoilGrids WCS answered with a GeoTIFF that says nothing of where it lies")
    i, j, _k, tx, ty = tie_v[:5]
    col = math.floor((x - tx) / scale_v[0] + i)
    row = math.floor((ty - y) / scale_v[1] + j)
    if not (0 <= row < arr.shape[0] and 0 <= col < arr.shape[1]):
        raise UpstreamError("SoilGrids WCS answered with cells that do not cover the point")
    v = float(arr[row, col])
    return None if v == nodata or math.isnan(v) else v


async def _soilgrids_wcs_cell(
    x: float, y: float, prop: str, depth: str, stat: str, gate: asyncio.Semaphore,
) -> float | None:
    """One coverage's cell under the point (x, y), in Goode Homolosine metres.

    The request is ISRIC's own documented WCS 2.0.1 GetCoverage: a subset in
    the native grid, answered in it, so no cell is resampled.
    """
    params = [
        ("map", f"/map/{prop}.map"),
        ("SERVICE", "WCS"), ("VERSION", "2.0.1"), ("REQUEST", "GetCoverage"),
        ("COVERAGEID", f"{prop}_{depth}_{stat}"),
        ("FORMAT", "GEOTIFF_INT16"),
        ("SUBSET", f"X({x - _WCS_HALF_M:.0f},{x + _WCS_HALF_M:.0f})"),
        ("SUBSET", f"Y({y - _WCS_HALF_M:.0f},{y + _WCS_HALF_M:.0f})"),
        ("SUBSETTINGCRS", SOILGRIDS_CRS),
        ("OUTPUTCRS", SOILGRIDS_CRS),
    ]
    async with gate:
        try:
            resp = await _shared_client().get(_SOILGRIDS_WCS, params=params, timeout=_TIMEOUT)
            resp.raise_for_status()
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 429:
                raise RateLimited("SoilGrids WCS is rate-limiting this service (HTTP 429)") from exc
            raise UpstreamError(f"SoilGrids WCS returned HTTP {exc.response.status_code}") from exc
        except httpx.HTTPError as exc:
            raise UpstreamError(f"SoilGrids WCS unreachable: {_why(exc)}") from exc
    return wcs_pixel(resp.content, x, y)


async def fetch_soilgrids_wcs(lat: float, lon: float) -> dict[str, Any]:
    """SoilGrids at a point from ISRIC's WCS map server, shaped as the REST answer.

    One small GetCoverage per property, depth and statistic, a few at a time.
    The rasters are the ones the REST service reads, in the same mapped units,
    so the same reader applies. Any one request that fails fails the whole
    fetch, and the fare comes back: half a profile is not offered as a profile.
    """
    from goodearth_mcp import goode, soil_profile

    x, y = goode.forward(lon, lat)
    gate = asyncio.Semaphore(_WCS_IN_FLIGHT)
    asks = [(p, d, st) for p, stats in SOILGRIDS_WCS_STATS.items() for d in _SOILGRIDS_DEPTHS for st in stats]
    values = await asyncio.gather(*(_soilgrids_wcs_cell(x, y, p, d, st, gate) for p, d, st in asks))
    body = soil_profile.soilgrids_body(dict(zip(asks, values, strict=True)))
    return {**body, "_feed": dict(SOILGRIDS_WCS_FEED)}
