"""Look up public parcel records from a free-text property description."""

from __future__ import annotations

import re
from typing import Any

from tollbooth.groups import page_bounds

from goodearth_mcp.parcels.arcgis import like_fragment, query_layer, query_table, sql_quote
from goodearth_mcp.parcels.census import geocode_address, geographies_at
from goodearth_mcp.parcels.clock import now_iso
from goodearth_mcp.parcels.errors import ParcelError
from goodearth_mcp.parcels.httputil import ParcelSourceError
from goodearth_mcp.parcels.sources import (
    SOURCES,
    UNCOVERED,
    Source,
    public_source_row,
    source_by_id,
    sources_for_state,
)
from goodearth_mcp.parcels.validate import clip

STATES = {
    "ALABAMA": "AL", "ALASKA": "AK", "ARIZONA": "AZ", "ARKANSAS": "AR", "CALIFORNIA": "CA",
    "COLORADO": "CO", "CONNECTICUT": "CT", "DELAWARE": "DE", "FLORIDA": "FL", "GEORGIA": "GA",
    "HAWAII": "HI", "IDAHO": "ID", "ILLINOIS": "IL", "INDIANA": "IN", "IOWA": "IA",
    "KANSAS": "KS", "KENTUCKY": "KY", "LOUISIANA": "LA", "MAINE": "ME", "MARYLAND": "MD",
    "MASSACHUSETTS": "MA", "MICHIGAN": "MI", "MINNESOTA": "MN", "MISSISSIPPI": "MS",
    "MISSOURI": "MO", "MONTANA": "MT", "NEBRASKA": "NE", "NEVADA": "NV", "NEW HAMPSHIRE": "NH",
    "NEW JERSEY": "NJ", "NEW MEXICO": "NM", "NEW YORK": "NY", "NORTH CAROLINA": "NC",
    "NORTH DAKOTA": "ND", "OHIO": "OH", "OKLAHOMA": "OK", "OREGON": "OR", "PENNSYLVANIA": "PA",
    "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC", "SOUTH DAKOTA": "SD", "TENNESSEE": "TN",
    "TEXAS": "TX", "UTAH": "UT", "VERMONT": "VT", "VIRGINIA": "VA", "WASHINGTON": "WA",
    "WEST VIRGINIA": "WV", "WISCONSIN": "WI", "WYOMING": "WY",
}
STATE_CODES = set(STATES.values())

SPAN = re.compile(r"\b(\d{3}-\d{3}-\d{5}|\d{11})\b")
PARCELISH = re.compile(r"\b([A-Z]?\d[\dA-Z.\-]{3,})\b", re.IGNORECASE)
ADDRESSISH = re.compile(r"^\d+\s+\S+")


def sources_page(*, limit: int = 20, offset: int = 0) -> dict[str, Any]:
    size, skip = page_bounds(limit, offset)
    rows = [public_source_row(source) for source in SOURCES]
    page = rows[skip : skip + size]
    return {"success": True, "total": len(rows), "limit": size, "offset": skip, "rows": page}


def parse_description(description: str) -> dict[str, str]:
    text = clip(description, field="description", required=True, limit=300)
    upper = text.upper()
    state = ""
    for name, code in STATES.items():
        if re.search(rf"\b{name}\b", upper):
            state = code
            break
    if not state:
        match = re.search(r"\b([A-Z]{2})\b(?:\s+\d{5})?$", upper)
        if match and match.group(1) in STATE_CODES:
            state = match.group(1)
        else:
            for code in STATE_CODES:
                if re.search(rf",\s*{code}\b", upper) or re.search(rf"\b{code}\s+\d{{5}}\b", upper):
                    state = code
                    break
    span = ""
    found = SPAN.search(upper)
    if found:
        span = found.group(1)
    kind = "address" if ADDRESSISH.search(text) else "parcel" if span or PARCELISH.search(text) else "owner"
    town = ""
    town_match = re.search(r",\s*([A-Za-z .'-]+?)(?:,|\s+[A-Z]{2}\b|$)", text)
    if town_match:
        town = town_match.group(1).strip()
    return {"text": text, "state": state, "span": span, "kind": kind, "town": town}


def _digits(value: str) -> str:
    return re.sub(r"\D", "", value or "")


def _where(source: Source, parsed: dict[str, str], geocoded: dict[str, Any] | None) -> str:
    clauses: list[str] = []
    if source.parcel_where:
        clauses.append(source.parcel_where)
    town = parsed.get("town") or ""
    if geocoded and not town:
        town = str(geocoded.get("matched_address") or "").split(",")[1].strip() if "," in str(geocoded.get("matched_address") or "") else ""
    if town and source.town_fields:
        token = town.upper() if source.town_upper else town
        town_bits = [f"{field}={sql_quote(token)}" for field in source.town_fields]
        clauses.append("(" + " OR ".join(town_bits) + ")")
    text = parsed["text"]
    if parsed["span"] and source.parcel_id_fields:
        raw = parsed["span"]
        digits = _digits(raw)
        id_bits = []
        for field in source.parcel_id_fields:
            id_bits.append(f"{field}={sql_quote(raw)}")
            if digits and digits != raw:
                id_bits.append(f"{field}={sql_quote(digits)}")
        clauses.append("(" + " OR ".join(id_bits) + ")")
    elif parsed["kind"] == "address":
        street = text.split(",")[0].strip()
        street_bits = [f"{field} LIKE {like_fragment(street)}" for field in source.address_fields]
        # Also try the house number plus street name without suffix noise.
        if street_bits:
            clauses.append("(" + " OR ".join(street_bits) + ")")
    elif parsed["kind"] == "owner":
        owner = text.split(",")[0].strip()
        owner_bits = [f"{field} LIKE {like_fragment(owner)}" for field in source.owner_fields]
        if owner_bits:
            clauses.append("(" + " OR ".join(owner_bits) + ")")
    elif parsed["kind"] == "parcel":
        token = parsed["span"] or text.split(",")[0].strip()
        id_bits = [f"{field}={sql_quote(token)}" for field in source.parcel_id_fields]
        if id_bits:
            clauses.append("(" + " OR ".join(id_bits) + ")")
    return " AND ".join(clauses) if clauses else "1=1"


def _join_where(join, props: dict[str, Any]) -> str:
    bits: list[str] = []
    lower = {str(k).lower(): v for k, v in props.items()}
    for local, foreign in zip(join.local_keys, join.foreign_keys, strict=False):
        value = props.get(local)
        if value in (None, ""):
            value = lower.get(local.lower())
        if value in (None, ""):
            continue
        text = str(value)
        if join.normalize == "digits":
            text = _digits(text)
        bits.append(f"{foreign}={sql_quote(text)}")
    return " OR ".join(bits)


async def _enrich(source: Source, candidate: dict[str, Any], props: dict[str, Any]) -> dict[str, Any]:
    retrieved = candidate.get("retrieved_at") or now_iso()
    provenance = [{
        "source_name": source.name,
        "source_url": source.homepage,
        "record_id": candidate["record_id"],
        "retrieved_at": retrieved,
    }]
    for join in source.joins:
        where = _join_where(join, props)
        if not where:
            continue
        try:
            rows = await query_table(join.url, where=where, limit=5, offset=0)
        except ParcelSourceError:
            continue
        if not rows:
            continue
        extra = rows[0]
        mapped = source.map_feature({**props, **extra}, candidate.get("geometry"))
        for key in (
            "address", "town", "county", "owner", "acreage", "land_use",
            "assessed_land", "assessed_improvements", "assessed_total",
            "assessed_year", "deed_book", "deed_page", "parcel_id",
        ):
            if candidate.get(key) in (None, "") and mapped.get(key) not in (None, ""):
                candidate[key] = mapped[key]
        # VT transfers publish deed book/page the parcel layer lacks.
        if extra.get("TownBkNum") and not candidate.get("deed_book"):
            candidate["deed_book"] = str(extra["TownBkNum"])
        if extra.get("TownPgNum") and not candidate.get("deed_page"):
            candidate["deed_page"] = str(extra["TownPgNum"])
        provenance.append({
            "source_name": f"{source.name} join",
            "source_url": join.url,
            "record_id": str(extra.get("OBJECTID") or extra.get("objectid") or extra.get("LOC_ID") or ""),
            "retrieved_at": retrieved,
        })
    candidate["provenance"] = provenance
    candidate["retrieved_at"] = retrieved
    return candidate


def _outcome(status: str, message: str, **extra: Any) -> dict[str, Any]:
    return {"success": status == "ok", "status": status, "message": message, **extra}


async def lookup_parcel(
    description: str,
    *,
    limit: int = 20,
    offset: int = 0,
    state: str = "",
) -> dict[str, Any]:
    size, skip = page_bounds(limit, offset)
    parsed = parse_description(description)
    if state:
        parsed["state"] = clip(state, field="state", limit=2).upper()
    geocoded = None
    if parsed["kind"] == "address" or (not parsed["state"] and parsed["kind"] != "parcel"):
        try:
            geocoded = await geocode_address(parsed["text"])
        except ParcelSourceError as exc:
            return _outcome("unavailable", str(exc), total=0, limit=size, offset=skip, rows=[])
        if geocoded and not parsed["state"]:
            parsed["state"] = geocoded.get("state") or ""
        if geocoded and not parsed["town"]:
            parsed["town"] = (geocoded.get("matched_address") or "").split(",")[1].strip() if "," in (geocoded.get("matched_address") or "") else ""
    if not parsed["state"] and geocoded:
        parsed["state"] = geocoded.get("state") or ""
    if parsed["state"] in UNCOVERED:
        return _outcome(
            "no_source",
            UNCOVERED[parsed["state"]],
            total=0, limit=size, offset=skip, rows=[],
            state=parsed["state"],
        )
    sources = sources_for_state(parsed["state"]) if parsed["state"] else []
    if parsed["state"] and not sources:
        return _outcome(
            "no_source",
            f"No free statewide parcel source is configured for {parsed['state']}. "
            "Add a county or state ArcGIS source, or include a town and state that is covered.",
            total=0, limit=size, offset=skip, rows=[],
            state=parsed["state"],
        )
    if not sources:
        return _outcome(
            "need_place",
            "Name a town and state, or a full street address, so the lookup can choose a public parcel source.",
            total=0, limit=size, offset=skip, rows=[],
        )

    retrieved = now_iso()
    collected: list[dict[str, Any]] = []
    exceeded = False
    for source in sources:
        where = _where(source, parsed, geocoded)
        try:
            page = await query_layer(source.url, where=where, limit=size, offset=skip)
        except ParcelSourceError as exc:
            return _outcome("unavailable", str(exc), total=0, limit=size, offset=skip, rows=[])
        features = page["features"]
        exceeded = exceeded or page["exceeded"]
        if not features and geocoded:
            point = {
                "x": geocoded["lon"],
                "y": geocoded["lat"],
                "spatialReference": {"wkid": 4326},
            }
            try:
                page = await query_layer(
                    source.url,
                    where=source.parcel_where or "1=1",
                    geometry=point,
                    limit=size,
                    offset=skip,
                    distance_m=40,
                )
            except ParcelSourceError as exc:
                return _outcome("unavailable", str(exc), total=0, limit=size, offset=skip, rows=[])
            features = page["features"]
            exceeded = exceeded or page["exceeded"]
        for feature in features:
            candidate = source.map_feature(feature["properties"], feature.get("geometry"))
            candidate["retrieved_at"] = retrieved
            if geocoded:
                candidate["county"] = candidate.get("county") or geocoded.get("county") or ""
                candidate["state"] = candidate.get("state") or geocoded.get("state") or source.state
            if not candidate.get("county") and candidate.get("geometry"):
                ring = candidate["geometry"]["coordinates"][0]
                lon = sum(pt[0] for pt in ring) / len(ring)
                lat = sum(pt[1] for pt in ring) / len(ring)
                try:
                    geo = await geographies_at(lon, lat)
                    candidate["county"] = geo.get("county") or ""
                    candidate["state"] = candidate.get("state") or geo.get("state") or source.state
                except ParcelSourceError:
                    pass
            candidate = await _enrich(source, candidate, feature["properties"])
            collected.append(candidate)

    # Address search can miss when E911 spelling differs; keep unique parcel ids.
    unique: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in collected:
        key = row.get("candidate_id") or row.get("parcel_id") or ""
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)

    if not unique:
        place = parsed["state"] or "that place"
        return _outcome(
            "not_found",
            f"No public parcel matched that description in {place}. "
            "Try the SPAN or parcel id, a street address, or owner plus town.",
            total=0, limit=size, offset=skip, rows=[],
            query=parsed,
            geocode=geocoded,
        )
    status = "ambiguous" if len(unique) > 1 or exceeded else "ok"
    message = (
        "Several parcels match. Pick one before saving."
        if status == "ambiguous"
        else "One public parcel matches."
    )
    total = skip + len(unique) + (1 if exceeded else 0)
    return {
        "success": True,
        "status": status,
        "message": message,
        "total": total,
        "limit": size,
        "offset": skip,
        "rows": unique,
        "query": parsed,
        "geocode": geocoded,
    }


async def fetch_candidate(source_id: str, record_id: str) -> dict[str, Any]:
    source = source_by_id(source_id)
    if source is None:
        raise ParcelError("That parcel source is not configured.")
    record_id = clip(record_id, field="record_id", required=True, limit=80)
    field = source.record_id_fields[0]
    if record_id.isdigit():
        where = f"{field}={record_id}"
    else:
        id_bits = [f"{name}={sql_quote(record_id)}" for name in (*source.record_id_fields, *source.parcel_id_fields)]
        where = "(" + " OR ".join(id_bits) + ")"
    if source.parcel_where:
        where = f"({where}) AND {source.parcel_where}"
    page = await query_layer(source.url, where=where, limit=5, offset=0)
    if not page["features"]:
        raise ParcelError("That public parcel record is no longer available.")
    feature = page["features"][0]
    candidate = source.map_feature(feature["properties"], feature.get("geometry"))
    candidate["retrieved_at"] = now_iso()
    if not candidate.get("county") and candidate.get("geometry"):
        ring = candidate["geometry"]["coordinates"][0]
        lon = sum(pt[0] for pt in ring) / len(ring)
        lat = sum(pt[1] for pt in ring) / len(ring)
        try:
            geo = await geographies_at(lon, lat)
            candidate["county"] = geo.get("county") or ""
        except ParcelSourceError:
            pass
    return await _enrich(source, candidate, feature["properties"])
