// The 3D cutaway of a plot's lidar terrain, drawn on a plain <canvas>.
//
// The owner, 2026-12-30: "can we implement the 3D cutaway viewer?"
//
// The tool sends `mesh`: a coarse copy of the heights (at most 96 cells a
// side, row 0 to the north, null outside the plot). Each cell is drawn as one
// lit quad, and the block's sides drop as walls to a flat base, banded
// topsoil, subsoil and rock, so the plot stands as a block cut out of the
// ground. Given the plot's boundary (terrainOutline.ts), the block is cut along
// it exactly — the cells it crosses are clipped to it and the walls follow it,
// one flat face per side — so a slanted side is a clean straight edge, not a
// staircase of cells. Without it, the block is whole cells, walled on every
// cell edge that borders the outside. Painter's algorithm, orthographic: the quads are sorted far
// to near and filled in that order. No 3D engine — a few thousand quads draw
// in a few milliseconds, iPad Safari included.
//
// Everything here is plain arithmetic, so it is tested without a browser; the
// component only measures the canvas, handles the pointer, and calls draw().

import { clipOutline, type MeshXY } from "./terrainOutline.ts";

export interface TerrainMesh {
  rows: number;
  cols: number;
  /// Full-grid cells per mesh cell, each way.
  step: number;
  cell_m: number;
  min_m: number | null;
  max_m: number | null;
  /// Row-major, `rows * cols` long, metres; null outside the plot.
  heights: (number | null)[];
}

export interface Camera {
  /// Degrees clockwise from looking north (0 = standing south of the plot).
  azimuth: number;
  /// Degrees above the horizon.
  tilt: number;
  zoom: number;
  exaggeration: number;
}

export const TILT_MIN = 15;
export const TILT_MAX = 75;
export const ZOOM_MIN = 0.6;
export const ZOOM_MAX = 5;
export const EXAGGERATIONS = [1, 2, 4, 6] as const;

export type Vec3 = [number, number, number];

/// Whether a view's mesh can be drawn. Views kept before the 3D cutaway have none.
export function usableMesh(mesh: unknown): mesh is TerrainMesh {
  const m = mesh as TerrainMesh | null | undefined;
  return !!m && typeof m === "object" && Number.isInteger(m.rows) && Number.isInteger(m.cols)
    && m.rows >= 1 && m.cols >= 1 && typeof m.cell_m === "number" && m.cell_m > 0
    && Array.isArray(m.heights) && m.heights.length === m.rows * m.cols
    && m.heights.some((h) => typeof h === "number");
}

function range(mesh: TerrainMesh): { lo: number; hi: number } {
  let lo = Infinity, hi = -Infinity;
  for (const h of mesh.heights) if (typeof h === "number") { lo = Math.min(lo, h); hi = Math.max(hi, h); }
  return { lo, hi };
}

/// The preset that makes the relief read clearly: about an eighth of the
/// plot's width at full height, never more than the steepest preset.
export function autoExaggeration(mesh: TerrainMesh): number {
  const { lo, hi } = range(mesh);
  const relief = hi - lo;
  const extent = Math.max(mesh.rows, mesh.cols) * mesh.cell_m;
  if (!(relief > 0) || !(extent > 0)) return 1;
  const want = (extent * 0.125) / relief;
  let best: number = EXAGGERATIONS[0];
  for (const e of EXAGGERATIONS) if (Math.abs(Math.log(e / want)) < Math.abs(Math.log(best / want))) best = e;
  return best;
}

export function defaultCamera(mesh: TerrainMesh): Camera {
  return { azimuth: -25, tilt: 38, zoom: 1, exaggeration: autoExaggeration(mesh) };
}

export function clampCamera(c: Camera): Camera {
  const az = ((c.azimuth % 360) + 540) % 360 - 180;
  return {
    azimuth: az,
    tilt: Math.min(TILT_MAX, Math.max(TILT_MIN, c.tilt)),
    zoom: Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, c.zoom)),
    exaggeration: c.exaggeration,
  };
}

/// A drag of (dx, dy) CSS pixels: sideways turns, up and down tilts.
export function orbit(c: Camera, dx: number, dy: number): Camera {
  return clampCamera({ ...c, azimuth: c.azimuth - dx * 0.4, tilt: c.tilt + dy * 0.3 });
}

export function zoomBy(c: Camera, factor: number): Camera {
  return clampCamera({ ...c, zoom: c.zoom * factor });
}

/// Contour spacing in metres: a round step in the reader's unit, at most
/// about fifteen lines across the relief.
export function contourStep(reliefM: number, unit: "F" | "C"): number {
  if (unit === "C") {
    for (const s of [0.5, 1, 2, 5, 10, 20]) if (reliefM / s <= 15) return s;
    return 50;
  }
  const ft = reliefM / 0.3048;
  for (const s of [1, 2, 5, 10, 20, 50]) if (ft / s <= 15) return s * 0.3048;
  return 100 * 0.3048;
}

/// Where a low spot (full-grid `row`/`col`, cell centres) falls in the mesh,
/// in mesh-cell units from the north-west corner.
export function meshPoint(mesh: TerrainMesh, spot: { row?: number; col?: number }): { u: number; v: number } | null {
  if (typeof spot.row !== "number" || typeof spot.col !== "number") return null;
  const step = mesh.step || 1;
  const u = (spot.col + 0.5) / step;
  const v = (spot.row + 0.5) / step;
  if (u < 0 || v < 0 || u > mesh.cols || v > mesh.rows) return null;
  return { u, v };
}

/// Where a low spot falls on the 2D pictures, as fractions of their width and height.
export function spotFraction(spot: { row?: number; col?: number }, rows?: number, cols?: number): { x: number; y: number } | null {
  if (typeof spot.row !== "number" || typeof spot.col !== "number" || !rows || !cols) return null;
  const x = (spot.col + 0.5) / cols;
  const y = (spot.row + 0.5) / rows;
  if (x < 0 || y < 0 || x > 1 || y > 1) return null;
  return { x, y };
}

// --- colour -----------------------------------------------------------------

type RGB = [number, number, number];

/// Low meadow green through olive and tan to a pale buff ridge.
const SURFACE: [number, RGB][] = [
  [0, [86, 122, 64]],
  [0.45, [150, 158, 88]],
  [0.8, [196, 168, 106]],
  [1, [222, 205, 160]],
];
export const LEGEND_STOPS = SURFACE.map(([at, c]) => `rgb(${c.join(",")}) ${Math.round(at * 100)}%`);

const TOPSOIL: RGB = [62, 44, 31];
const SUBSOIL: RGB = [158, 96, 56];
const ROCK: RGB = [92, 86, 80];

function ramp(t: number): RGB {
  const x = Math.min(1, Math.max(0, t));
  for (let i = 1; i < SURFACE.length; i++) {
    const [b, cb] = SURFACE[i];
    const [a, ca] = SURFACE[i - 1];
    if (x <= b) {
      const f = (x - a) / (b - a || 1);
      return [0, 1, 2].map((k) => ca[k] + (cb[k] - ca[k]) * f) as RGB;
    }
  }
  return SURFACE[SURFACE.length - 1][1];
}

function css(c: RGB, light: number): string {
  const k = Math.min(1.15, Math.max(0, light));
  return `rgb(${c.map((v) => Math.min(255, Math.round(v * k))).join(",")})`;
}

// Light from the north-west, 45° up — the 2D hillshade's sun.
export const LIGHT: Vec3 = (() => {
  const az = (315 * Math.PI) / 180, alt = Math.PI / 4;
  return [Math.sin(az) * Math.cos(alt), Math.cos(az) * Math.cos(alt), Math.sin(alt)];
})();

// --- scene ------------------------------------------------------------------

export interface Poly {
  kind: "surface" | "wall";
  pts: Vec3[];
  fill: string;
  /// Outward normal of a wall (horizontal), for facing.
  normal?: Vec3;
  /// Contour segments across a surface quad, and whether each is an index line.
  lines?: { a: Vec3; b: Vec3; index: boolean }[];
  /// The mesh cell (row * cols + col) a surface piece lies on.
  cell?: number;
}

export interface Scene {
  polys: Poly[];
  /// The block's horizontal diagonal and its full height, for fitting it to the canvas.
  diagonal: number;
  height: number;
  /// Height of the block's middle, in scene units.
  zMid: number;
  mesh: TerrainMesh;
  exaggeration: number;
  lo: number;
  hi: number;
  /// Corner heights, (rows + 1) × (cols + 1), scene units (cornerHeights(), exaggerated).
  corners: Float64Array;
}

/// Corner heights in metres, (rows + 1) × (cols + 1): each the mean of the
/// plot cells that meet there. A corner no plot cell touches takes the mean of
/// its filled neighbours, ring by ring outward, so the surface can be read a
/// little past the cells — where the exact boundary cuts across a cell whose
/// centre the plot missed — without a spike or a hole.
export function cornerHeights(mesh: TerrainMesh): Float64Array {
  const { rows, cols } = mesh;
  const W = cols + 1;
  const h = (r: number, c: number): number | null =>
    r < 0 || c < 0 || r >= rows || c >= cols ? null : mesh.heights[r * cols + c];
  let z = new Float64Array((rows + 1) * W).fill(NaN);
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      let sum = 0, n = 0;
      for (const [rr, cc] of [[r - 1, c - 1], [r - 1, c], [r, c - 1], [r, c]]) {
        const v = h(rr, cc);
        if (typeof v === "number") { sum += v; n++; }
      }
      if (n) z[r * W + c] = sum / n;
    }
  }
  for (let missing = z.some(Number.isNaN); missing;) {
    const next = z.slice();
    missing = false;
    let filled = false;
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        if (!Number.isNaN(z[r * W + c])) continue;
        let sum = 0, n = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const rr = r + dr, cc = c + dc;
            if (rr < 0 || cc < 0 || rr > rows || cc > cols) continue;
            const v = z[rr * W + cc];
            if (!Number.isNaN(v)) { sum += v; n++; }
          }
        }
        if (n) { next[r * W + c] = sum / n; filled = true; } else missing = true;
      }
    }
    z = next;
    if (!filled) break;
  }
  return z;
}

/// Bilinear height at mesh point (u, v) over a corner grid, clamped to the mesh.
function bilinear(z: Float64Array, rows: number, cols: number, u: number, v: number): number {
  const W = cols + 1;
  const c0 = Math.min(cols - 1, Math.max(0, Math.floor(u)));
  const r0 = Math.min(rows - 1, Math.max(0, Math.floor(v)));
  const fu = Math.min(1, Math.max(0, u - c0)), fv = Math.min(1, Math.max(0, v - r0));
  const a = z[r0 * W + c0], b = z[r0 * W + c0 + 1], c = z[(r0 + 1) * W + c0], d = z[(r0 + 1) * W + c0 + 1];
  return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
}

const CORNERS = new WeakMap<TerrainMesh, Float64Array>();

/// The ground's height in metres at mesh point (u, v), null if the mesh has none.
/// A mesh is read once and treated as unchanging from then on.
export function sampleHeight(mesh: TerrainMesh, u: number, v: number): number | null {
  let corners = CORNERS.get(mesh);
  if (!corners) CORNERS.set(mesh, (corners = cornerHeights(mesh)));
  const z = bilinear(corners, mesh.rows, mesh.cols, u, v);
  return Number.isFinite(z) ? z : null;
}

/// The lit, contoured, walled block for this mesh at this exaggeration.
/// Scene units are metres, x east and y north from the block's centre, z up.
///
/// With the plot's `outline` (meshOutline()), the block is cut along the
/// boundary itself: cells the boundary crosses are clipped to it, and the
/// walls follow it, one flat face per side of the plot, their tops on the same
/// points as the surface's edge. Without it, the block is built from whole
/// cells, walled on every cell edge that borders the outside.
export function buildScene(mesh: TerrainMesh, exaggeration: number, contourM: number, outline?: MeshXY[] | null): Scene {
  const { rows, cols, cell_m: cell } = mesh;
  const { lo, hi } = range(mesh);
  const relief = Math.max(hi - lo, 0.01);
  const h = (r: number, c: number): number | null =>
    r < 0 || c < 0 || r >= rows || c >= cols ? null : mesh.heights[r * cols + c];

  const W = cols + 1;
  const metres = cornerHeights(mesh);
  const corners = metres.map((m) => (m - lo) * exaggeration);
  const x = (c: number) => (c - cols / 2) * cell;
  const y = (r: number) => (rows / 2 - r) * cell;
  const at = (r: number, c: number): Vec3 => [x(c), y(r), corners[r * W + c]];
  const point = (p: MeshXY): Vec3 => [x(p.u), y(p.v), bilinear(corners, rows, cols, p.u, p.v)];

  const extent = Math.max(rows, cols) * cell;
  const top = relief * exaggeration;
  const depth = Math.max(extent * 0.07, top * 0.3);
  const base = -depth;
  const soil = depth * 0.16;
  const rock = base + depth * 0.3;

  const polys: Poly[] = [];

  /// Cell (r, c)'s corners, NW NE SE SW, and its lit colour.
  const quad = (r: number, c: number): { q: Vec3[]; fill: string } => {
    const nw = at(r, c), ne = at(r, c + 1), se = at(r + 1, c + 1), sw = at(r + 1, c);
    // Surface normal from the diagonals.
    const d1: Vec3 = [se[0] - nw[0], se[1] - nw[1], se[2] - nw[2]];
    const d2: Vec3 = [ne[0] - sw[0], ne[1] - sw[1], ne[2] - sw[2]];
    const n: Vec3 = [d1[1] * d2[2] - d1[2] * d2[1], d1[2] * d2[0] - d1[0] * d2[2], d1[0] * d2[1] - d1[1] * d2[0]];
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    if (n[2] < 0) { n[0] = -n[0]; n[1] = -n[1]; n[2] = -n[2]; }
    const lambert = Math.max(0, (n[0] * LIGHT[0] + n[1] * LIGHT[1] + n[2] * LIGHT[2]) / len);
    const v = h(r, c) ?? lo + (nw[2] + ne[2] + se[2] + sw[2]) / 4 / exaggeration;
    return { q: [nw, ne, se, sw], fill: css(ramp((v - lo) / relief), 0.42 + 0.68 * lambert) };
  };

  /// A wall from a to b on the surface, banded topsoil, subsoil and rock down to the base.
  const wall = (a: Vec3, b: Vec3, normal: Vec3) => {
    const light = 0.55 + 0.5 * Math.max(0, normal[0] * LIGHT[0] + normal[1] * LIGHT[1]) / Math.hypot(LIGHT[0], LIGHT[1]);
    const band = (z1a: number, z1b: number, z2a: number, z2b: number, color: RGB) =>
      polys.push({
        kind: "wall", normal,
        pts: [[a[0], a[1], z1a], [b[0], b[1], z1b], [b[0], b[1], z2b], [a[0], a[1], z2a]],
        fill: css(color, light),
      });
    const sa = Math.max(a[2] - soil, rock), sb = Math.max(b[2] - soil, rock);
    band(a[2], b[2], sa, sb, TOPSOIL);
    band(sa, sb, rock, rock, SUBSOIL);
    band(rock, rock, base, base, ROCK);
  };

  const clipped = outline && outline.length >= 3 ? clipOutline(outline, rows, cols) : null;
  if (clipped) {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const state = clipped.state[r * cols + c];
        if (!state) continue;
        const { q, fill } = quad(r, c);
        const lines = contours(q, exaggeration, lo, contourM);
        if (state === 1) {
          polys.push({ kind: "surface", pts: q, fill, lines, cell: r * cols + c });
          continue;
        }
        const pts = clipped.pieces.get(r * cols + c)!.map(point);
        polys.push({ kind: "surface", pts, fill, lines: lines.flatMap((l) => clipSegment(l, pts)), cell: r * cols + c });
      }
    }
    // Outward is to the left of a ring running clockwise on the map, north up.
    const side = clipped.area > 0 ? 1 : -1;
    for (const { a, b } of clipped.perimeter) {
      const dx = b.u - a.u, dy = a.v - b.v;
      const len = Math.hypot(dx, dy) || 1;
      wall(point(a), point(b), [(side * -dy) / len, (side * dx) / len, 0]);
    }
  } else {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (typeof h(r, c) !== "number") continue;
        const { q, fill } = quad(r, c);
        const [nw, ne, se, sw] = q;
        polys.push({ kind: "surface", pts: q, fill, lines: contours(q, exaggeration, lo, contourM), cell: r * cols + c });

        // A wall on each edge that borders the outside.
        const edges: [Vec3, Vec3, Vec3, number, number][] = [
          [nw, ne, [0, 1, 0], r - 1, c],
          [ne, se, [1, 0, 0], r, c + 1],
          [se, sw, [0, -1, 0], r + 1, c],
          [sw, nw, [-1, 0, 0], r, c - 1],
        ];
        for (const [a, b, normal, rr, cc] of edges) {
          if (typeof h(rr, cc) !== "number") wall(a, b, normal);
        }
      }
    }
  }
  const diagonal = Math.hypot(cols * cell, rows * cell);
  return { polys, diagonal, height: top + depth, zMid: (top + base) / 2, mesh, exaggeration, lo, hi, corners };
}

type Line = { a: Vec3; b: Vec3; index: boolean };

/// Contour segments through one quad (marching squares on its corners).
function contours(q: Vec3[], ex: number, lo: number, stepM: number): Line[] {
  const zs = q.map((p) => p[2] / ex + lo);
  const min = Math.min(...zs), max = Math.max(...zs);
  const out: Line[] = [];
  for (let k = Math.ceil(min / stepM); k * stepM <= max; k++) {
    const level = k * stepM;
    const hits: Vec3[] = [];
    for (let i = 0; i < 4; i++) {
      const p = q[i], s = q[(i + 1) % 4];
      const zp = zs[i], zq = zs[(i + 1) % 4];
      if ((zp < level) !== (zq < level)) {
        const f = (level - zp) / (zq - zp);
        hits.push([p[0] + (s[0] - p[0]) * f, p[1] + (s[1] - p[1]) * f, (level - lo) * ex]);
      }
    }
    for (let i = 0; i + 1 < hits.length; i += 2) out.push({ a: hits[i], b: hits[i + 1], index: k % 5 === 0 });
  }
  return out;
}

/// The parts of a contour segment inside a (possibly concave) piece of surface, seen from above.
function clipSegment(l: Line, poly: Vec3[]): Line[] {
  const { a, b } = l;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const ts = [0, 1];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    const ex = q[0] - p[0], ey = q[1] - p[1];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((p[0] - a[0]) * ey - (p[1] - a[1]) * ex) / den;
    const s = ((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / den;
    if (t > 0 && t < 1 && s >= 0 && s <= 1) ts.push(t);
  }
  ts.sort((m, n) => m - n);
  const lerp = (t: number): Vec3 => [a[0] + dx * t, a[1] + dy * t, a[2] + (b[2] - a[2]) * t];
  const out: Line[] = [];
  for (let i = 1; i < ts.length; i++) {
    if (ts[i] - ts[i - 1] < 1e-9) continue;
    const m = lerp((ts[i] + ts[i - 1]) / 2);
    if (insideXY(poly, m[0], m[1])) out.push({ a: lerp(ts[i - 1]), b: lerp(ts[i]), index: l.index });
  }
  return out;
}

function insideXY(poly: Vec3[], px: number, py: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > py) !== (b[1] > py) && px < ((b[0] - a[0]) * (py - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

/// A point on the surface at mesh coordinates (u, v), in scene units.
export function surfacePoint(scene: Scene, u: number, v: number): Vec3 | null {
  const { rows, cols, cell_m: cell } = scene.mesh;
  const height = bilinear(scene.corners, rows, cols, u, v);
  if (!Number.isFinite(height)) return null;
  return [(u - cols / 2) * cell, (rows / 2 - v) * cell, height];
}

// --- projection ---------------------------------------------------------------

export interface View {
  /// Scene point to canvas pixels, plus depth (larger is farther).
  project: (p: Vec3) => [number, number, number];
  /// Screen direction of north, a unit vector in canvas pixels.
  north: [number, number];
  /// Whether a wall with this outward normal faces the viewer.
  faces: (normal: Vec3) => boolean;
  /// Unit vector from the block toward the viewer, in scene axes.
  eye: Vec3;
}

export function makeView(scene: Scene, cam: Camera, width: number, height: number): View {
  const a = (cam.azimuth * Math.PI) / 180, e = (cam.tilt * Math.PI) / 180;
  const ca = Math.cos(a), sa = Math.sin(a), ce = Math.cos(e), se = Math.sin(e);
  // Fit the block as seen from any side at this tilt, so turning it never
  // changes its size: across, at most its diagonal; up the screen, the
  // diagonal foreshortened by the tilt plus the walls' height.
  const tall = scene.diagonal * se + scene.height * ce;
  const scale = cam.zoom * Math.min((width * 0.92) / (scene.diagonal || 1), (height * 0.86) / (tall || 1));
  const cx = width / 2, cy = height / 2;
  const rot = (p: Vec3): [number, number, number] => {
    const xr = p[0] * ca - p[1] * sa;
    const yr = p[0] * sa + p[1] * ca;
    const z = p[2] - scene.zMid;
    return [xr, z * ce + yr * se, yr * ce - z * se];
  };
  const project = (p: Vec3): [number, number, number] => {
    const [sx, sy, d] = rot(p);
    return [cx + sx * scale, cy - sy * scale, d];
  };
  const n = rot([0, 1, scene.zMid]);
  const nl = Math.hypot(n[0], n[1]) || 1;
  return {
    project,
    north: [n[0] / nl, -n[1] / nl],
    faces: (normal) => normal[0] * sa + normal[1] * ca < -1e-9,
    eye: [-sa * ce, -ca * ce, se],
  };
}

export interface Drawable {
  kind: Poly["kind"];
  /// The scene polygon it was projected from.
  src: Poly;
  pts: [number, number][];
  fill: string;
  depth: number;
  lines?: { a: [number, number]; b: [number, number]; index: boolean }[];
}

/// The polygons to fill, far to near, with walls facing away left out.
export function arrange(scene: Scene, view: View): Drawable[] {
  const out: Drawable[] = [];
  for (const p of scene.polys) {
    if (p.kind === "wall" && p.normal && !view.faces(p.normal)) continue;
    const proj = p.pts.map(view.project);
    // A wall is as near as its top edge: it hangs below the surface it bounds,
    // and must cover whatever lies behind it.
    const depth = p.kind === "wall"
      ? Math.min(...proj.map((q) => q[2]))
      : proj.reduce((s, q) => s + q[2], 0) / proj.length;
    out.push({
      kind: p.kind,
      src: p,
      pts: proj.map((q) => [q[0], q[1]]),
      fill: p.fill,
      depth,
      lines: p.lines?.map((l) => {
        const a = view.project(l.a), b = view.project(l.b);
        return { a: [a[0], a[1]], b: [b[0], b[1]], index: l.index };
      }),
    });
  }
  out.sort((x, y) => y.depth - x.depth);
  return out;
}

/// The parts of CanvasRenderingContext2D the drawing uses.
export type Ctx = Pick<CanvasRenderingContext2D,
  "beginPath" | "moveTo" | "lineTo" | "closePath" | "fill" | "stroke" | "arc" | "clearRect"
  | "save" | "restore" | "setTransform" | "fillText" | "ellipse" | "drawImage"> & {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineJoin: CanvasLineJoin;
  lineCap: CanvasLineCap;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
};

/// The block projected for one camera and canvas, sorted and ready to paint.
/// It holds until the camera, the canvas or the scene changes, so an animated
/// layer repaints from it without projecting the block again.
export interface Frame {
  scene: Scene;
  view: View;
  list: Drawable[];
  width: number;
  height: number;
  dpr: number;
  /// The block's extent on the canvas, CSS pixels.
  box: { left: number; top: number; right: number; bottom: number };
}

export function prepare(scene: Scene, cam: Camera, width: number, height: number, dpr: number): Frame {
  const view = makeView(scene, cam, width, height);
  const list = arrange(scene, view);
  const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const d of list) {
    for (const [x, y] of d.pts) {
      if (x < box.left) box.left = x;
      if (x > box.right) box.right = x;
      if (y < box.top) box.top = y;
      if (y > box.bottom) box.bottom = y;
    }
  }
  return { scene, view, list, width, height, dpr, box };
}

/// Something painted with the block — Storm's water. `surface` paints on a
/// piece of ground right after it, so nearer ground still hides what it adds;
/// `over` paints on top of the whole block.
export interface SceneLayer {
  /// With `queued`, what it adds may be held and painted together by `flush`.
  surface?: (ctx: Ctx, poly: Poly, view: View, queued?: boolean) => void;
  flush?: (ctx: Ctx) => void;
  over?: (ctx: Ctx, frame: Frame) => void;
  /// The cells `surface` paints on; with it, a kept picture of the block can be reused.
  wet?: (cell: number) => boolean;
}

const HIDDEN = new WeakMap<Frame, Uint8Array>();

/// Mesh cells some nearer part of the block may cover on screen, 1 if so.
/// Nearest first, each piece is tested against the highest point on screen
/// the pieces nearer than it reach, column by column, two pixels wide.
export function hiddenCells(frame: Frame): Uint8Array {
  const known = HIDDEN.get(frame);
  if (known) return known;
  const { mesh } = frame.scene;
  const hidden = new Uint8Array(mesh.rows * mesh.cols);
  const BIN = 2;
  const bins = Math.ceil(frame.width / BIN) + 2;
  const top = new Float64Array(bins).fill(Infinity);
  const lo = new Float64Array(bins), hi = new Float64Array(bins);
  for (let k = frame.list.length - 1; k >= 0; k--) {
    const d = frame.list[k];
    const pts = d.pts;
    let x0 = Infinity, x1 = -Infinity;
    for (const [x] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; }
    // Only the columns whose centre the piece spans, so side-by-side pieces never share one.
    const b0 = Math.max(0, Math.ceil(x0 / BIN - 0.5)), b1 = Math.min(bins - 1, Math.floor(x1 / BIN - 0.5));
    if (b1 < b0) continue;
    // The piece's top and bottom in each column it spans.
    lo.fill(Infinity, b0, b1 + 1);
    hi.fill(-Infinity, b0, b1 + 1);
    for (let e = 0; e < pts.length; e++) {
      const a = pts[e], b = pts[(e + 1) % pts.length];
      if (a[0] === b[0]) continue;
      const ea = Math.max(b0, Math.ceil(Math.min(a[0], b[0]) / BIN - 0.5)), eb = Math.min(b1, Math.floor(Math.max(a[0], b[0]) / BIN - 0.5));
      for (let bin = ea; bin <= eb; bin++) {
        const y = a[1] + ((b[1] - a[1]) * ((bin + 0.5) * BIN - a[0])) / (b[0] - a[0]);
        if (y < lo[bin]) lo[bin] = y;
        if (y > hi[bin]) hi[bin] = y;
      }
    }
    for (let bin = b0; bin <= b1; bin++) {
      if (!(hi[bin] >= lo[bin])) continue;
      if (d.src.cell != null && top[bin] < hi[bin] - 1) hidden[d.src.cell] = 1;
      if (lo[bin] < top[bin]) top[bin] = lo[bin];
    }
  }
  HIDDEN.set(frame, hidden);
  return hidden;
}

/// Paint the block alone, for keeping as a picture (render's `kept`).
export function paintBlock(ctx: Ctx, frame: Frame): void {
  ctx.setTransform(frame.dpr, 0, 0, frame.dpr, 0, 0);
  ctx.clearRect(0, 0, frame.width, frame.height);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  paintList(ctx, frame);
}

function paintList(ctx: Ctx, frame: Frame, layer?: SceneLayer): void {
  const { view } = frame;
  for (const d of frame.list) {

    ctx.beginPath();
    ctx.moveTo(d.pts[0][0], d.pts[0][1]);
    for (let i = 1; i < d.pts.length; i++) ctx.lineTo(d.pts[i][0], d.pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = d.fill;
    ctx.fill();
    // The same colour around the edge closes the hairline seams between quads.
    ctx.strokeStyle = d.fill;
    ctx.lineWidth = 0.75;
    ctx.stroke();
    if (d.lines?.length) {
      for (const l of d.lines) {
        ctx.beginPath();
        ctx.moveTo(l.a[0], l.a[1]);
        ctx.lineTo(l.b[0], l.b[1]);
        ctx.strokeStyle = l.index ? "rgba(52,36,24,0.72)" : "rgba(52,36,24,0.38)";
        ctx.lineWidth = l.index ? 1.2 : 0.7;
        ctx.stroke();
      }
    }
    if (layer?.surface && d.kind === "surface") layer.surface(ctx, d.src, view);
  }
}

/// Paint the block, the marked low spot and the north arrow. Sizes in CSS pixels.
export function draw(ctx: Ctx, scene: Scene, cam: Camera, width: number, height: number, dpr: number, marker: { u: number; v: number } | null, layer?: SceneLayer): void {
  render(ctx, prepare(scene, cam, width, height, dpr), marker, layer);
}

/// Paint a prepared frame, with `layer` on it. Given `kept` — paintBlock()'s
/// picture of this frame — the block is copied rather than painted again,
/// unless the layer paints on a cell nearer ground may hide.
export function render(ctx: Ctx, frame: Frame, marker: { u: number; v: number } | null, layer?: SceneLayer, kept?: CanvasImageSource | null): void {
  const { scene, view, width, height, dpr } = frame;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  let copy = !!kept;
  if (copy && layer?.surface) {
    const hidden = hiddenCells(frame);
    if (!layer.wet) copy = false;
    else for (let i = 0; i < hidden.length && copy; i++) if (hidden[i] && layer.wet(i)) copy = false;
  }
  if (copy && kept) {
    ctx.drawImage(kept, 0, 0, width, height);
    // Over a picture of the block, the water can be painted together, style by style.
    if (layer?.surface) for (const d of frame.list) if (d.kind === "surface") layer.surface(ctx, d.src, view, true);
    layer?.flush?.(ctx);
  } else {
    paintList(ctx, frame, layer);
  }
  layer?.over?.(ctx, frame);
  if (marker) {
    const p = surfacePoint(scene, marker.u, marker.v);
    if (p) {
      const [sx, sy] = view.project(p);
      ctx.beginPath();
      ctx.ellipse(sx, sy, 6, 3, 0, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,0.3)";
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx, sy - 26);
      ctx.strokeStyle = "#2C2034";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, sy - 30, 7, 0, Math.PI * 2);
      ctx.fillStyle = "#BC3F2C";
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
  // A compass needle, top left: red to the north, with the N beyond it.
  const [nx, ny] = view.north;
  const ox = 34, oy = 34;
  ctx.beginPath();
  ctx.arc(ox, oy, 15, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.fill();
  ctx.strokeStyle = "rgba(44,32,52,0.3)";
  ctx.lineWidth = 1;
  ctx.stroke();
  const needle = (sign: number, color: string) => {
    ctx.beginPath();
    ctx.moveTo(ox + sign * nx * 11, oy + sign * ny * 11);
    ctx.lineTo(ox - ny * 4, oy + nx * 4);
    ctx.lineTo(ox + ny * 4, oy - nx * 4);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  };
  needle(1, "#BC3F2C");
  needle(-1, "#8A8290");
  ctx.font = "700 11px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#2C2034";
  ctx.fillText("N", ox + nx * 23, oy + ny * 23);
}
