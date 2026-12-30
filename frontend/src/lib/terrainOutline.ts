// The plot's exact outline on the 3D cutaway's mesh, so the block's edge
// follows the boundary the grower drew instead of stepping cell by cell.
//
// The owner, 2026-12-30: "can we anti-alias / smooth the boundaries in the 3D viewer?"
//
// Coordinates are mesh-cell units from the north-west corner: `u` east, `v`
// south, the same as meshPoint(). The tool lays its full grid over the
// plot's bounding box (rows north to south, columns west to east) and the
// mesh groups `step` × `step` of those cells, so a boundary point at a
// fraction (fx, fy) of the box is at (fx · cols / step, fy · rows / step).
//
// Plain arithmetic, tested without a browser.

export interface MeshXY {
  u: number;
  v: number;
}

/// One straight run of the outline that stays inside one mesh cell.
export interface OutlineSegment {
  a: MeshXY;
  b: MeshXY;
}

export interface ClippedOutline {
  /// Per mesh cell, row-major: 0 outside the plot, 1 wholly inside, 2 cut by the boundary.
  state: Uint8Array;
  /// The part of each cut cell inside the plot.
  pieces: Map<number, MeshXY[]>;
  /// The outline in order, split wherever it crosses a cell line.
  perimeter: OutlineSegment[];
  /// Signed area in mesh units (positive when the ring runs clockwise on the map, north up).
  area: number;
}

/// Sides of the polygon a pin-and-radius plot is traced as — the tool's CIRCLE_SIDES.
const PIN_SIDES = 36;
const EPS = 1e-9;

/// The plot's outer ring as (x, y) with x growing east and y north. A polygon
/// gives its longitudes and latitudes. A pin gives a unit 36-gon: only a
/// ring's shape inside its own box matters here, and the tool's pin box is the
/// circle's, which the 36-gon touches on all four sides.
function eastNorthRing(region: unknown): [number, number][] | null {
  let g = region as Record<string, unknown> | null | undefined;
  if (!g || typeof g !== "object") return null;
  if (g.type === "Feature") g = g.geometry as Record<string, unknown> | null | undefined;
  if (!g || typeof g !== "object") return null;
  if (g.type === "Polygon") {
    const ring = (g.coordinates as unknown[] | undefined)?.[0];
    if (!Array.isArray(ring)) return null;
    const out: [number, number][] = [];
    for (const p of ring) {
      if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
      out.push([Number(p[0]), Number(p[1])]);
    }
    return out;
  }
  if (Number.isFinite(g.lat) && Number.isFinite(g.lon)) {
    return Array.from({ length: PIN_SIDES }, (_, i) => {
      const a = (2 * Math.PI * i) / PIN_SIDES;
      return [Math.sin(a), Math.cos(a)] as [number, number];
    });
  }
  return null;
}

/// Twice the signed area of a ring in mesh units.
function area2(ring: MeshXY[]): number {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    s += p.u * q.v - q.u * p.v;
  }
  return s;
}

/// The plot's outline in mesh units, or null when the view cannot be placed
/// (no boundary saved, or a view without its grid size).
export function meshOutline(region: unknown, grid: { rows?: number; cols?: number }, step: number): MeshXY[] | null {
  const ring = eastNorthRing(region);
  if (!ring || !grid.rows || !grid.cols || !(step > 0)) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of ring) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  if (!(maxX > minX) || !(maxY > minY)) return null;
  const U = grid.cols / step, V = grid.rows / step;
  const out: MeshXY[] = [];
  for (const [x, y] of ring) {
    const p = { u: ((x - minX) / (maxX - minX)) * U, v: ((maxY - y) / (maxY - minY)) * V };
    const last = out[out.length - 1];
    if (!last || Math.abs(last.u - p.u) > EPS || Math.abs(last.v - p.v) > EPS) out.push(p);
  }
  // GeoJSON repeats the first position last.
  while (out.length > 1 && Math.abs(out[0].u - out[out.length - 1].u) <= EPS && Math.abs(out[0].v - out[out.length - 1].v) <= EPS) out.pop();
  return out.length >= 3 && Math.abs(area2(out)) > EPS ? out : null;
}

export function insideRing(ring: MeshXY[], u: number, v: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.v > v) !== (b.v > v) && u < ((b.u - a.u) * (v - a.v)) / (b.v - a.v) + a.u) inside = !inside;
  }
  return inside;
}

/// The ring cut to one half-plane (Sutherland–Hodgman), kept where keep() ≥ 0.
function clipHalf(ring: MeshXY[], keep: (p: MeshXY) => number): MeshXY[] {
  const out: MeshXY[] = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    const kp = keep(p), kq = keep(q);
    if (kp >= 0) out.push(p);
    if ((kp >= 0) !== (kq >= 0)) {
      const f = kp / (kp - kq);
      out.push({ u: p.u + (q.u - p.u) * f, v: p.v + (q.v - p.v) * f });
    }
  }
  return out;
}

/// The part of the plot inside mesh cell (r, c). The cell is convex, so
/// clipping the plot to it is exact for any simple plot, concave ones included.
export function clipToCell(ring: MeshXY[], r: number, c: number): MeshXY[] {
  let out = ring;
  out = clipHalf(out, (p) => p.u - c);
  if (out.length) out = clipHalf(out, (p) => c + 1 - p.u);
  if (out.length) out = clipHalf(out, (p) => p.v - r);
  if (out.length) out = clipHalf(out, (p) => r + 1 - p.v);
  return out.length >= 3 && Math.abs(area2(out)) > EPS ? out : [];
}

/// Where the edge p→q crosses the cell lines, as fractions along it, ends included.
function crossings(p: MeshXY, q: MeshXY): number[] {
  const ts = [0, 1];
  for (const [a, b] of [[p.u, q.u], [p.v, q.v]]) {
    if (Math.abs(b - a) <= EPS) continue;
    for (let k = Math.ceil(Math.min(a, b)); k <= Math.floor(Math.max(a, b)); k++) {
      const t = (k - a) / (b - a);
      if (t > EPS && t < 1 - EPS) ts.push(t);
    }
  }
  ts.sort((x, y) => x - y);
  return ts.filter((t, i) => i === 0 || t - ts[i - 1] > EPS);
}

/// The plot on a rows × cols mesh: which cells it covers, the exact part of
/// each cell its boundary cuts, and its outline split at every cell line.
export function clipOutline(ring: MeshXY[], rows: number, cols: number): ClippedOutline {
  const state = new Uint8Array(rows * cols);
  const pieces = new Map<number, MeshXY[]>();
  const perimeter: OutlineSegment[] = [];
  const cell = (x: number, n: number) => Math.min(n - 1, Math.max(0, Math.floor(x)));
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    const ts = crossings(p, q);
    let a = p;
    for (let k = 1; k < ts.length; k++) {
      const b = k === ts.length - 1 ? q : { u: p.u + (q.u - p.u) * ts[k], v: p.v + (q.v - p.v) * ts[k] };
      perimeter.push({ a, b });
      state[cell((a.v + b.v) / 2, rows) * cols + cell((a.u + b.u) / 2, cols)] = 2;
      a = b;
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (state[i] === 2) {
        const piece = clipToCell(ring, r, c);
        if (piece.length) pieces.set(i, piece);
        else state[i] = 0;
      } else if (insideRing(ring, c + 0.5, r + 0.5)) {
        state[i] = 1;
      }
    }
  }
  return { state, pieces, perimeter, area: area2(ring) / 2 };
}
