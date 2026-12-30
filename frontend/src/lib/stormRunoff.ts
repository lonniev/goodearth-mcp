// Storm: what one day's rain does on this plot — the runoff it makes, and
// which low spots hold it, which brim, and which spill on.
//
// The owner, 2026-12-30: "Let's also build out 'Storm' (under Water)."
//
// A screening model, not an engineered drainage design. It runs in the browser
// on what the page has already read — the kept lidar view (its coarse mesh and
// its low spots), the soil survey's hydrologic group, and the water balance's
// last five days of rain — so a storm costs no read of its own, and moving the
// rain slider is arithmetic.
//
// **Runoff** is the NRCS (SCS) curve-number method (TR-55, NEH-630 ch. 10):
//   S = 1000/CN − 10 (inches), Ia = 0.2 S, Q = (P − Ia)² / (P − Ia + S) for P > Ia.
// CN comes from the soil's hydrologic group and the ground's cover (TR-55
// table 2-2, good condition). A dual group such as C/D is read undrained, the
// second letter, since this page cannot know whether the ground is tiled.
// The ground before the storm shifts CN to antecedent condition I or III
// (Chow, Maidment & Mays 1988, eq. 5.5.4–5.5.5), picked from the five days of
// rain before today by the classic NEH-4 thresholds.
//
// **Routing** is D8 steepest descent on the mesh: each cell sends its runoff
// to its lowest lower neighbour, cells are taken highest first, and a cell
// that holds low spots fills them (split by capacity) before passing what is
// left downhill. A low spot gathers at the mesh pit its centre drains to when
// that pit lies within its reach (see settle). Water reaching a cell with no
// lower neighbour stops there —
// off the plot when that cell is on its edge. Rain falling on a low spot's own
// surface arrives whole, not as runoff.
//
// **Ponding depth** reads a hollow as a paraboloid bowl — volume grows with the
// square of depth — so a hollow a quarter full stands at half its depth.

import type { Region } from "./mcp";
import type { TerrainMesh } from "./terrain3d.ts";

export const MM_PER_IN = 25.4;
export const M3_PER_GAL = 0.003785411784;

export const COVERS = ["woods", "grass", "tilled"] as const;
export type Cover = (typeof COVERS)[number];

export const GROUPS = ["A", "B", "C", "D"] as const;
export type Group = (typeof GROUPS)[number];

export const MOISTURES = ["dry", "normal", "wet"] as const;
export type Moisture = (typeof MOISTURES)[number];

/// Design rains offered as presets, in inches over 24 hours.
export const RAIN_PRESETS_IN = [1, 2, 3, 5] as const;
/// The same, for a metric reader, in millimetres.
export const RAIN_PRESETS_MM = [25, 50, 75, 125] as const;

/// TR-55 table 2-2, good hydrologic condition: woods; pasture/grassland
/// (continuous forage); row crops, straight row.
const CN_TABLE: Record<Cover, Record<Group, number>> = {
  woods: { A: 30, B: 55, C: 70, D: 77 },
  grass: { A: 39, B: 61, C: 74, D: 80 },
  tilled: { A: 67, B: 78, C: 85, D: 89 },
};

/// The survey's hydrologic group as one of A–D, or null when it has none.
export function groupOf(raw: string | null | undefined): Group | null {
  const m = String(raw ?? "").trim().toUpperCase().match(/^([ABCD])(?:\s*\/\s*([ABCD]))?$/);
  if (!m) return null;
  return (m[2] ?? m[1]) as Group;
}

/// Curve number for average antecedent condition (II).
export function curveNumber(group: Group, cover: Cover): number {
  return CN_TABLE[cover][group];
}

/// CN shifted for the ground before the storm: dry is condition I, wet is III.
export function withMoisture(cn: number, moisture: Moisture): number {
  if (moisture === "dry") return (4.2 * cn) / (10 - 0.058 * cn);
  if (moisture === "wet") return (23 * cn) / (10 + 0.13 * cn);
  return cn;
}

/// Runoff depth, mm, from a rain of `rainMm` on ground of curve number `cn`.
export function runoffMm(rainMm: number, cn: number): number {
  if (!(rainMm > 0) || !(cn > 0)) return 0;
  const p = rainMm / MM_PER_IN;
  const s = 1000 / cn - 10;
  const ia = 0.2 * s;
  if (p <= ia) return 0;
  return ((p - ia) ** 2 / (p - ia + s)) * MM_PER_IN;
}

/// NEH-4 five-day antecedent rain thresholds, inches: below the first is
/// dry (I), above the second wet (III).
const AMC_DORMANT_IN = [0.5, 1.1] as const;
const AMC_GROWING_IN = [1.4, 2.1] as const;

/// Whether `month` (1–12) is in the growing season at latitude `lat`:
/// May–September in the north, November–March in the south.
export function growingSeason(month: number, lat: number): boolean {
  return lat >= 0 ? month >= 5 && month <= 9 : month >= 11 || month <= 3;
}

/// The plot's latitude: its outline's first corner, or its circle's centre.
export function latitudeOf(region: Region): number {
  return "coordinates" in region ? region.coordinates[0]?.[0]?.[1] ?? 0 : region.lat;
}

/// The ground before a storm today, from the five days of observed rain
/// before `today` (ISO date). Null when fewer than five such days are known.
export function moistureFromRain(
  days: { date: string; rain_mm: number | null; forecast: boolean }[], today: string, lat: number,
): { moisture: Moisture; rainMm: number } | null {
  const before = days.filter((d) => !d.forecast && d.date < today).slice(-5);
  if (before.length < 5) return null;
  const rainMm = before.reduce((sum, d) => sum + (d.rain_mm ?? 0), 0);
  const month = Number(today.slice(5, 7));
  const [dry, wet] = growingSeason(month, lat) ? AMC_GROWING_IN : AMC_DORMANT_IN;
  const inches = rainMm / MM_PER_IN;
  const moisture: Moisture = inches < dry ? "dry" : inches > wet ? "wet" : "normal";
  return { moisture, rainMm };
}

export interface StormSpot {
  cells: number;
  capacity_m3: number;
  max_depth_m: number;
  row?: number;
  col?: number;
}

export type SpotState = "holds" | "brims" | "spills";

export interface SpotResult {
  /// Index into the spots given.
  index: number;
  inflowM3: number;
  /// Inflow over capacity: 0.5 is half full, 2 is twice what it holds.
  fill: number;
  pondingM: number;
  spillM3: number;
  state: SpotState;
}

export interface StormResult {
  cn: number;
  runoffMm: number;
  areaM2: number;
  runoffM3: number;
  heldM3: number;
  /// Spots with no place on the mesh (a view kept before low spots carried one).
  unplaced: number;
  spots: SpotResult[];
}

/// A low spot this full or more is called near full.
export const BRIMS_AT = 0.75;

export function spotState(fill: number): SpotState {
  return fill >= 1 ? "spills" : fill >= BRIMS_AT ? "brims" : "holds";
}

/// Depth of standing water in a paraboloid hollow filled to `fill` of capacity.
export function pondingDepth(maxDepthM: number, fill: number): number {
  return maxDepthM * Math.sqrt(Math.max(0, Math.min(1, fill)));
}

const NEIGHBOURS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]] as const;

/// Each mesh cell's D8 receiver: the index of its steepest-descent neighbour
/// inside the plot, or -1 when none is lower.
export function receivers(mesh: TerrainMesh): Int32Array {
  const { rows, cols, heights } = mesh;
  const out = new Int32Array(rows * cols).fill(-1);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const h = heights[r * cols + c];
    if (typeof h !== "number") continue;
    let best = -1, drop = 0;
    for (const [dr, dc] of NEIGHBOURS) {
      const nr = r + dr, nc = c + dc;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const n = heights[nr * cols + nc];
      if (typeof n !== "number") continue;
      const slope = (h - n) / Math.hypot(dr, dc);
      if (slope > drop) { drop = slope; best = nr * cols + nc; }
    }
    out[r * cols + c] = best;
  }
  return out;
}

/// The mesh cell a low spot's centre falls in, or the nearest cell of the plot
/// beside it; null when it has no centre or none is near.
export function spotCell(mesh: TerrainMesh, spot: StormSpot): number | null {
  if (typeof spot.row !== "number" || typeof spot.col !== "number") return null;
  const step = Math.max(1, mesh.step);
  const r0 = Math.min(mesh.rows - 1, Math.max(0, Math.floor(spot.row / step)));
  const c0 = Math.min(mesh.cols - 1, Math.max(0, Math.floor(spot.col / step)));
  if (typeof mesh.heights[r0 * mesh.cols + c0] === "number") return r0 * mesh.cols + c0;
  for (const [dr, dc] of NEIGHBOURS) {
    const r = r0 + dr, c = c0 + dc;
    if (r < 0 || r >= mesh.rows || c < 0 || c >= mesh.cols) continue;
    if (typeof mesh.heights[r * mesh.cols + c] === "number") return r * mesh.cols + c;
  }
  return null;
}

/// Where water entering a low spot gathers on the mesh. The mesh is coarser
/// than the lidar, so a hollow's centre can sit a cell or two off the pit the
/// mesh drains to; water reaching that pit is the hollow's when the pit is
/// within the hollow's own reach — its radius plus one mesh cell. Otherwise
/// (the mesh smooths the hollow away and the cell drains off on a slope) the
/// hollow catches at its own cell.
export function settle(mesh: TerrainMesh, to: Int32Array, cell: number, reachCells: number): number {
  let at = cell;
  for (let hops = 0; to[at] >= 0 && hops < mesh.rows * mesh.cols; hops++) at = to[at];
  const dr = Math.floor(at / mesh.cols) - Math.floor(cell / mesh.cols);
  const dc = (at % mesh.cols) - (cell % mesh.cols);
  return Math.hypot(dr, dc) <= reachCells ? at : cell;
}

/// Run one storm over the plot.
///
/// `gridCellM` is the full lidar grid's cell, which a low spot's `cells` count.
export function runStorm(input: {
  mesh: TerrainMesh; spots: StormSpot[]; gridCellM: number; rainMm: number; cn: number;
}): StormResult {
  const { mesh, spots, gridCellM, rainMm, cn } = input;
  const qMm = runoffMm(rainMm, cn);
  const cellArea = mesh.cell_m * mesh.cell_m;
  const water = new Float64Array(mesh.rows * mesh.cols);
  const order: number[] = [];
  mesh.heights.forEach((h, i) => {
    if (typeof h !== "number") return;
    water[i] = (qMm / 1000) * cellArea;
    order.push(i);
  });
  const areaM2 = order.length * cellArea;
  order.sort((a, b) => (mesh.heights[b] as number) - (mesh.heights[a] as number));

  // Low spots by the cell their water gathers in; direct rain on each one's surface.
  const to = receivers(mesh);
  const at = new Map<number, number[]>();
  const placed = new Set<number>();
  let unplaced = 0;
  const direct = spots.map((s) => ((rainMm - qMm) / 1000) * s.cells * gridCellM * gridCellM);
  spots.forEach((s, i) => {
    const cell = spotCell(mesh, s);
    if (cell == null) { unplaced++; return; }
    const reach = Math.sqrt((s.cells * gridCellM * gridCellM) / Math.PI) / mesh.cell_m + 1;
    const home = settle(mesh, to, cell, reach);
    placed.add(i);
    at.set(home, [...(at.get(home) ?? []), i]);
  });

  const inflow = new Float64Array(spots.length);
  for (const i of order) {
    let pass = water[i];
    const here = at.get(i);
    if (here) {
      const capacity = here.reduce((sum, k) => sum + spots[k].capacity_m3, 0);
      let spill = 0;
      for (const k of here) {
        const share = capacity > 0 ? spots[k].capacity_m3 / capacity : 1 / here.length;
        inflow[k] = pass * share + direct[k];
        spill += Math.max(0, inflow[k] - spots[k].capacity_m3);
      }
      pass = spill;
    }
    if (to[i] >= 0) water[to[i]] += pass;
  }

  let heldM3 = 0;
  const results: SpotResult[] = [];
  spots.forEach((s, index) => {
    if (!placed.has(index)) return;
    const inflowM3 = inflow[index];
    const fill = s.capacity_m3 > 0 ? inflowM3 / s.capacity_m3 : (inflowM3 > 0 ? Infinity : 0);
    heldM3 += Math.min(inflowM3, s.capacity_m3);
    results.push({
      index, inflowM3, fill,
      pondingM: pondingDepth(s.max_depth_m, fill),
      spillM3: Math.max(0, inflowM3 - s.capacity_m3),
      state: spotState(fill),
    });
  });
  return { cn, runoffMm: qMm, areaM2, runoffM3: (qMm / 1000) * areaM2, heldM3, unplaced, spots: results };
}

/// A rain or runoff depth: inches for a Fahrenheit reader, millimetres otherwise.
export function showRain(mm: number, unit: "F" | "C"): string {
  if (unit === "C") return `${Math.round(mm)} mm`;
  return `${(mm / MM_PER_IN).toFixed(mm / MM_PER_IN < 10 ? 1 : 0)} in`;
}

/// A ponding depth: inches or centimetres — a foot is too coarse for a puddle.
export function showPonding(m: number, unit: "F" | "C"): string {
  if (unit === "C") return `${Math.round(m * 100)} cm`;
  return `${((m * 1000) / MM_PER_IN).toFixed(1)} in`;
}

/// A volume of water: US gallons or cubic metres, grouped for reading.
export function showVolume(m3: number, unit: "F" | "C", locale?: string): string {
  if (unit === "C") return `${Math.round(m3).toLocaleString(locale)} m³`;
  return `${Math.round(m3 / M3_PER_GAL).toLocaleString(locale)} gal`;
}
