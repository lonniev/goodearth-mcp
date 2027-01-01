"""Good Earth — region-scoped farm climate analytics MCP server.

Standard DPYC tools (check_balance, purchase_credits, Secure Courier,
Oracle, pricing, constraints) come from ``register_standard_tools`` in the
tollbooth-dpyc wheel. Only domain tools are defined here.

Run locally:
    python -m goodearth_mcp.server

Deploy bounce marker (issue #466): Horizon was still serving git commit
894bc4bf after main moved to 806e07f (a frontend-only tip). Touching this
server module forces a fresh Horizon wheel so
``goodearth_service_status.build_info.fastmcp_cloud_git_commit_sha`` tracks
main again. No runtime behavior change.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import logging
import re
import uuid
from datetime import UTC, date, datetime
from typing import Annotated, Any

import httpx
from fastmcp import FastMCP
from fastmcp.skills.provider import SkillsDirectoryProvider
from mcp.types import Icon
from pydantic import Field
from shapely.geometry import Point, Polygon
from tollbooth.credential_templates import CredentialTemplate, FieldSpec
from tollbooth.credential_validators import validate_btcpay_creds
from tollbooth.params import PatronNpub
from tollbooth.runtime import OperatorRuntime, register_standard_tools
from tollbooth.tool_identity import (
    DELETES,
    READS,
    READS_REMOTE,
    REPLACES,
    STANDARD_IDENTITIES,
    WRITES,
    ToolBehavior,
    ToolIdentity,
)

from goodearth_mcp import (
    __version__,
    biota,
    block_store,
    calendar_feed,
    catalog,
    feed_store,
    fielddata_client,
    gdd,
    planting,
    reader_clock,
    record_cache,
    reference_store,
    roster,
    season,
    seasons,
    skills,
    soil_inputs,
    soil_units,
    sources,
    task_store,
)
from goodearth_mcp.almanac import describe_wind
from goodearth_mcp.almanac_window import AlmanacError
from goodearth_mcp.almanac_window import region_almanac as almanac_impl
from goodearth_mcp.calendar_feed import CalendarError
from goodearth_mcp.calibrate import CalibrateError
from goodearth_mcp.calibrate import region_calibration as calibration_impl
from goodearth_mcp.calibration import CalibrationError
from goodearth_mcp.companions import KINDS as COMPANION_KINDS
from goodearth_mcp.companions_window import block_companions as companions_impl
from goodearth_mcp.crop_status import LedgerError
from goodearth_mcp.crop_status import region_crop_ledger as crop_ledger_impl
from goodearth_mcp.crops import CropError
from goodearth_mcp.disease import MODELS as DISEASE_MODELS
from goodearth_mcp.disease import DiseaseError
from goodearth_mcp.disease_window import DiseaseWindowError
from goodearth_mcp.disease_window import region_disease_window as disease_impl
from goodearth_mcp.disease_window import resolve_disease_models as disease_resolve
from goodearth_mcp.drying_window import DryingWindowError
from goodearth_mcp.drying_window import region_drying_window as drying_impl
from goodearth_mcp.forget import ForgetError
from goodearth_mcp.forget import everything as forget_everything_impl
from goodearth_mcp.frost_window import FrostError
from goodearth_mcp.frost_window import region_frost_window as frost_window_impl
from goodearth_mcp.layout import transform as layout_transform
from goodearth_mcp.life_cycle import SUBJECTS as LIFE_CYCLE_SUBJECTS
from goodearth_mcp.life_cycle import LifeCycleError
from goodearth_mcp.life_cycle_window import block_life_cycle as life_cycle_impl
from goodearth_mcp.perennial import PerennialError
from goodearth_mcp.perennial_window import PerennialWindowError
from goodearth_mcp.perennial_window import region_tree_window as tree_window_impl
from goodearth_mcp.pest_window import PestWindowError
from goodearth_mcp.pest_window import region_pest_window as pest_window_impl
from goodearth_mcp.pests import PestError
from goodearth_mcp.plant_profile import ProfileError
from goodearth_mcp.plant_profile_window import block_plant_profile as plant_profile_impl
from goodearth_mcp.planting import PlantingError
from goodearth_mcp.planting_window import PlantingWindowError
from goodearth_mcp.planting_window import region_heat_for_days as heat_for_days_impl
from goodearth_mcp.planting_window import region_planting_window as planting_impl
from goodearth_mcp.properties import OPERATOR_PROPERTIES, PATRON_PROPERTIES
from goodearth_mcp.region import Region, RegionError, parse_region, ring_of
from goodearth_mcp.snow_window import region_snow
from goodearth_mcp.soil import SoilError
from goodearth_mcp.soil_profile_window import SoilProfileWindowError
from goodearth_mcp.soil_profile_window import block_soil_profile as soil_profile_impl
from goodearth_mcp.soil_profile_window import kept_site as kept_soil
from goodearth_mcp.soil_window import SoilWindowError
from goodearth_mcp.soil_window import region_soil_window as soil_window_impl
from goodearth_mcp.suitability import SuitabilityError
from goodearth_mcp.suitability_window import SuitabilityWindowError
from goodearth_mcp.suitability_window import region_suitability as suitability_impl
from goodearth_mcp.sunlight_window import SunlightError
from goodearth_mcp.sunlight_window import region_sunlight as sunlight_impl
from goodearth_mcp.tree_year_window import TreeYearError
from goodearth_mcp.tree_year_window import region_tree_year as tree_year_impl
from goodearth_mcp.water_window import WaterWindowError
from goodearth_mcp.water_window import region_water as water_impl
from goodearth_mcp.wildlife import WildlifeError
from goodearth_mcp.wildlife_window import WildlifeWindowError
from goodearth_mcp.wildlife_window import region_wildlife as wildlife_impl

logger = logging.getLogger(__name__)

# The subscribable calendar lives on the Good Earth site, not here. Serving a
# calendar is a presentation concern and this is a tool service; the site also
# gives subscribers a URL with the farm's name on it rather than the
# infrastructure's.
SITE_HOST = block_store.SITE_HOST
SITE = block_store.SITE

mcp = FastMCP(
    "goodearth-mcp",
    version=__version__,
    website_url=SITE,
    icons=[
        Icon(src=f"{SITE}/icon.svg", mimeType="image/svg+xml"),
        Icon(src=f"{SITE}/apple-touch-icon.png", mimeType="image/png", sizes=["180x180"]),
    ],
    instructions=(
        "Good Earth — region-scoped climate analytics for small specialty-crop "
        "and flower farms, monetized via Tollbooth DPYC Bitcoin Lightning "
        "micropayments.\n\n"
        "## The block is the point\n"
        "A farm is not a pin. Ground is saved once as a BLOCK — a polygon or a "
        "pin, with a name — and every tool then takes that block by its id, its "
        "name or an alias. Geometry travels once, not on every call. Each tool "
        "samples the terrain inside the block and reports an aggregate PLUS the "
        "spread across it, because a bench and a hollow on the same acreage do "
        "not share a frost date.\n\n"
        "Blocks may OVERLAP or NEST — a meadow drawn inside the farm around it, "
        "one bed inside a field, a trial strip across two. That is intended: a "
        "block is a question about some ground, not a parcel on a survey, so an "
        "overlap is two honest questions and never a drawing error. Do not "
        "report one as a mistake or offer to redraw it.\n\n"
        "Name a block loosely. Its id, its name, an alias, or any part of its "
        "name that only one block has all work — \"Meadow\" finds \"Lower "
        "Meadow\", and a saved \"North Farm (east parcel)\" answers to "
        "\"North Farm\". When several blocks match, the error names every one with its "
        "id, so choose from that list rather than adding an alias to get past "
        "it.\n\n"
        "Start with goodearth_block_list. If the grower has saved nothing it "
        "answers with a worked example, so there is always ground to stand on; "
        "save theirs with goodearth_block_save and it takes over; a layout of "
        "many beds is one goodearth_block_save call with a `blocks` list, and "
        "goodearth_block_transform proposes such a layout inside a plot. What they "
        "grow, watch for and have seen is recorded per block with "
        "goodearth_block_item_save, which is why the season tools need no "
        "collections passed to them.\n\n"
        # A grower's agent reads this first, and it used to open straight onto
        # the OPERATOR's setup — Authority registration and BTCPay secrets —
        # which is nothing a grower does. Their path comes first now.
        "## First connection, for a grower's agent\n"
        "1. Ask the grower for their Nostr npub (npub1…). Never ask for an nsec.\n"
        "2. goodearth_request_npub_proof(patron_npub=…) sends them a Nostr DM. "
        "Tell them to reply to it from their Nostr client, then call "
        "goodearth_receive_npub_proof(patron_npub=…, nonce=…) once with the "
        "nonce the request returned. Your connection then holds the npub: pass "
        "only npub on every paid call after that.\n"
        "3. goodearth_check_balance. If it is empty, goodearth_purchase_credits "
        "returns a Lightning invoice for the grower to pay, and "
        "goodearth_check_payment confirms it.\n"
        "4. goodearth_block_list — their saved ground, or a worked example.\n"
        "Needing none of that: goodearth_service_status and the "
        "goodearth_oracle_* tools. goodearth_check_price previews a fare. The "
        f"same tools drive the web app at {SITE}.\n\n"
        "## Operator onboarding\n"
        "For the operator of this service, not a grower. "
        "Call goodearth_get_operator_onboarding_status to check readiness.\n"
        "1. Register with an Authority (provides a Neon database automatically)\n"
        "2. Deliver operator secrets via Secure Courier:\n"
        "   - btcpay_host, btcpay_api_key, btcpay_store_id\n"
        "   - eia_api_key, optional: a free EIA Open Data key "
        "(https://www.eia.gov/opendata/register.php), so the Sun page can quote "
        "what a kWh sells for in a block's state\n"
        "   - llm_api_key, optional: the LLM route's key, so goodearth_plant_profile "
        "and goodearth_life_cycle can look a plant, pest or animal up\n"
        "   - brave_search_api_key, optional: a Brave Search API key "
        "(https://brave.com/search/api/), so those lookups search trusted sites "
        "first and the LLM only edits what was found\n"
        "   Call goodearth_request_credential_channel to start.\n\n"
        "## Pricing\n"
        "Tool prices are set dynamically by the operator's pricing model. Use "
        "`goodearth_check_price` to preview costs and `goodearth_check_balance` "
        "to see your balance.\n\n"
        "## Skills\n"
        "Canonical SKILL.md workflows are served as skill:// resources, Skills "
        "extension entries, and @mcp.prompt templates. Ask for the "
        "`parcel-orienteering` skill, or call the `parcel_orienteering` prompt, "
        "to look up a parcel and present a TLDR clockwise orienteering walk of "
        "its boundary."
    ),
)

# ---------------------------------------------------------------------------
# Tool registry
# ---------------------------------------------------------------------------

# Frozen UUIDs — minted once at tool birth via capability_uuid() and never
# changed. Renaming a capability later leaves these intact, so the pricing
# rows in Neon stay keyed correctly. The full Good Earth catalog is declared
# here so each identity is minted exactly once; only the tools that are
# actually implemented are registered below.
GDD_SEASON_CURVE_UUID      = "886ebfd6-dde4-5297-9145-2154caefb943"
REGION_CLIMATE_BUNDLE_UUID = "2a6cda20-40e0-5aea-8b3a-3f8310937f05"  # T2
FROST_WINDOW_UUID          = "2b611018-f61d-5d72-bc8e-27abb605b669"
DLI_CURVE_UUID             = "b111cfd0-1bef-5cf4-907c-37bbf8d2d96a"  # T3
WATER_BALANCE_UUID         = "c4ec3643-1e8b-59bc-a239-82353c4a0f52"
SOIL_TEMP_PROJECTION_UUID  = "03764cdc-c9d9-5396-9eb1-9b7f56da08f6"
CROP_GDD_STATUS_UUID       = "a8f72831-77df-57d4-9e6a-dcf81b06832e"
FINISH_BEFORE_FROST_UUID   = "b5f11328-8d8f-58db-ba89-11f8cbcc3314"  # T4
PEST_THRESHOLD_UUID        = "79463a63-2076-5376-a357-673c4adb33f0"
CALIBRATION_UUID           = "2e7c72db-e886-53be-b948-bcc97a57986d"
ALMANAC_UUID               = "ca2ca4ce-69ed-559a-9a7d-12425716dbae"
WILDLIFE_CALENDAR_UUID     = "b8948acf-27c1-5e72-aeae-b7029567f364"
CROP_SUITABILITY_UUID      = "bc6ad258-8f9f-5769-a32a-63d817d23ce8"
PLANTING_WINDOW_UUID       = "bf8e80be-1d22-58e9-be2f-5f2f6af8efa3"
CALENDAR_DATASET_UUID      = "3397c55a-8208-503d-a007-aa34975feb44"
CALENDAR_FETCH_UUID        = "670e4e24-90e1-53a6-a409-10375a0470ac"
CALENDAR_LIST_UUID         = "5e006f97-eaba-5ba7-a630-f493242b691d"
CALENDAR_REVOKE_UUID       = "2a8310d1-f65d-56f3-bb99-6b77acd6252a"
PEST_CATALOG_UUID          = "7101e6e8-40a9-58ef-8a2a-32bd2514ae1e"
WILDLIFE_CATALOG_UUID      = "d066a193-3592-5fea-bab6-48aa8057e59c"
PLANT_CATALOG_UUID         = "33c30fc5-9c1a-5ebb-9a3e-f5c854cbacb7"
NEARBY_SPECIES_UUID        = "ad20d75b-9f56-5a5b-9eb7-9cf2d1cb2588"
FORGET_MY_GROUND_UUID      = "b9c7f044-6ac3-512e-ad09-42da7b0c0fe6"
TASK_SAVE_UUID             = "4c814e90-07c7-5944-b8cb-f05b619e6d2f"
TASK_LIST_UUID             = "1be9b304-d895-5e80-995f-29838befc305"
TASK_DELETE_UUID           = "87d174df-5cc7-5943-911f-cd41f7d2a000"
TASK_SET_DONE_UUID         = "33e668c1-5609-5bfa-8ba0-a00b882969e5"
REVIEW_ROSTER_UUID         = "bd7b7dfc-2463-5e50-9c12-fa6933cd440a"
PLAN_THE_SEASON_UUID       = "de100c1b-0087-5696-9131-93d02332e5ab"
BLOCK_SAVE_UUID            = "f398ade0-3264-5c55-acf0-cac2ea69be53"
BLOCK_LIST_UUID            = "00680666-0289-548b-b297-3700dfa4e885"
BLOCK_ITEM_SAVE_UUID       = "af45380a-1bcb-54a8-9b81-3569f785c33f"
BLOCK_ITEM_LIST_UUID       = "587e418b-59f5-5400-bc9b-98db6929fec1"
FIELDDATA_CONNECT_UUID     = "a1aa6827-529e-5e84-b777-9b8825cfbd63"
FIELDDATA_CONNECT_FINISH_UUID = "784db89f-28f8-5a69-baff-6944279cac7e"
FIELDDATA_STATIONS_UUID    = "d3d3403f-6819-5f97-8cde-0610e280edc9"
PLOT_STATION_UUID          = "ab75f903-672c-54ea-93ed-8f146f99fb53"
PLOT_CONDITIONS_UUID       = "7573e0b2-55cf-5f0d-9fe2-ef1fa329c749"
TREE_SUITABILITY_UUID      = "9f065c39-548a-5675-a562-cbf2bb720dd9"
TREE_YEAR_UUID             = "993d83ad-9edd-5690-88fd-298f2137dc24"
COMPANIONS_UUID            = "0bfd5920-12fa-5cff-aefb-466d9c0e2fd0"
DISEASE_RISK_UUID          = "b12c4ed8-c3cd-5a14-8e4b-a9fa344b7096"
DRYING_WINDOW_UUID         = "9e07633f-a43a-5298-9691-7678a59cfb32"
SUNLIGHT_UUID              = "64b04d3a-134c-5c42-85f6-e5a97eb3322d"
BLOCK_TRANSFORM_UUID       = "2743c05c-ff22-5324-8f25-4faed396b50a"
HEAT_FOR_DAYS_UUID         = "0c226f02-0f9e-51bb-83f8-50b79344ee0a"
PLANT_PROFILE_UUID         = "7add12a1-c3fb-5a1e-88c9-bd193a3baad2"
LIFE_CYCLE_UUID            = "69c6b349-506a-5cb6-90da-31d2e581ca06"
REFERENCE_REFRESH_UUID     = "466107e2-db81-5e65-a63a-a23bc19c2e21"
SOIL_PROFILE_UUID          = "ec8312b1-3c48-5ce8-bb59-aa0db5e9d912"
RECORD_SOIL_TEST_UUID      = "3e5606a7-092b-56c1-bd04-656e73f1455b"
TERRAIN_VIEW_UUID          = "6d4bd377-4d93-5747-9d4d-370cc874670e"
PARCEL_OUTLINE_UUID        = "66d18d6f-ba0d-5b9b-807e-99fc479ea25c"

# A save with no id records a new row every time; a save with an id replaces
# that row's payload. So it can overwrite, and repeating it can add more.
SAVES = ToolBehavior(read_only=False, destructive=True, idempotent=False, open_world=False)
# calendar_dataset reads the weather feeds, then stores the feed it built: a
# new feed without a token, the same feed replaced with one.
PUBLISHES_REMOTE = ToolBehavior(read_only=False, destructive=True, idempotent=False, open_world=True)

_DOMAIN_TOOLS = [
    ToolIdentity(
        tool_id=GDD_SEASON_CURVE_UUID,
        capability="gdd_season_curve",
        category="read",
        title="Growing degree days",
        behavior=READS_REMOTE,
intent="Growing degree day accumulation across a region, against recent seasons",
    ),
    ToolIdentity(
        tool_id=FROST_WINDOW_UUID,
        capability="frost_window",
        category="read",
        title="Frost window",
        behavior=READS_REMOTE,
intent="First-frost and last-snow dates for a region, and this week's risk to its coldest ground",
    ),
    ToolIdentity(
        tool_id=CROP_GDD_STATUS_UUID,
        capability="crop_gdd_status",
        category="heavy",
        title="Crop heat status",
        behavior=READS_REMOTE,
intent="Heat to target and projected date for every planting on a block, with a frost verdict",
    ),
    ToolIdentity(
        tool_id=SOIL_TEMP_PROJECTION_UUID,
        capability="soil_temp_projection",
        category="read",
        title="Soil temperature projection",
        behavior=READS_REMOTE,
intent="When soil at planting depth crosses a threshold on this ground",
    ),
    ToolIdentity(
        tool_id=PEST_THRESHOLD_UUID,
        capability="pest_threshold",
        category="read",
        title="Pest stage timing",
        behavior=READS_REMOTE,
intent="Where a pest model's degree-day stages stand on this ground, and when the next arrives",
    ),
    ToolIdentity(
        tool_id=DISEASE_RISK_UUID,
        capability="disease_risk",
        category="read",
        title="Disease risk",
        behavior=READS_REMOTE,
intent="How many hours this ground stayed wet, and what the published disease models make of them",
    ),
    ToolIdentity(
        tool_id=DRYING_WINDOW_UUID,
        capability="drying_window",
        category="read",
        title="Drying window",
        behavior=READS_REMOTE,
intent="When the dew burns off this ground, the dry days ahead, and the next rain",
    ),
    ToolIdentity(
        tool_id=WATER_BALANCE_UUID,
        capability="water_balance",
        category="read",
        title="Water balance",
        behavior=READS_REMOTE,
intent="Rain against what the air pulls out of this ground, and the modelled soil moisture",
    ),
    ToolIdentity(
        tool_id=CALIBRATION_UUID,
        capability="calibration",
        category="write",
        title="Calibrate from field reports",
        behavior=READS_REMOTE,
intent="Turn a block's own field reports into a per-region correction on the model",
    ),
    ToolIdentity(
        tool_id=ALMANAC_UUID,
        capability="almanac",
        category="heavy",
        title="Weather almanac",
        behavior=READS_REMOTE,
intent="Temperature, dew point, rain, sun and moon for a region — normal, actual and forecast",
    ),
    ToolIdentity(
        tool_id=WILDLIFE_CALENDAR_UUID,
        capability="wildlife_calendar",
        category="read",
        title="Wildlife calendar",
        behavior=READS_REMOTE,
intent="When a grower's own wildlife events arrive on this ground — heat, daylight, calendar or moon driven",
    ),
    ToolIdentity(
        tool_id=PLAN_THE_SEASON_UUID,
        capability="plan_the_season",
        category="read",
        title="Plan the season",
        behavior=READS,
intent="The season-planning interview, for clients that do not surface MCP prompts",
    ),
    ToolIdentity(
        tool_id=REVIEW_ROSTER_UUID,
        capability="review_roster",
        category="heavy",
        title="Review the roster",
        behavior=READS_REMOTE,
intent="Audit a grower's pests, wildlife and observations against what this ground's record actually knows",
    ),
    ToolIdentity(
        tool_id=TASK_SAVE_UUID,
        capability="task_save",
        category="write",
        title="Save a task",
        behavior=SAVES,
intent="Create or update one task on a region's list",
    ),
    ToolIdentity(
        tool_id=TASK_LIST_UUID,
        capability="task_list",
        category="read",
        title="List tasks",
        behavior=READS,
intent="One page of a region's tasks, filtered by timeframe and search, ordered by the database",
    ),
    ToolIdentity(
        tool_id=TASK_DELETE_UUID,
        capability="task_delete",
        category="write",
        title="Delete a task",
        behavior=DELETES,
intent="Remove one task from a region's list",
    ),
    ToolIdentity(
        tool_id=TASK_SET_DONE_UUID,
        capability="task_set_done",
        category="write",
        title="Mark a task done",
        behavior=WRITES,
intent="Mark one task done or not done",
    ),
    ToolIdentity(
        tool_id=PEST_CATALOG_UUID,
        capability="pest_catalog",
        category="read",
        title="Pest catalog",
        behavior=READS_REMOTE,
intent="Which pest stages are modelled for this ground this season, and the insects recorded near it",
    ),
    ToolIdentity(
        tool_id=WILDLIFE_CATALOG_UUID,
        capability="wildlife_catalog",
        category="read",
        title="Wildlife catalog",
        behavior=READS_REMOTE,
intent="Which animals are actually recorded around this ground, by group and by how often they are seen",
    ),
    ToolIdentity(
        tool_id=NEARBY_SPECIES_UUID,
        capability="nearby_species",
        category="read",
        title="Nearby species",
        behavior=READS_REMOTE,
intent="Search what is recorded near this ground — plants, insects, wildlife or fungi — a page at a time",
    ),
    ToolIdentity(
        tool_id=CROP_SUITABILITY_UUID,
        capability="crop_suitability",
        category="read",
        title="Crop suitability",
        behavior=READS_REMOTE,
intent="Which crops finish on this ground, measured against its own frost-free heat budget",
    ),
    ToolIdentity(
        tool_id=TREE_SUITABILITY_UUID,
        capability="tree_suitability",
        category="read",
        title="Tree suitability",
        behavior=READS_REMOTE,
intent="Whether a tree survives and gets its chill on this ground, across every winter on record",
    ),
    ToolIdentity(
        tool_id=TREE_YEAR_UUID,
        capability="tree_year",
        category="read",
        title="Tree year",
        behavior=READS_REMOTE,
intent="When spring reached this block — first leaf and first bloom against their normals — and what the sap did",
    ),
    ToolIdentity(
        tool_id=COMPANIONS_UUID,
        capability="companions",
        category="read",
        title="Companion plants",
        behavior=READS_REMOTE,
intent="Companions for one planting on a block — synergy by cited family rules, or design from the grower's own colour, height and bloom",
    ),
    ToolIdentity(
        tool_id=PLANTING_WINDOW_UUID,
        capability="planting_window",
        category="read",
        title="Planting window",
        behavior=READS_REMOTE,
intent="When to start seed, when to put it out, and the last day a sowing still finishes",
    ),
    ToolIdentity(
        tool_id=CALENDAR_DATASET_UUID,
        capability="calendar_dataset",
        category="heavy",
        title="Publish a season calendar",
        behavior=PUBLISHES_REMOTE,
intent="Compute a block's dated season — crop, pest, wildlife, frost and task events — as a dataset",
    ),
    ToolIdentity(
        tool_id=CALENDAR_FETCH_UUID,
        capability="calendar_fetch",
        category="free",
        title="Fetch a calendar feed",
        behavior=READS,
intent="Read a stored calendar dataset by its feed token, for the site that serves it",
    ),
    ToolIdentity(
        tool_id=CALENDAR_LIST_UUID,
        capability="calendar_list",
        category="free",
        title="List calendar feeds",
        behavior=READS,
intent="List the calendar feeds this patron has published",
    ),
    ToolIdentity(
        tool_id=CALENDAR_REVOKE_UUID,
        capability="calendar_revoke",
        category="free",
        title="Revoke a calendar feed",
        behavior=DELETES,
intent="Stop publishing a calendar feed",
    ),
    ToolIdentity(
        tool_id=FORGET_MY_GROUND_UUID,
        capability="forget_my_ground",
        # Free, deliberately. Charging someone to leave is a toll on the door
        # out, and the operator's own interest is not the one to serve here.
        category="free",
        title="Forget my ground",
        behavior=DELETES,
intent="Delete every block and everything recorded on it for this patron — the ground, not the account",
    ),
    ToolIdentity(
        tool_id=BLOCK_SAVE_UUID,
        capability="block_save",
        category="write",
        title="Save a block",
        behavior=REPLACES,
intent="Save a plot of land — its name, the names you also call it, and its bounds",
    ),
    ToolIdentity(
        tool_id=BLOCK_LIST_UUID,
        capability="block_list",
        # Free on purpose: this is the front door. Every session opens by asking
        # which ground it is working, and an app that cannot answer that without
        # a fare is one that fails for anyone whose balance has run out.
        category="free",
        title="List blocks",
        behavior=READS,
intent="The plots you have saved, with their bounds",
    ),
    ToolIdentity(
        tool_id=BLOCK_ITEM_SAVE_UUID,
        capability="block_item_save",
        category="write",
        title="Record block items",
        behavior=SAVES,
intent="Record what you grow, watch for, or saw on a plot",
    ),
    ToolIdentity(
        tool_id=BLOCK_ITEM_LIST_UUID,
        capability="block_item_list",
        category="read",
        title="List block items",
        behavior=READS,
intent="What you grow, watch for, or saw on a plot — including as it stood on a past day",
    ),
    ToolIdentity(
        tool_id=SUNLIGHT_UUID,
        capability="sunlight",
        category="heavy",
        title="Sunlight and solar",
        behavior=READS_REMOTE,
intent="Hours of direct sun each part of a plot gets, month by month, from its trees and hills",
    ),
    ToolIdentity(
        tool_id=BLOCK_TRANSFORM_UUID,
        capability="block_transform",
        category="heavy",
        title="Propose bed layouts",
        behavior=READS,
intent="Propose bed layouts inside a plot, ready to accept in one save",
    ),
    ToolIdentity(
        tool_id=HEAT_FOR_DAYS_UUID,
        capability="heat_for_days",
        category="read",
        title="Heat target from days to maturity",
        behavior=READS_REMOTE,
intent="Turn a seed packet's days to maturity into the heat target those days hold on this plot",
    ),
    ToolIdentity(
        tool_id=PLANT_PROFILE_UUID,
        capability="plant_profile",
        category="read",
        title="Plant profile",
        behavior=READS_REMOTE,
intent="Look a plant up: heat target on this plot, base, height, flower colour, bloom months, frost tolerance",
    ),
    ToolIdentity(
        tool_id=REFERENCE_REFRESH_UUID,
        capability="reference_refresh",
        category="restricted",
        title="Look it up again",
        behavior=DELETES,
intent="Operator only: let one kept plant profile or life cycle go, so the next ask looks it up afresh",
    ),
    ToolIdentity(
        tool_id=LIFE_CYCLE_UUID,
        capability="life_cycle",
        category="read",
        title="Life cycle",
        behavior=READS_REMOTE,
intent="Look up a plant's, pest's or animal's life cycle: every event a grower can track, and when each falls on this plot",
    ),
    ToolIdentity(
        tool_id=FIELDDATA_CONNECT_UUID,
        capability="fielddata_connect",
        category="free",
        title="Connect FieldData",
        behavior=READS_REMOTE,
        intent="Send the Nostr message that lets Good Earth read your FieldData stations",
    ),
    ToolIdentity(
        tool_id=FIELDDATA_CONNECT_FINISH_UUID,
        capability="fielddata_connect_finish",
        category="free",
        title="Finish connecting FieldData",
        behavior=READS_REMOTE,
        intent="Collect your reply to that message",
    ),
    ToolIdentity(
        tool_id=FIELDDATA_STATIONS_UUID,
        capability="fielddata_stations",
        category="read",
        title="Your FieldData stations",
        behavior=READS_REMOTE,
        intent="The stations you track at FieldData, to choose one for a plot",
    ),
    ToolIdentity(
        tool_id=PLOT_STATION_UUID,
        capability="plot_station",
        category="free",
        title="A plot's station",
        behavior=READS,
        intent="See, set or clear the FieldData station a plot reads its conditions from",
    ),
    ToolIdentity(
        tool_id=PLOT_CONDITIONS_UUID,
        capability="plot_conditions",
        category="read",
        title="A plot's current conditions",
        behavior=READS_REMOTE,
        intent="What the plot's FieldData station reports right now",
    ),
    ToolIdentity(
        tool_id=SOIL_PROFILE_UUID,
        capability="soil_profile",
        category="read",
        title="Soil profile",
        behavior=READS_REMOTE,
        intent="The soil under a plot by depth — texture, pH, organic carbon, water it holds, drainage — from the USDA survey, or modelled where there is none",
    ),
    ToolIdentity(
        tool_id=RECORD_SOIL_TEST_UUID,
        capability="record_soil_test",
        category="write",
        title="Record a soil test",
        behavior=SAVES,
        intent="Record a lab soil test for a plot — pH, organic matter, P, K, CEC, nitrate — so it overrides the survey where it measured",
    ),
    ToolIdentity(
        tool_id=TERRAIN_VIEW_UUID,
        capability="terrain_view",
        category="heavy",
        title="Terrain view",
        behavior=READS_REMOTE,
        intent="Lidar terrain of a block — elevation, slope, hillshade, contours and low-spot capacity — from the best source that covers it",
    ),
    ToolIdentity(
        tool_id=PARCEL_OUTLINE_UUID,
        capability="parcel_outline",
        category="read",
        title="Parcel outline",
        behavior=READS_REMOTE,
        intent="Public parcel candidates from an address, a parcel id or an owner and town, with a drawn boundary where no free source covers the place",
    ),
]

TOOL_REGISTRY: dict[str, ToolIdentity] = {ti.tool_id: ti for ti in _DOMAIN_TOOLS}

# ---------------------------------------------------------------------------
# OperatorRuntime
# ---------------------------------------------------------------------------

class _RefundingRuntime(OperatorRuntime):
    """A paid tool that answers ``success: False`` gives the fare back.

    The SDK refunds only on an exception, and an exception reaches the caller as
    ``tool_input_invalid``. These tools return their refusals because the code
    carries meaning: the site's outbox keeps a write queued on
    ``upstream_unavailable`` and sets it aside as refused on anything else. So
    the refund happens here and the answer goes out with its code intact.
    """

    def paid_tool(self, tool_id: str, *, catch_errors: bool = True) -> Any:
        charge = super().paid_tool(tool_id, catch_errors=catch_errors)

        def decorator(fn: Any) -> Any:
            signature = inspect.signature(fn)

            @functools.wraps(fn)
            async def body(*args: Any, **kwargs: Any) -> Any:
                answer = await fn(*args, **kwargs)
                if not (isinstance(answer, dict) and answer.get("success") is False):
                    return answer
                npub = kwargs.get("npub") or signature.bind(*args, **kwargs).arguments.get("npub")
                if not npub:
                    return answer  # A tool with no patron took no fare.
                await self.rollback_debit(tool_id, npub)
                return {**answer, "error": f"{answer.get('error', 'That did not work.')} Nothing was charged."}

            return charge(body)

        return decorator


runtime = _RefundingRuntime(
    tool_registry={**STANDARD_IDENTITIES, **TOOL_REGISTRY},
    operator_properties=OPERATOR_PROPERTIES,
    patron_properties=PATRON_PROPERTIES,
    operator_credential_template=CredentialTemplate(
        service="goodearth-operator",
        version=1,
        description="Operator credentials for BTCPay Lightning payments",
        fields={
            "btcpay_host": FieldSpec(
                required=True, sensitive=True,
                description="The URL of your BTCPay Server instance (e.g. https://btcpay.example.com).",
            ),
            "btcpay_api_key": FieldSpec(
                required=True, sensitive=True,
                description="Your BTCPay Server API key. Generate one under Account > Manage Account > API Keys.",
            ),
            "btcpay_store_id": FieldSpec(
                required=True, sensitive=True,
                description="Your BTCPay Store ID. Find it under Stores > Settings > General.",
            ),
            "eia_api_key": FieldSpec(
                required=False, sensitive=True, lifecycle="dynamic",
                description=(
                    "Optional. A free EIA Open Data API key (https://www.eia.gov/opendata/register.php), so the Sun page "
                    "can quote what a kWh sells for in a block's state."
                ),
            ),
            "llm_api_key": FieldSpec(
                required=False, sensitive=True, lifecycle="dynamic",
                description=(
                    "Optional. The LLM route's API key (the fleet's OpenRouter account), so picking a "
                    "plant fills its heat target, height, colour and bloom months, and picking any "
                    "subject offers its life cycle to track. Without it the grower types them."
                ),
            ),
            "brave_search_api_key": FieldSpec(
                required=False, sensitive=True, lifecycle="dynamic",
                description=(
                    "Optional. A Brave Search API key (https://brave.com/search/api/), so a "
                    "plant or life-cycle lookup reads trusted sites first and the LLM only "
                    "edits what was found — far fewer tokens. Without it the LLM searches."
                ),
            ),
        },
    ),
    operator_credential_greeting=(
        "Hi — I'm Good Earth, region-scoped climate analytics for small farms. "
        "You (or your AI agent) requested a credential channel."
    ),
    service_name="Good Earth",
    credential_validator=validate_btcpay_creds,
    # Connections authenticate as holders: each npub proven through one stays
    # with it, so tool calls pass only the npub.
    holder_auth_url="https://goodearth-mcp.fastmcp.app",
)

tool = register_standard_tools(
    mcp,
    "goodearth",
    runtime,
    service_name="goodearth-mcp",
    service_version=__version__,
)

mcp.add_provider(SkillsDirectoryProvider(skills.skills_root()))



BLOCK_FIELD = Field(
    description=(
        "The ground to answer for: a block you have saved — its id, its name, "
        "one of its aliases, or any part of its name that only one block has "
        '(e.g. "Meadow" for "Lower Meadow"). If several match, the error lists '
        "them with their ids. Blocks may overlap; each answers for its own "
        "ground. Save one with block_save first; geometry travels once, not on "
        "every call."
    ),
)


async def _all_rows(npub: str, block_id: str, kind: str, season: int | None) -> list[dict[str, Any]]:
    """Every row of one kind on a block — paged through, never truncated.

    `MAX_PAGE_SIZE` bounds a REQUEST, which is the right thing for it to bound
    and the wrong thing to answer a question with. Reading a single page and
    computing against it would tell a grower with 250 pests what 200 of them
    are doing, and say nothing about the other 50 — which is worse than the
    refusal this replaced, because a wrong answer looks like a right one.
    """
    rows: list[dict[str, Any]] = []
    page_no = 0
    while True:
        page = await block_store.list_items(
            npub, block_id, kind, season_year=season,
            page=page_no, page_size=block_store.MAX_PAGE_SIZE,
        )
        rows.extend(page["items"])
        page_no += 1
        if page_no >= int(page.get("pages") or 1):
            return rows


async def _stored_items(npub: str, block_id: str, kind: str, *, season: int | None = None) -> list[dict[str, Any]]:
    """One kind of the block's curated items, shaped as the impls expect them.

    The bookkeeping columns come off here rather than in each caller: an impl
    validating a planting should not have to know that the record also tracks
    which row it came from.
    """
    page = {"items": await _all_rows(npub, block_id, kind, season)}
    # The row's id survives as `ref`, and only as `ref`. A computed answer has
    # to be able to say WHICH saved item it is about: a grower runs the same
    # crop as several successions and watches one bird for both its arrival and
    # its departure, so nothing a human would name tells two rows apart. It is
    # carried through the arithmetic untouched and never read by it.
    return [
        {**{k: v for k, v in row.items()
            if k not in ("item_id", "kind", "retired", "source")},
         "ref": row.get("item_id")}
        for row in page["items"]
    ]


async def _block_region(npub: str, block: str) -> tuple[Region, dict[str, Any]]:
    """Resolve a block reference to the ground it names.

    Raises rather than returning a failure dict, and that is a billing
    decision as much as a style one: ``paid_tool`` debits before it calls the
    body and rolls back only on an exception, so a returned failure would
    charge a fare for a call that did nothing. An unknown block is the ordinary
    first-run, new-device and post-retire path — it must be free. ``BlockError``
    is a ``ValueError``, which the runtime surfaces with its message intact, so
    the grower still reads exactly what went wrong.
    """
    # Every compute tool resolves its ground through here, which makes this the
    # one place the patron has to be named for the weather cache. The impls
    # below take a Region and know nothing about identity or billing — rightly:
    # a frost calculation has no business holding an npub. Unset, the cache is
    # a no-op that calls straight through to the feeds.
    record_cache.serving(npub)

    found = await block_store.resolve(npub, block)
    geometry = found.get("geometry") or {}
    try:
        region = parse_region(geometry)
    except RegionError as exc:
        # Stored geometry that will not parse — written by an older client, or
        # saved before a validation rule tightened. Say which block, or the
        # grower has no way to know which one to redraw.
        raise block_store.BlockError(
            f"the bounds saved for {found.get('name') or block!r} cannot be read: {exc}"
        ) from exc
    # The same boundary names the reader's clock, so every window's "today" is
    # the grower's date rather than Greenwich's.
    reader_clock.reading_in(await _reader_zone(npub, region))
    return region, found


async def _unit_system(npub: str, asked: str = "") -> str:
    """US or metric for a soil answer: what the caller asked, else the grower's ``units``.

    An ask that is neither raises, so the fare is refunded. A preference that
    cannot be read falls back to the property's own default, US.
    """
    if asked:
        return soil_units.system_of(asked)
    pref: Any = "F"
    if npub:
        try:
            stored = await (await runtime.property_store()).values(npub, cached=True)
            pref = (stored.get("units") or ("F", ""))[0]
        except Exception as exc:  # noqa: BLE001 — a preference must not take a tool down
            logger.info("units property unreadable (%s)", exc)
    try:
        return soil_units.system_of(pref)
    except soil_units.UnitsError:
        return soil_units.US


async def _in_grower_units(npub: str, answer: dict[str, Any]) -> dict[str, Any]:
    """A tool's ``soil`` block in the grower's units; asks the preference only when soil was used."""
    soil = answer.get("soil")
    if not (isinstance(soil, dict) and soil.get("used")):
        return answer
    return soil_units.soil_block(answer, await _unit_system(npub))


async def _reader_zone(npub: str, region: Region | None) -> str | None:
    """The zone this patron reads in: their chosen one, else their ground's.

    Never raises: a clock that cannot be named reads UTC, as it did before.
    """
    if npub:
        try:
            stored = await (await runtime.property_store()).values(npub, cached=True)
            chosen = reader_clock.as_zone((stored.get("timezone") or (None, ""))[0])
            if chosen:
                return chosen
        except Exception as exc:  # noqa: BLE001 — a preference must not take a tool down
            logger.info("reader zone: timezone property unreadable (%s)", exc)
    if region is None:
        return None
    lat, lon = region.centroid.lat, region.centroid.lon
    if (known := reader_clock.remembered_place_zone(lat, lon)):
        return known
    try:
        place = await sources.fetch_time_zone(lat, lon)
    except (sources.UpstreamError, OSError) as exc:
        logger.info("reader zone: the ground's zone is unknown (%s)", exc)
        return None
    reader_clock.remember_place_zone(lat, lon, place)
    return reader_clock.as_zone(place)

# ---------------------------------------------------------------------------
# Domain tools
# ---------------------------------------------------------------------------



# ── The season-planning interview ────────────────────────────────────────
#
# A prompt is how MCP ships a workflow: a client surfaces it as a command and
# the agent inherits the sequence without anyone having explained it. Good
# Earth had the tools for season planning and no shipped order to use them in,
# so every agent invented one — and most reach for data entry rather than
# advice.
#
# The ordering below moves from the grower's decision to its consequences,
# rather than from the available data to a report. That is the whole point of
# it, and it came from a patron who runs a real block.


SEASON_INTERVIEW = """You are helping a grower plan a season on one piece of ground, the way a
knowledgeable neighbour would — not the way a form would. Ask one question at a
time and wait for the answer. Their decisions come first; the data serves them.

1. Which plot, farm or field are we working on? Resolve it with block_list and
   name the block in every later call; if they have not saved it yet, draw it
   with block_save first. Match it against their saved
   regions, or help them draw a new one.

2. What are they already growing, or planning to grow?

3. Only if they want suggestions: call `goodearth_crop_suitability` and say what
   this ground's own frost-free window and heat budget will carry. Those are
   starting figures to edit against their seed packet, not agronomy.

4. For each crop, establish the sowing window — no earlier than, no later than —
   and the harvest timeframe. `goodearth_planting_window` answers this for their
   coordinates.

5. Add them with `goodearth_crop_gdd_status` so they sit on the same timeline.

6. Pests and creatures to guard against. **Call `goodearth_review_roster`
   before you say anything about which pests belong here.** Left to itself an
   agent recites range knowledge from its training data, which is unverifiable
   and confidently wrong exactly at the margins. The tool answers from what
   USA-NPN models for these coordinates and what iNaturalist has recorded
   nearby, and it returns three things: entries the record does not know,
   entries the record knows well that are missing, and observations that cannot
   be right. Propose; never remove anything on the grower's behalf.

7. The welcome arrivals — pollinators, butterflies, and yes, skunks.
   `goodearth_wildlife_catalog` says what is actually recorded around them, and
   passing a species name returns the life-cycle phenophases USA-NPN tracks it
   through. When they arrive on THIS ground is a threshold the grower sets.

8. Which of these chores go on their task list? Add them with
   `goodearth_task_save`.

Throughout: this service computes against their ground. It does not publish
agronomy, entomology or natural history, and it never recommends a treatment —
pesticide registration is jurisdiction-specific and a label rate is law. Route
them to their extension service for that, and say plainly that its word counts
and yours does not."""


@mcp.prompt(
    name="plan_the_season",
    title="Plan the season",
    description=(
        "Advise and assist a landowner in gathering information within "
        "Good Earth for their Plots."
    ),
)
def season_interview_prompt() -> str:
    """Walk a grower through planning a season on their own ground."""
    return SEASON_INTERVIEW


@mcp.prompt(
    name="parcel_orienteering",
    title="Parcel Orienteering Summary",
    description=(
        "Look up a property parcel in GoodEarth and present a TLDR KISS "
        "surveyor's orienteering description of the boundary."
    ),
)
def parcel_orienteering_prompt(place: str = "") -> str:
    """Look up a parcel and walk its boundary clockwise."""
    body = skills.skill_body("parcel-orienteering")
    wanted = (place or "").strip()
    if wanted:
        return f"{body}\n\nLook up: {wanted}"
    return body

@tool
@runtime.paid_tool(GDD_SEASON_CURVE_UUID)
async def gdd_season_curve(
    block: Annotated[str, BLOCK_FIELD],
    base_temp: Annotated[
        float,
        Field(
            description=(
                "Crop base temperature in °F — the threshold below which the "
                "crop does not accumulate heat. 50 °F is the field-corn "
                "convention; cool-season crops use 32-40 °F."
            ),
        ),
    ] = 50.0,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Growing degree day accumulation across a region, season to date.

    Returns accumulation with its spread across your ground, the band of the
    last ten seasons to read it against, a 7-day forecast extension, and a
    projection at the recent rate.

    The spread is the answer's point: it says how much the same field varies
    from bench to hollow, which is what decides whether one planting date
    serves the whole block.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        base_temp: Crop base temperature in °F (20-80).
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await season.region_season_curve(parsed, base_temp)
    except season.SeasonError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        # Upstream feeds are outside our control; everything else is a bug
        # and must surface rather than be swallowed into a tidy error string.
        logger.warning("gdd_season_curve failed: %s", exc)
        return {
            "success": False,
            "error": f"A weather feed did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


@tool
@runtime.paid_tool(FROST_WINDOW_UUID)
async def frost_window(
    block: Annotated[str, BLOCK_FIELD],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """When frost normally arrives on this ground, and whether it is coming this week.

    Returns first-frost dates from the last ten seasons, how far the region's
    own terrain spreads that, and a night-by-night assessment of the coming
    forecast for the *coldest* ground rather than the average. A season
    begins where this ground's own record never frosts — mid-July in Vermont,
    mid-January south of the equator — given as ``first_frost.season_starts``.
    ``this_season`` is the season so far, up to yesterday: its first frost,
    or with none yet, ``given_none_yet`` — when the seasons still frost-free
    by now went on to frost, which is the answer once the median has passed.

    ``snow`` dates the work that waits on snow: the ``last`` snow of spring
    and the ``first`` of autumn, each as the median, earliest and latest day
    and the season-by-season list, for a ``measurable`` fall and a
    ``plowable`` one. The dates are the next ones due, so they can be put
    straight on a calendar. It is null when the snow record did not answer.

    The spread is the answer's point. Frost forms on still, clear nights when
    cold air drains off high ground and pools in low, so a single forecast low
    is optimistic for a hollow and pessimistic for a bench on the same block.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        answer, snow = await asyncio.gather(frost_window_impl(parsed), region_snow(parsed))
        return {**answer, "snow": snow}
    except FrostError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("frost_window failed: %s", exc)
        return {
            "success": False,
            "error": f"A weather feed did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


@tool
@runtime.paid_tool(CROP_GDD_STATUS_UUID)
async def crop_gdd_status(
    block: Annotated[str, BLOCK_FIELD],
    plantings: Annotated[
        list[dict[str, Any]],
        Field(
            description=(
                "The block's plantings. Each is "
                '{"crop": "Lisianthus", "gdd_target": 1050, "set_out": "2026-07-06"} '
                'with an optional "base_temp" in °F when the crop counts from '
                "something other than the block default, and optional "
                '"stages": [{"stage": "first flowers", "gdd": 700}, …] — heat '
                "from set-out, each reported as reached or with its projected "
                "date. With stages and no gdd_target, the last stage is the target."
            ),
        ),
    ],
    base_temp: Annotated[
        float,
        Field(description="Default base temperature in °F for plantings that do not set their own."),
    ] = 50.0,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Where every planting on a block stands, and whether it finishes before frost.

    Returns, per planting: heat accumulated since set-out against its target,
    the projected date it reaches that target at the season's recent rate, and
    a verdict on whether that lands before the median first frost.

    One call answers the whole block. The season curve and the frost record are
    shared across plantings, so asking about eight beds costs one round trip
    rather than eight.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        plantings: The block's plantings.
        base_temp: Default base temperature in °F.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await crop_ledger_impl(parsed, plantings, base_temp)
    except (LedgerError, CropError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("crop_gdd_status failed: %s", exc)
        return {
            "success": False,
            "error": f"A weather feed did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


@tool
@runtime.paid_tool(SOIL_TEMP_PROJECTION_UUID)
async def soil_temp_projection(
    block: Annotated[str, BLOCK_FIELD],
    threshold: Annotated[
        float,
        Field(description="The soil temperature in °F that opens or closes the window. Garlic goes in below about 60."),
    ] = 60.0,
    direction: Annotated[
        str,
        Field(description="'cooling' for an autumn window, 'warming' for a spring one."),
    ] = "cooling",
    band: Annotated[
        str,
        Field(description="'planting' for 7-28 cm (~3-11 in, the default) or 'shallow' for 0-7 cm."),
    ] = "planting",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """When the soil on this ground crosses a planting threshold.

    Returns the near-term forecast at planting depth, the date it crosses
    within that horizon if it does, and when the crossing normally happens
    here — so a grower knows both "plant this week?" and "how long have I got?".

    Soil lags air by weeks and is the steadier signal. It is what decides
    whether a clove or a seed should go in, not one warm afternoon.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        threshold: Soil temperature in °F.
        direction: 'cooling' (autumn) or 'warming' (spring).
        band: Soil depth band.
    """
    parsed, found = await _block_region(npub, block)

    try:
        answer = await soil_window_impl(parsed, threshold, direction, band)
        return await _in_grower_units(npub, soil_inputs.sowing(answer, *await kept_soil(npub, found, parsed)))
    except (SoilWindowError, SoilError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("soil_temp_projection failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(PEST_THRESHOLD_UUID)
async def pest_threshold(
    block: Annotated[str, BLOCK_FIELD],
    pests: Annotated[
        list[dict[str, Any]],
        Field(
            description=(
                "The pests to evaluate, in any of three shapes.\n"
                "1. Your own thresholds, from an extension bulletin: "
                '{"pest": "Aster leafhopper", "base_temp": 50, "biofix": "2026-05-01", '
                '"stages": [{"stage": "second flight", "gdd": 1850}]}. '
                "biofix is optional; without it the count runs from the season's start: Jan 1, or Jul 1 south of the equator.\n"
                '2. A published model, cited rather than restated: '
                '{"pest": "Japanese beetle", "model": "usa-npn"} — the dates come '
                "from USA-NPN for your ground, and re-resolve each season instead "
                "of freezing whatever was pasted in.\n"
                '3. Something you simply keep an eye out for: '
                '{"pest": "Vole", "watch": true} — no stages, no dates.\n'
                "Do NOT invent degree-day figures to fill shape 1. Use 2 or 3."
            ),
        ),
    ],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Where a pest model's degree-day stages stand on this ground.

    Returns, per model: heat accumulated since its biofix, which stages have
    been crossed, and the projected date of the next one — plus a short list of
    which pests to go and look for this week.

    Good Earth computes when your models arrive on your ground. It does not
    publish entomology: the thresholds are yours, because the authoritative
    numbers belong to your extension service and vary by region and biotype.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        pests: Your pest models.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await pest_window_impl(parsed, pests)
    except (PestWindowError, PestError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("pest_threshold failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(CALIBRATION_UUID)
async def calibration(
    block: Annotated[str, BLOCK_FIELD],
    season: Annotated[
        int | None,
        Field(description="Which season's reports to calibrate against. Defaults to this one."),
    ] = None,
    observations: Annotated[
        list[dict[str, Any]] | None,
        Field(
            description=(
                "Optional. Omit and this reads the field reports already recorded "
                "for the block. Pass a list to calibrate against those instead, "
                "without recording them: a frost report is "
                '{"kind": "frost", "observed_on": "2026-10-02"}; a crop stage is '
                '{"kind": "stage", "observed_on": "2026-07-31", "crop": "Dahlia", '
                '"stage": "first bloom", "gdd_target": 1200, "set_out": "2026-05-24"}. '
                "Both accept an optional note. A sunlight report "
                '({"kind": "sunlight", ...}) is goodearth_sunlight\'s and is only counted here.'
            ),
        ),
    ] = None,
    base_temp: Annotated[
        float,
        Field(description="Base temperature in °F the stage targets are counted at."),
    ] = 50.0,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Turn a block's own field reports into a correction on the model.

    Every other tool here answers from a 9 km grid refined by a physical
    terrain model. What that cannot know is the part that makes a farm
    particular — the hedgerow, the pond, the outlet the cold air drains
    through. Your observations measure exactly that gap.

    Returns two corrections, kept separate because they fix different things:
    a bias in *heat* from crop stages (this ground accumulates more or less
    than the grid credits) and a bias in *days* from observed frost (this
    ground frosts earlier or later than the region). The block's sunlight
    reports are counted and pointed at goodearth_sunlight, which reads them.

    Nothing is applied silently. A correction appears only once several
    observations agree, implausible values are set aside rather than averaged
    in, and the reports behind every figure come back with it.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        observations: The block's field reports.
        base_temp: Base temperature in °F.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        seen = observations
        if seen is None:
            # Bounded on purpose: unbounded, this would quietly calibrate this
            # season's ground against every observation ever recorded, and a
            # correction drawn from six seasons of weather is not a correction
            # for this one. Bounded by the last twelve months rather than the
            # calendar year, though, or December's reports stop counting in
            # January.
            seen = seasons.recent_observations(
                await _stored_items(npub, _found["block_id"], "observation"),
                season, reader_clock.today(),
            )
        if not seen:
            span = str(season) if season is not None else "the last twelve months"
            return {"success": False, "error_code": "no_observations",
                    "error": (f"No field reports recorded for {span} on this ground — "
                              "file some observations first, and they will sharpen the model.")}
        return await calibration_impl(parsed, seen, float(base_temp))
    except (CalibrateError, CalibrationError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("calibration failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(ALMANAC_UUID)
async def almanac(
    block: Annotated[str, BLOCK_FIELD],
    timezone: str = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The sky's own record for this ground — normal, actual, and what is coming.

    Degree days say what the season is doing to the plants. This says what the
    season is doing: temperature, dew point, rain, wind, sunshine, day length
    and sea-level pressure, each against what is normal here, what has actually happened, and
    the fortnight ahead. Plus the sun and moon, which are astronomy and so are
    computed exactly rather than forecast.

    Growers read these together with the heat. A week of high dew points is
    disease weather whatever the degree-day total says, and a dry August is an
    irrigation decision that heat accumulation cannot make for you.

    `pressure` is the barometer: the hourly reading now, its three-hour
    tendency in the Met Office's words (steady, falling slowly, falling
    quickly…), and a storm level — none, unsettled, storm likely or severe —
    read from how fast it falls over the next three days.

    One call covers every measure — four upstream requests regardless.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        timezone: The IANA zone (e.g. "America/New_York") whose midnights
            divide the fortnight's days — the reader's own. Empty uses the
            ground's zone.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await almanac_impl(parsed, timezone=timezone)
    except AlmanacError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("almanac failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(PLAN_THE_SEASON_UUID)
async def plan_the_season(
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The season-planning interview, as a workflow to follow.

    The same text the `plan_the_season` MCP prompt carries. It exists twice
    because prompt support is uneven: a client that surfaces prompts offers
    this as a command, and one that does not can still reach it by calling a
    tool. Both read one constant, so they cannot drift into two different
    interviews.

    Follow the returned steps in order, asking one question at a time. The
    ordering is the point — it moves from the grower's decision to its
    consequences rather than from the available data to a report.
    """
    return {"success": True, "interview": SEASON_INTERVIEW}


@tool
@runtime.paid_tool(REVIEW_ROSTER_UUID)
async def review_roster(
    block: Annotated[str, BLOCK_FIELD],
    pests: Annotated[
        list[dict[str, Any]] | None,
        Field(description='The pests being watched: [{"pest": "Codling moth"}, ...].'),
    ] = None,
    wildlife: Annotated[
        list[dict[str, Any]] | None,
        Field(description='The creatures being tracked: [{"species": "American robin"}, ...].'),
    ] = None,
    observations: Annotated[
        list[dict[str, Any]] | None,
        Field(
            description=(
                'Field reports to sanity-check: [{"kind": "frost", "observed_on": '
                '"2026-07-04"}, {"kind": "pest", "species": "Walrus", "observed_on": '
                '"2026-06-03"}].'
            ),
        ),
    ] = None,
    season: Annotated[
        int | None,
        Field(description="Which season's roster to audit. Defaults to this one."),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Audit a roster against what this ground's record actually knows.

    Asked "are these the right pests to watch?", an agent will answer from its
    own training data — unverifiable, different per model, and confidently
    wrong exactly at the margins where a review matters. This answers from the
    record instead: the degree-day models USA-NPN publishes for these
    coordinates, and what iNaturalist has recorded nearby.

    Three findings:

    - **out_of_range** — listed, and this ground's record does not know it.
    - **absent** — the record knows it well and the roster does not list it.
    - **implausible** — an observation that cannot be right, with what makes it
      wrong. This is the one that matters: observations feed
      ``goodearth_calibration``, which shifts the heat and frost bias for the
      whole block, so a junk entry degrades every later answer rather than
      merely showing a wrong row.

    **Every reason is about the RECORD, never about the animal.** "Not recorded
    within 16 km" is a fact; "does not live here" is natural history, which
    Good Earth does not publish. Nothing is removed — the grower who genuinely
    saw the odd thing is precisely the case worth learning from, so findings are
    proposed and the patron decides.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        pests: The pests being watched.
        wildlife: The creatures being tracked.
        observations: Field reports to sanity-check.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        pest_cat, wild_cat, frost_res = await asyncio.gather(
            catalog.region_pest_catalog(parsed),
            catalog.region_wildlife_catalog(parsed),
            frost_window_impl(parsed),
            return_exceptions=True,
        )
        if isinstance(pest_cat, BaseException):
            pest_cat = {"events": [], "insects_recorded": []}
        if isinstance(wild_cat, BaseException):
            wild_cat = {"groups": []}
        frost = None
        if not isinstance(frost_res, BaseException) and isinstance(frost_res, dict):
            f = frost_res.get("first_frost") or {}
            frost = {
                "last_spring_median": (frost_res.get("last_spring") or {}).get("median"),
                "first_fall_median": f.get("median"),
            }
        # The roster is read from the record rather than assembled by the
        # caller. That is what lets an agent audit a season it did not set up —
        # and what makes accepting a finding an ordinary item write rather than
        # a separate tool.
        block_id = _found["block_id"]
        # A roster outlives the calendar year. Defaulting to this year's rows
        # emptied the review every Jan 1 — the same voles, the same heron —
        # until each was entered again. A named season still narrows it.
        stored_pests = pests if pests is not None else await _stored_items(npub, block_id, "pest", season=season)
        stored_wild = wildlife if wildlife is not None else await _stored_items(npub, block_id, "wildlife", season=season)
        stored_obs = observations if observations is not None else await _stored_items(npub, block_id, "observation")
        return {"success": True, "block_id": block_id, "block_name": _found.get("name", ""),
                **roster.review(
                    region_label=_found.get("name") or parsed.describe().get("kind", "this ground"),
                    pests=stored_pests, wildlife=stored_wild, observations=stored_obs,
                    pest_catalog=pest_cat, wildlife_catalog=wild_cat, frost=frost,
                    today=reader_clock.today(),
                )}
    except (biota.BiotaError, OSError) as exc:
        logger.warning("review_roster failed: %s", exc)
        return {"success": False, "error": f"The record could not be read: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(TASK_SAVE_UUID)
async def task_save(
    region_id: Annotated[str, Field(description="The saved region this task belongs to.")],
    title: Annotated[str, Field(description="What needs doing.")],
    task_id: Annotated[str, Field(description="Omit to create; pass an existing id to update.")] = "",
    note: Annotated[str, Field(description="Optional detail.")] = "",
    due: Annotated[str, Field(description="YYYY-MM-DD. The day it is for.")] = "",
    starts_at: Annotated[str, Field(description="Optional HH:MM on the due date.")] = "",
    ends_at: Annotated[str, Field(description="Optional HH:MM on the due date.")] = "",
    reminder_only: Annotated[
        bool,
        Field(description="True publishes a reminder; false publishes an entry that takes the slot."),
    ] = True,
    done: Annotated[bool, Field(description="True records the task as already done.")] = False,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Create or update one task.

    Single-day by design: one date and optional clock times on it. No
    recurrence and no multi-day spans — a farm list is a list of days.

    Args:
        region_id: Which saved region the task belongs to.
        title: What needs doing.
    """
    try:
        tid = await task_store.save(
            npub, region_id, title, task_id=task_id, note=note,
            due=due or None, starts_at=starts_at or None, ends_at=ends_at or None,
            reminder_only=reminder_only, done=done,
        )
        return {"success": True, "id": tid}
    except task_store.TaskError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except OSError as exc:
        logger.warning("task_save failed: %s", exc)
        return {"success": False, "error": f"The task could not be stored: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(TASK_LIST_UUID)
async def task_list(
    region_id: Annotated[str, Field(description="The saved region whose tasks to list.")],
    timeframe: Annotated[
        str, Field(description="day, week, month, season or all. 'season' means this farm's season."),
    ] = "all",
    search: Annotated[
        str, Field(description="Optional POSIX regular expression, matched against title and note."),
    ] = "",
    sort_col: Annotated[
        str, Field(description="due, title, done, starts, created or updated."),
    ] = "due",
    sort_dir: Annotated[str, Field(description="asc or desc.")] = "asc",
    page: Annotated[int, Field(description="Zero-based page number.")] = 0,
    page_size: Annotated[int, Field(description="Rows per page, capped at 200.")] = 20,
    season_start: Annotated[
        str, Field(description="Optional YYYY-MM-DD, so 'season' means the grower's season."),
    ] = "",
    include_inside: Annotated[
        bool,
        Field(
            description=(
                "Also read every plot lying inside this one — a bed in a field, "
                "a field in a farm — and say which plot each row is on."
            ),
        ),
    ] = False,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """One page of a region's tasks, ordered and filtered by the database.

    The sorting, the timeframe filter and the search all happen in SQL, so a
    long list costs one page rather than the whole table.

    ``sort_col`` names a column rather than supplying one: it indexes a fixed
    map and falls back to the due date, so an unrecognised value gives the
    default order rather than an error — and can never reach the query.

    Args:
        region_id: The saved region whose tasks to list.
        timeframe: day, week, month, season or all.
        search: Optional POSIX regular expression.
    """
    try:
        start = date.fromisoformat(season_start) if season_start else None
        # The grower's clock, so "this week" is their week. Geometry that will
        # not parse costs the clock its fallback, never the task list.
        here = await block_store.resolve(npub, region_id)
        try:
            reader_clock.reading_in(await _reader_zone(npub, parse_region(here.get("geometry") or {})))
        except RegionError:
            reader_clock.reading_in(await _reader_zone(npub, None))
        inside: list[dict[str, Any]] = []
        if include_inside:
            inside = await _plots_inside(npub, here)
        page_rows = await task_store.listing(
            npub, region_id, also=[b["block_id"] for b in inside],
            timeframe=timeframe, search=search,
            sort_col=sort_col, sort_dir=sort_dir, page=page, page_size=page_size,
            season_start=start,
        )
        return {"success": True, **({"inside": _named(inside)} if include_inside else {}), **page_rows}
    except (task_store.TaskError, block_store.BlockError, ValueError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except OSError as exc:
        logger.warning("task_list failed: %s", exc)
        return {"success": False, "error": f"The task list could not be read: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(TASK_DELETE_UUID)
async def task_delete(
    task_id: Annotated[str, Field(description="The task's id.")],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Remove one task.

    Scoped to the caller's npub in the WHERE clause, so a known id is not on
    its own enough to delete somebody else's task.

    Args:
        task_id: The task's id.
    """
    try:
        return {"success": True, "removed": await task_store.delete(npub, task_id)}
    except OSError as exc:
        logger.warning("task_delete failed: %s", exc)
        return {"success": False, "error": f"The task could not be removed: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(TASK_SET_DONE_UUID)
async def task_set_done(
    task_id: Annotated[str, Field(description="The task's id.")],
    done: Annotated[bool, Field(description="True to tick it off.")] = True,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Mark one task done, or put it back.

    Args:
        task_id: The task's id.
        done: True to tick it off.
    """
    try:
        return {"success": True, "changed": await task_store.set_done(npub, task_id, done)}
    except OSError as exc:
        logger.warning("task_set_done failed: %s", exc)
        return {"success": False, "error": f"The task could not be updated: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(PEST_CATALOG_UUID)
async def pest_catalog(
    block: Annotated[str, BLOCK_FIELD],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Which pest stages are modelled for this ground this season.

    Read from the USA-NPN degree-day forecasts rather than from a list in
    this service, so a model they publish next season appears here without
    anyone editing anything, and a Georgia orchard gets Georgia's dates.

    Only layers measured to encode a day of year become dated events. Some
    carry accumulated heat instead, and one of those reads 281 in Vermont —
    a convincing 8 October that is really a heat sum. Those are counted and
    named as unreadable rather than rendered as dates.

    The insects recorded nearby come from iNaturalist and are a landscape
    fact: one field holds almost no observations, so the search is widened
    to the surrounding country and the answer says how far.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
    """
    parsed, _found = await _block_region(npub, block)
    try:
        return await catalog.region_pest_catalog(parsed)
    except catalog.CatalogError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (biota.BiotaError, OSError) as exc:
        logger.warning("pest_catalog failed: %s", exc)
        return {"success": False, "error": f"A species feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(NEARBY_SPECIES_UUID)
async def nearby_species(
    block: Annotated[str, BLOCK_FIELD],
    kingdom: Annotated[
        str,
        Field(description=(
            "What to look for: 'plants', 'insects' (which includes spiders), "
            "'wildlife' (birds, mammals, amphibians, reptiles) or 'fungi'."
        )),
    ],
    q: Annotated[
        str,
        Field(description=(
            "Narrow by name — 'bumble', 'maple', 'Bombus'. Empty returns the "
            "most-observed first."
        )),
    ] = "",
    page: Annotated[int, Field(description="Which page. 20 to a page.")] = 1,
    with_lifecycle: Annotated[
        bool,
        Field(
            description=(
                "Only the ones USA-NPN publishes a life cycle for. The count "
                "then counts those, not everything recorded here — thirty-nine "
                "of 2,416 insects around one block have one."
            ),
        ),
    ] = False,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Search what is actually recorded near this ground, a page at a time.

    This replaces asking for a whole catalogue. There are more than three
    thousand insect and spider species recorded around one Vermont block; the
    old answer showed forty of them and said nothing about the rest, and
    fetching all of them costs eleven round trips to build a list nobody
    reads. So: search, twenty to a page, and the true total on every page.

    **Species are a landscape fact, not a field one.** A nine-hectare hayfield
    contains almost no observations, so the search widens to the surrounding
    country and the answer says how wide it looked. Every other tool here
    answers about the drawn ground and nothing outside it; this one cannot.

    **The count measures observers as much as organisms.** A roadside is
    better recorded than a back hayfield, so a high count is evidence somebody
    was standing there — not that a thing is common on your ground.

    No judgement of any kind. iNaturalist does not say which of these is a
    pest, a weed, or worth planting, and sorting them into those would be
    adding a claim the feed never made.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        kingdom: plants, insects, wildlife or fungi.
        q: Narrow by name. Empty returns the most-observed first.
        page: Which page of twenty.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await catalog.region_nearby_species(
            parsed, kingdom, q=q, page=page, with_lifecycle=with_lifecycle)
    except catalog.CatalogError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}


@tool
@runtime.paid_tool(WILDLIFE_CATALOG_UUID)
async def wildlife_catalog(
    block: Annotated[str, BLOCK_FIELD],
    species: Annotated[
        str,
        Field(
            description=(
                "Optional. A scientific name from a previous catalogue answer, e.g. "
                "'Strix varia'. Given one, this returns that animal's life-cycle "
                "phenophases instead of the regional list."
            ),
        ),
    ] = "",
    with_events: Annotated[
        bool,
        Field(
            description=(
                "Include each species' known phenophases as `habit_events`, so a "
                "roster can be written from the published vocabulary rather than "
                "from memory. Costs one upstream call per species."
            ),
        ),
    ] = False,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Which animals are actually recorded around this ground.

    Birds, mammals, amphibians and reptiles observed near here, ranked by how
    often each has been seen — so the answer for a Vermont lakeshore is not
    the answer for a Georgia orchard, and neither is a roster someone typed.

    Species are a landscape fact. A nine-hectare field contains almost no
    observations of anything, so the search widens to the surrounding country
    and the response reports how wide it looked; treating that footprint as
    the farm would be the dishonest version.

    The ranking measures observers as much as animals — a roadside is better
    recorded than a back field — so the counts travel with the answer.

    Pass a scientific name as `species` and this answers with that animal's
    life-cycle phenophases instead — nest building, nestlings, fledged young,
    calls or song, emergence above ground. Those come from USA-NPN, which
    publishes them; they are not written into this service. Roughly half the
    species recorded around a farm have them, and one that does not returns an
    empty list rather than a guess, because "not tracked" and "does nothing"
    are different claims.

    Set `with_events` to get those phenophases for EVERY species in the list at
    once, as `habit_events`. Ask for it before writing a roster: an agent left
    to name events from memory writes "rut onset" and "southbound flights",
    words this service has never used, where NPN says "Nest building" and
    "Fledged young". It costs one upstream call per species, which is why it
    is off by default.

    **The event name is not load-bearing.** A wildlife row is dated by its
    DRIVER — heat, daylight, an interval, a calendar date, the moon — and the label is
    the grower's own words. `habit_events` is a courtesy to a caller looking
    for the right word, never a list of the only acceptable ones: "Big Night
    crossing" is a real thing a salamander does and no catalogue holds it.

    Good Earth times an event you set. It does not publish natural history.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        species: Optional scientific name, for that animal's habits.
        with_events: Include each species' known phenophases in the list.
    """
    parsed, _found = await _block_region(npub, block)
    try:
        if species.strip():
            return await catalog.region_species_habits(species)
        return await catalog.region_wildlife_catalog(parsed, with_events=with_events)
    except catalog.CatalogError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (biota.BiotaError, OSError) as exc:
        logger.warning("wildlife_catalog failed: %s", exc)
        return {"success": False, "error": f"A species feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(WILDLIFE_CALENDAR_UUID)
async def wildlife_calendar(
    block: Annotated[str, BLOCK_FIELD],
    events: Annotated[
        list[dict[str, Any]],
        Field(
            description=(
                "The events to time, with your own thresholds. Heat-driven: "
                '{"species": "Woodchuck", "event": "emergence", "driver": "heat", '
                '"gdd": 120, "base_temp": 43}. Daylight-driven: '
                '{"species": "Robin", "event": "first arrival", "driver": "daylight", '
                '"daylight_hours": 11.5, "rising": true}. From your own record: '
                '{"species": "Grey squirrel", "event": "nut caching", '
                '"driver": "calendar", "typical_on": "09-15"}. Timed by the moon: '
                '{"species": "Wood frog", "event": "chorus", "driver": "moon", '
                '"phase": "full", "after": "03-15", "nth": 1} — the nth new, '
                "first_quarter, full or last_quarter moon on or after a day. "
                "All accept an optional emoji and note."
            ),
        ),
    ],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """When the other creatures working your season arrive.

    A farm is not only its crops. Robins arrive, woodchucks wake, squirrels
    start caching. The same drivers that time a crop time the animals — heat
    accumulation, day length, and the calendar the sun keeps — so they can be
    computed for your ground rather than read off a regional average.

    Three clocks, because animals do not all run on one: a degree-day
    threshold, a photoperiod threshold (migration runs on this, which is why it
    barely moves between a warm year and a cold one), or a date from your own
    record.

    The thresholds are yours. Good Earth works out when they arrive here; it
    does not publish natural history.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        events: Your wildlife events.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await wildlife_impl(parsed, events)
    except (WildlifeWindowError, WildlifeError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("wildlife_calendar failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(CROP_SUITABILITY_UUID)
async def crop_suitability(
    block: Annotated[str, BLOCK_FIELD],
    crops: Annotated[
        list[dict[str, Any]],
        Field(
            description=(
                "The crops to judge, with your own requirements. Each is "
                '{"crop": "Field corn", "gdd_target": 2600, "base_temp": 50} '
                'with optional "frost_hardy", "category" and "emoji", and optional soil '
                'requirements "ph_min", "ph_max" and "drainage_min" (a USDA drainage class, '
                'e.g. "well drained"), judged against the plot\'s kept soil profile.'
            ),
        ),
    ],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Which crops finish on this ground, and with how much room to spare.

    "What can I grow?" is not a lookup. Two farms in the same county, one on a
    bench and one in a hollow, have different answers — so this measures the
    block's own frost-free window and the heat it accumulates inside it, then
    judges each crop's requirement against that.

    The answer that matters is not yes or no but MARGIN: how much season is
    left after the crop is done, in the days a grower plans in. A crop that
    finishes on the last warm day of an average year fails in half of them.

    Requirements are yours. Published degree-day figures vary by cultivar and
    maturity group; Good Earth computes against your ground rather than
    publishing agronomy.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        crops: The crops to judge.
    """
    parsed, found = await _block_region(npub, block)

    try:
        wanted = [soil_inputs.requirements(c, ("crop", "name")) for c in crops or []]
        answer = await suitability_impl(parsed, crops)
        site, why = await kept_soil(npub, found, parsed) if any(wanted) else (None, soil_inputs.NO_REQUIREMENT)
        system = await _unit_system(npub) if site else soil_units.METRIC
        return soil_units.soil_block(soil_inputs.judge_rows(
            answer, "crops", "crop", list(crops or []), ("crop", "name"), site, why, system=system), system)
    except (SuitabilityWindowError, SuitabilityError, soil_inputs.SoilRequirementError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("crop_suitability failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(TREE_SUITABILITY_UUID)
async def tree_suitability(
    block: Annotated[str, BLOCK_FIELD],
    trees: Annotated[
        list[dict[str, Any]],
        Field(
            description=(
                "The trees to judge, with the figures from their nursery tags. "
                'Each is {"tree": "Honeycrisp apple", "chill_hours": 800, '
                '"hardy_to_f": -30} with optional "category" and "emoji". Both '
                "figures are optional: a tree with neither is recorded and "
                "reported as unrated rather than refused. Optional soil requirements "
                '"ph_min", "ph_max", "drainage_min" and "root_depth_cm" are judged '
                "against the plot's kept soil profile."
            ),
        ),
    ],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Whether a tree survives and gets its chill on this ground.

    A tree is not asked "does it finish before frost" — that is a question only
    something that must finish in one season can be asked. It is asked two
    others, both settled before it goes in the ground:

    * **Will it survive?** Every winter on record has a coldest night; a
      cultivar has a limit. The answer is how often the first went below the
      second.
    * **Will it fruit?** A deciduous fruit tree needs chill hours to break
      dormancy cleanly. The answer is how many winters on record delivered them.

    Both come back as a FREQUENCY across the record rather than a yes. A tree
    that survives nine winters in ten is a different proposition from one that
    survives five, and any single word hides the difference.

    Chill is counted as hours at or below 45 °F between 1 November and
    15 February (1 May to 15 August south of the equator) — the model and
    window the published chill-hour figures were derived against. A wider window would bank more hours against a requirement
    calibrated to a narrower one and report a tree comfortable where it is not.

    The requirements are yours. Hardiness limits and chill hours are cultivar
    figures that vary widely within a species; Good Earth computes what this
    ground delivered against them and does not publish agronomy.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        trees: The trees to judge, with their own requirements.
    """
    parsed, found = await _block_region(npub, block)

    try:
        wanted = [soil_inputs.requirements(t, ("tree", "crop", "name")) for t in trees or []]
        answer = await tree_window_impl(parsed, trees)
        site, why = await kept_soil(npub, found, parsed) if any(wanted) else (None, soil_inputs.NO_REQUIREMENT)
        system = await _unit_system(npub) if site else soil_units.METRIC
        return soil_units.soil_block(soil_inputs.judge_rows(
            answer, "trees", "tree", list(trees or []), ("tree", "crop", "name"), site, why, system=system), system)
    except (PerennialWindowError, PerennialError, soil_inputs.SoilRequirementError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("tree_suitability failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(TREE_YEAR_UUID)
async def tree_year(
    block: Annotated[str, BLOCK_FIELD],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """When spring reached this ground, and what the sap did.

    **First leaf and first bloom**, from USA-NPN's Spring Index, dated for this
    block and set against its own thirty-year normal. "Spring is early this
    year" is a headline; "leaf-out reached this block seven days before its
    normal" is something to act on.

    First bloom is also when the pollen starts. That is a restatement of what
    bloom is, not a pollen forecast — Good Earth has no pollen feed, models
    none, and says nothing about what anyone should do about it.

    **The sap run**, for a block with maple, birch or walnut on it. Sap moves
    on freeze and thaw rather than on warmth: a night below freezing followed
    by a day above it. Counted off this ground's own season record, so it
    costs no extra call. A block with nothing tappable gets no sap section —
    the count would be just as true there and would answer a question nobody
    on that ground asked.

    The trees are read from the block's own record; nothing needs passing.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
    """
    parsed, found = await _block_region(npub, block)

    # "planting", not "crop". The item kind is `planting` everywhere the
    # record is written — `block_item_save` takes it, the ledger reads it, and
    # the Crops page saves it — so asking for "crop" matched nothing and the
    # sap run could never appear however many maples were on the block.
    plants = await _stored_items(npub, found["block_id"], "planting") if found else []

    try:
        return await tree_year_impl(parsed, plants)
    except TreeYearError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("tree_year failed: %s", exc)
        return {"success": False, "error": f"A feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(COMPANIONS_UUID)
async def companions(
    block: Annotated[str, BLOCK_FIELD],
    plant: Annotated[
        str,
        Field(description="Which planting on the block: its ref (item id) or its name. A name several plantings share lists them so you can pass a ref."),
    ],
    kind: Annotated[
        str,
        Field(description="'synergy' — biological companions by cited family rules; 'design' — visually complementary plants from the flower colour, height and bloom months you recorded."),
    ] = "synergy",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Companions for one planting on this block, of one of two kinds.

    **Synergy** reads the planting's family and genus from iNaturalist and
    applies published companion-planting rules — nitrogen fixers beside heavy
    feeders, open flowers that feed the wasps that take aphids, alliums that
    mask a carrot from its fly, walnut and fennel that poison the ground
    beside them, the same family sharing its pests. Every row names its
    mechanism or its tradition and a citation. These rules Good Earth
    publishes rather than computes; it says so in the note.

    **Design** is arithmetic over what you wrote down: a colour opposite on
    the wheel is complementary, beside it analogous, white a foil; a plant in
    a different height band layers; two that bloom in the same months are
    seen together. A planting with no `flower_color` gets the field named
    rather than a guess.

    Candidates are the plantings on this plot, then everything you have grown
    on your other blocks or retired, then a few classic garden examples —
    each row says which. Plantings with no species chosen are listed as
    `unplaced`; a typed name is never guessed into a family.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        plant: The planting's ref or name.
        kind: 'synergy' or 'design'.
    """
    _parsed, found = await _block_region(npub, block)
    if kind not in COMPANION_KINDS:
        return {"success": False, "error": f"kind must be one of {', '.join(COMPANION_KINDS)}",
                "error_code": "invalid_request"}
    here = await _stored_items(npub, found["block_id"], "planting") if found else []
    elsewhere = await _grown_elsewhere(npub, found.get("block_id", "")) if found else []
    # A CompanionsError — a plant not on the block, a planting with no species
    # or no colour — propagates: it is a ValueError the runtime surfaces with
    # its message intact, and raising is what keeps the refusal free.
    try:
        return await companions_impl(plant, kind, here, elsewhere)
    except (biota.BiotaError, sources.UpstreamError, OSError) as exc:
        logger.warning("companions failed: %s", exc)
        return {"success": False, "error": f"A feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


async def _grown_elsewhere(npub: str, block_id: str) -> list[dict[str, Any]]:
    """Every planting the grower has on other blocks or has retired, each
    carrying the block it grew on. What she has grown before is the richest
    companion vocabulary she has, and it is hers."""
    rows: list[dict[str, Any]] = []
    for blk in await block_store.list_blocks(npub, include_retired=True):
        bid = blk.get("block_id") or blk.get("id")
        if not bid:
            continue
        page_no = 0
        while True:
            page = await block_store.list_items(
                npub, bid, "planting", include_retired=True,
                page=page_no, page_size=block_store.MAX_PAGE_SIZE,
            )
            for row in page["items"]:
                if bid == block_id and not row.get("retired"):
                    continue  # the live plot is `here`
                rows.append({**{k: v for k, v in row.items() if k not in ("item_id", "kind", "retired", "source")},
                             "ref": row.get("item_id"), "block_name": blk.get("name")})
            page_no += 1
            if page_no >= int(page.get("pages") or 1):
                break
    return rows


@tool
@runtime.paid_tool(CALENDAR_DATASET_UUID)
async def calendar_dataset(
    block: Annotated[str, BLOCK_FIELD],
    token: Annotated[
        str,
        Field(description="Pass an existing feed's token to REFRESH it in place; omit to create one."),
    ] = "",
    season: Annotated[
        int | None,
        Field(description="Which season to publish. Defaults to this one."),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Compute this block's dated season as a dataset, and store it for publishing.

    Every dated thing this block knows about: crop targets, pest stages,
    wildlife and husbandry dates, the frost record, and your tasks. Returned as
    structured rows — a calendar is one rendering of them, and a caller wanting
    a table or a notification wants the same data.

    An iCalendar rendering is stored alongside under a feed token, which the
    Good Earth site serves at a subscribable URL. Point any iCal or Google
    Calendar client at it and the season appears next to the school run and the
    market stall, which is where a grower will actually see it.

    This is the computed act: it reads the weather feeds and rebuilds
    everything. Pass the same token again to recompute in place — subscribers
    keep their subscription and the events update rather than duplicating.

    Nothing is passed in but the block: what it grows, what it watches for and
    what is due are read from the record. That is what makes a refresh safe —
    while those collections travelled as arguments, nobody could recompute an
    existing feed without knowing what had been handed to it the first time,
    so a refresh silently published a smaller season than the one it replaced.

    Args:
        block: The ground to publish — its id, its name, or an alias.
        token: An existing feed token to refresh in place.
        season: Which season to publish. Defaults to this one.
    """
    parsed, found = await _block_region(npub, block)
    block_id = found["block_id"]
    today = reader_clock.today()
    base_temp = float(found.get("base_temp_f") or 50.0)
    region_name = found.get("name") or "My block"

    async def _items(kind: str) -> list[dict[str, Any]]:
        # Unnamed, the season is not the calendar year: it was, and a hen set
        # on Dec 20 lost her Jan 10 hatch from the feed at midnight. Every row
        # the grower has not removed, less the dated ones from past seasons
        # that would come back as phantoms — see seasons.feed_rows.
        rows = await _all_rows(npub, block_id, kind, season)
        if season is None:
            rows = seasons.feed_rows(kind, rows, gdd.season_start(today, parsed.centroid.lat))
        return [
            {k: v for k, v in row.items() if k not in ("item_id", "kind", "retired", "source")}
            for row in rows
        ]

    try:
        plantings = await _items("planting")
        pests = await _items("pest")
        wildlife_events = await _items("wildlife")
        # Paged through for the same reason as the block's rows: a season with
        # 250 tasks in it must publish 250, not the first page of them.
        todos: list[dict[str, Any]] = []
        page_no = 0
        while True:
            tasks = await task_store.listing(
                npub, block_id, timeframe="season",
                # A named season is the one beginning that year; unnamed, the rolling season
                # around today, so next January's tasks publish in November.
                season_start=gdd.named_season(season, parsed.centroid.lat) if season is not None else None,
                page=page_no, page_size=task_store.MAX_PAGE_SIZE,
            )
            todos.extend(tasks.get("rows") or [])
            page_no += 1
            if page_no >= int(tasks.get("pages") or 1):
                break
    except (block_store.BlockError, task_store.TaskError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except OSError as exc:
        logger.error("calendar_dataset could not read the record: %s", exc)
        return {"success": False, "error": "The record is unreachable right now.",
                "error_code": "persistence_unavailable"}

    # A pest may reference a published model rather than restate it. Those
    # dates come from USA-NPN for this ground, not from the heat curve, so they
    # are resolved before the feed is built and travel as dated events.
    referenced: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []
    try:
        referenced, unresolved = await catalog.resolve_referenced_models(parsed, pests)
    except (biota.BiotaError, OSError) as exc:
        # A forecast that will not answer must not cost the grower the rest of
        # their calendar. Say which models went unresolved and build the rest.
        logger.warning("referenced pest models did not resolve: %s", exc)
        unresolved = [{"pest": str(p.get("pest") or "?"),
                       "reason": f"the published forecast did not answer: {exc}"}
                      for p in pests if str(p.get("model") or "").lower() == "usa-npn"]

    # The wetness models resolve the same way and for the same reason: a stored
    # REFERENCE recomputes each season where a stored date would freeze. They
    # read hours rather than a heat curve, so they are their own call, and a
    # feed that will not answer costs this half of the calendar and no more.
    try:
        wet_events, wet_unresolved = await disease_resolve(parsed, pests)
        referenced = [*referenced, *wet_events]
        unresolved = [*unresolved, *wet_unresolved]
    except (DiseaseWindowError, sources.UpstreamError, OSError) as exc:
        logger.warning("wetness models did not resolve: %s", exc)
        unresolved = [*unresolved, *[
            {"pest": str(p.get("pest") or "?"),
             "reason": f"the hourly record did not answer: {exc}"}
            for p in pests
            if str(p.get("model") or "").lower().replace("-", "_") in DISEASE_MODELS
        ]]

    feed_token = token.strip() or calendar_feed.new_token()
    try:
        built = await calendar_feed.build_feed(
            parsed, region_name, feed_token,
            plantings=plantings, pest_models=pests, wildlife_events=wildlife_events,
            todos=todos, base_temp_f=base_temp, referenced=referenced,
        )
    except (CalendarError, CropError, PestError, WildlifeError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("calendar_subscribe failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}

    try:
        await feed_store.save(
            feed_token, npub, region_name,
            built["ics"], built["total"], built["computed_on"],
        )
    except Exception as exc:  # noqa: BLE001 — persistence is the operator's
        logger.error("calendar feed save failed: %s", exc)
        return {"success": False, "error": "The feed could not be stored.",
                "error_code": "persistence_unavailable"}

    return {
        "success": True,
        "token": feed_token,
        "url": f"{SITE}/calendar/{feed_token}.ics",
        "webcal_url": f"webcal://{SITE_HOST}/calendar/{feed_token}.ics",
        "region_name": region_name or "My block",
        "events": built["events"],
        "entries": built["counts"],
        "total": built["total"],
        # What could not be dated, and why. A grower with forty good rows and
        # one incomplete pest entry gets forty rows published and the one
        # named — rather than a refusal that makes a partially-known season
        # unpublishable, which is most seasons.
        "skipped": built.get("skipped") or [],
        # Models the grower referenced that this ground has no published layer
        # for. Named rather than dropped: "NPN publishes nothing for this here"
        # is an answer, and a silent omission is not.
        "unresolved_models": unresolved,
        "computed_on": built["computed_on"],
        "note": (
            "Subscribe with the webcal link, or paste the https one into "
            "Google Calendar's 'From URL'. Call this tool again with the same "
            "token to recompute against current weather; subscribers update "
            "rather than duplicating."
        ),
    }


@tool
@runtime.paid_tool(CALENDAR_FETCH_UUID)
async def calendar_fetch(
    token: Annotated[str, Field(description="The feed token from calendar_dataset.")],
) -> dict[str, Any]:
    """Read a stored calendar dataset by its feed token.

    This exists for the Good Earth site, which serves the subscribable URL: a
    calendar client speaks HTTP and knows nothing about MCP, JSON-RPC or npub
    proofs, so the site fetches through here and renders the response as
    text/calendar.

    The unguessable token is the credential — there is nowhere in an iCalendar
    subscription to put a proof. Serving is a separate act from computing, and
    every read is counted so the operator can see how hard a feed is worked.
    """
    t = token.strip()
    if not t or len(t) > 64 or not all(c in "0123456789abcdef" for c in t):
        return {"success": False, "error": "Unknown feed.", "error_code": "not_found"}
    try:
        row = await feed_store.load(t)
    except Exception as exc:  # noqa: BLE001
        logger.error("calendar feed read failed: %s", exc)
        return {"success": False, "error": "Temporarily unavailable.",
                "error_code": "persistence_unavailable"}
    if not row:
        return {"success": False, "error": "Unknown feed.", "error_code": "not_found"}

    # Count the read. A failure here must never withhold a calendar the
    # subscriber is entitled to.
    try:
        await feed_store.note_fetch(t)
    except Exception as exc:  # noqa: BLE001
        logger.warning("calendar fetch accounting failed: %s", exc)

    return {
        "success": True,
        "ics": row["ics"],
        "region_name": row.get("region_name"),
        "entry_count": row.get("entry_count"),
        "computed_on": str(row.get("computed_on") or ""),
    }


@tool
@runtime.paid_tool(CALENDAR_LIST_UUID)
async def calendar_list(
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The calendar feeds you have published, and how often each is polled."""
    try:
        rows = await feed_store.list_for(npub)
    except Exception as exc:  # noqa: BLE001
        logger.error("calendar list failed: %s", exc)
        return {"success": False, "error": "Could not read your feeds.",
                "error_code": "persistence_unavailable"}
    return {
        "success": True,
        "feeds": [
            {**r, "url": f"{SITE}/calendar/{r['token']}.ics"} for r in rows
        ],
        "count": len(rows),
    }


@tool
@runtime.paid_tool(CALENDAR_REVOKE_UUID)
async def calendar_revoke(
    token: Annotated[str, Field(description="The feed token to stop publishing.")],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Stop publishing a feed. Subscribers stop receiving updates. Free."""
    try:
        gone = await feed_store.revoke(token.strip(), npub)
    except Exception as exc:  # noqa: BLE001
        logger.error("calendar revoke failed: %s", exc)
        return {"success": False, "error": "Could not revoke that feed.",
                "error_code": "persistence_unavailable"}
    return {
        "success": True,
        "revoked": gone,
        "note": "Revoked." if gone else "No such feed of yours — nothing changed.",
    }


@tool
@runtime.paid_tool(PLANTING_WINDOW_UUID)
async def planting_window(
    block: Annotated[str, BLOCK_FIELD],
    crops: Annotated[
        list[dict[str, Any]],
        Field(
            description=(
                "The crops to date, with your own requirements. Each is "
                '{"crop": "Tomato", "gdd_target": 1300, "base_temp": 50} plus '
                'any of "frost_hardy", "direct_sow", "min_soil_f" (germination '
                'soil temperature) and "start_indoors_weeks". Add '
                '"succession_days" (3–60) to get the succession schedule: a '
                "sowing every that many days from the first day out to the last "
                "that still finishes, each with its typical finish date, its "
                "margin before the median first frost, and whether it lands "
                "after the earliest frost on record."
            ),
        ),
    ],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """When to start seed, when to put it out, and the last day it still finishes.

    Heat requirement answers whether a crop CAN finish here. It says nothing
    about when to start, which is the decision actually made with a seed packet
    in hand in February. This answers three separate questions:

    Start seed indoors — counted back from the day it can go out, for a
    transplanted crop. Out — the earliest the frost record and the soil allow,
    whichever is later; a tender crop waits for the last spring frost, a hardy
    one uses the shoulder before it, a direct sowing waits for the soil, which
    lags the air by weeks. Latest — the last day a sowing still has enough heat
    left to beat the first fall frost, which is what decides whether an August
    succession is worth the seed.

    All from this block's own record rather than a zone map. The requirements
    are yours.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        crops: The crops to date.
    """
    parsed, found = await _block_region(npub, block)

    try:
        answer = await planting_impl(parsed, crops)
        return await _in_grower_units(npub, soil_inputs.sowing(answer, *await kept_soil(npub, found, parsed)))
    except (PlantingWindowError, PlantingError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("planting_window failed: %s", exc)
        return {"success": False, "error": f"A weather feed did not answer: {exc}",
                "error_code": "upstream_unavailable"}


# ---------------------------------------------------------------------------
# Blocks — the grower's saved ground, and what is curated on it
# ---------------------------------------------------------------------------
#
# Appended at the end of the module ON PURPOSE. Inserting a tool between an
# existing `@tool` and its `@runtime.paid_tool` re-binds the orphaned `@tool` to
# the new function and silently unregisters the old one — this repo lost two
# shipped tools that way. New tools go here, at the bottom, always.


@tool
@runtime.paid_tool(FORGET_MY_GROUND_UUID)
async def forget_my_ground(
    confirm: Annotated[
        str,
        Field(
            description=(
                'Must be exactly "FORGET MY GROUND". A phrase rather than a '
                "boolean, because this cannot be undone and confirm=true is "
                "what gets sent by reflex."
            ),
        ),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Delete every block you have here, and everything recorded on them.

    Blocks, crops, plantings, pest models, wildlife watches, field reports,
    tasks, published calendar feeds and the cached weather read for your
    ground. A real delete, not a retirement: every other removal in this
    service keeps the row as history, and this one does not, because a grower
    who asks to be forgotten and is quietly kept has been told something
    untrue. Any calendar feed you published stops resolving at once.

    **You remain a patron.** Your balance and your purchase history are not
    touched — those are the network's ledger rather than this operator's record
    of your farm, and there is no name, email or KYC in this system to forget.
    Sign in again with the same npub and you can start over on new ground.

    Requires proof of the npub, like any call that reads your record. Free:
    charging someone to leave is a toll on the door out.

    Args:
        confirm: The exact phrase "FORGET MY GROUND".
    """
    try:
        forgotten = await forget_everything_impl(npub, confirm)
        await _store_fielddata_connection(npub, {})
        return forgotten
    except ForgetError as exc:
        return {"success": False, "error": str(exc), "error_code": "confirmation_required"}
    except (block_store.BlockError, task_store.TaskError, OSError) as exc:
        logger.warning("forget_my_ground failed: %s", exc)
        return {"success": False, "error": f"The record could not be reached: {exc}",
                "error_code": "upstream_unavailable"}


@tool
@runtime.paid_tool(BLOCK_SAVE_UUID)
async def block_save(
    name: Annotated[
        str,
        Field(description="What you call this ground, e.g. 'North Field'. Unique among your blocks. Omit when passing `blocks`."),
    ] = "",
    geometry: Annotated[
        dict[str, Any] | None,
        Field(description=(
            "Its bounds: a GeoJSON Polygon, or {lat, lon, radius_m}. It may overlap "
            "or sit inside another block — a meadow within the farm around it is "
            "two blocks, each answered for its own ground. Omit when passing `blocks`."
        )),
    ] = None,
    block: Annotated[
        str,
        Field(description="Omit to create. Pass an existing block's id to update it."),
    ] = "",
    aliases: Annotated[
        list[str] | None,
        Field(description=(
            "Other names you call it. Only needed for a name that shares no words "
            "with the saved one — any unambiguous part of the name already works. "
            "Omit to keep the aliases it has; pass [] to clear them."
        )),
    ] = None,
    base_temp: Annotated[
        float,
        Field(description="The base temperature this ground's growing degree days count from."),
    ] = 50.0,
    retired: Annotated[
        bool,
        Field(description="True to retire it. Nothing is deleted — its record stays readable."),
    ] = False,
    groups: Annotated[
        list[str] | None,
        Field(description=(
            "The groups this ground belongs to. A group inside a group is a path: "
            "'North Farm / Orchard' is in 'North Farm' too. "
            "Omit to keep the groups it has; pass [] to clear them."
        )),
    ] = None,
    blocks: Annotated[
        list[dict[str, Any]] | None,
        Field(description=(
            "Several blocks in one call, each {name, geometry, block?, aliases?, "
            "base_temp?, retired?, groups?} — the fields above, per block. Regrouping "
            "many plots is one call. A garden laid out "
            f"as beds is one call, not one per bed. Up to {block_store.MAX_BATCH}; "
            "all are checked before any is saved, and one problem refuses the lot."
        )),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Save a plot of land, so every other tool can work it by name.

    Several at once go in `blocks`: a whole layout in one call, because a
    garden subdivided into beds produces many blocks at once and each one
    should not be its own fare.

    Its area and sample count are measured here from the bounds you give, and
    returned — they are facts about the geometry, so there is nothing for you to
    keep in step.

    Blocks may overlap or nest. A grower who saves the whole farm and then the
    meadow inside it has asked two questions about two pieces of ground, and
    both are right; the overlap is not a drawing error to correct.

    Each saved block carries `permalink`, the web page for that one plot. Store
    it wherever the plot is referred to; it opens only for this npub.
    """
    if blocks is not None:
        return await _save_many_blocks(npub, blocks, single_given=bool(
            name or geometry is not None or block or aliases is not None or retired
            or base_temp != 50.0 or groups is not None
        ))
    if not name or geometry is None:
        raise block_store.BlockError("name and geometry are required, or a list in `blocks`")
    try:
        parsed = parse_region(geometry)
    except RegionError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_region"}

    described = parsed.describe()
    try:
        stored = await block_store.save_block(
            npub, name=name, geometry=geometry, block_id=block,
            aliases=aliases, base_temp_f=base_temp,
            area_ha=round(described.get("area_km2", 0.0) * 100.0, 4),
            retired=retired, groups=groups,
        )
    except OSError as exc:
        logger.error("block_save persistence failed: %s", exc)
        return {
            "success": False,
            "error": "The record is unreachable right now — try again shortly.",
            "error_code": "persistence_unavailable",
        }

    return {"success": True, "block": stored, "region": described}



_BLOCK_FIELDS = {"name", "geometry", "block", "aliases", "base_temp", "retired", "groups"}


async def _save_many_blocks(npub: str, blocks: Any, *, single_given: bool) -> dict[str, Any]:
    """`block_save` with a list: every block checked, then all written together.

    The list is a tool argument, so it is read as adversarial: a list of
    objects, each with only the known fields, each outline parsed. Every
    problem is named by position and the call is refused — raised, so the
    fare is rolled back — before anything is written.
    """
    if single_given:
        raise block_store.BlockError("pass either one block's fields or `blocks`, not both")
    if not isinstance(blocks, list):
        raise block_store.BlockError("`blocks` must be a list")
    if not blocks or len(blocks) > block_store.MAX_BATCH:
        raise block_store.BlockError(f"`blocks` holds 1 to {block_store.MAX_BATCH} blocks")
    specs: list[block_store.BlockSpec] = []
    problems: list[str] = []
    for i, b in enumerate(blocks, start=1):
        if not isinstance(b, dict):
            problems.append(f"block {i}: must be an object")
            continue
        extra = set(b) - _BLOCK_FIELDS
        if extra:
            problems.append(f"block {i}: unknown field(s) {', '.join(sorted(map(str, extra)))}")
            continue
        name, geometry = b.get("name"), b.get("geometry")
        if not isinstance(name, str) or not name.strip():
            problems.append(f"block {i}: needs a name")
            continue
        block_id = b.get("block", "")
        base_temp = b.get("base_temp", 50.0)
        retired = b.get("retired", False)
        aliases = b.get("aliases")
        groups = b.get("groups")
        if not isinstance(block_id, str) or not isinstance(retired, bool) \
                or isinstance(base_temp, bool) or not isinstance(base_temp, (int, float)) \
                or (aliases is not None and not isinstance(aliases, list)) \
                or (groups is not None and not isinstance(groups, list)):
            problems.append(
                f"block {i} ({name!r}): block must be text, base_temp a number, "
                "retired true or false, aliases and groups lists"
            )
            continue
        try:
            parsed = parse_region(geometry)
        except RegionError as exc:
            problems.append(f"block {i} ({name!r}): {exc}")
            continue
        described = parsed.describe()
        specs.append(block_store.BlockSpec(
            name=name, geometry=geometry, block_id=block_id, aliases=aliases,
            base_temp_f=float(base_temp),
            area_ha=round(described.get("area_km2", 0.0) * 100.0, 4),
            retired=retired, groups=groups,
        ))
    if problems:
        raise block_store.BlockError("; ".join(problems) + ". Nothing was saved.")
    try:
        stored = await block_store.save_blocks(npub, specs)
    except OSError as exc:
        logger.error("block_save persistence failed: %s", exc)
        return {
            "success": False,
            "error": "The record is unreachable right now — try again shortly.",
            "error_code": "persistence_unavailable",
        }
    return {"success": True, "blocks": stored, "count": len(stored)}

@tool
@runtime.paid_tool(BLOCK_LIST_UUID)
async def block_list(
    include_retired: Annotated[
        bool,
        Field(description="Include ground you have retired."),
    ] = False,
    group: Annotated[
        str,
        Field(description="Only the ground in this group, or in a group inside it, e.g. 'North Farm'."),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The ground you have saved, with its bounds.

    The blocks themselves and nothing else — what grows on them, what you watch
    for, and what you have seen are their own listing, so this answer stays the
    same size whether you farm one plot or forty.

    A grower who has saved nothing gets the worked example, marked as such, so
    there is always somewhere to stand.

    Blocks can overlap — a meadow drawn inside the farm that contains it is two
    blocks, each answered for its own ground. Read an overlap as intent, not as
    one outline being wrong.

    Each block names its `groups`. A group path like 'North Farm / Orchard'
    sits inside 'North Farm'; `group` lists one group with everything inside it.

    Each block's `permalink` is its page in the web app, to store in another
    system's record. It opens after sign-in, and only for this npub.
    """
    if group:
        group = block_store.clean_group_path(group)
    try:
        blocks = await block_store.list_blocks(npub, include_retired=include_retired)
    except OSError as exc:
        logger.error("block_list persistence failed: %s", exc)
        return {
            "success": False,
            "error": "The record is unreachable right now — try again shortly.",
            "error_code": "persistence_unavailable",
        }

    seeded = not blocks
    if seeded:
        blocks = [dict(block_store.EXAMPLE_BLOCK)]
    elif group:
        blocks = [b for b in blocks if block_store.in_group(b.get("groups") or [], group)]
    return {
        "success": True,
        "blocks": blocks,
        "count": len(blocks),
        "seeded": seeded,
        "note": (
            "This is the worked example — save your own ground and it replaces it."
            if seeded else ""
        ),
    }


#: Item kinds the server writes and a grower does not, with what to use instead.
_SERVER_KEPT_KINDS = {
    "soil_profile": "the soil profile is kept by goodearth_soil_profile from the soil survey, not saved by hand",
    "soil_test": "soil tests are recorded with goodearth_record_soil_test, which checks each figure",
}


@tool
@runtime.paid_tool(BLOCK_ITEM_SAVE_UUID)
async def block_item_save(
    block: Annotated[
        str,
        Field(description="The ground this belongs to — its id, its name, or an alias."),
    ],
    kind: Annotated[
        str,
        Field(description="One of: planting, pest, wildlife, observation, seed."),
    ],
    items: Annotated[
        list[dict[str, Any]] | None,
        Field(
            description=(
                "What to record, as a list. A planting is {crop, gdd_target, set_out}; "
                "a pest is a model as pest_threshold takes it; wildlife is an event as "
                "wildlife_calendar takes it; an observation is {observed_on, tag, note} "
                "plus whatever you saw; a seed lot is {crop, variety, days_to_maturity, "
                "germination_pct, tested_on, packed_for, quantity, unit, source, lot}, "
                "everything but crop optional. Pass item_id to amend something already "
                "recorded."
            )
        ),
    ] = None,
    retire_ids: Annotated[
        list[str] | None,
        Field(description="Ids to retire. They stay readable as history; nothing is deleted."),
    ] = None,
    season: Annotated[
        int | None,
        Field(description=(
            "The season year these belong to. Defaults to the year of each one's "
            "own date. Observations and seed lots belong to no season."
        )),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Record what you grow, watch for, saw, or hold seed for on a plot.

    A whole batch in one call, because an afternoon in the field produces
    several notes at once and each one should not be its own fare.
    """
    # The soil profile is the survey's, kept by goodearth_soil_profile; a row
    # written here would be served as surveyed ground it never surveyed.
    if (kind or "").strip().lower() in _SERVER_KEPT_KINDS:
        raise block_store.BlockError(_SERVER_KEPT_KINDS[(kind or "").strip().lower()])
    try:
        found = await block_store.resolve(npub, block)
        saved = await block_store.save_items(
            npub, found["block_id"], kind, list(items or []), season_year=season,
        )
        retired = await block_store.retire_items(npub, list(retire_ids or []))
    except OSError as exc:
        logger.error("block_item_save persistence failed: %s", exc)
        return {
            "success": False,
            "error": "The record is unreachable right now — try again shortly.",
            "error_code": "persistence_unavailable",
        }

    return {
        "success": True,
        "block_id": found["block_id"],
        "block_name": found.get("name", ""),
        "kind": kind.strip().lower(),
        "saved": saved,
        "saved_count": len(saved),
        "retired_count": retired,
    }


@tool
@runtime.paid_tool(BLOCK_ITEM_LIST_UUID)
async def block_item_list(
    block: Annotated[
        str,
        Field(description="The ground to read — its id, its name, or an alias."),
    ],
    kind: Annotated[
        str,
        Field(description="One of: planting, pest, wildlife, observation, seed."),
    ],
    season: Annotated[
        int | None,
        Field(description="Limit to one season year. Ignored for observations and seed lots."),
    ] = None,
    since: Annotated[
        str,
        Field(description="Only observations on or after this date (YYYY-MM-DD)."),
    ] = "",
    until: Annotated[
        str,
        Field(description="Only observations on or before this date (YYYY-MM-DD)."),
    ] = "",
    as_of: Annotated[
        str,
        Field(
            description=(
                "Read the record as it STOOD on this date (YYYY-MM-DD) — what was "
                "live then, including anything you have retired since."
            )
        ),
    ] = "",
    include_retired: Annotated[
        bool,
        Field(description="Include what you have retired."),
    ] = False,
    search: Annotated[
        str,
        Field(
            description=(
                "Case-insensitive regex over the name and the event, e.g. "
                "'migration' finds both of a bird's. Empty matches everything."
            )
        ),
    ] = "",
    sort_col: Annotated[
        str,
        Field(
            description=(
                "Order by one of: name, event, driver, starts_on, target_gdd, "
                "observed_on, season, created, updated. Omit for the default "
                "order — sightings newest first, everything else by when it "
                "was added."
            )
        ),
    ] = "",
    sort_dir: Annotated[str, Field(description="'asc' or 'desc'.")] = "asc",
    page: Annotated[int, Field(description="Zero-based page number.")] = 0,
    page_size: Annotated[int, Field(description="Rows per page, up to 200.")] = 50,
    include_inside: Annotated[
        bool,
        Field(
            description=(
                "Also read every plot lying inside this one — a bed in a field, "
                "a field in a farm — and say which plot each row is on."
            ),
        ),
    ] = False,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """What you grow, watch for, or saw on a plot — a page at a time.

    `as_of` is how a past season answers: the record as it stood that day,
    rather than as it stands now.

    Sorting and searching happen in the database, over as many rows as the
    block holds rather than the page you are looking at.

    `include_inside` rolls up the plots inside this one (see `_plots_inside`)
    and names them under `inside`; every row carries its own `block_id`.
    """
    try:
        found = await block_store.resolve(npub, block)
        inside = await _plots_inside(npub, found) if include_inside else []
        result = await block_store.list_items(
            npub, found["block_id"], kind, also=[b["block_id"] for b in inside],
            season_year=season, since=since, until=until, as_of=as_of,
            include_retired=include_retired, search=search,
            sort_col=sort_col, sort_dir=sort_dir,
            page=page, page_size=page_size,
        )
    except OSError as exc:
        logger.error("block_item_list persistence failed: %s", exc)
        return {
            "success": False,
            "error": "The record is unreachable right now — try again shortly.",
            "error_code": "persistence_unavailable",
        }

    return {
        "success": True,
        "block_id": found["block_id"],
        "block_name": found.get("name", ""),
        **({"inside": _named(inside)} if include_inside else {}),
        **result,
    }


@tool
@runtime.paid_tool(DISEASE_RISK_UUID)
async def disease_risk(
    block: Annotated[str, BLOCK_FIELD],
    models: Annotated[
        list[dict[str, Any]] | None,
        Field(
            description=(
                "Which published models to run, as a list. Omit for all of "
                'them. Each row names one: {"model": "hutton"} for potato and '
                'tomato late blight, {"model": "botrytis"} for grey mould on '
                'cut flowers, and likewise "mills" (apple scab), "wallin" '
                '(early blight) and "powdery_mildew". Add "ref" to carry a '
                "saved row's id back on the answer. Do NOT invent a model "
                "name — the five are the ones this service runs."
            ),
        ),
    ] = None,
    season: Annotated[
        int | None,
        Field(description="A past season year to count instead of this one. Omit for the season to date."),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Hours of leaf wetness on this ground, and what the disease models make of them.

    Returns the estimated wet hours since the season began, every qualifying
    infection period each model found, which of its criteria were met and which
    were not, and the wet stretch the forecast implies next.

    `storm` carries the barometer's storm signal (as in `almanac`). A
    projected period the falling barometer's window crosses is marked
    `front_due`; the models themselves have no pressure term and are unchanged.

    Degree days are the wrong clock for a fungus. What decides an infection is
    how long the leaf stayed wet and how warm it was while it did, which is why
    a dry August that accumulated heat all month grows no botrytis. A season
    with nothing qualifying is reported as exactly that — risk that is absent is
    as useful to a grower as risk that is present.

    WETNESS IS ESTIMATED, NEVER MEASURED. No feed publishes a leaf wetness
    sensor for arbitrary ground, so it is inferred from modelled humidity and
    rain, and every answer names the estimator and the feed that fed it. That
    matters more here than elsewhere: humidity crosses the 90% line in a step,
    and two feeds a couple of degrees apart on dew point can differ threefold on
    the hours they count.

    Good Earth runs published models against your ground. It does not publish
    plant pathology and it never recommends a treatment — registration is
    jurisdiction-specific and a label rate is law. Take the decision to your
    extension service, whose word counts where this service's does not.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        models: Which models to run. Omit for all five.
        season: A past season year. Omit for the season to date.
    """
    parsed, found = await _block_region(npub, block)

    try:
        answer = await disease_impl(parsed, models, season=season)
        return await _in_grower_units(npub, soil_inputs.disease(answer, *await kept_soil(npub, found, parsed)))
    except (DiseaseWindowError, DiseaseError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("disease_risk failed: %s", exc)
        return {
            "success": False,
            "error": f"A weather feed did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


@tool
@runtime.paid_tool(DRYING_WINDOW_UUID)
async def drying_window(
    block: Annotated[str, BLOCK_FIELD],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """When the dew burns off this ground, the dry days ahead, and the next rain.

    Answers "is it dry enough yet?" for a grower planning to cut flowers, pick,
    mow or make hay. Returns this morning's and tomorrow morning's dew-off hour
    (the first hour the leaves are estimated to stay dry for two hours running),
    the first run of forecast days with no rain, the next hour of rain, and per
    day the rain, wet hours, reference evapotranspiration (FAO-56 ET0) and peak
    vapour-pressure deficit — how hard the air is pulling water out of anything
    wet. Ten days ahead.

    `storm` carries the barometer's storm signal (as in `almanac`), and a day
    the falling barometer's window crosses is marked `front_due`: the dry day
    likeliest to be cut short.

    Not wet is not drying: a still, overcast, humid day wets nothing and dries
    little, which is why ET0 travels with every day. Wetness is ESTIMATED from
    modelled humidity and rain, never measured, as in `disease_risk`.

    Conditions only. Good Earth never says a crop is ready to cut or that hay
    will cure — that depends on the crop, the swath and the field — and it
    publishes no agronomy.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
    """
    parsed, _found = await _block_region(npub, block)

    try:
        return await drying_impl(parsed)
    except DryingWindowError as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("drying_window failed: %s", exc)
        return {
            "success": False,
            "error": f"The forecast did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


@tool
@runtime.paid_tool(BLOCK_TRANSFORM_UUID)
async def block_transform(
    block: Annotated[str, BLOCK_FIELD],
    style: Annotated[
        str,
        Field(description='"organic" (rooms of irregular beds) or "commercial_rows" (parallel beds on a bearing).',
              pattern="^(organic|commercial_rows)$"),
    ],
    variants: Annotated[int, Field(description="How many layouts to propose, 1–5.", ge=1, le=5)] = 3,
    seed: Annotated[int, Field(description="The same seed gives the same layout.", ge=0, le=2**31 - 1)] = 0,
    paths: Annotated[
        dict[str, float] | None,
        Field(description=(
            "Path widths in metres: {perimeter, room, bed}. Defaults 3.0, 3.0 and 1.8 "
            "for organic; rows default to a 0.6 m path between rows."
        )),
    ] = None,
    compactness_min: Annotated[
        float, Field(description="The Polsby-Popper floor a bed must meet, 0.2–0.9.", ge=0.2, le=0.9),
    ] = 0.5,
    edge: Annotated[str, Field(description='"straight", "soft" or "curved" bed edges (organic).',
                               pattern="^(straight|soft|curved)$")] = "soft",
    rooms: Annotated[int, Field(description="Organic: garden rooms, 1–20.", ge=1, le=20)] = 4,
    beds_per_room: Annotated[int, Field(description="Organic: beds in each room, 1–40.", ge=1, le=40)] = 8,
    size_mix: Annotated[
        list[float] | None,
        Field(description="Organic: relative bed sizes dealt across the beds, e.g. [1, 1, 2]."),
    ] = None,
    irregularity: Annotated[float, Field(description="Organic: 0 even, 1 varied.", ge=0, le=1)] = 0.5,
    bearing: Annotated[
        float | None, Field(description="Rows: degrees clockwise from north the rows run along.", ge=0, le=360),
    ] = None,
    bearing_rule: Annotated[
        str, Field(description='Rows, when no bearing: "longest_axis" (fewest turns) or "east_west" (even light).',
                   pattern="^(longest_axis|east_west)$"),
    ] = "longest_axis",
    bed_width_m: Annotated[float, Field(description="Rows: bed width, 0.3–10 m.", ge=0.3, le=10)] = 1.2,
    headland_m: Annotated[float, Field(description="Rows: turning room clear at both ends, 0–30 m.", ge=0, le=30)] = 6.0,
    min_row_length_m: Annotated[
        float, Field(description="Rows: shorter fragments are dropped, 1–200 m.", ge=1, le=200),
    ] = 10.0,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Propose bed layouts inside a plot. Writes nothing.

    Reads the plot's outline and returns `variants` layouts, each with its
    metrics (beds, path share, worst and median compactness, narrowest path,
    and for rows the row-metres, turns and headland share), warnings, a small
    SVG preview, and `accept.blocks`: the exact list to pass to
    goodearth_block_save(blocks=…) to keep it. Blocks already inside the plot
    are retired under a `v1 ` name in that same list, so the old layout stays
    readable and its names are free. The new beds are saved in a group named
    for the plot, inside each group the plot is in. A layout over 100 blocks comes as
    `accept.batches`, saved in order.

    Paths are the space between beds, kept at the width asked for after the
    edges are softened. Below one terrain cell (about 30 m) neighbouring beds
    share a climate sample; the warning says so, because the beds are then
    bookkeeping and the climate answers stay at the plot's scale.
    """
    parsed, found = await _block_region(npub, block)
    ring = ring_of(found.get("geometry") or {})
    params = _layout_params(
        style, paths, size_mix, rooms=rooms, beds_per_room=beds_per_room,
        compactness_min=compactness_min, edge=edge, irregularity=irregularity, bearing=bearing,
        bearing_rule=bearing_rule, bed_width_m=bed_width_m, headland_m=headland_m,
        min_row_length_m=min_row_length_m,
    )
    everyone = await block_store.list_blocks(npub, include_retired=True)
    inside = _blocks_inside(found, everyone)
    out = await asyncio.to_thread(
        layout_transform.propose, found.get("name") or "Plot", ring, params,
        seed=seed, variants=variants, base_temp_f=float(found.get("base_temp_f") or 50.0),
        grid_spacing_m=float(parsed.spacing_m), inside=inside,
        taken_names={(b.get("name") or "").lower() for b in everyone},
        bed_groups=block_store.beds_groups(found.get("name") or "Plot", found.get("groups") or []),
    )
    return {"success": True, "block": found.get("block_id"), "style": style, "seed": seed,
            "replaces": [b["block_id"] for b in inside], "variants": out}


def _layout_params(style: str, paths: Any, size_mix: Any, **kw: Any) -> layout_transform.Params:
    """The layout's settings from the tool's arguments, read as adversarial:
    the declared fields bound the scalars; the two free-form ones are checked
    here, and a bad value refuses the call before any work."""
    lanes = {"perimeter": 3.0, "room": 3.0, "bed": 1.8 if style == "organic" else 0.6}
    if paths is not None and not isinstance(paths, dict):
        raise block_store.BlockError("paths is an object: {perimeter, room, bed} in metres")
    for k, v in (paths or {}).items():
        if k not in lanes or not isinstance(v, (int, float)) or isinstance(v, bool) or not 0.3 <= float(v) <= 20:
            raise block_store.BlockError(f"paths.{k} must be one of perimeter, room, bed, each 0.3–20 m")
        lanes[k] = float(v)
    raw = size_mix if size_mix is not None else [1.0]
    if not isinstance(raw, list) or not 1 <= len(raw) <= 10 or any(
        isinstance(x, bool) or not isinstance(x, (int, float)) or not 0.1 <= float(x) <= 10 for x in raw
    ):
        raise block_store.BlockError("size_mix takes 1–10 relative sizes, each 0.1–10")
    if style == "organic" and kw["rooms"] * kw["beds_per_room"] > block_store.MAX_BATCH * 2:
        raise block_store.BlockError(f"rooms × beds_per_room is at most {block_store.MAX_BATCH * 2}")
    return layout_transform.Params(
        style=style, perimeter=lanes["perimeter"], room_lane=lanes["room"], bed_lane=lanes["bed"],
        compactness_min=kw["compactness_min"], edge=kw["edge"], rooms=kw["rooms"],
        beds_per_room=kw["beds_per_room"], size_mix=[float(x) for x in raw],
        irregularity=kw["irregularity"], bearing=kw["bearing"], bearing_rule=kw["bearing_rule"],
        bed_width=kw["bed_width_m"], headland=kw["headland_m"], min_row_length=kw["min_row_length_m"],
    )


def _blocks_inside(parent: dict[str, Any], blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The grower's live blocks lying within this one: its current layout."""
    outline = Polygon([(lon, lat) for lat, lon in ring_of(parent.get("geometry") or {})])
    if not outline.is_valid:
        outline = outline.buffer(0)
    out = []
    for b in blocks:
        if b.get("block_id") == parent.get("block_id") or b.get("retired"):
            continue
        try:
            ring = ring_of(b.get("geometry") or {})
        except RegionError:
            continue
        poly = Polygon([(lon, lat) for lat, lon in ring])
        if poly.area < outline.area and outline.contains(Point(poly.centroid.x, poly.centroid.y)):
            out.append(b)
    return out


async def _plots_inside(npub: str, found: dict[str, Any]) -> list[dict[str, Any]]:
    """The live plots a roll-up of `found` takes in: every one lying inside it.

    Inside means smaller, with its centre within the outline. Smaller is what
    makes the relation one-way: two overlapping plots of a size can each hold
    the other's centre, and without it each would roll up into the other. A
    bed in a field in a farm is inside the farm as well — the parts of a part
    are parts of the whole — so one test reaches every depth with no walk.

    Read once and tested in memory: a grower's plots are already one query,
    and the test is under a millisecond at a thousand of them.
    """
    if found.get("block_id") == block_store.EXAMPLE_BLOCK_ID:
        return []
    return _blocks_inside(found, await block_store.list_blocks(npub))


def _named(plots: list[dict[str, Any]]) -> list[dict[str, str]]:
    return [{"block_id": b["block_id"], "name": b.get("name", "")} for b in plots]


@tool
@runtime.paid_tool(SUNLIGHT_UUID)
async def sunlight(
    block: Annotated[str, BLOCK_FIELD],
    month: Annotated[
        int | None,
        Field(description="A month, 1–12, or leave it out for all twelve.", ge=1, le=12),
    ] = None,
    panel_tilt_deg: Annotated[
        float | None,
        Field(description="Panel tilt from flat, 0–90. Default: the latitude, no steeper than 40.", ge=0, le=90),
    ] = None,
    panel_azimuth_deg: Annotated[
        float | None,
        Field(description="Panel facing, degrees clockwise from north (180 = south). Default: toward the equator.", ge=0, le=360),
    ] = None,
    point: Annotated[
        str | None,
        Field(description='A spot inside the block as "lat,lon" — adds its card: horizon, sun paths, monthly hours, solar figures.', max_length=64),
    ] = None,
    detail: Annotated[
        str,
        Field(description='"summary" (default) or "grid": every cell\'s numbers, packed for a map overlay.', pattern="^(summary|grid)$"),
    ] = "summary",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """How many hours of direct sun each part of this ground gets, month by month — and what a panel would make.

    Rasterises the block at 2–20 m and, from every cell, casts the sky line
    of the ground to 20 km and the trees within 250 m — from the Copernicus
    terrain model and the Meta/WRI 1 m canopy map, both global — then counts
    the ten-minute steps on the 15th of each month when the sun stands above
    that line. Reports per month the share of the block in full sun (6 h or
    more), part shade (3–6 h) and full shade (under 3 h), the median hours
    and the spread, and the sunniest and shadiest spots with their
    coordinates. Bare deciduous crowns pass half the beam; a month is in leaf
    when the block's own normals say so.

    The first call on a block casts its horizon, which takes some seconds;
    later calls read it. The horizon is recast when the block is redrawn.

    `solar` is a screening estimate for a fixed panel array at the given
    tilt and facing: open-sky and shaded kWh per kW installed per year
    (median, p10, p90 across the block), solar access (shaded ÷ open-sky,
    the shade-report figure), the monthly open-sky yield, and the best
    place for panels with its coordinates. A typical year averaged from ten
    years of the ERA5 archive, the isotropic sky model, a performance ratio
    of 0.80. Not a site survey.

    `kw_prices` is what an array there would cost and earn, read live and
    never stored in this code: `install` is DOE's PV system cost benchmark
    (residential, commercial and utility $/W dc, modeled market price, and
    the upkeep in $/kW a year, with its quarter) and `sell` is EIA's latest residential retail price for the
    block's state in ¢/kWh (with its month) — the operator's EIA key makes the
    second possible, and without one its `reasons.sell` says so.
    `array_w_per_m2` (a 0.40 ground-coverage ratio of 220 W/m² modules) and
    `tiers` turn a footprint into kW and pick the benchmark row. Sunlight ×
    footprint × these is the arithmetic the web page does on a spot.

    Measurements and classes only — the nursery-label definitions — never
    what to plant. Trees cut or grown since the canopy imagery are not seen;
    `sources` gives its date. Buildings are not modelled.

    The block's own field reports correct that. Save an observation of kind
    `sunlight` with goodearth_block_item_save — `{"kind": "sunlight",
    "observed_on": "2026-06-14", "from": "09:00", "to": "14:00", "light":
    "sun", "lat": 44.26, "lon": -72.58}` — and once three reports agree on a
    spot, its hours and its light, that spot's horizon moves: a sun report
    lowers the sky line where the sun was seen, a shade report raises the
    tree line. `calibration` in the answer accounts for every report.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        month: One month (1–12), or all twelve when left out.
        panel_tilt_deg: Panel tilt from flat; default min(|latitude|, 40).
        panel_azimuth_deg: Panel facing, clockwise from north; default 180 north of the equator, 0 south of it.
        point: "lat,lon" inside the block for one spot's card.
        detail: "summary" or "grid" (per-cell rasters, base64-packed, for the map).
    """
    parsed, found = await _block_region(npub, block)
    reports = await _stored_items(npub, found["block_id"], "observation")
    # The operator's key, read here and handed down; it reaches no log, no
    # answer and no error message.
    keys = await runtime.load_credentials(["eia_api_key"])

    try:
        return await sunlight_impl(
            parsed, ring_of(found.get("geometry") or {}),
            month=month, panel_tilt_deg=panel_tilt_deg, panel_azimuth_deg=panel_azimuth_deg,
            point=point, detail=detail, reports=reports, eia_key=keys.get("eia_api_key", ""),
        )
    except (SunlightError, RegionError) as exc:
        return {"success": False, "error": str(exc), "error_code": "invalid_request"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("sunlight failed: %s", exc)
        return {
            "success": False,
            "error": f"A map did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


# ---------------------------------------------------------------------------
# A plot's station, read from FieldData
# ---------------------------------------------------------------------------

_FIELDDATA_SERVICE = "fielddata-connection"
_NEARBY_STATION_KM = 50.0
# vendor:lat:lon:short_id, FieldData's form of a chosen station.
_STATION_CHOICE = re.compile(r"[a-z_]+:-?\d+:-?\d+:[0-9A-Za-z]+")


async def _load_fielddata_connection(npub: str) -> dict[str, str] | None:
    creds, situation = await runtime.load_patron_session(npub, service=_FIELDDATA_SERVICE)
    if situation:
        raise fielddata_client.FieldDataError("Your FieldData connection could not be read just now. Try again shortly.")
    return creds


async def _store_fielddata_connection(npub: str, tokens: dict[str, str]) -> bool:
    return await runtime.store_patron_session(npub, tokens, service=_FIELDDATA_SERVICE)


fielddata = fielddata_client.FieldData(_load_fielddata_connection, _store_fielddata_connection)


def _named_npub(npub: str) -> str:
    if not npub:
        raise ValueError("npub is required.")
    return npub


async def _plot_station_rows(npub: str, block_id: str) -> list[dict[str, Any]]:
    return (await block_store.list_items(npub, block_id, "station", page_size=block_store.MAX_PAGE_SIZE))["items"]


_MPH_PER_MPS = 2.23694


def _station_wind(readings: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The station's wind in the words and marks the forecast cards use."""
    quantity = {r.get("sensor_kind"): r.get("quantity") for r in readings}
    speed, direction = quantity.get("wind_speed"), quantity.get("wind_direction")
    if speed is None and direction is None:
        return None
    return describe_wind(None if speed is None else speed * _MPH_PER_MPS, direction)


def _station_of(rows: list[dict[str, Any]]) -> dict[str, str] | None:
    if not rows:
        return None
    return {"station_id": str(rows[0].get("station_id") or ""), "name": str(rows[0].get("name") or "")}


@tool
@runtime.paid_tool(FIELDDATA_CONNECT_UUID)
async def fielddata_connect(npub: PatronNpub = "") -> dict[str, Any]:
    """Send the Nostr message that lets Good Earth read your stations at FieldData.

    Reply to it, then call fielddata_connect_finish once with the phrase returned here.
    """
    return {"success": True, **await fielddata.connect(_named_npub(npub))}


@tool
@runtime.paid_tool(FIELDDATA_CONNECT_FINISH_UUID)
async def fielddata_connect_finish(
    phrase: Annotated[str, Field(description="The phrase fielddata_connect returned.", max_length=200)],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Collect your reply to the FieldData message. Call it once, after you have replied."""
    await fielddata.finish_connect(_named_npub(npub), phrase)
    return {"success": True}


@tool
@runtime.paid_tool(FIELDDATA_STATIONS_UUID)
async def fielddata_stations(
    block: Annotated[
        str,
        Field(description="A plot: also find the stations whose owners publish them near it.", max_length=200),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The stations you track at FieldData, to choose one for a plot with plot_station.

    Given a plot, this also answers where it is and the published stations near it.
    Pass a nearby station's `choice` to plot_station to track it and use it.
    """
    who = _named_npub(npub)
    place: dict[str, Any] | None = None
    if block:
        region, found = await _block_region(who, block)
        place = {"name": found.get("name"), "latitude": region.centroid.lat, "longitude": region.centroid.lon}
    answer = await fielddata.call(who, "list_stations")
    out: dict[str, Any] = {
        "success": True,
        "stations": [
            {k: s.get(k) for k in ("station_id", "name", "latitude", "longitude")}
            for s in answer.get("stations") or []
        ],
    }
    if place:
        near = await fielddata.call(who, "nearby_stations", {
            "latitude": place["latitude"], "longitude": place["longitude"], "radius_km": _NEARBY_STATION_KM,
        })
        out["place"] = place
        out["nearby"] = [
            {k: s.get(k) for k in ("station_id", "name", "latitude", "longitude", "distance_km", "choice")}
            for s in near.get("stations") or []
        ]
    return out


async def _track_at_fielddata(npub: str, choice: str) -> None:
    """Add a published station to the patron's stations at FieldData, so it can be read."""
    if not _STATION_CHOICE.fullmatch(choice):
        raise ValueError("That is not a station choice from fielddata_stations.")
    answer = await fielddata.call(npub, "get_my_properties")
    saved = next((p.get("value") for p in answer.get("properties") or [] if p.get("name") == "chosen_stations"), [])
    saved = saved if isinstance(saved, list) else []
    if choice not in saved:
        await fielddata.call(npub, "set_my_property", {"name": "chosen_stations", "value": json.dumps([*saved, choice])})


@tool
@runtime.paid_tool(PLOT_STATION_UUID)
async def plot_station(
    block: Annotated[str, Field(description="The plot: its id, its name, or an alias.")],
    station_id: Annotated[
        str | None,
        Field(description="Omit to see the plot's station; empty to clear it; an id to set it.", max_length=80),
    ] = None,
    name: Annotated[str, Field(description="The station's name, as fielddata_stations gave it.", max_length=120)] = "",
    choice: Annotated[
        str,
        Field(description="A nearby station's `choice` from fielddata_stations, to track it at FieldData.", max_length=120),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """See, set or clear the one FieldData station a plot reads its conditions from."""
    found = await block_store.resolve(_named_npub(npub), block)
    rows = await _plot_station_rows(npub, found["block_id"])
    if station_id is None:
        return {"success": True, "station": _station_of(rows)}
    wanted = station_id.strip()
    if wanted and choice:
        await _track_at_fielddata(npub, choice)
    await block_store.retire_items(npub, [str(r["item_id"]) for r in rows])
    if not wanted:
        return {"success": True, "station": None}
    await block_store.save_items(npub, found["block_id"], "station", [
        {"item_id": f"st-{uuid.uuid4().hex[:16]}", "station_id": wanted, "name": name.strip() or wanted},
    ])
    return {"success": True, "station": {"station_id": wanted, "name": name.strip() or wanted}}


@tool
@runtime.paid_tool(PLOT_CONDITIONS_UUID)
async def plot_conditions(
    block: Annotated[str, Field(description="The plot: its id, its name, or an alias.")],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """What the plot's chosen FieldData station reports right now, named by station.

    Readings are as FieldData gives them: SI units and UTC.
    `observed_at` is the station's newest sample; `read_at` is when Good Earth asked FieldData.
    """
    found = await block_store.resolve(_named_npub(npub), block)
    station = _station_of(await _plot_station_rows(npub, found["block_id"]))
    if station is None:
        raise ValueError(f"{found.get('name', 'This plot')} has no station. Choose one with plot_station.")
    answer = await fielddata.call(npub, "current", {"station": station["station_id"]})
    read_at = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    readings = answer.get("readings") or []
    out = {
        "success": True,
        "block_id": found["block_id"],
        "station": station,
        "readings": readings,
        "wind": _station_wind(readings),
        "observed_at": max((str(r.get("observed_at") or "") for r in readings), default=""),
        "read_at": read_at,
        "source": "FieldData",
    }
    owner = _named_npub(npub)
    return await _in_grower_units(owner, soil_inputs.probe(out, *await kept_soil(owner, found)))


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


@tool
@runtime.paid_tool(WATER_BALANCE_UUID)
async def water_balance(
    block: Annotated[str, BLOCK_FIELD],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Rain against what the air pulls out of this ground, and how wet the soil is.

    Answers "is this ground getting dry?". Per day for the last 14 days and the
    next 7: rain, reference evapotranspiration (FAO-56 ET0, mm — what a short
    grass crop would give up to the air), their difference, and the running
    balance from the first day. `today.balance_mm` below zero means the air has
    taken more than the sky gave over the fortnight; `ahead.balance_change_mm`
    is where the coming week takes it.

    Also the weather model's soil moisture (m³ of water per m³ of soil) per day
    and at this hour, in two depths: `topsoil` (0–9 cm, where a seed sits) and
    `root_zone` (9–81 cm), with the root zone's change over the past week.

    Neither is measured on the ground: the balance knows nothing of this soil's
    texture, runoff or drainage, and the model's soil sits on a grid kilometres
    wide, read at the block's centre. A station's soil probe, where the plot
    has one, is read with `plot_conditions`. Good Earth never says to irrigate.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
    """
    parsed, found = await _block_region(npub, block)

    try:
        answer = await water_impl(parsed)
        site, why = await kept_soil(npub, found, parsed)
        system = await _unit_system(npub) if site else soil_units.METRIC
        return soil_units.soil_block(soil_inputs.water(answer, site, why, system=system), system)
    except WaterWindowError as exc:
        return {"success": False, "error": str(exc), "error_code": "upstream_unreadable"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("water_balance failed: %s", exc)
        return {
            "success": False,
            "error": f"The forecast did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


@tool
@runtime.paid_tool(HEAT_FOR_DAYS_UUID)
async def heat_for_days(
    block: Annotated[str, BLOCK_FIELD],
    days_to_maturity: Annotated[
        int,
        Field(
            description=(
                "The seed packet's days to maturity, 14–365. Counted from the day "
                "the packet counts from: transplanting for a started crop, "
                "sowing for a direct-sown one."
            ),
        ),
    ],
    set_out: Annotated[
        str,
        Field(
            description=(
                "YYYY-MM-DD the planting went in, or will. Omit to count from this "
                "plot's typical last spring frost."
            ),
        ),
    ] = "",
    base_temp: Annotated[
        float | None,
        Field(description="Base temperature in °F, 20–80. Omit for the plot's own."),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The heat target a seed packet's days to maturity hold on this plot.

    Almost nobody publishes a growing-degree-day target for a cultivar, and a
    made-up one quietly wrecks every date the ledger gives. Days to maturity are
    on nearly every packet. This sums this plot's typical heat for each
    calendar day, over the last ten years, across that many days from the
    set-out — the heat target those days hold here.

    An estimate, labelled as one: the packet's days were counted where the
    breeder grew it, and a grower's own count from a season here beats it.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        days_to_maturity: The packet's days, 14–365.
        set_out: When it went in, or will. Omit for the typical last frost.
        base_temp: Base temperature in °F. Omit for the plot's own.
    """
    # Every refusal RAISES. `paid_tool` refunds the fare only on an exception —
    # a returned failure keeps it — and surfaces a ValueError's own words.
    days = _days_to_maturity(days_to_maturity)
    out_on = _set_out_day(set_out)
    parsed, found = await _block_region(npub, block)
    base = float(base_temp) if base_temp is not None else float(found.get("base_temp_f") or 50.0)
    if not 20.0 <= base <= 80.0:
        raise PlantingError("base_temp must be between 20 and 80 °F")
    try:
        return await heat_for_days_impl(parsed, days, base, out_on)
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("heat_for_days failed: %s", exc)
        raise PlantingWindowError(f"A weather feed did not answer: {exc}") from exc


def _days_to_maturity(raw: Any) -> int:
    """A packet's days, as a whole number in range. A bool is not a count."""
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or raw != int(raw):
        raise PlantingError("days_to_maturity must be a whole number of days")
    days = int(raw)
    if not planting.MIN_DAYS_TO_MATURITY <= days <= planting.MAX_DAYS_TO_MATURITY:
        raise PlantingError(
            f"days_to_maturity must be {planting.MIN_DAYS_TO_MATURITY}–"
            f"{planting.MAX_DAYS_TO_MATURITY}, got {days}"
        )
    return days


def _set_out_day(raw: str) -> date | None:
    if not raw:
        return None
    try:
        return date.fromisoformat(raw)
    except (TypeError, ValueError) as exc:
        raise PlantingError(f"set_out must be YYYY-MM-DD, got {raw!r}") from exc


@tool
@runtime.paid_tool(PLANT_PROFILE_UUID)
async def plant_profile(
    block: Annotated[str, BLOCK_FIELD],
    taxon_id: Annotated[
        int,
        Field(description="The iNaturalist taxon id the grower picked. 0 when they only typed a name."),
    ] = 0,
    scientific_name: Annotated[str, Field(description="The binomial, e.g. 'Cucurbita pepo'.")] = "",
    common_name: Annotated[str, Field(description="The common name, e.g. 'American pumpkin'.")] = "",
    text: Annotated[
        str,
        Field(description="What the grower typed, when they picked nothing — 'punkin' is fine."),
    ] = "",
    set_out: Annotated[
        str,
        Field(description="YYYY-MM-DD it went in, or will. Omit to count from the typical last frost."),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Look a plant up, so the grower never has to: its heat target on this plot and how it grows.

    A grower picks "American pumpkin", or types "punkin", and gets back what the
    planting form asks for: the GDD target on THIS plot and its base, height,
    flower colour, bloom months, whether it shrugs off a light frost, and for a
    tree its chill hours and hardiness — each from the sources named.

    An LLM with web search reads extension services and seed houses; every
    field it returns is checked, and one it was unsure of comes back absent.
    The profile is a species fact, kept once for every grower, so most calls
    read it rather than look it up. The heat target is this plot's: a
    published figure at its own base when a source states one, otherwise the
    typical days to maturity summed over this ground's typical heat.

    Args:
        block: The plot to fit it to — its id, its name, or an alias.
        taxon_id: iNaturalist's taxon id, when the grower picked one.
        scientific_name: The binomial.
        common_name: The common name.
        text: What the grower typed, when they picked nothing.
        set_out: When it went in. Omit for the typical last frost.
    """
    # Every refusal raises, so `paid_tool` refunds the fare (see heat_for_days).
    if isinstance(taxon_id, bool) or not isinstance(taxon_id, int) or not 0 <= taxon_id < 10**9:
        raise ProfileError("taxon_id must be iNaturalist's whole-number id, or 0")
    names = {k: (v or "").strip() for k, v in
             {"scientific_name": scientific_name, "common_name": common_name, "text": text}.items()}
    if any(len(v) > 120 for v in names.values()):
        raise ProfileError("a plant's name is at most 120 characters")
    if not (taxon_id or any(names.values())):
        raise ProfileError("name the plant: a taxon id, a scientific or common name, or what was typed")
    out_on = _set_out_day(set_out)
    parsed, found = await _block_region(npub, block)
    # The operator's key, read here and handed down; it reaches no log, no
    # answer and no error message.
    keys = await runtime.load_credentials(["llm_api_key", "brave_search_api_key"])
    try:
        return await plant_profile_impl(
            parsed, api_key=keys.get("llm_api_key", ""),
            edit_model=await runtime.operator_property("reference_edit_model"),
            edit_effort=await runtime.operator_property("reference_edit_effort"),
            search_model=await runtime.operator_property("reference_search_model"),
            search_key=keys.get("brave_search_api_key", ""),
            plot_base_f=float(found.get("base_temp_f") or 50.0),
            taxon_id=taxon_id or None, out_on=out_on, scientific_name=names["scientific_name"],
            common_name=names["common_name"], text=names["text"],
        )
    except (httpx.HTTPError, OSError) as exc:
        logger.warning("plant_profile failed: %s", type(exc).__name__)
        raise ProfileError("The plant reference did not answer; nothing was charged.") from exc


@tool
@runtime.paid_tool(REFERENCE_REFRESH_UUID)
async def reference_refresh(
    key: Annotated[
        str,
        Field(description=(
            "The kept answer to let go of, as plant_profile or life_cycle returned "
            "it in `key` — e.g. 'profile:taxon:76541'."
        )),
    ],
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Let one kept reference answer go, so the next ask looks it up afresh.

    For a plant profile or a life cycle that came back wrong. Restricted to
    the operator. Nothing is looked up here: the next ask does that, and keeps
    the new answer.

    Args:
        key: The answer's key, as its lookup returned it.
    """
    key = (key or "").strip().lower()
    if not reference_store.KEY.match(key):
        raise ProfileError("key must be one a lookup returned, e.g. 'profile:taxon:76541'")
    return {"success": True, "key": key, "dropped": await reference_store.drop(key)}


@tool
@runtime.paid_tool(LIFE_CYCLE_UUID)
async def life_cycle(
    block: Annotated[str, BLOCK_FIELD],
    subject: Annotated[
        str,
        Field(description="What it is: 'plant', 'pest', 'animal' or 'fungus'."),
    ],
    taxon_id: Annotated[
        int,
        Field(description="The iNaturalist taxon id the grower picked. 0 when they only typed a name."),
    ] = 0,
    scientific_name: Annotated[str, Field(description="The binomial, e.g. 'Buteo jamaicensis'.")] = "",
    common_name: Annotated[str, Field(description="The common name, e.g. 'Red-tailed Hawk'.")] = "",
    text: Annotated[
        str,
        Field(description="What the grower typed, when they picked nothing."),
    ] = "",
    set_out: Annotated[
        str,
        Field(description="A plant's YYYY-MM-DD set-out. Omit to count from the typical last frost."),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Every event a grower can track for a subject, and when each falls on this plot.

    A grower picks a subject and gets its year as a short story plus a list of
    events — a pumpkin's emergence, first flowers and harvest; a hawk's
    courtship, laying, hatching and first flight — each with what times it, a
    one-line summary, its source, whether it is one of the few most growers
    watch (`key`), and its typical date on THIS plot (`on_this_plot`).

    Each event is already in the shape its record stores, so the chosen ones
    save as they are: a plant's as the planting's `stages` (heat from set-out),
    a pest's heat stages as its `stages` with `base_temp_f`, and an animal's,
    a fungus's and a pest's other events as one wildlife item each (heat,
    daylight, calendar, condition or moon).

    Looked up once per subject — per 5° band of latitude for an animal or a
    fungus, whose calendar dates move with it — and kept for every grower.

    Args:
        block: The plot to date the events on — its id, its name, or an alias.
        subject: plant, pest, animal or fungus.
        taxon_id: iNaturalist's taxon id, when the grower picked one.
        scientific_name: The binomial.
        common_name: The common name.
        text: What the grower typed, when they picked nothing.
        set_out: A plant's set-out. Omit for the typical last frost.
    """
    # Every refusal raises, so `paid_tool` refunds the fare.
    kind = (subject or "").strip().lower()
    if kind not in LIFE_CYCLE_SUBJECTS:
        raise LifeCycleError(f"subject must be one of {', '.join(LIFE_CYCLE_SUBJECTS)}")
    if isinstance(taxon_id, bool) or not isinstance(taxon_id, int) or not 0 <= taxon_id < 10**9:
        raise LifeCycleError("taxon_id must be iNaturalist's whole-number id, or 0")
    names = {k: (v or "").strip() for k, v in
             {"scientific_name": scientific_name, "common_name": common_name, "text": text}.items()}
    if any(len(v) > 120 for v in names.values()):
        raise LifeCycleError("a name is at most 120 characters")
    if not (taxon_id or any(names.values())):
        raise LifeCycleError("name the subject: a taxon id, a scientific or common name, or what was typed")
    out_on = _set_out_day(set_out)
    parsed, found = await _block_region(npub, block)
    # The operator's key, read here and handed down; it reaches no log, no
    # answer and no error message.
    keys = await runtime.load_credentials(["llm_api_key", "brave_search_api_key"])
    try:
        return await life_cycle_impl(
            parsed, api_key=keys.get("llm_api_key", ""),
            edit_model=await runtime.operator_property("reference_edit_model"),
            edit_effort=await runtime.operator_property("reference_edit_effort"),
            search_model=await runtime.operator_property("reference_search_model"), subject=kind,
            search_key=keys.get("brave_search_api_key", ""),
            taxon_id=taxon_id or None, plot_base_f=float(found.get("base_temp_f") or 50.0),
            out_on=out_on, scientific_name=names["scientific_name"],
            common_name=names["common_name"], text=names["text"],
        )
    except (httpx.HTTPError, OSError) as exc:
        logger.warning("life_cycle failed: %s", type(exc).__name__)
        raise LifeCycleError("The reference did not answer; nothing was charged.") from exc


@tool
@runtime.paid_tool(SOIL_PROFILE_UUID)
async def soil_profile(
    block: Annotated[str, BLOCK_FIELD],
    refresh: Annotated[
        bool,
        Field(description=(
            "Ask the source again instead of serving the kept profile. Taken at most "
            "once every 30 days for a block whose centre has not moved."
        )),
    ] = False,
    units: Annotated[
        str,
        Field(description=(
            '"US" (inches, lb/ft³) or "metric" (cm, mm, g/cm³). Leave it out for the '
            "grower's own units preference."
        )),
    ] = "",
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """The soil under this ground, by depth, and where every number came from.

    Answers "what soil is this?". Six GlobalSoilMap depth bands (0–5, 5–15,
    15–30, 30–60, 60–100, 100–200 cm), each with sand, silt and clay (% by
    mass), the USDA texture class, pH in water, organic carbon (%), bulk
    density (g/cm³), CEC (cmol(+)/kg), coarse fragments (% by volume),
    available water capacity (cm³/cm³) and total nitrogen (g/kg). For the
    whole column: drainage class, hydrologic group, depth to a restrictive
    layer (cm) and the water the first metre holds between field capacity and
    wilting point (`awc_root_zone_mm`).

    From the USDA NRCS soil survey (SSURGO) where it maps the block's centre —
    `coverage: "surveyed"`, the dominant component of the map unit. Where the
    survey has no map unit (outside the US, or a gap), from ISRIC SoilGrids —
    its REST service, or the same maps from its WCS map server when REST does
    not answer; `sources` names which — `coverage: "modeled"`: a 250 m model, not measured on this ground, with a
    5–95% range on each value. Open water or rock is the survey's answer, not
    a gap, and gets no model in its place.

    Every value is `{value, source, derived, p05, p95, as_of, reason}`; a null
    always says why. The profile is kept on the block and asked again only
    when the block's centre moves, or on `refresh` once 30 days have passed.

    Figures come back in the grower's units preference, or in `units`. The
    figures above are the metric ones; in US units depths are inches and the
    root zone's water is inches of water, with the keys renamed to match
    (`top_in`, `restrictive_depth_in`, `awc_root_zone_in`), and bulk density is
    lb/ft³. `unit_system` and the `units` map say which. Band labels stay in cm
    because they name the GlobalSoilMap bands.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        refresh: Ask the source again rather than serve the kept profile.
        units: "US" or "metric"; leave it out for the grower's preference.
    """
    system = await _unit_system(npub, units)
    parsed, found = await _block_region(npub, block)
    try:
        return soil_units.profile(
            await soil_profile_impl(npub, parsed, found, refresh=bool(refresh)), system)
    except SoilProfileWindowError as exc:
        return {"success": False, "error": str(exc), "error_code": "upstream_unreadable"}
    except (sources.UpstreamError, OSError) as exc:
        logger.warning("soil_profile failed: %s", exc)
        return {
            "success": False,
            "error": f"The soil source did not answer: {exc}",
            "error_code": "upstream_unavailable",
        }


def _lab_figure(name: str) -> Any:
    return Field(description=name)


@tool
@runtime.paid_tool(RECORD_SOIL_TEST_UUID)
async def record_soil_test(
    block: Annotated[str, BLOCK_FIELD],
    tested_on: Annotated[str, Field(description="YYYY-MM-DD the sample was taken.")] = "",
    depth_cm: Annotated[
        float | None,
        Field(description="How deep the sample went from the surface, in cm (e.g. 15 for a 0–15 cm core; 6 in is 15 cm)."),
    ] = None,
    ph: Annotated[float | None, _lab_figure("pH in water, 3–11.")] = None,
    om_pct: Annotated[float | None, _lab_figure("Organic matter, % by weight, 0–100.")] = None,
    p_ppm: Annotated[float | None, _lab_figure("Phosphorus, mg/kg (ppm), as the lab reported it, 0–2000.")] = None,
    k_ppm: Annotated[float | None, _lab_figure("Potassium, mg/kg (ppm), 0–5000.")] = None,
    cec: Annotated[float | None, _lab_figure("Cation exchange capacity, cmol(+)/kg (= meq/100 g), 0–400.")] = None,
    nitrate_ppm: Annotated[float | None, _lab_figure("Nitrate, mg/kg (ppm), 0–1000.")] = None,
    test_id: Annotated[
        str,
        Field(description="The id of a test already recorded on this block, to correct it or retire it."),
    ] = "",
    retire: Annotated[
        bool,
        Field(description="Retire `test_id` instead of saving. It stays readable as history."),
    ] = False,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Record a lab soil test for this ground, or correct or retire one.

    A test is what THIS ground measured on the day it was sampled, so it
    outranks the survey: `soil_profile` lays the latest result of each metric
    over the depth bands the sample covers (a band counts when at least half
    of it lies within `depth_cm`), marked `source: "measured"`. Organic matter
    is shown as organic carbon (OM ÷ 1.724). P, K and nitrate are in neither
    soil source and are reported beside the bands, flagged stale after 3 years
    (P, K) or 30 days (nitrate).

    Every figure is optional but at least one is needed. A figure out of its
    honest range is refused, and nothing is charged. The depth is given in cm
    as labs report it; the reply gives it back in the grower's units
    (`depth_in` for US units) and says which in `unit_system`.

    Args:
        block: The ground the sample came from — its id, its name, or an alias.
        tested_on: The day the sample was taken.
        depth_cm: The sampled depth from the surface, in cm.
        test_id: An existing test to correct (with new figures) or retire.
        retire: Retire `test_id` rather than save.
    """
    from goodearth_mcp import soil_profile as sp

    found = await block_store.resolve(npub, block)
    block_id = found["block_id"]
    if block_id == block_store.EXAMPLE_BLOCK_ID:
        raise block_store.BlockError("the worked example keeps no records — save your own block first")
    tid = (test_id or "").strip()
    try:
        if tid:
            live = await block_store.list_items(npub, block_id, "soil_test", page_size=block_store.MAX_PAGE_SIZE)
            if tid not in {i.get("item_id") for i in live.get("items") or []}:
                raise block_store.BlockError(f"there is no live soil test {tid!r} on {found.get('name') or block!r}")
        if retire:
            if not tid:
                raise block_store.BlockError("name the test to retire with test_id")
            retired = await block_store.retire_items(npub, [tid])
            return {"success": True, "block_id": block_id, "block_name": found.get("name", ""),
                    "test_id": tid, "retired_count": retired}

        figures = {"ph": ph, "om_pct": om_pct, "p_ppm": p_ppm, "k_ppm": k_ppm,
                   "cec": cec, "nitrate_ppm": nitrate_ppm}
        item = {"tested_on": tested_on, "depth_cm": depth_cm,
                **{k: v for k, v in figures.items() if v is not None},
                **({"item_id": tid} if tid else {})}
        saved = await block_store.save_items(npub, block_id, "soil_test", [item])
    except OSError as exc:
        logger.error("record_soil_test persistence failed: %s", exc)
        return {
            "success": False,
            "error": "The record is unreachable right now — try again shortly.",
            "error_code": "persistence_unavailable",
        }

    today = datetime.now(UTC).date().isoformat()
    day = str(tested_on)[:10]
    recorded = {k: v for k, v in figures.items() if v is not None}
    return soil_units.test_answer({
        "success": True,
        "block_id": block_id,
        "block_name": found.get("name", ""),
        "test_id": saved[0],
        "tested_on": day,
        "depth_cm": depth_cm,
        "recorded": recorded,
        "bands_covered": [f"{t}-{b}cm" for t, b in sp.bands_covered(float(depth_cm or 0))],
        "stale": {m: sp.is_stale(m, day, today) for m in recorded if m in sp.STALE_AFTER_DAYS},
        "note": (
            "Recorded. goodearth_soil_profile now shows these results in place of the survey "
            "for the bands this sample covers."
        ),
    }, await _unit_system(npub))


@tool
@runtime.paid_tool(TERRAIN_VIEW_UUID)
async def terrain_view(
    block: Annotated[str, BLOCK_FIELD],
    page: Annotated[int, Field(description="Zero-based page of low spots.")] = 0,
    page_size: Annotated[int, Field(description="Low spots per page, up to 100.")] = 20,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Lidar terrain of this block: elevation, slope, hillshade, contours and low spots.

    The source is chosen by location: Vermont VCGI 2023 QL1 at 0.35 m, then
    USGS 3DEP 1 m, then 3DEP 1/3 arc-second, then Copernicus GLO-30. A source
    that is down fails the call. A coarser source is used only when the better
    one has no coverage here.

    Low spots are depression capacity, not storm ponding. The grid is capped
    near 1,000,000 cells; a larger window is resampled and `cell_m` says so.
    `mesh` is a coarse copy of the heights (at most 96 cells a side, row-major,
    null outside the plot) for drawing the block in 3D. Each low spot's
    `row`/`col` is on the full grid; mesh cell = grid cell // `mesh.step`.
    Every result says Survey before digging.

    Args:
        block: The ground to answer for — its id, its name, or an alias.
        page: Zero-based page of low spots.
        page_size: Low spots per page.
    """
    from goodearth_mcp.terrain_sources import TerrainSourceError
    from goodearth_mcp.terrain_view import TerrainViewError
    from goodearth_mcp.terrain_view import build_view as terrain_view_impl

    parsed, found = await _block_region(npub, block)
    geometry = found.get("geometry") if isinstance(found.get("geometry"), dict) else None
    try:
        answer = await asyncio.to_thread(
            terrain_view_impl, parsed, geometry, page=page, page_size=page_size,
        )
    except (TerrainSourceError, TerrainViewError) as exc:
        raise ValueError(str(exc)) from exc
    answer["block_id"] = found["block_id"]
    answer["block_name"] = found.get("name", "")
    return answer


@tool
@runtime.paid_tool(PARCEL_OUTLINE_UUID)
async def parcel_outline(
    address: Annotated[str, Field(description="A street address, with town and state when known.")] = "",
    parcel_id: Annotated[str, Field(description="A parcel id, such as a Vermont SPAN.")] = "",
    owner: Annotated[str, Field(description="Owner name, used with town.")] = "",
    town: Annotated[str, Field(description="Town or city.")] = "",
    state: Annotated[str, Field(description="Two-letter state code, when the description does not name one.")] = "",
    description: Annotated[str, Field(description="A free-text address, parcel id, or owner and town. Used when the separate fields are empty.")] = "",
    page: Annotated[int, Field(description="Zero-based page number.")] = 0,
    page_size: Annotated[int, Field(description="Candidates per page, up to 100.")] = 20,
    boundary: Annotated[
        dict[str, Any] | None,
        Field(description="A GeoJSON Polygon drawn by the caller. Used only when no free parcel source covers the place."),
    ] = None,
    npub: PatronNpub = "",
) -> dict[str, Any]:
    """Public parcel candidates for an address, a parcel id, or an owner and town.

    Covers Vermont (SPAN joined to the grand list, plus property transfers),
    New Hampshire, Massachusetts, Maine, Connecticut, New York, North Carolina,
    Florida, Wisconsin and Washington, with the Census geocoder for addresses.
    Saving a candidate as the block boundary is a separate block_save, whose
    answer carries the plot's `permalink`.

    A lookup that finds no match is a completed lookup and is charged. A source
    outage raises and the fare is refunded. Where no free source covers the
    place, pass a drawn `boundary` and it is returned labelled user-drawn.

    Args:
        address: Street address.
        parcel_id: Parcel identifier.
        owner: Owner name.
        town: Town.
        state: Two-letter state.
        description: Free-text query when the fields above are empty.
        page: Zero-based page.
        page_size: Rows per page.
        boundary: Optional drawn polygon.
    """
    from goodearth_mcp.parcels.outline import parcel_outline as outline_impl

    _named_npub(npub)
    return await outline_impl(
        address=address, parcel_id=parcel_id, owner=owner, town=town, state=state,
        description=description, page=page, page_size=page_size, boundary=boundary,
    )


def main() -> None:
    """Main entry point for the server."""
    from tollbooth import validate_operator_tools

    missing = validate_operator_tools(mcp, "goodearth")
    if missing:
        import sys

        print(f"⚠ Missing base-catalog tools: {', '.join(missing)}", file=sys.stderr)
    mcp.run()


if __name__ == "__main__":
    main()
