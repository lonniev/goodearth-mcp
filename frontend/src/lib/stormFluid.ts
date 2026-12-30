// Storm, as water: rain falling on the plot's kept lidar mesh and running
// across it, a shallow-water heightfield model — the "virtual pipe" scheme
// (O'Brien & Hodgins 1995; Mei, Decaudin & Hu 2007).
//
// The owner, 2026-12-30: "make the right diagram 3D (like the elevation view)
// and then flow water onto and across the 3D surface - as if was raining.
// Animate that flow according to the fluid dynamics of the low spots."
//
// Each mesh cell holds a water depth h on ground z. Between a cell and each of
// its four neighbours runs a virtual pipe whose flux is accelerated by the
// difference in water-surface height and slowed by friction:
//   f ← max(0, f·e^(−k·dt) + dt·g·h·Δ(z + h))      (m³/s through a cell-wide face)
// A cell's outflows are scaled down together when they would carry off more
// than it holds, so depths never go negative and no water is made or lost.
// Water crossing the plot's edge leaves it: past the edge the ground is taken
// to carry on the slope it had (2·z − z of the cell behind), so water leaves
// where the land falls away and banks up where it rises.
//
// The rain is the storm's runoff (stormRunoff.ts, SCS curve number), so what
// the ground soaks up never lands here. It falls over 24 hours on a peaked
// curve — a steady share plus a bell centred on hour 12, after the SCS
// Type II storm — and then 4 hours of draining follow.
//
// Time-lapse: an hour of the storm runs as FLOW_SECONDS_PER_HOUR seconds of
// water flow, so the day plays out in seconds and the water runs, pools and
// spills as the rain builds. Which hollows hold and which spill depends on the
// volume, not the pace, so the picture at the end is fair; the hydrograph is
// compressed, not modelled.
//
// Deterministic: the clock advances in whole base steps of BASE_STEP_S, each
// split evenly (never past MAX_SPLIT) to keep inside the shallow-water wave
// speed, so a storm reached in one call or in a thousand frames is the same.

import type { TerrainMesh } from "./terrain3d.ts";

export const RAIN_HOURS = 24;
export const STORM_HOURS = 28;
/// Seconds of water flow per hour of storm.
export const FLOW_SECONDS_PER_HOUR = 60;
/// The fixed clock step, in seconds of flow.
export const BASE_STEP_S = 0.5;
/// Pipe friction, per second: on a 1-in-100 slope water settles near g·0.01/k ≈ 0.2 m/s.
export const FRICTION_PER_S = 0.5;
/// Deeper than this, water is standing: drawn as ponded.
export const PONDED_M = 0.04;
/// Shallower than this, a cell reads as dry.
export const WET_M = 0.0004;

const G = 9.81;
const CFL = 0.4;
const MAX_SPLIT = 64;
const MAX_SPEED = 5;
const PEAK_SHARE = 0.7;
const PEAK_HOUR = 12;
const PEAK_SIGMA = 2.2;

export interface StormSim {
  rows: number;
  cols: number;
  /// Mesh cell size, metres, and its area, square metres.
  cell: number;
  area: number;
  /// Ground, metres; 1 where the cell is in the plot.
  z: Float64Array;
  valid: Uint8Array;
  plotCells: number;
  /// Water depth, metres.
  h: Float64Array;
  /// Pipe fluxes out of each cell, m³/s: west, east, north (row − 1), south.
  fL: Float64Array;
  fR: Float64Array;
  fU: Float64Array;
  fD: Float64Array;
  /// Ground just past the plot on each side (west, east, north, south), NaN where the neighbour is in the plot.
  edge: Float64Array;
  /// Flow velocity, m/s, east and north.
  vx: Float64Array;
  vy: Float64Array;
  /// The storm's runoff depth, metres of water over the plot.
  runoffM: number;
  /// Whole base steps taken, and flow seconds owed toward the next.
  steps: number;
  carry: number;
  inM3: number;
  exitedM3: number;
  maxDepthM: number;
  maxSpeed: number;
}

export interface StormSummary {
  /// 0 at the first drop, 1 when the drain-down ends.
  progress: number;
  hour: number;
  isRaining: boolean;
  /// The rain's pace now, as a share of the day's total per hour.
  rainRate: number;
  rainedM3: number;
  totalWaterM3: number;
  maxDepthM: number;
  exitedM3: number;
}

// Abramowitz & Stegun 7.1.26 (|error| < 1.5e-7).
function erf(x: number): number {
  const s = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}
const phi = (x: number) => 0.5 * (1 + erf(x / Math.SQRT2));
const P0 = phi((0 - PEAK_HOUR) / PEAK_SIGMA);
const P1 = phi((RAIN_HOURS - PEAK_HOUR) / PEAK_SIGMA);

/// Share of the day's rain fallen by `hour`: 0 at the start, 1 from hour 24 on.
export function rainFraction(hour: number): number {
  if (!(hour > 0)) return 0;
  if (hour >= RAIN_HOURS) return 1;
  const bell = (phi((hour - PEAK_HOUR) / PEAK_SIGMA) - P0) / (P1 - P0);
  return (1 - PEAK_SHARE) * (hour / RAIN_HOURS) + PEAK_SHARE * bell;
}

/// The rain's pace at `hour`, as a share of the day's total per hour (0 once it stops).
export function rainIntensity(hour: number): number {
  if (hour < 0 || hour >= RAIN_HOURS) return 0;
  const x = (hour - PEAK_HOUR) / PEAK_SIGMA;
  const pdf = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  return (1 - PEAK_SHARE) / RAIN_HOURS + (PEAK_SHARE * pdf) / PEAK_SIGMA / (P1 - P0);
}

/// The storm on this mesh, before the first drop. `runoffM` is the runoff depth in metres.
export function createStormSim(mesh: TerrainMesh, runoffM: number): StormSim {
  const { rows, cols } = mesh;
  const n = rows * cols;
  const z = new Float64Array(n);
  const valid = new Uint8Array(n);
  let plotCells = 0;
  for (let i = 0; i < n; i++) {
    const v = mesh.heights[i];
    if (typeof v === "number" && Number.isFinite(v)) { z[i] = v; valid[i] = 1; plotCells++; }
  }
  const edge = new Float64Array(4 * n).fill(NaN);
  const inPlot = (r: number, c: number) => r >= 0 && c >= 0 && r < rows && c < cols && valid[r * cols + c] === 1;
  const sides: [number, number][] = [[0, -1], [0, 1], [-1, 0], [1, 0]];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (!valid[i]) continue;
      sides.forEach(([dr, dc], s) => {
        if (inPlot(r + dr, c + dc)) return;
        edge[s * n + i] = inPlot(r - dr, c - dc) ? 2 * z[i] - z[(r - dr) * cols + c - dc] : z[i];
      });
    }
  }
  const cell = mesh.cell_m;
  const sim: StormSim = {
    rows, cols, cell, area: cell * cell, z, valid, plotCells,
    h: new Float64Array(n), fL: new Float64Array(n), fR: new Float64Array(n), fU: new Float64Array(n), fD: new Float64Array(n),
    edge, vx: new Float64Array(n), vy: new Float64Array(n),
    runoffM: Math.max(0, Number.isFinite(runoffM) ? runoffM : 0),
    steps: 0, carry: 0, inM3: 0, exitedM3: 0, maxDepthM: 0, maxSpeed: 0,
  };
  return sim;
}

/// Back to before the first drop.
export function resetStormSim(sim: StormSim): StormSim {
  for (const a of [sim.h, sim.fL, sim.fR, sim.fU, sim.fD, sim.vx, sim.vy]) a.fill(0);
  sim.steps = 0;
  sim.carry = 0;
  sim.inM3 = 0;
  sim.exitedM3 = 0;
  sim.maxDepthM = 0;
  sim.maxSpeed = 0;
  return sim;
}

export function stormHour(sim: StormSim): number {
  return (sim.steps * BASE_STEP_S) / FLOW_SECONDS_PER_HOUR;
}

/// One pipe-model step of `dt` seconds, after `rain` metres of water fall on every plot cell.
function substep(sim: StormSim, dt: number, rain: number): void {
  const { rows, cols, area, z, valid, h, fL, fR, fU, fD, edge, vx, vy, cell } = sim;
  const n = rows * cols;
  const damp = Math.exp(-FRICTION_PER_S * dt);
  if (rain > 0) {
    for (let i = 0; i < n; i++) if (valid[i]) h[i] += rain;
    sim.inM3 += rain * area * sim.plotCells;
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (!valid[i]) continue;
      const hi = h[i];
      if (hi <= 0) { fL[i] = fR[i] = fU[i] = fD[i] = 0; continue; }
      const H = z[i] + hi;
      const k = dt * G * hi;
      const w = c > 0 && valid[i - 1] ? z[i - 1] + h[i - 1] : edge[i];
      const e = c < cols - 1 && valid[i + 1] ? z[i + 1] + h[i + 1] : edge[n + i];
      const u = r > 0 && valid[i - cols] ? z[i - cols] + h[i - cols] : edge[2 * n + i];
      const d = r < rows - 1 && valid[i + cols] ? z[i + cols] + h[i + cols] : edge[3 * n + i];
      let l = Math.max(0, fL[i] * damp + k * (H - w));
      let rr = Math.max(0, fR[i] * damp + k * (H - e));
      let uu = Math.max(0, fU[i] * damp + k * (H - u));
      let dd = Math.max(0, fD[i] * damp + k * (H - d));
      const out = (l + rr + uu + dd) * dt;
      if (out > hi * area) {
        const K = (hi * area) / out;
        l *= K; rr *= K; uu *= K; dd *= K;
      }
      fL[i] = l; fR[i] = rr; fU[i] = uu; fD[i] = dd;
    }
  }
  let maxH = 0, maxV = 0, exited = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (!valid[i]) continue;
      const west = c > 0 && valid[i - 1], east = c < cols - 1 && valid[i + 1];
      const north = r > 0 && valid[i - cols], south = r < rows - 1 && valid[i + cols];
      const inW = west ? fR[i - 1] : 0, inE = east ? fL[i + 1] : 0;
      const inN = north ? fD[i - cols] : 0, inS = south ? fU[i + cols] : 0;
      const out = fL[i] + fR[i] + fU[i] + fD[i];
      exited += (west ? 0 : fL[i]) + (east ? 0 : fR[i]) + (north ? 0 : fU[i]) + (south ? 0 : fD[i]);
      const next = h[i] + (dt * (inW + inE + inN + inS - out)) / area;
      h[i] = next > 0 ? next : 0;
      // Eastward and northward flux through the cell, averaged over its two faces, per metre of width.
      const qx = (inW - fL[i] + fR[i] - inE) / (2 * cell);
      const qy = (fU[i] - inN + inS - fD[i]) / (2 * cell);
      const depth = Math.max(h[i], 1e-3);
      const sx = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, qx / depth));
      const sy = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, qy / depth));
      vx[i] = sx; vy[i] = sy;
      if (h[i] > maxH) maxH = h[i];
      const sp = Math.abs(sx) + Math.abs(sy);
      if (sp > maxV) maxV = sp;
    }
  }
  sim.exitedM3 += exited * dt;
  sim.maxDepthM = maxH;
  sim.maxSpeed = maxV;
}

/// One base step: the rain due in it, then as many even substeps as the wave speed needs.
function baseStep(sim: StormSim): void {
  const t0 = sim.steps * BASE_STEP_S;
  const h0 = t0 / FLOW_SECONDS_PER_HOUR, h1 = (t0 + BASE_STEP_S) / FLOW_SECONDS_PER_HOUR;
  const rain = sim.runoffM * Math.max(0, rainFraction(h1) - rainFraction(h0));
  const wave = Math.sqrt(G * sim.maxDepthM) + sim.maxSpeed;
  const split = Math.min(MAX_SPLIT, Math.max(1, Math.ceil((BASE_STEP_S * wave) / (CFL * sim.cell))));
  const dt = BASE_STEP_S / split;
  for (let k = 0; k < split; k++) substep(sim, dt, rain / split);
  sim.steps++;
}

/// Run the storm on by `seconds` of water flow (whole base steps; the rest is carried).
export function stepStormSim(sim: StormSim, seconds: number): StormSim {
  const end = STORM_HOURS * FLOW_SECONDS_PER_HOUR;
  sim.carry += Math.max(0, seconds);
  while (sim.carry >= BASE_STEP_S - 1e-9 && sim.steps * BASE_STEP_S < end) {
    baseStep(sim);
    sim.carry -= BASE_STEP_S;
  }
  if (sim.steps * BASE_STEP_S >= end) sim.carry = 0;
  return sim;
}

/// Bring the storm to `hour` (going back starts it again). With `until`, stop
/// once `now()` passes it and report false; the next call carries on from there.
export function advanceToHour(sim: StormSim, hour: number, until?: { now: () => number; deadline: number }): boolean {
  const target = Math.round((Math.min(STORM_HOURS, Math.max(0, hour)) * FLOW_SECONDS_PER_HOUR) / BASE_STEP_S);
  if (target < sim.steps) resetStormSim(sim);
  sim.carry = 0;
  while (sim.steps < target) {
    baseStep(sim);
    if (until && (sim.steps & 7) === 0 && until.now() > until.deadline) return sim.steps >= target;
  }
  return true;
}

export function stormSummary(sim: StormSim): StormSummary {
  const hour = stormHour(sim);
  let water = 0;
  for (let i = 0; i < sim.h.length; i++) water += sim.h[i];
  return {
    progress: Math.min(1, hour / STORM_HOURS),
    hour,
    isRaining: hour < RAIN_HOURS,
    rainRate: rainIntensity(hour),
    rainedM3: sim.inM3,
    totalWaterM3: water * sim.area,
    maxDepthM: sim.maxDepthM,
    exitedM3: sim.exitedM3,
  };
}
