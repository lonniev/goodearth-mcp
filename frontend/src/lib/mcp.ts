/**
 * Good Earth's own tools, called through @tollbooth-dpyc/web.
 *
 * The client core is the package's: the one MCP connection, the npub/proof
 * envelope (a fresh kind-27235 inline proof when this tab holds a session key,
 * else the cached DM proof), the proof-bounce signal, the identity storage and
 * the standard tools (balance, top-up, statement, price, profile). What stays
 * here is Good Earth's alone:
 *
 *   - the field outbox: a grower's write made without signal waits in
 *     `outbox.ts` and is sent when the signal returns;
 *   - `TOOL_ID`, the frozen UUIDs this operator prices its tools under;
 *   - the domain tools and their result types.
 */

import type { TerrainMesh } from "./terrain3d.ts";
import type { StationReading } from "./stationNow.ts";
import type { SunPath, WireGrid } from "./sunGrid.ts";
import type { CompanionsResult, Kind } from "./companions.ts";
import type { PlantingStage } from "./plantings.ts";
import { nearbyArgs } from "./wire";
import { tr } from "../i18n/index.ts";
import { viewerZone } from "./zone.ts";
import { callLine, resultLine } from "./debugSummary";
import {
  callTool as callOperator,
  checkPrice,
  debugPush,
  getStoredNpub,
  toolName,
} from "@tollbooth-dpyc/web";
import {
  QUEUEABLE, enqueue, flush, waiting, waitsForSignal, type FlushResult,
} from "./outbox";

// ─── callTool, with the field outbox in front of it ──────────────────────

/// `replay` is the outbox sending what waited. It must fail rather than queue
/// itself a second time.
async function callTool<T = unknown>(
  tool: string,
  args: Record<string, unknown> = {},
  opts: { replay?: boolean } = {},
): Promise<T> {
  // A field write with no signal waits in the outbox instead of failing.
  // It also waits behind anything already waiting: sent straight away, it
  // would land first and then be overwritten by an older edit of the same
  // row when that one is replayed.
  const queueable = QUEUEABLE.has(tool) && !opts.replay;
  const npub = getStoredNpub();
  if (queueable && npub && (browserOnline() === false || waiting(npub).length > 0)) {
    const q = queue(tool, args, npub);
    if (browserOnline() !== false) void flushOutbox();
    return q as T;
  }

  // The package is quiet for these tools (see debugSummary.ts): the log gets
  // the call and its outcome from here, never the farm's location.
  const name = toolName(tool);
  debugPush("call", callLine(name, args));
  try {
    const answer = await callOperator<T>(tool, args);
    const { failed, message } = resultLine(name, answer);
    debugPush(failed ? "error" : "result", message);
    return answer;
  } catch (e) {
    // The package's own errors already open with the tool's name.
    const why = String(e instanceof Error ? e.message : e);
    debugPush("error", (why.startsWith(`${name}:`) ? why : `${name}: ${why}`).slice(0, 220));
    if (!opts.replay && npub && waitsForSignal(tool, e)) return queue(tool, args, npub) as T;
    throw e;
  }
}

/// What the browser believes. `undefined` where there is no browser.
function browserOnline(): boolean | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.onLine;
}

/// Put a field write in the outbox and answer as the server would have, marked
/// `queued` so a view can draw the row as waiting rather than reload a list it
/// cannot reach.
function queue(tool: string, args: Record<string, unknown>, npub: string) {
  enqueue(npub, tool, args);
  debugPush("call", `${toolName(tool)} waits for signal`);
  const items = (args.items as Record<string, unknown>[] | undefined) ?? [];
  return {
    success: true, queued: true,
    ...(typeof args.task_id === "string" ? { id: args.task_id } : {}),
    ...(items.length ? { saved: items.map((i) => String(i.item_id)) } : {}),
  };
}

/// Send what waited for signal, as whoever is signed in now. Safe to call as
/// often as anything likes: one drain runs at a time.
export function flushOutbox(): Promise<FlushResult> {
  return flush(getStoredNpub(), (tool, args) => callTool(tool, args, { replay: true }));
}

/// A row's id, made here rather than by the server, so that a write replayed
/// after a dropped reply updates the row it made instead of making another.
function mintId(prefix: string): string {
  const r = globalThis.crypto?.getRandomValues?.(new Uint32Array(2)) ?? [Math.random() * 2 ** 32, 0];
  return `${prefix}-${Date.now().toString(36)}-${[...r].map((n) => Math.floor(n).toString(36)).join("")}`;
}

// ─── Pricing ─────────────────────────────────────────────────────────────

/// Frozen tool UUIDs, mirroring src/goodearth_mcp/server.py. check_price is
/// keyed by tool_id, not by name — a capability can be renamed without
/// orphaning its pricing row, which is the whole point of freezing the UUID.
export const TOOL_ID: Record<string, string> = {
  goodearth_gdd_season_curve: "886ebfd6-dde4-5297-9145-2154caefb943",
  goodearth_disease_risk: "b12c4ed8-c3cd-5a14-8e4b-a9fa344b7096",
  goodearth_region_climate_bundle: "2a6cda20-40e0-5aea-8b3a-3f8310937f05",
  goodearth_frost_window: "2b611018-f61d-5d72-bc8e-27abb605b669",
  goodearth_dli_curve: "b111cfd0-1bef-5cf4-907c-37bbf8d2d96a",
  goodearth_water_balance: "c4ec3643-1e8b-59bc-a239-82353c4a0f52",
  goodearth_soil_temp_projection: "03764cdc-c9d9-5396-9eb1-9b7f56da08f6",
  goodearth_crop_gdd_status: "a8f72831-77df-57d4-9e6a-dcf81b06832e",
  goodearth_finish_before_frost: "b5f11328-8d8f-58db-ba89-11f8cbcc3314",
  goodearth_pest_threshold: "79463a63-2076-5376-a357-673c4adb33f0",
  goodearth_calibration: "2e7c72db-e886-53be-b948-bcc97a57986d",
  goodearth_companions: "0bfd5920-12fa-5cff-aefb-466d9c0e2fd0",
  goodearth_sunlight: "64b04d3a-134c-5c42-85f6-e5a97eb3322d",
  goodearth_soil_profile: "ec8312b1-3c48-5ce8-bb59-aa0db5e9d912",
  goodearth_record_soil_test: "3e5606a7-092b-56c1-bd04-656e73f1455b",
  goodearth_terrain_view: "6d4bd377-4d93-5747-9d4d-370cc874670e",
  goodearth_parcel_outline: "66d18d6f-ba0d-5b9b-807e-99fc479ea25c",
};

/// The fare for one of this operator's tools, by its runtime name. Null when
/// unreadable; the caller shows the answer without a price rather than
/// inventing one.
export function priceOf(runtimeName: string): Promise<number | null> {
  return checkPrice(TOOL_ID[runtimeName] ?? runtimeName);
}

// ─── Good Earth domain tools (paid) ──────────────────────────────────────

/** Either shape a region may take. The SPA's drawing layer emits the first;
 *  a saved Favourite pin emits the second. */
export type Region =
  | { type: "Polygon"; coordinates: number[][][] }
  | { lat: number; lon: number; radius_m: number };

export interface Spread {
  min: number;
  mean: number;
  max: number;
  spread: number;
  n: number;
}

export interface RegionDescription {
  kind: "polygon" | "circle";
  sample_count: number;
  grid_spacing_m: number;
  area_km2: number;
  centroid: { lat: number; lon: number };
  bbox: { min_lat: number; min_lon: number; max_lat: number; max_lon: number };
}

export interface SeasonCurveResult {
  success: boolean;
  error?: string;
  error_code?: string;
  base_temp_f: number;
  season_start: string;
  as_of: string;
  region: RegionDescription;
  accumulated_gdd: Spread | null;
  across_region: {
    note: string;
    terrain_correction: "applied" | "unavailable";
    terrain_note?: string;
    archive_cells_fetched: number;
  };
  curve: { dates: string[]; cumulative_mean: number[] };
  normals: {
    span_years: number;
    band: { min: number; mean: number; max: number }[];
    today: { min: number; mean: number; max: number } | null;
    ahead_of_normal_gdd: number | null;
    note: string;
  } | null;
  forecast: { dates: string[]; cumulative: number[]; resolution_m: number; note: string } | null;
  projection: { days: number; cumulative: number[]; note: string } | null;
  /// This ground's typical heat for each day from tomorrow to Dec 31 — where
  /// a planting set out past the projection finds its heat. Absent from a
  /// server older than the web app, which deploys first.
  typical?: { dates: string[]; daily: number[]; span_years: number; note: string } | null;
  sources: { name: string; role: string; resolution_m: number; as_of?: string }[];
}

/// Season-to-date growing degree days across a region, with the spread that
/// distinguishes a bench from a hollow on the same block.
export async function gddSeasonCurve(
  block: string,
  baseTemp = 50,
): Promise<SeasonCurveResult> {
  return callTool<SeasonCurveResult>("gdd_season_curve", { block, base_temp: baseTemp,
  });
}

export type FrostLevel = "clear" | "frost_watch" | "frost_likely" | "hard_freeze";

export interface FrostNight {
  date: string;
  level: FrostLevel;
  forecast_low_f: number;
  low_ground_f: number;
  drainage_applied_f: number;
  wind_mph: number | null;
  cloud_pct: number | null;
  dew_point_f: number | null;
  /// The day's high — the temperature that decides whether anything flies.
  high_f: number | null;
  reason: string;
}

export interface SnowDates {
  median: string;
  earliest: string;
  latest: string;
  seasons_with_snow: number;
  seasons_on_record: number;
  by_season: string[];
}

export interface FrostWindowResult {
  success: boolean;
  error?: string;
  error_code?: string;
  as_of: string;
  region: RegionDescription;
  first_frost: {
    median: string;
    earliest: string;
    latest: string;
    years_on_record: number;
    note: string;
    /// The day this season began: the middle of the stretch of the year
    /// this ground's record never frosted.
    season_starts?: string;
  } | null;
  days_to_median_first_frost: number | null;
  /// True when this ground's record never froze: there is no first frost.
  frost_free?: boolean;
  /// This season up to yesterday; null when nothing has been observed yet.
  this_season: {
    first_frost: string | null;
    through: string;
    /// With no frost yet: when the record's seasons still frost-free by now
    /// went on to frost. No dates when none of them was.
    given_none_yet?: { median?: string; earliest?: string; latest?: string; seasons: number; of: number };
  } | null;
  across_region: {
    coldest_ground_offset_f: number;
    elevation_range_m: number | null;
    terrain_correction: "applied" | "unavailable";
    terrain_note?: string;
    note: string;
  };
  nights: FrostNight[];
  worst_night: FrostNight | null;
  thresholds_f: { frost: number; watch: number; hard_freeze: number };
  /// The next last and first snow due here; null when the record is silent.
  snow?: {
    snow_free: boolean;
    last: { measurable: SnowDates | null; plowable: SnowDates | null } | null;
    first: { measurable: SnowDates | null; plowable: SnowDates | null } | null;
    thresholds_in: { measurable: number; plowable: number };
    note: string;
  } | null;
  sources: { name: string; role: string; resolution_m: number; as_of?: string }[];
}

/// When frost normally arrives on this ground, and whether it is coming this
/// week — assessed for the region's COLDEST ground, not its average.
export async function frostWindow(block: string): Promise<FrostWindowResult> {
  return callTool<FrostWindowResult>("frost_window", { block });
}


export interface SunlightMonth {
  month: number;
  leaf_on: boolean;
  share: { full_sun: number; part_shade: number; full_shade: number };
  median_hours: number;
  p10_hours: number;
  p90_hours: number;
  sunniest: { lat: number; lon: number; hours: number };
  shadiest: { lat: number; lon: number; hours: number };
}

export interface SunlightSolar {
  panel: { tilt_deg: number; azimuth_deg: number; fixed: boolean };
  open_sky_kwh_per_kwp_year: number;
  kwh_per_kwp_year: { median: number; p10: number; p90: number };
  solar_access_pct: { median: number; p10: number; p90: number };
  monthly_open_sky_kwh_per_kwp: number[];
  best_point: { lat: number; lon: number; kwh_per_kwp_year: number; solar_access_pct: number; monthly_kwh_per_kwp: number[] };
  performance_ratio: number;
  radiation_years: number;
  estimate: string;
}

/// What an array there would cost and earn — read live by the operator from
/// DOE's cost benchmark and EIA's retail price, never pasted into the app.
/// A feed that did not answer is null with its reason.
export interface SunlightKwPrices {
  place: { country_code: string; state_id: string | null; state_name: string | null } | null;
  sell: { cents_per_kwh: number; sector: string; period: string; state_id: string; source: string } | null;
  install: {
    residential_usd_per_w: number; commercial_usd_per_w: number; utility_usd_per_w: number;
    /// Upkeep, $ per kW a year, from the same table.
    residential_om_usd_per_kw_year: number; commercial_om_usd_per_kw_year: number; utility_om_usd_per_kw_year: number;
    quarter: string; basis: string; source: string;
  } | null;
  reasons: { sell?: string; install?: string };
  /// Watts of array per square metre of ground: a 0.40 ground-coverage ratio of 220 W/m² modules.
  array_w_per_m2: number;
  tiers: { residential_max_kw: number; commercial_max_kw: number };
  as_of: string;
}

export interface SunlightResult {
  success: boolean;
  error?: string;
  error_code?: string;
  as_of: string;
  light: {
    months: SunlightMonth[];
    open_sky_hours: Record<string, number>;
    leaf_on_months: number[];
    leaf_off_months: number[];
  };
  solar: SunlightSolar | null;
  kw_prices: SunlightKwPrices | null;
  grid?: WireGrid;
  sun_paths?: SunPath;
  horizon: "computed" | "cached";
  note: string;
  sources: { name: string; role: string; resolution_m: number; observed?: string | null; as_of?: string }[];
}

/// Hours of direct sun each part of a block gets, month by month, and what a
/// fixed panel would make there. `grid` asks for every cell, packed for the
/// map; the first call on a block casts its horizon and takes some seconds.
export async function sunlight(
  block: string,
  opts: { detail?: "summary" | "grid"; tilt?: number; azimuth?: number } = {},
): Promise<SunlightResult> {
  return callTool<SunlightResult>("sunlight", {
    block,
    ...(opts.detail ? { detail: opts.detail } : {}),
    ...(opts.tilt !== undefined ? { panel_tilt_deg: opts.tilt } : {}),
    ...(opts.azimuth !== undefined ? { panel_azimuth_deg: opts.azimuth } : {}),
  });
}


export interface PlantingStatus {
  /// The saved planting this row is about. Carried through the arithmetic
  /// untouched, so two successions of one crop are never confused.
  ref?: string;
  crop: string;
  set_out: string;
  days_since_set_out?: number;
  gdd_target: number;
  gdd_accumulated?: number;
  gdd_remaining?: number;
  progress?: number;
  recent_rate_gdd_per_day?: number;
  projected_date: string | null;
  state: "past_target" | "on_pace" | "stalled" | "not_yet_planted";
  base_temp_f?: number;
  /// The stages the grower tracks, each with whether the heat has reached it
  /// and when it is due at the recent rate.
  stages?: (PlantingStage & { reached: boolean; projected_date: string | null })[];
  note: string;
  finish: {
    verdict: "finished" | "finishes" | "wont_finish" | "unknown";
    projected_date?: string;
    median_frost?: string;
    margin_days?: number;
    at_risk_of_early_frost?: boolean;
    gdd_shortfall?: number | null;
    note: string;
  };
}

export interface CropLedgerResult {
  success: boolean;
  error?: string;
  error_code?: string;
  as_of: string;
  region: RegionDescription;
  first_frost: { median: string; earliest: string; latest: string; years_on_record: number } | null;
  plantings: PlantingStatus[];
  /// On the record but with nothing to count from — no set-out, no heat
  /// target, or neither. A perennial is the ordinary case: an apple tree has
  /// no heat target anyone counts. These must still be SHOWN, or the grower's
  /// own choices are invisible on the page that is supposed to list them.
  untracked?: {
    crop: string; reason: string; missing?: string[]; ref?: string;
    /// A tree, not an annual with fields missing — so the row can be marked
    /// as a different kind of thing rather than as an incomplete one.
    perennial?: boolean;
  }[];
  wont_finish: string[];
  summary: string;
  note: string;
}

/// Where every planting on a block stands. One call answers the whole ledger —
/// the season curve and frost record are shared across plantings server-side.
export async function cropGddStatus(
  block: string,
  plantings: {
    crop: string; gdd_target?: number; set_out?: string; base_temp?: number;
    perennial?: boolean; chill_hours?: number; hardy_to_f?: number; ref?: string;
    stages?: PlantingStage[];
  }[],
  baseTemp = 50,
): Promise<CropLedgerResult> {
  return callTool<CropLedgerResult>("crop_gdd_status", { block, plantings, base_temp: baseTemp,
  });
}


// ─── Soil window ─────────────────────────────────────────────────────────

export interface SoilWindowResult extends SoilAddition {
  success: boolean;
  error?: string;
  as_of: string;
  band: { key: string; label: string };
  threshold_f: number;
  direction: "cooling" | "warming";
  current_soil_f: number | null;
  near_term: {
    days: { date: string; soil_f: number | null }[];
    crossing_date: string | null;
    note: string;
  } | null;
  typical: { median: string; earliest: string; latest: string; years_on_record: number } | null;
  days_to_typical_crossing: number | null;
  note: string;
  sources?: { name: string; role: string; resolution_m?: number; as_of?: string }[];
}

/// One published disease model's verdict on this ground.
///
/// `at_risk` is about NOW — a qualifying period inside the recent window, or
/// one the forecast implies. `season_count` is the whole season and is a
/// different question: twenty periods since January says nothing about
/// whether to cut flowers this afternoon.
export interface DiseaseVerdict {
  model: string;
  disease: string;
  about: { name: string; disease: string; crops: string[]; citation: string; asks: string };
  risk: string;
  at_risk: boolean;
  recent: boolean;
  recent_window_days: number;
  season_count: number;
  /// Every qualifying period of the season, oldest first, as dates. Absent
  /// from answers cached before it was added.
  season_periods?: { from: string; to: string; forecast: boolean }[];
  last_period: { from?: string; to?: string; start?: string; end?: string; days?: number } | null;
  /// `front_due`: a falling barometer's window crosses this projected period.
  next_period: {
    from?: string; to?: string; start?: string; end?: string; days?: number; front_due?: boolean;
  } | null;
  /// One sentence about today, computed server-side so every caller says the
  /// same thing about the same weather.
  now: string;
  explain: string;
  /// Wallin only: the season's accrual is its own fact, separate from `at_risk`.
  at_decision_point?: boolean;
  severity_total?: number;
  ref?: string;
}

/// The barometer and the storm it implies — the same block on the almanac, the
/// drying line and the disease answer. Pressures are hPa on the wire.
export interface StormSignal {
  now_hpa: number;
  /// This hour on the block's own clock.
  at: string;
  tendency: {
    change_3h_hpa: number;
    direction: "rising" | "falling" | "steady";
    rate: "" | "slowly" | "quickly" | "very rapidly";
    /// "falling quickly" — the Met Office's words for the three-hour change.
    words: string;
  } | null;
  change_24h_hpa: number | null;
  level: "none" | "unsettled" | "storm likely" | "severe";
  worst: { at: string; fall_3h_hpa: number; change_24h_hpa: number | null } | null;
  /// The hours the barometer is falling fast, block-local, when there are any.
  window: { from: string; to: string } | null;
  reason: string;
  horizon_h: number;
  note: string;
}

export interface DiseaseRiskResult extends SoilAddition {
  success: boolean;
  error?: string;
  as_of: string;
  season_from: string;
  region: RegionDescription;
  wetness: {
    hours: number;
    hours_read: number;
    hours_missing: number;
    first: string | null;
    last: string | null;
    wet_hours: number;
    humid_hours: number;
    forecast_from: string | null;
    forecast_note?: string;
    /// Never measured. The estimator names itself so the page can say so.
    estimator: { name: string; measured: boolean; wet_when: string; why_estimated: string };
  };
  diseases: DiseaseVerdict[];
  skipped: { name: string; reason: string }[];
  summary: string;
  note: string;
  /// Null when the barometer did not answer.
  storm?: StormSignal | null;
  sources: { name: string; role: string; resolution_m: number; as_of?: string }[];
}

export interface DewOff {
  state: "dry" | "clears" | "wet" | "unknown";
  /// The feed's local hour, "YYYY-MM-DDTHH:00", when state is "clears".
  at: string | null;
}

export interface DryDay {
  date: string;
  /// Null when the feed did not fill the day — never read as dry.
  dry: boolean | null;
  rain_mm: number;
  rain_hours: number;
  wet_hours: number;
  et0_mm: number | null;
  vpd_max_kpa: number | null;
  /// A falling barometer's window crosses this day: the dry day likeliest cut short.
  front_due?: boolean;
}

export interface DryingWindowResult {
  success: boolean;
  error?: string;
  error_code?: string;
  as_of: string;
  /// This hour on the block's own clock — the line reads against it, not the device's.
  now: string;
  today: { date: string; dew_off: DewOff };
  tomorrow: { date: string; dew_off: DewOff };
  dry_run: { start: string; end: string; days: number; strongest: string | null } | null;
  next_rain: { at: string; mm: number } | null;
  days: DryDay[];
  note: string;
  /// Null when the barometer did not answer.
  storm?: StormSignal | null;
  sources: { name: string; role: string; resolution_m: number; as_of?: string }[];
}

export interface WaterDay {
  date: string;
  /// Null when the feed left the day empty; the balance carries over it.
  rain_mm: number | null;
  et0_mm: number | null;
  net_mm: number | null;
  /// The running tally from the first day, in mm.
  balance_mm: number;
  forecast: boolean;
  /// The model's volumetric water, m³/m³: 0–9 cm and 9–81 cm.
  topsoil: number | null;
  root_zone: number | null;
}

export interface WaterBalanceResult extends SoilAddition {
  success: boolean;
  error?: string;
  error_code?: string;
  as_of: string;
  days: WaterDay[];
  today: {
    date: string; since: string; balance_mm: number; rain_mm: number; et0_mm: number;
    topsoil: number | null; root_zone: number | null; root_zone_week_change: number | null;
  };
  ahead: { until: string; rain_mm: number; et0_mm: number; balance_change_mm: number };
  note: string;
  sources: { name: string; role: string; resolution_m: number; as_of?: string }[];
}

/// Rain against what the air pulls out of this ground, and the model's soil moisture.
export async function waterBalance(block: string): Promise<WaterBalanceResult> {
  return callTool<WaterBalanceResult>("water_balance", { block });
}

export interface TerrainEnvelope {
  value: number | null;
  source: string;
  derived: boolean;
  p05: number | null;
  p95: number | null;
  as_of: string | null;
  reason: string | null;
}

export interface TerrainViewResult {
  success: boolean;
  error?: string;
  elevation_m: TerrainEnvelope;
  elevation_min_m: TerrainEnvelope;
  elevation_max_m: TerrainEnvelope;
  relief_m: TerrainEnvelope;
  slope_deg: TerrainEnvelope;
  cell_m: number;
  native_resolution_m: number;
  /// The full grid the pictures and the low spots' row/col are on.
  rows?: number;
  cols?: number;
  layers: { terrain: { source: string; resolution_m: number; grade: string } };
  feeds: { name: string; role: string; resolution_m: number; attribution: string; license: string }[];
  grade: string;
  note: string;
  caveat: string;
  hillshade_png: string;
  contour_png: string;
  low_spots: {
    /// `row`/`col`: the low spot's centre on the full grid, in cells.
    items: { cells: number; capacity_m3: number; max_depth_m: number; kind: string; row?: number; col?: number }[];
    total: number;
    page: number;
    page_size: number;
    pages: number;
    label: string;
  };
  as_of: string;
  /// A coarse copy of the heights for the 3D cutaway. Views kept before it existed have none.
  mesh?: TerrainMesh;
  block_id?: string;
  block_name?: string;
}

/// Lidar terrain of one block. Charged when it answers; a source outage raises.
export async function terrainView(block: string, page = 0, pageSize = 20): Promise<TerrainViewResult> {
  return callTool<TerrainViewResult>("terrain_view", { block, page, page_size: pageSize });
}

export interface ParcelCandidate {
  candidate_id?: string;
  parcel_id?: string;
  address?: string;
  town?: string;
  owner?: string;
  acreage?: number | null;
  assessed_land?: number | null;
  assessed_total?: number | null;
  assessed_year?: number | null;
  deed_book?: string;
  deed_page?: string;
  land_use?: string;
  source_name?: string;
  label?: string;
  geometry?: { type: string; coordinates: number[][][] } | null;
}

export interface ParcelOutlineResult {
  success: boolean;
  status?: string;
  message?: string;
  error?: string;
  total: number;
  page: number;
  page_size: number;
  pages: number;
  rows: ParcelCandidate[];
  fallback?: string;
  caveat?: string;
}

/// Public parcel candidates. A miss is a completed lookup and is charged.
export async function parcelOutline(args: {
  description?: string;
  address?: string;
  parcel_id?: string;
  owner?: string;
  town?: string;
  state?: string;
  page?: number;
  page_size?: number;
  boundary?: Region;
}): Promise<ParcelOutlineResult> {
  return callTool<ParcelOutlineResult>("parcel_outline", args);
}

/// What the plot's kept soil profile added to a weather tool's answer. Absent
/// or `used: false` (with why) when no profile was kept or it did not apply.
export interface SoilAddition {
  soil?: {
    used: boolean;
    reason?: string;
    note?: string;
    caution?: string;
    pct_full?: number;
    days_to_empty?: number | null;
    /// The figures below come in the grower's units preference: the `_mm`
    /// key in metric, the `_in` key in US units. `unit_system` says which.
    awc_root_zone_mm?: number | null;
    awc_root_zone_in?: number | null;
    hydrologic_group?: string | null;
    drainage_class?: string | null;
    unit_system?: "US" | "metric";
  };
  /// True when the soil changed what the answer says.
  soil_adjusted?: boolean;
}

/// One soil figure and where it came from. A null value always says why.
export interface SoilValue<T = number> {
  value: T | null;
  source: "surveyed" | "modeled" | "measured" | "none";
  derived: boolean;
  p05: number | null;
  p95: number | null;
  as_of: string | null;
  reason: string | null;
}

export interface SoilBand {
  top_cm: number;
  bottom_cm: number;
  label: string;
  covered_cm?: number;
  sand_pct: SoilValue;
  silt_pct: SoilValue;
  clay_pct: SoilValue;
  texture_class: SoilValue<string>;
  ph_h2o: SoilValue;
  organic_carbon_pct: SoilValue;
  bulk_density: SoilValue;
  cec: SoilValue;
  coarse_fragments_pct: SoilValue;
  awc: SoilValue;
  total_n: SoilValue;
}

export interface SoilLabValue extends SoilValue { stale: boolean }

export interface SoilProfileResult {
  success: boolean;
  error?: string;
  error_code?: string;
  block_id: string;
  as_of: string | null;
  fetched_at: string | null;
  coverage: "surveyed" | "modeled" | "none";
  source: "ssurgo" | "soilgrids" | null;
  components: { name: string; pct: number | null; major: boolean }[];
  bands: SoilBand[];
  column: {
    component: { name: string; pct: number | null } | null;
    drainage_class: SoilValue<string>;
    hydrologic_group: SoilValue<string>;
    restrictive_depth_cm: SoilValue;
    restrictive_kind: SoilValue<string>;
    awc_root_zone_mm: SoilValue;
    lab?: { p_ppm: SoilLabValue; k_ppm: SoilLabValue; nitrate_ppm: SoilLabValue };
  };
  tests_applied: { test_id: string; tested_on: string; depth_cm: number | null; metrics: string[]; bands: string[] }[];
  cached: boolean;
  next_refresh_on: string | null;
  note: string;
  sources: { name: string; role: string; resolution_m: number; citation?: string; license?: string }[];
}

/// The soil under this ground by depth: surveyed where the USDA maps it,
/// modelled where it does not, and the grower's own lab tests over both.
/// Always asked in metric: the page converts for its own units toggle, so the
/// grower's stored preference (which the tool follows by default for agents)
/// must not convert it a second time.
export async function soilProfile(block: string, refresh = false): Promise<SoilProfileResult> {
  return callTool<SoilProfileResult>(
    "soil_profile", refresh ? { block, refresh, units: "metric" } : { block, units: "metric" },
  );
}

export interface SoilTestInput {
  tested_on: string;
  depth_cm: number;
  ph?: number;
  om_pct?: number;
  p_ppm?: number;
  k_ppm?: number;
  cec?: number;
  nitrate_ppm?: number;
}

/// Record a lab soil test for this ground. Throws with the server's reason on a refusal.
export async function recordSoilTest(block: string, test: SoilTestInput): Promise<{ test_id: string; bands_covered: string[] }> {
  return answered(await callTool<{ success: boolean; error?: string; test_id: string; bands_covered: string[] }>(
    "record_soil_test", { block, ...test },
  ));
}

/// When the dew burns off this ground, the dry days ahead, and the next rain.
export async function dryingWindow(block: string): Promise<DryingWindowResult> {
  return callTool<DryingWindowResult>("drying_window", { block });
}

/// Hours of leaf wetness on this ground, and what the models make of them.
///
/// Stateless: the models travel as an argument and nothing is read from or
/// written to the record, so a page can show risk for a row nobody has saved.
export async function diseaseRisk(
  block: string, models?: { model: string; ref?: string }[],
): Promise<DiseaseRiskResult> {
  return callTool<DiseaseRiskResult>("disease_risk", {
    block,
    // Omitted at its default, never sent as an explicit one: the page and the
    // service deploy on separate clocks, and an argument the deployed service
    // has not heard of fails the WHOLE call rather than just the new feature.
    ...(models?.length ? { models } : {}),
  });
}

/// When soil at planting depth crosses a threshold on this ground.
export async function soilTempProjection(
  block: string, threshold = 60, direction: "cooling" | "warming" = "cooling",
  band: "planting" | "shallow" = "planting",
): Promise<SoilWindowResult> {
  return callTool<SoilWindowResult>("soil_temp_projection", { block, threshold, direction, band });
}

// ─── Pest thresholds ─────────────────────────────────────────────────────

export interface PestStage {
  stage: string;
  gdd: number;
  reached: boolean;
  gdd_remaining: number;
  projected_date: string | null;
  /// The day the season's count first cleared this stage. A `reached` flag
  /// says nothing about when, so a stage crossed in June and one crossed
  /// yesterday read identically without it.
  crossed_on?: string | null;
}

export interface PestAssessment {
  /// The saved pest model this row is about, echoed back untouched.
  ref?: string;
  pest: string;
  base_temp_f?: number;
  biofix?: string | null;
  counted_from?: string;
  gdd_accumulated?: number;
  current_stage?: string | null;
  next_stage?: PestStage | null;
  stages?: PestStage[];
  state: "active" | "before_first_stage" | "not_started";
  note: string;
}

export interface PestWindowResult {
  success: boolean;
  error?: string;
  as_of: string;
  pests: PestAssessment[];
  scout_now: string[];
  summary: string;
  note: string;
  /// Rows the server could not evaluate, with the reason. A pest saved with
  /// no thresholds is one of these — the page must say so rather than leave
  /// the row blank.
  skipped?: { name: string; reason: string }[];
}

// ─── Trees ───────────────────────────────────────────────────────────────

export interface TreeRequirement {
  tree: string;
  /// Chill hours at or below 45 °F the cultivar needs, and the temperature it
  /// is lost at. Both optional: a tree with neither is recorded and comes back
  /// unrated rather than refused.
  chill_hours?: number;
  hardy_to_f?: number;
  category?: string;
  emoji?: string;
  /// The saved item this row is about, echoed back untouched.
  ref?: string;
}

export type HardinessVerdict =
  "hardy" | "marginal" | "risky" | "too_cold" | "unrated" | "unknown";
export type ChillVerdict =
  "reliable" | "usual" | "marginal" | "short" | "unrated" | "unknown";

export interface TreeAssessment {
  ref?: string;
  tree: string;
  emoji?: string | null;
  category?: string | null;
  hardiness: {
    verdict: HardinessVerdict;
    note: string;
    record_low_f?: number;
    record_low_on?: string;
    hardy_to_f?: number;
    winters_below?: number;
    winters_on_record?: number;
    coldest_margin_f?: number;
  };
  chill: {
    verdict: ChillVerdict;
    note: string;
    median_hours?: number;
    lowest_hours?: number;
    highest_hours?: number;
    most_recent_hours?: number;
    most_recent_winter?: number;
    winters_on_record?: number;
    winters_meeting?: number;
    chill_hours_needed?: number;
    window?: string;
    model?: string;
  };
}

export interface TreeSuitabilityResult {
  success: boolean;
  error?: string;
  as_of: string;
  trees: TreeAssessment[];
  skipped?: { name: string; reason: string }[];
  chill?: TreeAssessment["chill"] | null;
  summary: string;
  note: string;
}

/// Whether a tree survives and gets its chill on this ground, across every
/// winter on record. The requirements are the caller's — they are cultivar
/// figures — and Good Earth computes what the ground delivered against them.
export async function treeSuitability(
  block: string, trees: TreeRequirement[],
): Promise<TreeSuitabilityResult> {
  return callTool<TreeSuitabilityResult>("tree_suitability", { block, trees });
}


export interface SpringStage {
  /// The date this stage reached this block, and the date it normally does.
  /// Either may be absent — a coastal pixel, or a season the run has not
  /// reached — and absent is reported rather than filled in.
  on: string | null;
  normally: string | null;
  /// Negative is early. The subtraction is shown rather than taken from
  /// NPN's own anomaly layer, which is computed against a baseline this code
  /// cannot see and disagreed with it.
  days_from_normal?: number;
}

export interface SapRun {
  /// "paused": no cycle for ten days before April — a hard freeze, not the end.
  state: "running" | "paused" | "over" | "not_started" | "none_recorded";
  started_on?: string;
  last_cycle_on?: string;
  cycles: number;
  days_since_last_cycle?: number;
  /// The sap winter, Dec 1 to May 15 (Jun 1 to Nov 15 south of the equator),
  /// named by the years it spans ("2026–27", or "2026" in the south).
  winter?: string;
  window?: string;
  /// Past the window's end: the day the next winter's window opens.
  next_window_opens?: string;
  note: string;
}

export interface TreeYearResult {
  success: boolean;
  error?: string;
  as_of: string;
  spring: { first_leaf: SpringStage; first_bloom: SpringStage } | null;
  /// The saved plants a sugarmaker would tap. Empty means no sap section.
  tapped: string[];
  sap: SapRun | null;
  sap_error?: string;
  summary: string;
  note: string;
  sources?: { name: string; role: string }[];
}

/// When spring reached this ground — first leaf and first bloom against their
/// thirty-year normals — and what the sap did. The trees are read from the
/// block's own record, so nothing is passed.
export async function treeYear(block: string): Promise<TreeYearResult> {
  return callTool<TreeYearResult>("tree_year", { block });
}
/// One row of what is recorded near a block.
export interface NearbyItem {
  name: string;
  scientific_name?: string;
  observations?: number;
  taxon_id?: number;
  rank?: string;
  photo?: string | null;
  photo_by?: string;
  photo_licence?: string;
  /// USA-NPN tracks a life cycle for this one, so there is a year to look at.
  has_habits?: boolean;
}

export interface NearbyResult {
  success: boolean;
  error?: string;
  kingdom?: string;
  looking_for?: string;
  search?: string;
  items?: NearbyItem[];
  /// Every page carries it. The catalogue this replaced showed forty of 2,196
  /// and said nothing about the rest.
  total?: number;
  page?: number;
  pages?: number;
  page_size?: number;
  with_habits?: number;
  search_span_km?: number;
  note?: string;
}

/// Search what is recorded near this ground — plants, insects, wildlife or
/// fungi — twenty to a page. Replaces the three whole-catalogue reads: there
/// are 3,542 insects and spiders around one Vermont block, and sweeping them
/// cost eleven round trips to build a list nobody read.
export async function nearbySpecies(
  block: string, kingdom: string, q = "", page = 1, withLifecycle = false,
): Promise<NearbyResult> {
  // `with_lifecycle` changes what `total` COUNTS — the ones with a published
  // life cycle rather than everything recorded here. The server says so in the
  // answer, and the finder's count line reads it back without adjustment.
  //
  // Sent ONLY when it is true, and that is not tidiness.
  //
  // The page and the service ship on different clocks: Cloudflare Pages had
  // this build live 43 seconds after the merge, and the MCP takes minutes. For
  // those minutes a new client was talking to a server that had never heard of
  // the argument, and because it was sent on EVERY call the whole finder
  // answered `unexpected_keyword_argument` — not just the new filter. Omitted
  // at its default, the ordinary path is immune to that window and only the
  // feature itself waits for the server to catch up.
  return callTool<NearbyResult>(
    "nearby_species", nearbyArgs(block, kingdom, q, page, withLifecycle));
}

export interface PestModel {
  pest: string;
  /// Cite the published forecast for this ground instead of restating it.
  /// Re-resolves every season, where pasted stages freeze whatever the
  /// forecast said the day they were copied.
  model?: "usa-npn";
  /// Vigilance without arithmetic. A grower watches voles, slugs and wasps —
  /// creatures with no degree-day stages — and demanding thresholds for them
  /// invites invented numbers.
  watch?: boolean;
  base_temp?: number;
  biofix?: string;
  stages: { stage: string; gdd: number }[];
}

/// Where your pest models' degree-day stages stand on this ground. The
/// thresholds are the caller's — Good Earth computes, it does not publish
/// entomology.
export async function pestThreshold(
  block: string, models: PestModel[],
): Promise<PestWindowResult> {
  return callTool<PestWindowResult>("pest_threshold", { block, pests: models });
}


// ─── Calibration ─────────────────────────────────────────────────────────

export interface FieldObservation {
  kind: "frost" | "stage";
  observed_on: string;
  note?: string;
  crop?: string;
  stage?: string;
  gdd_target?: number;
  set_out?: string;
}

export interface BiasSummary {
  median: number;
  min: number;
  max: number;
  spread: number;
  n: number;
  rejected_as_implausible: number;
  applicable: boolean;
  why_not: string | null;
  confidence?: "provisional" | "early" | "firming" | "settled";
  reading?: string;
  predicted_median?: string | null;
  rows?: Record<string, unknown>[];
}

export interface CalibrationResult {
  success: boolean;
  error?: string;
  as_of: string;
  observations_used: number;
  heat: BiasSummary & { rows: Record<string, unknown>[] };
  first_frost: BiasSummary & { rows: Record<string, unknown>[] };
  corrections: { heat_multiplier?: number; first_frost_offset_days?: number };
  note: string;
}

/// Turn a block's own field reports into a correction on the model. This is
/// the loop that makes Good Earth better the longer a farm uses it.
export async function calibration(
  block: string, observations: FieldObservation[], baseTemp = 50,
): Promise<CalibrationResult> {
  return callTool<CalibrationResult>("calibration", { block, observations, base_temp: baseTemp,
  });
}


// ─── Almanac ─────────────────────────────────────────────────────────────

export interface Sky { label: string; emoji: string }
export interface Wind {
  from: string | null; arrow: string | null; emoji: string;
  strength: string | null; speed_mph?: number;
}

export interface Measure {
  unit: string;
  actual: (number | null)[];
  forecast: (number | null)[];
  normal: { min: number; mean: number; max: number }[] | null;
  accumulates: boolean;
  latest?: number | null;
  normal_today?: { min: number; mean: number; max: number } | null;
  actual_total?: number;
  normal_total?: number;
}

export type MeasureKey =
  | "temp_max" | "temp_min" | "dew_point" | "precip" | "sunshine" | "daylight"
  | "wind_max" | "humidity" | "pressure";

/// One measure's forecast score: `within` is the tolerance a hit lands in, in
/// °F, mph, % or hPa (null: rain scored on the wet/dry call); `leads` by days out.
export interface SkillScore {
  within: number | null;
  leads: Partial<Record<"1" | "3", { hits: number; days: number; pct: number }>>;
}

export interface ForecastSkill {
  from: string;
  to: string;
  measures: Partial<Record<MeasureKey, SkillScore>>;
}

export interface AlmanacResult {
  success: boolean;
  error?: string;
  as_of: string;
  sources?: { name: string; role: string; resolution_m?: number; as_of?: string }[];
  season_start: string;
  dates: string[];
  forecast_dates: string[];
  measures: Record<MeasureKey, Measure>;
  /// How often the forecast was right here over the last month, per measure,
  /// one and three days out. Absent when the record of past runs was unread.
  skill?: ForecastSkill;
  conditions: {
    date: string; sky: Sky; wind: Wind;
    high_f: number | null; low_f: number | null; dew_point_f: number | null;
    humidity_pct: number | null;
    pressure_hpa?: number | null;
    precip_chance_pct: number | null;
    precip_in?: number | null; rain_rate_in_h?: number | null;
    sun_wm2?: number | null; uv_index?: number | null;
    sunrise: string | null; sunset: string | null;
    daylight_hours: number | null; sunshine_hours: number | null;
    sunshine_fraction: number | null;
  } | null;
  upcoming: {
    date: string; sky: Sky; wind: Wind;
    high_f: number | null; low_f: number | null; dew_point_f: number | null;
    humidity_pct: number | null;
    pressure_hpa?: number | null;
    precip_in: number | null; precip_chance_pct: number | null;
    rain_rate_in_h?: number | null;
    sun_wm2?: number | null; uv_index?: number | null;
    sunshine_hours: number | null;
  }[];
  sun: { daylight_change_min_per_day: number | null; note: string };
  moon: {
    phase: number; illumination: number; name: string; emoji: string;
    age_days: number; next_full: string | null; note: string;
  };
  normals_span_years: number;
  /// The barometer now and the storm it implies. Null when it did not answer.
  pressure?: StormSignal | null;
}

/// Temperature, dew point, rain, wind, sun and moon — normal, actual, forecast.
/// The fortnight's days run midnight to midnight in `timezone`, the reader's
/// chosen zone, so each card and its text hold the same calendar day.
export async function almanacFor(block: string, timezone: string = viewerZone()): Promise<AlmanacResult> {
  return callTool<AlmanacResult>("almanac", { block, timezone });
}


// ─── Wildlife calendar ───────────────────────────────────────────────────

/// What times a wildlife event: its heat, the day length, a count of days, a
/// day of the year, the weather, or the moon.
export type Driver = "heat" | "daylight" | "interval" | "calendar" | "condition" | "moon";
export type MoonPhase = "new" | "first_quarter" | "full" | "last_quarter";

export interface WildlifeEventInput {
  species: string;
  event: string;
  driver: Driver;
  emoji?: string;
  note?: string;
  gdd?: number;
  base_temp?: number;
  daylight_hours?: number;
  rising?: boolean;
  typical_on?: string;
  /// A calendar event that happened ONCE, on this full date — a brood's start.
  /// Never re-dated to the year in hand, as `typical_on` alone is.
  on?: string;
  /// Interval events: a fixed count of days from a date. Every husbandry
  /// event is this — gestation, incubation, days to point of lay.
  days?: number;
  from?: string;
  /// A grower-defined trigger, dated by what this ground's weather did. The
  /// salamanders' "Big Night" is the case: the first mild wet night after the
  /// ground thaws, which no catalogue holds and no heat total finds. Stored in
  /// the record, so it belongs to the grower and re-dates itself each season.
  trigger?: {
    /// MM-DD. The earliest the season will look, so a February thaw is not
    /// mistaken for the thing itself.
    after?: string;
    min_night_f?: number;
    min_day_f?: number;
    wet?: boolean;
  };
  /// Moon events: the `nth` (1–3) `phase` on or after `after` (MM-DD) — "the
  /// first full moon after May 1". Astronomy, so it re-dates itself each year.
  phase?: MoonPhase;
  after?: string;
  nth?: number;
}

export interface WildlifeRow {
  /// The saved watch this row is about, echoed back untouched. One creature
  /// can hold several events — an arrival and a departure — and only this
  /// separates them with certainty.
  ref?: string;
  species: string; event: string; emoji: string | null; note: string | null;
  driver: Driver;
  threshold: string;
  reached_on: string | null;
  projected_date: string | null;
  /// Interval events report a window, not a day — gestation varies.
  window?: { from: string; to: string };
  gdd_accumulated?: number;
  gdd_remaining?: number | null;
  days_away?: number;
}

export interface WildlifeResult {
  success: boolean;
  error?: string;
  as_of: string;
  events: WildlifeRow[];
  due_soon: WildlifeRow[];
  summary: string;
  note: string;
}

/// When the grower's own wildlife events arrive on this ground.
export async function wildlifeCalendar(
  block: string, events: WildlifeEventInput[],
): Promise<WildlifeResult> {
  return callTool<WildlifeResult>("wildlife_calendar", { block, events });
}


// ─── Crop suitability ────────────────────────────────────────────────────

export type Verdict = "comfortable" | "tight" | "marginal" | "too_short" | "unknown";

export interface SuitabilityRow {
  crop: string;
  emoji: string | null;
  category: string | null;
  gdd_target: number;
  base_temp_f: number;
  frost_hardy: boolean;
  season_gdd_available?: number;
  gdd_needed?: number;
  surplus_gdd?: number;
  surplus_days?: number | null;
  frost_free_days?: number | null;
  verdict: Verdict;
  note: string;
}

export interface SuitabilityResult {
  success: boolean;
  error?: string;
  budget: {
    frost_free_days: number | null;
    gdd_by_base: Record<string, number>;
    seasons_on_record: number;
    note: string;
  };
  crops: SuitabilityRow[];
  counts: Partial<Record<Verdict, number>>;
  summary: string;
  note: string;
}

/// Companions for one planting: by cited family rules, or by the colour,
/// height and bloom the grower wrote in. The service ranks; the ledger shows.
export async function companions(block: string, plant: string, kind: Kind): Promise<CompanionsResult> {
  return callTool<CompanionsResult>("companions", { block, plant, kind });
}

/// Which crops finish on this ground, measured against its own frost-free heat
/// budget rather than looked up from a zone map.
export async function cropSuitability(
  block: string,
  crops: { crop: string; gdd_target: number; base_temp: number;
           frost_hardy?: boolean; category?: string; emoji?: string }[],
): Promise<SuitabilityResult> {
  return callTool<SuitabilityResult>("crop_suitability", { block, crops });
}


// ─── Calendar feeds ──────────────────────────────────────────────────────

export interface CalendarEvent {
  kind: "crop" | "pest" | "wildlife" | "frost" | "todo";
  key: string;
  title: string;
  date: string;
  emoji: string | null;
  detail: string;
  uid: string;
}

export interface CalendarFeedResult {
  success: boolean;
  error?: string;
  token: string;
  events: CalendarEvent[];
  url: string;
  webcal_url: string;
  region_name: string;
  entries: Record<string, number>;
  total: number;
  computed_on: string;
  note: string;
  /// Rows the feed could not date, each with the service's own reason. The
  /// builder has always returned these — nothing on the client had a field to
  /// put them in, so a grower whose heron never appeared on their calendar was
  /// told nothing at all. Partial knowledge is the permanent condition of
  /// farming; one undatable row must not cost the other forty, and it must not
  /// vanish either.
  skipped?: { kind?: string; name: string; item_id?: string | null; reason: string }[];
}

export interface FeedRow {
  token: string;
  url: string;
  region_name: string;
  entry_count: number;
  computed_on: string | null;
  updated_at: string | null;
}

/// Publish a block's season and tasks as a calendar any iCal client can
/// subscribe to. Pass an existing token to refresh in place — subscribers keep
/// their subscription and events update rather than duplicating.
export async function calendarSubscribe(opts: {
  block: string;
  season?: number;
  token?: string;
}): Promise<CalendarFeedResult> {
  // Nothing but the block: the server reads what it grows, watches for and has
  // due from the record. That is what makes a refresh safe — while these
  // travelled as arguments, a caller who did not know what was passed the
  // first time would silently republish a smaller season.
  return callTool<CalendarFeedResult>("calendar_dataset", {
    block: opts.block,
    ...(opts.season ? { season: opts.season } : {}),
    ...(opts.token ? { token: opts.token } : {}),
  });
}

export async function calendarList(): Promise<{ success: boolean; feeds: FeedRow[]; count: number; error?: string }> {
  return callTool("calendar_list", {});
}

export async function calendarRevoke(token: string): Promise<{ success: boolean; revoked: boolean; note: string }> {
  return callTool("calendar_revoke", { token });
}


// ─── Planting windows ────────────────────────────────────────────────────

export interface PlantingRow {
  crop: string;
  emoji: string | null;
  start_seed_indoors: string | null;
  earliest_out: string | null;
  earliest_reason: string;
  latest_out: string | null;
  days_to_finish: number | null;
  window_days: number | null;
  state: "open" | "narrow" | "will_not_fit" | "unknown" | "year_round";
  sow_now: boolean;
  note: string;
  /// Present only when the crop was sent with `succession_days`.
  successions?: SuccessionRow[];
}

/// One sowing of a succession: when it goes out, and when it typically
/// finishes on this ground — a median year, not a forecast.
export interface SuccessionRow {
  n: number;
  out: string;
  start_seed_indoors: string | null;
  finish: string | null;
  /// Days between the finish and the median first frost.
  margin_days: number | null;
  verdict: "finishes" | "wont_finish" | "unknown";
  /// Finishes after the EARLIEST first frost on record — the late bets.
  at_risk_of_early_frost: boolean;
}

export interface PlantingWindowResult extends SoilAddition {
  success: boolean;
  error?: string;
  /// The season the dates are for — next year's once this year's first frost
  /// has typically come. Absent from a server older than the web app.
  season?: number;
  frost: {
    last_spring_median: string | null;
    last_spring_latest: string | null;
    first_fall_median: string | null;
    first_fall_earliest: string | null;
    seasons_on_record: number;
  };
  soil_warming: Record<string, string>;
  crops: PlantingRow[];
  sow_now: string[];
  summary: string;
  note: string;
}

/// When to start seed, when to put it out, and the last day a sowing still
/// finishes — from this block's own frost and soil record.
export async function plantingWindow(
  block: string,
  crops: {
    crop: string; gdd_target: number; base_temp: number;
    frost_hardy?: boolean; direct_sow?: boolean;
    min_soil_f?: number; start_indoors_weeks?: number; emoji?: string;
    /// Sow again every this many days (3–60) and get the schedule back.
    succession_days?: number;
  }[],
): Promise<PlantingWindowResult> {
  return callTool<PlantingWindowResult>("planting_window", { block, crops });
}

export interface PlantProfile {
  scientific_name: string;
  common_name: string;
  family: string;
  kind: "annual" | "biennial" | "perennial" | null;
  days_to_maturity: { typical: number; low: number; high: number; counted_from: "sowing" | "transplant" } | null;
  published_gdd: { gdd: number; base_f: number; stage: string; source_url: string } | null;
  base_temp_f: number | null;
  height_in: { typical: number; low: number; high: number } | null;
  flower_color: string | null;
  bloom_months: number[] | null;
  frost_hardy: boolean | null;
  chill_hours: number | null;
  hardy_to_f: number | null;
  sources: { title: string; url: string }[];
  notes: string;
}

export interface PlantProfileResult {
  success: boolean;
  profile?: PlantProfile;
  /// The profile fitted to the plot asked about.
  on_this_plot?: {
    /// Degree days in °F, to the nearest ten. Null when no source gives one.
    gdd_target: number | null;
    base_temp_f: number | null;
    /// published | days_to_maturity
    basis: string | null;
    bloom_months: number[] | null;
    days?: number;
    counted_from?: string;
    from?: string;
    to?: string;
    record?: string;
  };
  /// True when an earlier lookup of this plant was read rather than a new one made.
  kept?: boolean;
  error?: string;
  error_code?: string;
}

export type LifeCycleSubject = "plant" | "pest" | "animal" | "fungus";

/// One event in a subject's life cycle, already in the shape its record
/// stores: a plant's or pest's heat stage, or an animal's wildlife event.
export interface LifeCycleEvent {
  name: string;
  emoji: string | null;
  summary: string;
  /// One of the few most growers watch — ticked from the start.
  key: boolean;
  driver: Driver;
  gdd?: number;
  base_temp?: number;
  daylight_hours?: number;
  rising?: boolean;
  typical_on?: string;
  trigger?: WildlifeEventInput["trigger"];
  phase?: MoonPhase;
  after?: string;
  nth?: number;
  source_url: string | null;
  /// Its typical date on this plot, YYYY-MM-DD, or null when it cannot be told.
  on_this_plot: string | null;
}

export interface LifeCycleResult {
  success: boolean;
  /// The kept answer's key, for the operator's `reference_refresh`.
  key?: string;
  kept?: boolean;
  subject?: LifeCycleSubject;
  scientific_name?: string;
  common_name?: string;
  narrative?: string;
  /// Plants and pests: the base every heat stage counts at.
  base_temp_f?: number;
  events?: LifeCycleEvent[];
  counted_from?: string;
  unfitted?: string;
  error?: string;
  error_code?: string;
}

/// Every event a grower can track for a subject, and when each falls on this
/// block — so they choose from its year instead of typing each one.
export async function lifeCycle(
  block: string, subject: LifeCycleSubject,
  q: { taxon_id?: number; scientific_name?: string; common_name?: string; text?: string; set_out?: string },
): Promise<LifeCycleResult> {
  return callTool<LifeCycleResult>("life_cycle", { block, subject, ...q });
}

/// Look a plant up: its heat target on this block, base, height, flower colour,
/// bloom months and frost tolerance — so the grower never has to.
export async function plantProfile(
  block: string,
  q: { taxon_id?: number; scientific_name?: string; common_name?: string; text?: string; set_out?: string },
): Promise<PlantProfileResult> {
  return callTool<PlantProfileResult>("plant_profile", { block, ...q });
}

// ── Regional catalogues ──────────────────────────────────────────────────
//
// What lives on this ground, read from the record of the surrounding country
// rather than from a list in this repo.

export interface PestCatalogEvent {
  model: string;
  name: string;
  /// The two halves of `name`. "Spotted lanternfly egg hatch" is a pest AND a
  /// moment; a form asking for a pest wants only the first, or it puts the
  /// whole phrase on the record as an animal.
  pest?: string;
  stage?: string;
  date: string;
  passed: boolean;
  source: string;
  resolution_m: number;
}

export interface PestCatalogResult {
  success: boolean;
  error?: string;
  events?: PestCatalogEvent[];
  insects_recorded?: { name: string; scientific_name?: string; observations: number }[];
  insects_recorded_total?: number;
  models_published?: number;
  models_unreadable?: number;
  search_span_km?: number;
  note?: string;
}

export async function pestCatalog(block: string): Promise<PestCatalogResult> {
  return callTool<PestCatalogResult>("pest_catalog", { block });
}

export interface WildlifeSpecies {
  name: string;
  scientific_name?: string;
  observations: number;
  emoji: string;
  /// The taxon's own photograph from iNaturalist, Creative Commons.
  photo?: string | null;
  photo_by?: string | null;
  photo_licence?: string | null;
  /// Whether USA-NPN publishes life-cycle phenophases for this animal.
  has_habits?: boolean;
}

export interface WildlifeCatalogResult {
  success: boolean;
  error?: string;
  groups?: {
    group: string; taxon: string; emoji: string;
    /// How many the feed says this group holds. Equal to `species.length` now;
    /// it was 40 against 253 recorded birds before, with nothing on screen to
    /// say the other 213 existed.
    recorded?: number;
    species: WildlifeSpecies[];
  }[];
  species_total?: number;
  with_habits?: number;
  unavailable?: string[];
  search_span_km?: number;
  note?: string;
}

export interface SpeciesHabitsResult {
  success: boolean;
  error?: string;
  scientific_name?: string;
  common_name?: string;
  habits?: string[];
  tracked?: boolean;
  note?: string;
}

export async function wildlifeCatalog(block: string): Promise<WildlifeCatalogResult> {
  return callTool<WildlifeCatalogResult>("wildlife_catalog", { block });
}

/// The same tool, asked about one animal: its life-cycle phenophases.
export async function speciesHabits(block: string, species: string): Promise<SpeciesHabitsResult> {
  return callTool<SpeciesHabitsResult>("wildlife_catalog", { block, species });
}

// ── Tasks ────────────────────────────────────────────────────────────────
//
// Server-held now, so the list can be filtered, sorted and paged in SQL. The
// parameter names follow taxsort's convention — sort_col, sort_dir, page,
// page_size — because three repos in this fleet already speak it.

export type Timeframe = "day" | "week" | "month" | "season" | "all";
export type TaskSort = "due" | "title" | "done" | "starts" | "created" | "updated";

export interface TaskRow {
  id: string;
  /// The plot it is on. Differs from the one asked for only in a roll-up.
  region_id?: string;
  title: string;
  note?: string | null;
  due?: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  reminder_only: boolean;
  done: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface TaskPage {
  success: boolean;
  error?: string;
  rows?: TaskRow[];
  total?: number;
  page?: number;
  pages?: number;
  page_size?: number;
  sort_col?: string;
  sort_dir?: string;
  timeframe?: string;
  /// The plots rolled up, when `include_inside` was asked for.
  inside?: PlotRef[];
}

export interface TaskInput {
  task_id?: string;
  title: string;
  note?: string;
  due?: string;
  starts_at?: string;
  ends_at?: string;
  reminder_only?: boolean;
  done?: boolean;
}

export async function taskList(regionId: string, q: {
  timeframe?: Timeframe; search?: string; sort_col?: TaskSort;
  sort_dir?: "asc" | "desc"; page?: number; page_size?: number; season_start?: string;
  /// Also the plots lying inside this one. See `PlotRef`.
  include_inside?: boolean;
} = {}): Promise<TaskPage> {
  return callTool<TaskPage>("task_list", { region_id: regionId, ...q });
}

export async function taskSave(regionId: string, t: TaskInput): Promise<{ success: boolean; id?: string; error?: string; queued?: boolean }> {
  return callTool("task_save", { region_id: regionId, ...t, task_id: t.task_id || mintId("tk") });
}

export async function taskDelete(taskId: string): Promise<{ success: boolean; error?: string }> {
  return callTool("task_delete", { task_id: taskId });
}

export async function taskSetDone(taskId: string, done: boolean): Promise<{ success: boolean; error?: string }> {
  return callTool("task_set_done", { task_id: taskId, done });
}


// ── Blocks ───────────────────────────────────────────────────────────────
//
// A block is a plot of land, saved on the server. The geometry travels once,
// when the block is saved; after that every tool refers to the block and the
// server resolves the ground. Everything the grower curates on it — plantings,
// pests, wildlife, observations — is an item of one `kind`, written a row at a
// time rather than as a document, so two tabs cannot overwrite each other.

// ─── Forget me ───────────────────────────────────────────────────────────

export interface ForgetResult {
  success: boolean;
  error?: string;
  error_code?: string;
  /// Rows removed per table, so "gone" is checkable rather than asserted.
  forgotten?: Record<string, number>;
  rows?: number;
  note?: string;
}

/// The exact phrase the server requires. A sentence rather than a boolean,
/// because this cannot be undone.
export const FORGET_PHRASE = "FORGET MY GROUND";

/// Delete every block and everything recorded on it. The npub stays a patron:
/// balance and purchase history are the network's ledger, not this operator's
/// record of a farm, and they are untouched.
export async function forgetMyGround(confirm: string): Promise<ForgetResult> {
  return callTool<ForgetResult>("forget_my_ground", { confirm });
}


export interface BlockRow {
  block_id: string;
  name: string;
  aliases: string[];
  /// Group paths, `North Farm / Orchard`; absent from an older server.
  groups?: string[];
  geometry: Region;
  base_temp_f: number;
  area_ha?: number | null;
  sample_count?: number | null;
  retired?: boolean;
  /// True on the worked example, which has no row and is never persisted.
  seeded?: boolean;
}

export interface BlockListResult {
  success: boolean;
  blocks: BlockRow[];
  count: number;
  /// The grower has saved nothing, so `blocks` is the worked example.
  seeded: boolean;
  note?: string;
  error?: string;
  error_code?: string;
}

export type ItemKind = "planting" | "pest" | "wildlife" | "observation" | "seed" | "station" | "soil_profile" | "soil_test";

/// A plot lying inside another: smaller, with its centre within the other's
/// outline. A roll-up reads these along with the plot asked for.
export interface PlotRef { block_id: string; name: string }

export interface ItemRow {
  item_id: string;
  /// The plot it is on. Differs from the one asked for only in a roll-up.
  block_id?: string;
  kind: ItemKind;
  season_year?: number | null;
  observed_on?: string | null;
  source?: string | null;
  retired?: boolean;
  [field: string]: unknown;
}

/// The columns the server will order by. Mirrors `block_store.SORTABLE`
/// rather than hoping the two agree — a key absent there cannot be sorted by.
export type ItemSort =
  | "name" | "event" | "driver" | "starts_on" | "target_gdd"
  | "observed_on" | "season" | "created" | "updated";

export interface ItemPage {
  success: boolean;
  block_id: string;
  block_name: string;
  items: ItemRow[];
  total: number;
  page: number;
  page_size: number;
  pages: number;
  kind: ItemKind;
  /// The plots rolled up, when `include_inside` was asked for.
  inside?: PlotRef[];
  error?: string;
  error_code?: string;
}

export async function blockList(includeRetired = false): Promise<BlockListResult> {
  return callTool<BlockListResult>("block_list", { include_retired: includeRetired });
}

export async function blockSave(b: {
  name: string; geometry: Region; block?: string; aliases?: string[];
  base_temp?: number; retired?: boolean; groups?: string[];
}): Promise<{ success: boolean; block?: BlockRow; error?: string; error_code?: string }> {
  return callTool("block_save", b);
}

export type BlockFields = {
  name: string; geometry: Region; block?: string; aliases?: string[];
  base_temp?: number; retired?: boolean; groups?: string[];
};

/// Several blocks in one call: all checked, then all saved, or none.
export async function blockSaveMany(blocks: BlockFields[]): Promise<{
  success: boolean; blocks?: BlockRow[]; error?: string; error_code?: string;
}> {
  return callTool("block_save", { blocks });
}

export interface PlotStationRow { station_id: string; name: string }

export interface PlotConditions {
  station: PlotStationRow;
  readings: StationReading[];
  observed_at: string;
  read_at: string;
  wind: { from: string | null; arrow: string | null; emoji: string } | null;
}

/// A tool's refusal arrives as `success: false`, and a page must not read it as an answer.
function answered<T>(r: T & { success?: boolean; error?: string }): T {
  if (r.success === false) throw new Error(r.error ?? tr("lib.mcp.couldNotBeDone"));
  return r;
}

/// Omit `stationId` to read the plot's station; "" clears it.
export async function plotStation(block: string, stationId?: string, name = "", choice = ""): Promise<{ station: PlotStationRow | null }> {
  const args = stationId === undefined ? { block } : { block, station_id: stationId, name, ...(choice ? { choice } : {}) };
  return answered(await callTool<{ station: PlotStationRow | null }>("plot_station", args));
}

export async function plotConditions(block: string): Promise<PlotConditions> {
  return answered(await callTool<PlotConditions>("plot_conditions", { block }));
}

export async function fielddataStations(): Promise<PlotStationRow[]> {
  return answered(await callTool<{ stations: PlotStationRow[] }>("fielddata_stations")).stations;
}

export interface MappedStation extends PlotStationRow {
  latitude: number | null;
  longitude: number | null;
}

export interface NearbyStationRow extends MappedStation {
  distance_km: number;
  choice: string;
}

export interface StationsNear {
  stations: MappedStation[];
  place: { name: string; latitude: number; longitude: number };
  nearby: NearbyStationRow[];
}

export async function fielddataStationsNear(block: string): Promise<StationsNear> {
  return answered(await callTool<StationsNear>("fielddata_stations", { block }));
}

export async function fielddataConnect(): Promise<{ phrase: string; relay: string }> {
  return answered(await callTool<{ phrase: string; relay: string }>("fielddata_connect"));
}

export async function fielddataConnectFinish(phrase: string): Promise<void> {
  answered(await callTool<object>("fielddata_connect_finish", { phrase }));
}

export async function blockItemSave(
  block: string, kind: ItemKind,
  q: { items?: Record<string, unknown>[]; retire_ids?: string[]; season?: number } = {},
): Promise<{ success: boolean; saved?: string[]; saved_count?: number; retired_count?: number; error?: string; error_code?: string; queued?: boolean }> {
  const items = q.items?.map((i) => (i.item_id ? i : { ...i, item_id: mintId(kind.slice(0, 2)) }));
  return callTool("block_item_save", { block, kind, ...q, ...(items ? { items } : {}) });
}

export async function blockItemList(
  block: string, kind: ItemKind,
  q: {
    season?: number; since?: string; until?: string; as_of?: string;
    include_retired?: boolean; page?: number; page_size?: number;
    /// Case-insensitive regex over name and event, applied by the database.
    search?: string;
    /// name | event | driver | starts_on | target_gdd | observed_on | season |
    /// created | updated. Omit for the record's default order.
    sort_col?: ItemSort; sort_dir?: "asc" | "desc";
    /// Also the plots lying inside this one. See `PlotRef`.
    include_inside?: boolean;
  } = {},
): Promise<ItemPage> {
  return callTool<ItemPage>("block_item_list", { block, kind, ...q });
}

/// Is the server's block record available to this patron?
///
/// `check_price` is free and answers the same gate the paid tools do, so this
/// asks whether blocks are live without spending anything and without a write.
/// Until the operator has priced them the app stays wholly on device storage,
/// which is why this returns a plain boolean rather than throwing.
export async function blocksAvailable(): Promise<boolean> {
  try {
    const r = await blockList();
    return r?.success === true;
  } catch {
    return false;
  }
}
