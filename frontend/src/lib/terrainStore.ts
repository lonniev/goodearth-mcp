// A plot's lidar terrain view, kept after it has been read once.
//
// The owner, 2026-12-30: "If the dataset is not too large, let's save the
// fetched terrain for the viewer because the land isn't changing so
// frequently that we need live, on-demand fetches."
//
// The lidar view is the slowest read on the Terrain page and it is charged
// each time it answers, yet the ground it draws is the same tomorrow as it is
// today. So a successful read is kept in this browser, beside the plots
// themselves (localStorage, scoped to the signed-in patron the same way), and
// opening Elevation for that plot shows it again without asking — or paying —
// for it. Refresh reads it again when the grower wants to.
//
// **The boundary is part of the key.** The view is cropped to the plot's
// outline, so a redrawn boundary is a different picture. The saved copy
// carries a fingerprint of the geometry it was read for, and a copy whose
// fingerprint no longer matches the plot is ignored rather than shown.
//
// **Low-spot pages never cost a second read.** Each answer carries one page of
// low spots and the same two pictures. A read asks for the largest page the
// tool allows (100), the pages are kept together, and the table pages through
// them here, 20 at a time.
//
// **A full or refusing store is not an error.** Saving is best effort: when
// the browser will not take it, the oldest saved views are dropped and the
// write tried again; if it still will not, the view simply is not kept and
// the page behaves as it did before.

import { getStoredNpub } from "@tollbooth-dpyc/web";
import type { Region, TerrainViewResult } from "./mcp";

const BASE = "goodearth:terrain-view:v1";

/// Low spots per page in the table — the size the page has always shown.
export const LOW_SPOTS_PER_PAGE = 20;

/// Low spots asked for per read: the most the tool returns (page_size up to 100).
export const LOW_SPOTS_PER_READ = 100;

type Spot = TerrainViewResult["low_spots"]["items"][number];

export interface SavedTerrain {
  /// The plot geometry this view was read for.
  fingerprint: string;
  /// When it was read, epoch milliseconds.
  at: number;
  /// The answer, with every low spot read so far in `spots`.
  view: TerrainViewResult;
  /// Low spots in reading order, across the tool's pages.
  spots: Spot[];
  /// How many of the tool's low-spot pages have been read.
  readPages: number;
}

function store(): Storage | null {
  try {
    return (globalThis as { window?: { localStorage?: Storage } }).window?.localStorage ?? null;
  } catch {
    return null;
  }
}

function prefix(): string {
  let npub = "";
  try { npub = getStoredNpub() ?? ""; } catch { npub = ""; }
  return `${BASE}:${npub}:`;
}

function key(plotId: string): string {
  return prefix() + plotId;
}

/// A stable string for a plot's geometry. Key order does not matter.
export function geometryFingerprint(region: Region | null | undefined): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(stable(region ?? null));
}

function valid(s: unknown): s is SavedTerrain {
  const v = s as SavedTerrain | null;
  return !!v && typeof v === "object" && typeof v.fingerprint === "string" && typeof v.at === "number"
    && !!v.view && typeof v.view === "object" && v.view.success === true
    && typeof v.view.hillshade_png === "string" && typeof v.view.contour_png === "string"
    && Array.isArray(v.spots) && typeof v.readPages === "number";
}

/// The saved view for this plot, if there is one read for this same boundary.
export function loadTerrain(plotId: string, fingerprint: string): SavedTerrain | null {
  const s = store();
  if (!s) return null;
  try {
    const raw = s.getItem(key(plotId));
    if (!raw) return null;
    const saved = JSON.parse(raw) as unknown;
    if (!valid(saved) || saved.fingerprint !== fingerprint) return null;
    return saved;
  } catch {
    return null;
  }
}

function terrainKeys(s: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k && k.startsWith(`${BASE}:`)) keys.push(k);
  }
  return keys;
}

/// Keep a view. Returns whether it was kept.
export function saveTerrain(plotId: string, saved: SavedTerrain): boolean {
  const s = store();
  if (!s) return false;
  const text = JSON.stringify(saved);
  const k = key(plotId);
  try {
    s.setItem(k, text);
    return true;
  } catch { /* full: make room below */ }
  // Drop the oldest other saved views, one at a time, until this one fits.
  const others = terrainKeys(s).filter((o) => o !== k).map((o) => {
    let at = 0;
    try { at = (JSON.parse(s.getItem(o) ?? "{}") as { at?: number }).at ?? 0; } catch { at = 0; }
    return { o, at };
  }).sort((a, b) => a.at - b.at);
  for (const { o } of others) {
    try { s.removeItem(o); } catch { /* keep trying */ }
    try {
      s.setItem(k, text);
      return true;
    } catch { /* still full */ }
  }
  return false;
}

/// A fresh read: the answer is page `page` of the tool's low spots.
export function fromRead(fingerprint: string, view: TerrainViewResult, page: number, at = Date.now()): SavedTerrain {
  return { fingerprint, at, view, spots: [...view.low_spots.items], readPages: page + 1 };
}

/// A later tool page of low spots, appended to what is kept. The pictures and
/// figures stay those of the first read.
export function withMoreSpots(saved: SavedTerrain, view: TerrainViewResult, page: number): SavedTerrain {
  if (page !== saved.readPages) return saved;
  return { ...saved, spots: [...saved.spots, ...view.low_spots.items], readPages: page + 1 };
}

/// The tool page that holds table page `page`.
export function readPageFor(page: number): number {
  return Math.floor((page * LOW_SPOTS_PER_PAGE) / LOW_SPOTS_PER_READ);
}

/// How many table pages the low spots fill.
export function tablePages(total: number): number {
  return Math.max(1, Math.ceil(total / LOW_SPOTS_PER_PAGE));
}

/// Whether table page `page` can be shown from what is kept.
export function hasTablePage(saved: SavedTerrain, page: number): boolean {
  const total = saved.view.low_spots.total;
  const need = Math.min(total, (page + 1) * LOW_SPOTS_PER_PAGE);
  if (saved.spots.length >= need) return true;
  // Every tool page read: whatever is kept is all there is.
  return saved.readPages >= (saved.view.low_spots.pages || 1) && readPageFor(page) < saved.readPages;
}

/// The low spots on table page `page`.
export function tablePage(saved: SavedTerrain, page: number): Spot[] {
  return saved.spots.slice(page * LOW_SPOTS_PER_PAGE, (page + 1) * LOW_SPOTS_PER_PAGE);
}

/// Forget every saved terrain view of the signed-in patron. Used when the
/// grower asks to be forgotten: the views describe ground that is gone.
export function forgetSavedTerrain(): void {
  const s = store();
  if (!s) return;
  try {
    const mine = prefix();
    for (const k of terrainKeys(s)) if (k.startsWith(mine)) s.removeItem(k);
  } catch { /* a browser that refuses storage has nothing kept anyway */ }
}
