"""The grower's blocks and everything curated on them, in the operator's Neon.

A *block* is a plot of land the grower has saved: a name, some aliases, and a
geometry. Everything else the grower curates — plantings, pest models, the
wildlife roster, field observations — is an *item* on a block. Two tables, and
the second one holds all four kinds.

Follows ``feed_store`` and ``task_store`` — vault from the runtime, plain SQL —
with three deliberate departures, each of which is a bug in those modules:

* Table names are qualified through the vault's own ``_t()`` rather than a
  module-level ``str.replace``. The replace hits identifiers that merely START
  with the table name, which turns an index name into a syntax error.
* Each DDL statement is tried on its own. In the older modules one failure
  aborts the whole loop and leaves ``_schema_done`` False, so the DDL re-runs on
  every subsequent request forever.
* No ``SET LOCAL statement_timeout``. The Neon HTTP driver sends one statement
  per request, so there is no transaction for it to be local to; it reads like
  protection that is not there.

**Why one item table and not three.** The app edits one item at a time — add a
planting, retire a pest. A per-collection document would make each of those a
read-modify-write over a PAID tool: two tabs open, and one silently loses. Rows
make that impossible, and no call carries the grower's whole farm in either
direction.

**Why there is no version column.** History comes from validity. Retiring sets
``retired_at`` instead of deleting, so "what did this block grow in June?" is a
date predicate over rows that were live then. The vault has no transactions —
one POST per statement — so a version pointer could not be maintained atomically
anyway.

**What is encrypted and what is not.** An item's content is in the clear, like
every other operator in the fleet: taxsort holds bank descriptions, amounts and
account names that way, excalibur holds post bodies that way, and Good Earth
holds crop names and species. This service was the fleet's only user of
``VaultCipher`` on business rows, and no requirement asked for it — ``ee6ec8b``
introduced the sealing stating only its mechanics. It was reached for by analogy
to a rule about **PII and financial data**, which a record of what grows in a
field is not.

That mattered because it was not free. ``VaultCipher`` derives one key from the
OPERATOR's nsec, so it defended a stolen database dump and nothing else — the
operator could read every row regardless — while making it impossible for
Postgres to sort, search, filter or index any of the grower's own content. The
Crops, Pests and Wildlife pages could not have the sorted, searchable, paged
tables that Tasks has, for a protection weaker than the one taxsort declines to
apply to tax records.

The block's **geometry stays sealed**. A polygon is the precise boundary of
someone's property and a dump would tie it to a public npub, which is a
question about physical safety rather than about business data. It is never
sorted or searched, so keeping it costs nothing.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import math
import re
import unicodedata
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any
from urllib.parse import quote

from goodearth_mcp import calibration, crops
from goodearth_mcp.companions import validate_look
from goodearth_mcp.region import RegionError, parse_region

logger = logging.getLogger(__name__)

BLOCKS = "goodearth_blocks"
ITEMS = "goodearth_block_items"

_vault: Any = None
_cipher: Any = None
_schema_done = False
_backfill_done = False

#: Rows converted per pass. Small enough that a cold start is not held up by a
#: long-established farm, large enough that a normal one finishes in one.
_BACKFILL_BATCH = 500

#: The kinds of thing that can hang off a block. ``planting``/``pest``/
#: ``wildlife`` are scoped to a season; ``observation`` is scoped to the day it
#: was seen. The vocabulary is the server's — the grower's own word for a
#: sighting rides inside the payload as ``tag``, because the app has always
#: allowed any string there while ``calibration`` accepts only frost and stage.
#: A ``seed`` lot is scoped to neither: a packet bought for 2025 is still on the
#: shelf in 2026, and filing it under a season would hide it from the next one.
#: A ``station`` is the one FieldData station a plot reads its conditions from.
#: A ``soil_profile`` is the soil survey's (or model's) description of the
#: ground under a block, kept one live row per block; a ``soil_test`` is a lab
#: result the grower recorded. Neither belongs to a season: soil outlasts one.
KINDS = ("planting", "pest", "wildlife", "observation", "seed", "station", "soil_profile", "soil_test")
SEASON_KINDS = ("planting", "pest", "wildlife")

MAX_NAME_LEN = 120
MAX_ITEMS_PER_CALL = 100
MAX_PAGE_SIZE = 200
MAX_SEARCH_LEN = 200

#: Ids minted by the browser before blocks existed server-side. Accepted so a
#: migrating grower keeps the ids their tasks already point at, and shape-checked
#: so the format cannot become a way to choose arbitrary primary keys.
LEGACY_ID = re.compile(r"^(pin|poly|map)-[0-9a-z]{1,16}$")

#: The web app these blocks are drawn in.
SITE_HOST = "goodearth.tollbooth-dpyc.com"
SITE = f"https://{SITE_HOST}"

#: The worked example the app shows before a grower has drawn anything. It is
#: synthesised client-side and never persisted, so it has no row — but every
#: compute tool must still answer for it, or a brand-new grower opens an app
#: where nothing works. Resolved from here without touching the database.
EXAMPLE_BLOCK_ID = "example-champlain"
EXAMPLE_BLOCK: dict[str, Any] = {
    "block_id": EXAMPLE_BLOCK_ID,
    "name": "Champlain Valley",
    "aliases": [],
    "groups": [],
    "geometry": {
        "type": "Polygon",
        "coordinates": [[
            [-73.24, 44.44], [-73.16, 44.44], [-73.16, 44.52],
            [-73.24, 44.52], [-73.24, 44.44],
        ]],
    },
    "base_temp_f": 50.0,
    "seeded": True,
}


class BlockError(ValueError):
    """The block request cannot be honoured as asked.

    Raised, never returned as an error dict. ``paid_tool`` debits before it
    calls the body and rolls back only on an exception, so returning a failure
    dict charges the patron for a call that did nothing. A missing block is the
    ordinary first-run and new-device path; it must not cost a fare.
    """


class UnknownBlock(BlockError):
    """No block of this grower's answers to that identifier."""


class AmbiguousBlock(BlockError):
    """More than one block answers to that identifier."""

    def __init__(self, message: str, candidates: list[str]) -> None:
        super().__init__(message)
        self.candidates = candidates


_DDL: list[str] = [
    (
    f"CREATE TABLE IF NOT EXISTS {BLOCKS} ("
    "npub TEXT NOT NULL, "
    "block_id TEXT NOT NULL, "
    # Blind index: HMAC of the normalised name/alias. Lets a name be found by
    # an indexed equality test without storing the name in the clear.
    "lookup_key TEXT NOT NULL, "
    "name_enc TEXT NOT NULL, "
    "aliases_enc TEXT, "
    "geometry_enc TEXT NOT NULL, "
    "base_temp_f DOUBLE PRECISION DEFAULT 50, "
    "area_ha DOUBLE PRECISION, "
    "retired_at TIMESTAMPTZ, "
    "created_at TIMESTAMPTZ DEFAULT NOW(), "
    "updated_at TIMESTAMPTZ DEFAULT NOW(), "
    "PRIMARY KEY (npub, block_id))"
    ),
    (
    f"CREATE TABLE IF NOT EXISTS {ITEMS} ("
    "npub TEXT NOT NULL, "
    "item_id TEXT NOT NULL, "
    "block_id TEXT NOT NULL, "
    "kind TEXT NOT NULL, "
    "season_year INTEGER, "
    "observed_on DATE, "
    "payload_enc TEXT NOT NULL, "
    "source TEXT, "
    "retired_at TIMESTAMPTZ, "
    "created_at TIMESTAMPTZ DEFAULT NOW(), "
    "updated_at TIMESTAMPTZ DEFAULT NOW(), "
    "PRIMARY KEY (npub, item_id))"
    ),
]

# Index names are NOT built from the table constants: qualifying happens through
# the vault's _t(), and an index name may not be schema-qualified at all.
_MIGRATIONS: list[str] = [
    f"CREATE UNIQUE INDEX IF NOT EXISTS ge_blocks_lookup_idx ON {BLOCKS} (npub, lookup_key)",
    f"CREATE INDEX IF NOT EXISTS ge_items_season_idx ON {ITEMS} (npub, block_id, kind, season_year)",
    f"CREATE INDEX IF NOT EXISTS ge_items_seen_idx ON {ITEMS} (npub, block_id, kind, observed_on)",
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS source TEXT",

    # The grower's content, where the database can reach it. Each column is a
    # field the four pages sort, search or filter by; everything else rides in
    # `payload`. `payload_enc` is the legacy sealed column, read on the way out
    # and never written again — it is dropped once no row still needs it.
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS name TEXT",
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS event TEXT",
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS driver TEXT",
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS starts_on DATE",
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS target_gdd DOUBLE PRECISION",
    f"ALTER TABLE {ITEMS} ADD COLUMN IF NOT EXISTS payload JSONB",
    # payload_enc was NOT NULL when it was the only place content lived.
    f"ALTER TABLE {ITEMS} ALTER COLUMN payload_enc DROP NOT NULL",
    f"CREATE INDEX IF NOT EXISTS ge_items_name_idx ON {ITEMS} (npub, block_id, kind, name)",
    f"CREATE INDEX IF NOT EXISTS ge_items_starts_idx ON {ITEMS} (npub, block_id, kind, starts_on)",
    # The groups a block belongs to, sealed like its aliases.
    f"ALTER TABLE {BLOCKS} ADD COLUMN IF NOT EXISTS groups_enc TEXT",
    # A block's sample count is worked out from its shape when it is read: a
    # stored copy went stale the day the terrain grid went from 90 m to 30 m.
    f"ALTER TABLE {BLOCKS} DROP COLUMN IF EXISTS sample_count",

]


# ── What the database can see, per kind ──────────────────────────────────
#
# Four kinds keep four vocabularies for the same few ideas, so the mapping is
# stated once here rather than branched on at every read and write. A key not
# listed simply stays in `payload`, which is the default and needs no entry.

#: payload key -> clear column, tried in order. First hit wins.
_CLEAR_COLUMNS: dict[str, tuple[str, ...]] = {
    # What the row is about: a crop, a pest, a creature, a sighting's tag.
    "name": ("crop", "pest", "species", "tag"),
    # Wildlife alone distinguishes several events for one creature — the
    # owner's case: migration arrival and migration departure are two rows
    # about one species, and only `event` tells them apart. A seed lot's
    # variety does the same work for two lots of one crop, and sits here so a
    # search for "Benary" finds it.
    "event": ("event", "variety"),
    "driver": ("driver",),
    # The day the clock starts: a set-out, a pest's biofix, a typical date, the
    # day a seed lot's germination was tested.
    "starts_on": ("set_out", "biofix", "typical_on", "from", "tested_on"),
    # The heat it is counting toward. A pest carries one per stage rather than
    # one per model, so it has none here and sorts by name instead.
    "target_gdd": ("gdd_target", "gdd"),
}

#: Sort keys a caller may name. The value is SQL and the key is not, which is
#: what stops a sort parameter from becoming an injection — the guard
#: ``task_store.SORTABLE`` uses. A column absent from this map cannot be
#: sorted by at all.
SORTABLE: dict[str, str] = {
    "name": "LOWER(name)",
    "event": "LOWER(event)",
    "driver": "driver",
    "starts_on": "starts_on",
    "target_gdd": "target_gdd",
    "observed_on": "observed_on",
    "season": "season_year",
    "created": "created_at",
    "updated": "updated_at",
}

#: The order used when a caller names no sort. Unchanged from before the clear
#: columns existed, so adding the capability moved nothing already on screen.
LEGACY_ORDER = "observed_on DESC NULLS LAST, created_at DESC, item_id ASC"



def clear_columns(payload: dict[str, Any]) -> dict[str, Any]:
    """The parts of an item the database is allowed to see.

    Reads the item's own vocabulary through ``_CLEAR_COLUMNS`` and returns the
    five columns, any of which may be None. Nothing is removed from the
    payload: a crop is stored as ``crop`` there AND as ``name`` here, because
    a reader that had to know which of four keys held the name is exactly the
    branching this table exists to stop.
    """
    out: dict[str, Any] = {}
    for column, keys in _CLEAR_COLUMNS.items():
        value = next((payload[k] for k in keys if payload.get(k) not in (None, "")), None)
        if value is None:
            out[column] = None
        elif column == "target_gdd":
            try:
                out[column] = float(value)
            except (TypeError, ValueError):
                out[column] = None
        elif column == "starts_on":
            # A date column will not take "sometime in April". Anything that is
            # not a date is left out rather than rejected — the row is still a
            # true thing the grower recorded.
            try:
                out[column] = date.fromisoformat(str(value)[:10]).isoformat()
            except (TypeError, ValueError):
                out[column] = None
        else:
            out[column] = str(value)[:MAX_NAME_LEN]
    return out


def clean_search(pattern: str) -> str:
    """A regex the caller may search with, or a refusal."""
    pat = (pattern or "").strip()
    if not pat:
        return ""
    if len(pat) > MAX_SEARCH_LEN:
        raise BlockError(f"search pattern is longer than {MAX_SEARCH_LEN} characters")
    return pat


async def _backfill(v: Any) -> None:
    """Move sealed payloads into the clear columns, once.

    Bounded and idempotent: it only ever looks at rows that have not been
    converted, and it writes the new columns without touching ``payload_enc``,
    so the old read path keeps working throughout and a bad pass can simply be
    run again. If it fills a whole batch there is probably more, so the flag is
    left unset and the next request continues.
    """
    global _backfill_done
    rows_r = await v._execute(
        _t(
            f"SELECT npub, item_id, block_id, payload_enc FROM {ITEMS} "
            f"WHERE payload IS NULL AND payload_enc IS NOT NULL LIMIT {_BACKFILL_BATCH}"
        ),
    )
    rows = rows_r.get("rows") or []
    if not rows:
        _backfill_done = True
        return

    moved = 0
    for row in rows:
        npub, iid = row.get("npub") or "", row.get("item_id") or ""
        payload = _open(row.get("payload_enc"), npub, row.get("block_id") or "", default=None)
        if not isinstance(payload, dict):
            # Unreadable under the current key. Leave payload_enc alone and put
            # an empty object in payload so the row stops being retried forever
            # — it keeps its bookkeeping columns and stays visible as a row.
            payload = {}
        cols = clear_columns(payload)
        await v._execute(
            _t(
                f"UPDATE {ITEMS} SET payload = $3::jsonb, name = $4, event = $5, "
                "driver = $6, starts_on = $7::date, target_gdd = $8 "
                "WHERE npub = $1 AND item_id = $2"
            ),
            [npub, iid, json.dumps(payload), cols["name"], cols["event"],
             cols["driver"], cols["starts_on"], cols["target_gdd"]],
        )
        moved += 1
    logger.info("block items: moved %d row(s) into the clear columns", moved)
    if moved < _BACKFILL_BATCH:
        _backfill_done = True


async def _vault_for() -> Any:
    """The vault, with the schema present.

    Every statement is tried on its own: an ALTER that fails on one deploy must
    not stop the index after it from being created, and must not leave the
    schema flag False so that the whole block re-runs on every later request.
    """
    global _vault, _cipher, _schema_done
    if _vault is None:
        from goodearth_mcp.server import runtime
        _vault = await runtime.vault()
        _cipher = getattr(_vault, "_cipher", None)
    if not _schema_done:
        ok = True
        for stmt in (*_DDL, *_MIGRATIONS):
            try:
                await _vault._execute(_t(stmt))
            except Exception as exc:  # noqa: BLE001
                ok = False
                logger.error("block schema statement failed: %s — %s", stmt[:60], exc)
        _schema_done = ok
    if _schema_done and not _backfill_done:
        try:
            await _backfill(_vault)
        except Exception as exc:  # noqa: BLE001
            # A failed conversion must never cost the grower their record: the
            # sealed column is still there and still read.
            logger.error("block item backfill failed: %s", exc)
    return _vault


def _t(sql: str) -> str:
    """Qualify both table names through the vault's own helper."""
    qualify = getattr(_vault, "_t", None)
    if not callable(qualify):
        return sql
    out = sql
    for table in (BLOCKS, ITEMS):
        out = re.sub(rf"\b{re.escape(table)}\b", qualify(table), out)
    return out


# ── Encryption ───────────────────────────────────────────────────────────
#
# The cipher is the SDK's, never a local one (CLAUDE.md §3). AAD binds a
# ciphertext to the patron and block it belongs to, so a row lifted out of the
# table and dropped into another patron's row will not decrypt.


def _aad(npub: str, block_id: str) -> str:
    return f"{npub}|{block_id}"


def _seal(value: Any, npub: str, block_id: str) -> str:
    plain = json.dumps(value, separators=(",", ":"), sort_keys=True)
    if _cipher is None:
        return plain
    return _cipher.encrypt(plain, aad=_aad(npub, block_id))


def _open(value: str | None, npub: str, block_id: str, *, default: Any = None) -> Any:
    if not value:
        return default
    plain = value
    if _cipher is not None:
        try:
            plain = _cipher.decrypt(value, aad=_aad(npub, block_id))
        except Exception:  # noqa: BLE001
            # A row written before encryption, or one that will not open. Fall
            # through to a JSON parse so a pre-encryption row still reads; a
            # genuinely unreadable value becomes the default rather than an
            # exception that would take out the whole listing.
            plain = value
    try:
        return json.loads(plain)
    except (TypeError, ValueError):
        logger.warning("block payload did not parse for %s/%s", npub[:12], block_id)
        return default


def norm(text: str) -> str:
    """The comparable form of a name: case, accents and spacing folded out."""
    folded = unicodedata.normalize("NFKD", (text or "").strip().lower())
    folded = "".join(c for c in folded if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", folded)


def lookup_key(npub: str, text: str) -> str:
    """A blind index entry for a name or alias.

    Deterministic so it can be looked up, and keyed by the operator's own vault
    key so the table does not double as a list of everybody's field names. Keyed
    per npub as well, so identical names from two growers do not collide into
    one another's uniqueness constraint.
    """
    secret = b""
    if _cipher is not None:
        secret = getattr(_cipher, "_key", b"") or b""
    msg = f"{npub}|{norm(text)}".encode()
    return hmac.new(secret or b"goodearth-blind-index-v1", msg, hashlib.sha256).hexdigest()


def point_key(npub: str, lat: float, lon: float) -> str:
    """A keyed hash of a point, so a record can say WHERE without saying where.

    The soil profile is kept per block and must be refetched when the block's
    centre moves — but the clear coordinates of someone's field are the thing
    this module seals. Rounded to 5 decimal degrees (about a metre, the same
    rounding as ``Region.describe``) and keyed by the vault key and the npub,
    like ``lookup_key``, so it cannot be reversed by trying every point.
    """
    secret = b""
    if _cipher is not None:
        secret = getattr(_cipher, "_key", b"") or b""
    msg = f"{npub}|soil-point|{lat:.5f},{lon:.5f}".encode()
    return hmac.new(secret or b"goodearth-blind-index-v1", msg, hashlib.sha256).hexdigest()[:32]


# ── Blocks ───────────────────────────────────────────────────────────────


def _clean_name(name: str) -> str:
    n = (name or "").strip()
    if not n:
        raise BlockError("a block needs a name")
    if len(n) > MAX_NAME_LEN:
        raise BlockError(f"a block name is at most {MAX_NAME_LEN} characters")
    return n


def _clean_aliases(aliases: Any) -> list[str]:
    if not aliases:
        return []
    if not isinstance(aliases, list):
        raise BlockError("aliases must be a list of names")
    out: list[str] = []
    for a in aliases:
        t = str(a or "").strip()
        if t:
            out.append(t[:MAX_NAME_LEN])
    return out


#: Group paths: `North Farm / Orchard / Apples` is a group inside a group.
GROUP_SEP = " / "
MAX_GROUP_DEPTH = 6
MAX_GROUPS = 20


def clean_group_path(path: Any) -> str:
    """One group path, its segments trimmed and joined with `` / ``."""
    parts = [p.strip() for p in str(path or "").split("/")]
    if not any(parts):
        raise BlockError("a group needs a name")
    if not all(parts):
        raise BlockError(f"the group {str(path)!r} has an empty step between its slashes")
    if len(parts) > MAX_GROUP_DEPTH:
        raise BlockError(f"a group is at most {MAX_GROUP_DEPTH} levels deep")
    clean = GROUP_SEP.join(parts)
    if len(clean) > MAX_NAME_LEN:
        raise BlockError(f"a group path is at most {MAX_NAME_LEN} characters")
    return clean


def _clean_groups(groups: Any) -> list[str]:
    if not groups:
        return []
    if not isinstance(groups, list):
        raise BlockError("groups must be a list of group names")
    out: list[str] = []
    seen: set[str] = set()
    for g in groups:
        clean = clean_group_path(g)
        if clean.casefold() not in seen:
            seen.add(clean.casefold())
            out.append(clean)
    if len(out) > MAX_GROUPS:
        raise BlockError(f"a block is in at most {MAX_GROUPS} groups")
    return out


def in_group(block_groups: list[str], group: str) -> bool:
    """Whether a block is in ``group`` itself or in a group inside it."""
    want = clean_group_path(group).casefold()
    return any(
        g.casefold() == want or g.casefold().startswith(want + GROUP_SEP.casefold())
        for g in block_groups
    )


def beds_groups(plot_name: str, plot_groups: list[str]) -> list[str]:
    """The group a plot's beds go in: the plot's name, inside each group the
    plot is in, so `North Farm / Cottage Garden` holds Cottage Garden's beds."""
    own = (plot_name or "Plot").replace("/", "-").strip() or "Plot"
    out: list[str] = []
    for g in plot_groups or []:
        try:
            out.append(clean_group_path(f"{g}{GROUP_SEP}{own}"))
        except BlockError:
            continue
    return out or [clean_group_path(own[:MAX_NAME_LEN])]


def new_block_id(requested: str = "") -> str:
    """A block's id: the caller's only if it is a migrating browser id."""
    want = (requested or "").strip()
    if not want:
        return uuid.uuid4().hex
    if want == EXAMPLE_BLOCK_ID:
        raise BlockError("that id is reserved for the worked example")
    if not LEGACY_ID.match(want):
        raise BlockError("a block id is minted by the server")
    return want


#: The most blocks one call may save. A garden subdivided into beds is a few
#: dozen; a hundred leaves room and still bounds one request's work.
MAX_BATCH = 100


@dataclass(frozen=True)
class BlockSpec:
    """One block to save, as the tool was handed it and the outline measured."""

    name: str
    geometry: dict[str, Any]
    block_id: str = ""
    aliases: Any = None
    base_temp_f: float = 50.0
    area_ha: float | None = None
    retired: bool = False
    groups: Any = None


async def save_block(
    npub: str, *, name: str, geometry: dict[str, Any],
    block_id: str = "", aliases: Any = None, base_temp_f: float = 50.0,
    area_ha: float | None = None,
    retired: bool = False, groups: Any = None,
) -> dict[str, Any]:
    """Create or update one block. Returns the stored row, decrypted.

    ``aliases=None`` on an update KEEPS the aliases the block has; ``[]``
    clears them. A rename or a retire that says nothing about aliases used to
    wipe them, because the upsert wrote whatever it was handed — and the page
    never sent them at all, so every save from it erased what an agent had set.
    """
    (stored,) = await save_blocks(npub, [BlockSpec(
        name=name, geometry=geometry, block_id=block_id, aliases=aliases,
        base_temp_f=base_temp_f, area_ha=area_ha,
        retired=retired, groups=groups,
    )])
    return stored


async def save_blocks(npub: str, specs: list[BlockSpec]) -> list[dict[str, Any]]:
    """Create or update several blocks in one go. Returns the stored rows, in order.

    All or nothing: every block is checked before any is written — its id
    known, its name free among the grower's other blocks and within this
    batch — and one problem refuses the lot. Two trips to the record whatever
    the batch's size: one read that answers "does this id exist" and "does
    another block hold this name" for every block at once, then one upsert
    that returns what it stored. It was four trips per block, one after the
    other, and an agent laying out a garden made one call per bed.
    """
    if not specs:
        raise BlockError("no blocks to save")
    if len(specs) > MAX_BATCH:
        raise BlockError(f"at most {MAX_BATCH} blocks in one call; this one has {len(specs)}")
    cleaned = []
    for spec in specs:
        clean = _clean_name(spec.name)
        given = spec.block_id.strip()
        cleaned.append((spec, clean, _clean_aliases(spec.aliases), given, lookup_key(npub, clean)))
    group_lists = [_clean_groups(spec.groups) for spec in specs]

    ids = [g for _, _, _, g, _ in cleaned if g and g != EXAMPLE_BLOCK_ID]
    keys = [k for *_, k in cleaned]
    params: list[Any] = [npub, *ids, *keys]
    id_marks = ", ".join(f"${i + 2}" for i in range(len(ids))) or "NULL"
    key_marks = ", ".join(f"${i + 2 + len(ids)}" for i in range(len(keys)))
    v = await _vault_for()
    r = await v._execute(
        _t(
            f"SELECT {_BLOCK_COLS} FROM {BLOCKS} WHERE npub = $1 "
            f"AND (block_id IN ({id_marks}) OR lookup_key IN ({key_marks}))"
        ),
        params,
    )
    found = r.get("rows") or []
    by_id = {row["block_id"]: row for row in found}
    by_key = {row["lookup_key"]: row for row in found}

    problems: list[tuple[int, BlockError]] = []
    plan: list[tuple[str, str, list[str], str, BlockSpec, list[str]]] = []
    seen_keys: dict[str, int] = {}
    seen_ids: dict[str, int] = {}
    # Blocks renamed by this batch, by id: a name one of them gives up earlier
    # in the batch is free for a later block, because the upsert writes rows
    # in the order given. Retiring an old layout and saving its replacement
    # under the same names is one call.
    freed: dict[str, int] = {}
    for i, (spec, clean, alias_list, given, key) in enumerate(cleaned):
        existing = by_id.get(given) if given and given != EXAMPLE_BLOCK_ID else None
        if given and given != EXAMPLE_BLOCK_ID and existing is None and not LEGACY_ID.match(given):
            # An id we minted, i.e. an update of a block that is not there.
            problems.append((i, UnknownBlock("no block of yours has that id")))
            continue
        group_list = group_lists[i]
        if existing is not None and (spec.aliases is None or spec.groups is None):
            had = _hydrate(existing, npub)
            if spec.aliases is None:
                alias_list = list(had.get("aliases") or [])
            if spec.groups is None:
                group_list = list(had.get("groups") or [])
        bid = given or new_block_id()
        clash = by_key.get(key)
        if clash is not None and clash["block_id"] in freed:
            clash = None
        if clash is not None and clash["block_id"] != bid:
            # Name which block and say what to do. "Another of your blocks
            # already answers to this" states the obstacle and leaves the grower
            # to guess the way round it — and the way round is not obvious,
            # because editing the other block is usually what they meant.
            problems.append((i, AmbiguousBlock(
                f"another of your blocks already answers to {clean!r} "
                f"(id {clash['block_id']}). Give this one a different name, or "
                f"edit that block instead — saving it with its own id updates it "
                f"rather than clashing with it.",
                [clash["block_id"]],
            )))
            continue
        if key in seen_keys:
            problems.append((i, BlockError(f"the name {clean!r} is also block {seen_keys[key] + 1} in this call")))
            continue
        if bid in seen_ids:
            problems.append((i, BlockError(f"the id {bid} is also block {seen_ids[bid] + 1} in this call")))
            continue
        seen_keys[key] = i
        seen_ids[bid] = i
        if existing is not None and existing["lookup_key"] != key:
            freed[bid] = i
        plan.append((bid, clean, alias_list, key, spec, group_list))

    if problems:
        if len(specs) == 1:
            raise problems[0][1]
        raise BlockError("; ".join(
            f"block {i + 1} ({cleaned[i][1]!r}): {exc}" for i, exc in problems
        ) + ". Nothing was saved.")

    values: list[str] = []
    args: list[Any] = []
    for bid, clean, alias_list, key, spec, group_list in plan:
        n = len(args)
        values.append("(" + ", ".join(f"${n + j + 1}" for j in range(10)) + ")")
        args.extend([
            npub, bid, key,
            _seal(clean, npub, bid), _seal(alias_list, npub, bid),
            _seal(spec.geometry, npub, bid),
            float(spec.base_temp_f or 50.0), spec.area_ha,
            datetime.now(UTC).isoformat() if spec.retired else None,
            _seal(group_list, npub, bid),
        ])
    r = await v._execute(
        _t(
            f"INSERT INTO {BLOCKS} (npub, block_id, lookup_key, name_enc, aliases_enc, "
            "geometry_enc, base_temp_f, area_ha, retired_at, groups_enc) "
            f"VALUES {', '.join(values)} "
            "ON CONFLICT (npub, block_id) DO UPDATE SET "
            "lookup_key = EXCLUDED.lookup_key, name_enc = EXCLUDED.name_enc, "
            "aliases_enc = EXCLUDED.aliases_enc, geometry_enc = EXCLUDED.geometry_enc, "
            "base_temp_f = EXCLUDED.base_temp_f, area_ha = EXCLUDED.area_ha, "
            "retired_at = EXCLUDED.retired_at, "
            "groups_enc = EXCLUDED.groups_enc, "
            f"updated_at = NOW() WHERE {BLOCKS}.npub = EXCLUDED.npub "
            f"RETURNING {_BLOCK_COLS}"
        ),
        args,
    )
    stored = {row["block_id"]: _hydrate(row, npub) for row in (r.get("rows") or [])}
    missing = [bid for bid, *_ in plan if bid not in stored]
    if missing:  # pragma: no cover — the upsert just succeeded
        raise BlockError(f"{len(missing)} block(s) did not store")
    return [stored[bid] for bid, *_ in plan]


def _sample_count(geometry: Any) -> int | None:
    """How many terrain points the season tools read on this ground, today."""
    try:
        return parse_region(geometry).sample_count
    except RegionError:
        return None


def permalink(block_id: str) -> str:
    """The web app's page for this plot, to store in another site or record.

    It opens after sign-in and only for the npub the plot belongs to: the id is
    looked up under the reader's npub, so the link grants nothing. The site's
    `frontend/src/lib/route.ts` reads this shape; the two change together.
    """
    return f"{SITE}/#/plots?block={quote(block_id, safe='')}"


def _hydrate(row: dict[str, Any], npub: str) -> dict[str, Any]:
    bid = row.get("block_id") or ""
    geometry = _open(row.get("geometry_enc"), npub, bid, default={}) or {}
    return {
        "block_id": bid,
        "name": _open(row.get("name_enc"), npub, bid, default=""),
        "aliases": _open(row.get("aliases_enc"), npub, bid, default=[]) or [],
        "groups": _open(row.get("groups_enc"), npub, bid, default=[]) or [],
        "geometry": geometry,
        "base_temp_f": row.get("base_temp_f") or 50.0,
        "area_ha": row.get("area_ha"),
        # The exact area, for bed-sized blocks: `area_ha` reads 0 under 0.05 ha.
        "area_m2": round(row["area_ha"] * 10_000, 1) if row.get("area_ha") is not None else None,
        "sample_count": _sample_count(geometry),
        "retired": bool(row.get("retired_at")),
        # The site opens saved ground only, so a retired block has no page.
        "permalink": None if row.get("retired_at") else permalink(bid),
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
    }


_BLOCK_COLS = (
    "npub, block_id, lookup_key, name_enc, aliases_enc, geometry_enc, "
    "base_temp_f, area_ha, retired_at, created_at, updated_at, groups_enc"
)


async def _row_by_id(npub: str, block_id: str) -> dict[str, Any] | None:
    v = await _vault_for()
    r = await v._execute(
        _t(f"SELECT {_BLOCK_COLS} FROM {BLOCKS} WHERE npub = $1 AND block_id = $2"),
        [npub, block_id],
    )
    rows = r.get("rows") or []
    return _hydrate(rows[0], npub) if rows else None


async def _row_by_lookup(npub: str, key: str) -> dict[str, Any] | None:
    v = await _vault_for()
    r = await v._execute(
        _t(f"SELECT {_BLOCK_COLS} FROM {BLOCKS} WHERE npub = $1 AND lookup_key = $2"),
        [npub, key],
    )
    rows = r.get("rows") or []
    return _hydrate(rows[0], npub) if rows else None


async def list_blocks(npub: str, *, include_retired: bool = False) -> list[dict[str, Any]]:
    """Every block this grower has, newest first. No items ride along."""
    v = await _vault_for()
    clause = "npub = $1" if include_retired else "npub = $1 AND retired_at IS NULL"
    r = await v._execute(
        _t(f"SELECT {_BLOCK_COLS} FROM {BLOCKS} WHERE {clause} ORDER BY created_at DESC LIMIT 200"),
        [npub],
    )
    return [_hydrate(row, npub) for row in (r.get("rows") or [])]


#: Words an agent puts in front of a name that the grower never saved in it.
#: Articles and possessives only — "field", "block" and "plot" are real parts of
#: real names ("North Field", "Block 7"), and dropping them would make two
#: blocks that differ by that word answer to the same question.
_FILLER = frozenset({"the", "a", "an", "my", "our", "your"})


def _words(text: str) -> set[str]:
    """A name as the set of words in it, punctuation and filler folded out."""
    return {w for w in re.split(r"[^a-z0-9]+", norm(text)) if w and w not in _FILLER}


def approximate(want: str, blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Live blocks whose name, or an alias, contains every word asked for.

    "Frogdale Farm" finds "Frogdale Farm, Panton, VT" — the saved name carried
    a town the grower never says aloud, and an exact match turned the ordinary
    way of asking into "you have no block called that". "Meadow" finds "Lower
    Frogdale Meadow". "Frogdale" finds BOTH, and the caller is told so rather
    than handed one.

    Retired ground is left out. An exact name still reaches it, but a loose
    one must not: that is how a grower asking about "the farm" gets last
    year's farm.
    """
    asked = _words(want)
    if not asked:
        return []
    return [
        b for b in blocks
        if not b.get("retired")
        and any(asked <= _words(n) for n in [b.get("name") or "", *(b.get("aliases") or [])])
    ]


def _named(b: dict[str, Any]) -> str:
    return f"{b.get('name') or '?'} ({b.get('block_id')})"


#: How many of a grower's blocks an unknown-block refusal lists by name. A
#: bound on a SENTENCE, not on what anyone may own — past it the message says
#: how many more there are.
_LIST_IN_REFUSAL = 12


async def resolve(npub: str, block: str) -> dict[str, Any]:
    """The block this identifier means, or a refusal that says which.

    Tiers, in order: the id, the blind index over names, an exact alias, and
    then any part of a name or alias that only one live block has. A tier that
    matches more than one row raises rather than guessing — picking one
    silently is how a grower ends up reading last year's field — and the
    refusal NAMES the candidates, so an agent can choose without another call.
    """
    want = (block or "").strip()
    if not want:
        raise BlockError("name a block — its id, its name, or one of its aliases")

    if want == EXAMPLE_BLOCK_ID:
        return dict(EXAMPLE_BLOCK)

    by_id = await _row_by_id(npub, want)
    if by_id is not None:
        return by_id

    by_name = await _row_by_lookup(npub, lookup_key(npub, want))
    if by_name is not None:
        return by_name

    # Aliases are sealed rather than indexed, so from here the tiers scan. One
    # read serves all of them.
    everything = await list_blocks(npub, include_retired=True)

    hits = [b for b in everything if any(norm(a) == norm(want) for a in b["aliases"])]
    if not hits:
        hits = approximate(want, everything)
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        raise AmbiguousBlock(
            f"{len(hits)} of your blocks answer to {want!r}: "
            f"{'; '.join(_named(h) for h in hits)}. Name one more fully, or by its id.",
            [h["block_id"] for h in hits],
        )

    live = [b for b in everything if not b.get("retired")]
    shown = "; ".join(_named(b) for b in live[:_LIST_IN_REFUSAL])
    more = f" and {len(live) - _LIST_IN_REFUSAL} more" if len(live) > _LIST_IN_REFUSAL else ""
    raise UnknownBlock(
        f"you have no block called {want!r}"
        + (f". Your blocks: {shown}{more}." if live else
           " — save one with block_save first, then ask about it by name.")
    )


# ── Items ────────────────────────────────────────────────────────────────


def _clean_kind(kind: str) -> str:
    k = (kind or "").strip().lower()
    if k not in KINDS:
        raise BlockError(f"kind must be one of {', '.join(KINDS)}")
    return k


def check_item_shape(kind: str, item: dict[str, Any]) -> None:
    """Refuse a write whose shape the readers cannot make sense of.

    A wildlife item carries ONE event, and its driver fields sit at the top
    level beside the species::

        {"species": "Domestic chicken", "event": "eggs hatch",
         "driver": "interval", "from": "2026-09-05", "days": 21}

    A list of events nested under ``events`` is the shape an agent reaches for,
    and it used to be stored verbatim. Everything downstream then behaved
    correctly and the grower still got nothing: ``clear_columns`` found no
    top-level ``event`` so the row landed with ``event = NULL``,
    ``wildlife.validate_event`` read that as a ROSTER entry, and the feed
    reported "recorded on this block, but names no event — nothing to date".
    Four honest components describing a write that should never have been
    accepted.

    Tool input is adversarial, and an agent's plausible guess at a schema is
    the commonest adversary there is. The refusal names the shape rather than
    only rejecting the one it got, because whatever wrote this is going to
    write it again.
    """
    if kind == "wildlife" and isinstance(item.get("events"), list | dict):
        raise BlockError(
            "a wildlife item carries one event, with its driver fields at the "
            "top level beside `species` — not a list under `events`. Save "
            '{"species": "Domestic chicken", "event": "eggs hatch", "driver": '
            '"interval", "from": "2026-09-05", "days": 21} as one item, and '
            "one item per event."
        )
    if kind == "seed":
        _check_seed(item)
    if kind == "planting":
        _check_planting(item)
    if kind == "soil_test":
        _check_soil_test(item)
    if kind == "observation" and str(item.get("kind") or "").strip().lower() == "sunlight":
        # A sunlight report is read by goodearth_sunlight, which would set a
        # malformed one aside with a reason the grower never sees. Refuse it
        # here, where the reason reaches whoever typed it.
        try:
            calibration.validate_observation(item)
        except calibration.CalibrationError as exc:
            raise BlockError(f"sunlight report: {exc}") from exc


#: The range a seed packet's figure could honestly take. A bound on what a
#: number can MEAN — a germination of 140 % is a typo — never on how much seed
#: a grower may hold, so quantity has a floor and no ceiling.
_SEED_FIGURES: dict[str, tuple[float, float]] = {
    "days_to_maturity": (1, 730),
    "germination_pct": (0, 100),
    "packed_for": (1900, 2200),
}


def _check_seed(item: dict[str, Any]) -> None:
    """A seed lot names its crop, and every figure on it is a real number."""
    if not str(item.get("crop") or "").strip():
        raise BlockError(
            "a seed lot names the crop it is seed of — save "
            '{"crop": "Zinnia", "variety": "Benary\'s Giant", "days_to_maturity": 75, '
            '"germination_pct": 88, "tested_on": "2026-02-01"}.'
        )
    for field, (lo, hi) in _SEED_FIGURES.items():
        n = _seed_number(item, field)
        if n is not None and not lo <= n <= hi:
            raise BlockError(f"{field} must be between {lo:g} and {hi:g}")
    q = _seed_number(item, "quantity")
    if q is not None and q < 0:
        raise BlockError("quantity cannot be negative")
    _clean_day(item.get("tested_on"), "tested_on")


#: The range a lab soil-test figure could honestly take — a bound on what the
#: number can MEAN, like ``_SEED_FIGURES``. pH 3–11 spans acid sulfate soils to
#: sodic ones; CEC to 400 is the survey's own ceiling.
_SOIL_TEST_FIGURES: dict[str, tuple[float, float]] = {
    "depth_cm": (1, 200),
    "ph": (3, 11),
    "om_pct": (0, 100),
    "p_ppm": (0, 2000),
    "k_ppm": (0, 5000),
    "cec": (0, 400),
    "nitrate_ppm": (0, 1000),
}

#: The figures that are results rather than the sample's description.
SOIL_TEST_METRICS = ("ph", "om_pct", "p_ppm", "k_ppm", "cec", "nitrate_ppm")


def _check_soil_test(item: dict[str, Any]) -> None:
    """A soil test has a date, a sampled depth and at least one result in range."""
    day = _clean_day(item.get("tested_on"), "tested_on")
    if not day:
        raise BlockError("a soil test needs the day it was sampled, tested_on (YYYY-MM-DD)")
    if date.fromisoformat(day) > datetime.now(UTC).date():
        raise BlockError("tested_on is in the future")
    if _seed_number(item, "depth_cm") is None:
        raise BlockError("a soil test needs the depth it was sampled to, depth_cm (e.g. 15)")
    for field, (lo, hi) in _SOIL_TEST_FIGURES.items():
        n = _seed_number(item, field)
        if n is not None and not lo <= n <= hi:
            raise BlockError(f"{field} must be between {lo:g} and {hi:g}")
    if all(_seed_number(item, m) is None for m in SOIL_TEST_METRICS):
        raise BlockError(f"a soil test carries at least one result: {', '.join(SOIL_TEST_METRICS)}")


def _check_planting(item: dict[str, Any]) -> None:
    """A planting's sowing date is a date.

    The one field here that a writer can get wrong in a way nothing downstream
    catches. It rides in the payload rather than in a typed column, so a
    ``"Feb 14"`` would be stored happily, read back as a string the chart
    cannot place, and show up as a planting that silently has no sowing —
    which reads as "never sown" rather than as "we could not understand this".
    """
    _clean_day(item.get("sown_on"), "sown_on")
    # Stages too: a malformed list would be stored and then fail every reader.
    try:
        crops.validate_stages(str(item.get("crop") or "planting"), item.get("stages"))
    except crops.CropError as exc:
        raise BlockError(str(exc)) from exc
    # The three design fields ride in the payload too; a colour the wheel
    # does not know would be stored happily and never pair with anything.
    try:
        validate_look(item)
    except ValueError as exc:
        raise BlockError(str(exc)) from exc


def _seed_number(item: dict[str, Any], field: str) -> float | None:
    v = item.get(field)
    if v in (None, ""):
        return None
    if isinstance(v, bool):
        raise BlockError(f"{field} must be a number")
    try:
        n = float(v)
    except (TypeError, ValueError) as exc:
        raise BlockError(f"{field} must be a number") from exc
    if not math.isfinite(n):
        raise BlockError(f"{field} must be a number")
    return n


def _clean_day(value: Any, field: str) -> str | None:
    if value in (None, ""):
        return None
    try:
        return date.fromisoformat(str(value)[:10]).isoformat()
    except ValueError as exc:
        raise BlockError(f"{field} must be an ISO date (YYYY-MM-DD)") from exc


def season_for(starts_on: str | None, fallback_year: int) -> int:
    """The season a row belongs to: the year of its own date, when it has one.

    It was the year the row was SAVED, so an onion entered in November to go
    out in January was filed under the season it will never grow in.
    """
    try:
        return date.fromisoformat(str(starts_on)[:10]).year
    except (TypeError, ValueError):
        return fallback_year


async def save_items(
    npub: str, block_id: str, kind: str, items: list[dict[str, Any]],
    *, season_year: int | None = None,
) -> list[str]:
    """Write a batch of items of one kind. Returns the ids that landed.

    One statement for the whole batch. The vault has no transactions, so a
    multi-row INSERT is the only way a batch is all-or-nothing — and a field
    session that logged six sightings should cost one fare, not six.
    """
    k = _clean_kind(kind)
    if not items:
        return []
    if len(items) > MAX_ITEMS_PER_CALL:
        raise BlockError(f"at most {MAX_ITEMS_PER_CALL} items in one call")

    fallback_year = datetime.now(UTC).year
    cols: list[str] = []
    args: list[Any] = []
    ids: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            raise BlockError("each item must be an object")
        check_item_shape(k, item)
        payload = {q: w for q, w in item.items() if q not in ("item_id", "observed_on")}
        iid = str(item.get("item_id") or "").strip() or uuid.uuid4().hex
        seen = _clean_day(item.get("observed_on"), "observed_on")
        if k == "observation" and not seen:
            raise BlockError("an observation needs the day it was observed")
        clear = clear_columns(payload)
        n = len(args)
        cols.append(
            f"(${n + 1},${n + 2},${n + 3},${n + 4},${n + 5},${n + 6}::date,${n + 7}::jsonb,"
            f"${n + 8},${n + 9},${n + 10},${n + 11},${n + 12}::date,${n + 13})"
        )
        args.extend([
            npub, iid, block_id, k,
            None if k not in SEASON_KINDS else (
                season_year if season_year is not None
                else season_for(clear["starts_on"], fallback_year)
            ),
            seen, json.dumps(payload),
            str(item.get("source") or "") or None,
            clear["name"], clear["event"], clear["driver"],
            clear["starts_on"], clear["target_gdd"],
        ])
        ids.append(iid)

    v = await _vault_for()
    await v._execute(
        _t(
            f"INSERT INTO {ITEMS} (npub, item_id, block_id, kind, season_year, observed_on, "
            f"payload, source, name, event, driver, starts_on, target_gdd) "
            f"VALUES {','.join(cols)} "
            "ON CONFLICT (npub, item_id) DO UPDATE SET "
            "payload = EXCLUDED.payload, season_year = EXCLUDED.season_year, "
            "observed_on = EXCLUDED.observed_on, source = EXCLUDED.source, "
            "name = EXCLUDED.name, event = EXCLUDED.event, driver = EXCLUDED.driver, "
            "starts_on = EXCLUDED.starts_on, target_gdd = EXCLUDED.target_gdd, "
            # An edit supersedes whatever the sealed column held, so it is
            # cleared rather than left to contradict the row it sits in.
            "payload_enc = NULL, "
            "retired_at = NULL, updated_at = NOW() "
            f"WHERE {ITEMS}.npub = EXCLUDED.npub"
        ),
        args,
    )
    return ids


async def retire_items(npub: str, item_ids: list[str]) -> int:
    """Retire items. They stay readable as history; nothing is deleted."""
    ids = [str(i).strip() for i in (item_ids or []) if str(i).strip()]
    if not ids:
        return 0
    if len(ids) > MAX_ITEMS_PER_CALL:
        raise BlockError(f"at most {MAX_ITEMS_PER_CALL} items in one call")
    v = await _vault_for()
    holes = ",".join(f"${i + 2}" for i in range(len(ids)))
    r = await v._execute(
        _t(
            f"UPDATE {ITEMS} SET retired_at = NOW(), updated_at = NOW() "
            f"WHERE npub = $1 AND item_id IN ({holes}) AND retired_at IS NULL"
        ),
        [npub, *ids],
    )
    return int(r.get("rowCount") or r.get("rowcount") or 0)


def _payload_of(row: dict[str, Any], npub: str, block_id: str) -> dict[str, Any]:
    """An item's content, from the clear column or the legacy sealed one.

    Both are read for as long as any row still holds only the sealed form. A
    row converted by the backfill has `payload`; one written before this change
    and not yet reached still has only `payload_enc`, and must not read as an
    empty item in the meantime.
    """
    clear = row.get("payload")
    if isinstance(clear, dict):
        return clear
    if isinstance(clear, str) and clear:
        try:
            return json.loads(clear)
        except (TypeError, ValueError):
            pass
    return _open(row.get("payload_enc"), npub, block_id, default={}) or {}


async def list_items(
    npub: str, block_id: str, kind: str, *,
    also: Sequence[str] = (),
    season_year: int | None = None, since: str = "", until: str = "",
    as_of: str = "", include_retired: bool = False,
    search: str = "", sort_col: str = "", sort_dir: str = "asc",
    page: int = 0, page_size: int = 50,
) -> dict[str, Any]:
    """One page of items of one kind, ordered and filtered by the database.

    ``as_of`` asks what was live on a past day — the whole of the
    season-history requirement, answered by a date predicate rather than a
    version table.

    ``sort_col`` and ``search`` reach the grower's own content, which they
    could not while it was sealed: a name that only exists inside a ciphertext
    cannot be an ORDER BY. Naming no ``sort_col`` keeps the order this function
    has always returned, so the new capability moved nothing already on screen.

    ``also`` names more blocks to read in the same query — the plots lying
    inside this one, for a roll-up. One query however many there are; each
    item says which block it is on, and each is opened with its own block's
    key, since that is the key it was sealed under.
    """
    k = _clean_kind(kind)
    pg = max(0, int(page or 0))
    size = max(1, min(int(page_size or 50), MAX_PAGE_SIZE))

    ids = list(dict.fromkeys([block_id, *also]))
    args: list[Any] = [npub, k, *ids]
    marks = ", ".join(f"${i + 3}" for i in range(len(ids)))
    where = ["npub = $1", "kind = $2", f"block_id IN ({marks})"]

    if as_of:
        moment = _clean_day(as_of, "as_of")
        args.append(moment)
        where.append(
            f"created_at <= ${len(args)}::date + 1 "
            f"AND (retired_at IS NULL OR retired_at > ${len(args)}::date + 1)"
        )
    elif not include_retired:
        where.append("retired_at IS NULL")

    if season_year is not None and k in SEASON_KINDS:
        args.append(int(season_year))
        where.append(f"season_year = ${len(args)}")
    if since:
        args.append(_clean_day(since, "since"))
        where.append(f"observed_on >= ${len(args)}::date")
    if until:
        args.append(_clean_day(until, "until"))
        where.append(f"observed_on <= ${len(args)}::date")

    pat = clean_search(search)
    if pat:
        args.append(pat)
        # ~* is case-insensitive POSIX regex. Name and event together, so a
        # grower looking for "migration" finds both of a species' events.
        where.append(f"(COALESCE(name,'') ~* ${len(args)} OR COALESCE(event,'') ~* ${len(args)})")

    clause = " AND ".join(where)
    v = await _vault_for()
    total_r = await v._execute(
        _t(f"SELECT COUNT(*) AS n FROM {ITEMS} WHERE {clause}"), args
    )
    total = int((total_r.get("rows") or [{"n": 0}])[0].get("n") or 0)

    # Never interpolated: the caller's sort_col indexes SORTABLE. Naming none
    # keeps the legacy order — observed_on for sightings, creation for the
    # rest, item_id last so a row cannot land on two pages or on none.
    if sort_col and sort_col in SORTABLE:
        direction = "DESC" if str(sort_dir).lower() == "desc" else "ASC"
        order = f"{SORTABLE[sort_col]} {direction} NULLS LAST, item_id ASC"
    else:
        order = LEGACY_ORDER

    rows_r = await v._execute(
        _t(
            f"SELECT npub, item_id, block_id, kind, season_year, observed_on, payload, "
            f"payload_enc, source, retired_at, created_at, updated_at FROM {ITEMS} "
            f"WHERE {clause} ORDER BY {order} LIMIT {size} OFFSET {pg * size}"
        ),
        args,
    )
    items = []
    for row in rows_r.get("rows") or []:
        on = row.get("block_id") or block_id
        payload = _payload_of(row, npub, on)
        items.append({
            **payload,
            "item_id": row.get("item_id"),
            "block_id": on,
            "kind": row.get("kind"),
            "season_year": row.get("season_year"),
            "observed_on": row.get("observed_on"),
            "source": row.get("source"),
            "retired": bool(row.get("retired_at")),
        })
    return {
        "items": items,
        "total": total,
        "page": pg,
        "page_size": size,
        "pages": (total + size - 1) // size if size else 0,
        "kind": k,
        "sort_col": sort_col if sort_col in SORTABLE else "",
        "sort_dir": "desc" if str(sort_dir).lower() == "desc" else "asc",
    }


async def forget_everything(npub: str) -> dict[str, int]:
    """DELETE every block and item this patron has. Not a retirement.

    Every other removal here stamps `retired_at` and keeps the row, because
    "what did this block grow in June" is worth being able to answer. This is
    the one place that is wrong: a grower who asks to be forgotten and is soft
    deleted has been told something untrue.
    """
    v = await _vault_for()
    out: dict[str, int] = {}
    for table in (ITEMS, BLOCKS):   # items first: they point at the blocks
        r = await v._execute(_t(f"DELETE FROM {table} WHERE npub = $1"), [npub])
        out[table] = int(r.get("rowCount") or r.get("rowcount") or 0)
    return out
