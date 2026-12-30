// Storm's water painted on the 3D cutaway (terrain3d.ts), from the
// shallow-water model in stormFluid.ts.
//
// Each wet piece of ground gets a sheet of water right after it is painted, so
// nearer ground still hides it. The sheet's corners stand on the ground plus
// the water's depth there (the mean of the cells meeting at the corner, at the
// block's vertical exaggeration), so a pond's surface lies level and thins to
// its shore. Thin running water is a light, see-through aqua; standing water a
// deeper cobalt, lit from the north-west with a glint that shifts as the
// surface ripples. Short chevrons ride the flow where it runs, and while the
// rain falls, streaks fall across the block, thicker as the storm builds.

import { LIGHT, surfacePoint, type Ctx, type Frame, type Poly, type Scene, type SceneLayer, type Vec3, type View } from "./terrain3d.ts";
import { PONDED_M, rainIntensity, stormHour, type StormSim } from "./stormFluid.ts";

export type RGB = [number, number, number];
/// Running sheet water and standing pooled water.
export const SHEET_RGB: RGB = [56, 152, 224];
export const POND_RGB: RGB = [20, 88, 172];
/// The flow chevrons.
export const FLOW_RGB: RGB = [236, 248, 255];
/// Flow gathered past this, m² of water per second per metre of width, gets a
/// chevron: rivulets, channels and spills, not the thin sheet everywhere.
export const STREAK_FLOW = 0.015;
const PEAK_RAIN = rainIntensity(12);

function trace(ctx: Ctx, pts: [number, number][], close: boolean): void {
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]);
  if (close) ctx.closePath();
}

/// Water depth at each mesh corner, (rows + 1) × (cols + 1): the mean over the
/// plot cells that meet there, dry ones counting as none.
export function cornerDepths(sim: StormSim): Float64Array {
  const { rows, cols, h, valid } = sim;
  const W = cols + 1;
  const out = new Float64Array((rows + 1) * W);
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      let sum = 0, n = 0;
      for (let dr = -1; dr <= 0; dr++) {
        for (let dc = -1; dc <= 0; dc++) {
          const rr = r + dr, cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
          const i = rr * cols + cc;
          if (valid[i]) { sum += h[i]; n++; }
        }
      }
      out[r * W + c] = n ? sum / n : 0;
    }
  }
  return out;
}

function bilinear(z: Float64Array, rows: number, cols: number, u: number, v: number): number {
  const W = cols + 1;
  const c0 = Math.min(cols - 1, Math.max(0, Math.floor(u)));
  const r0 = Math.min(rows - 1, Math.max(0, Math.floor(v)));
  const fu = Math.min(1, Math.max(0, u - c0)), fv = Math.min(1, Math.max(0, v - r0));
  const a = z[r0 * W + c0], b = z[r0 * W + c0 + 1], c = z[(r0 + 1) * W + c0], d = z[(r0 + 1) * W + c0 + 1];
  return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/// Shallower than this, water is not drawn: a film too thin to see.
export const DRAWN_M = 0.001;
const frac = (x: number) => x - Math.floor(x);
/// A steady pseudo-random 0..1 for an integer.
export function hash01(n: number): number {
  return frac(Math.sin(n * 12.9898 + 78.233) * 43758.5453);
}

/// How deep the water reads, 0 (a film) to 1 (standing water), on a log scale.
export function depthShare(depthM: number): number {
  return clamp01(Math.log(Math.max(depthM, 1e-9) / DRAWN_M) / Math.log(0.3 / DRAWN_M));
}

/// The water's colour at this depth, lit by `lambert` (0..1), with a `glint` (0..1) of sky.
export function waterColor(depthM: number, lambert: number, glint: number): string {
  const { rgb, alpha } = waterTone(depthM, lambert, glint);
  return `rgba(${rgb.map(Math.round).join(",")},${alpha.toFixed(3)})`;
}

function waterTone(depthM: number, lambert: number, glint: number): { rgb: RGB; alpha: number } {
  const t = depthShare(depthM);
  const k = 0.78 + 0.34 * lambert;
  const g = clamp01(glint) * 0.85;
  const rgb = SHEET_RGB.map((s, i) => {
    const base = Math.min(255, (s + (POND_RGB[i] - s) * t) * k);
    return base + (255 - base) * g;
  }) as RGB;
  // A film barely tints the ground; gathered and standing water reads clearly.
  return { rgb, alpha: 0.07 + 0.72 * t };
}

const GROUND = new WeakMap<Poly, RGB>();
function groundOf(poly: Poly): RGB {
  let rgb = GROUND.get(poly);
  if (!rgb) {
    const m = poly.fill.match(/\d+(\.\d+)?/g);
    rgb = m && m.length >= 3 ? [Number(m[0]), Number(m[1]), Number(m[2])] : [128, 128, 128];
    GROUND.set(poly, rgb);
  }
  return rgb;
}

/// Storm's water, rain and flow for the block in `scene`, at wall-clock `clock` seconds (for the motion).
///
/// Each sheet of water is painted solid, its own ground's colour seen through
/// it worked out here, and edged in the same colour as the ground is — so
/// neighbouring sheets meet without the hairline seams see-through fills leave.
/// The contour lines are painted again over it, as faint as the water is deep.
export function waterLayer(sim: StormSim, scene: Scene, clock: number): SceneLayer {
  const { rows, cols, cell_m: cell } = scene.mesh;
  if (rows !== sim.rows || cols !== sim.cols) return {};
  const depth = cornerDepths(sim);
  const ex = scene.exaggeration;
  const raise = (p: Vec3): Vec3 => {
    const u = p[0] / cell + cols / 2, v = rows / 2 - p[1] / cell;
    return [p[0], p[1], p[2] + bilinear(depth, rows, cols, u, v) * ex];
  };
  const n = rows * cols;
  let half: Vec3 | null = null;
  // Chevrons held by style, stroked together by flush().
  const chevrons = new Map<string, [number, number][][]>();

  const surface = (ctx: Ctx, poly: Poly, view: View, queued?: boolean) => {
    const i = poly.cell;
    if (i == null) return;
    const h = sim.h[i];
    if (!(h >= DRAWN_M)) return;
    const pts = poly.pts.map(raise);
    // Newell's normal of the water's surface, ripples on standing water.
    let nx = 0, ny = 0, nz = 0;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k], b = pts[(k + 1) % pts.length];
      nx += (a[1] - b[1]) * (a[2] + b[2]);
      ny += (a[2] - b[2]) * (a[0] + b[0]);
      nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    let len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; }
    // Ripples: two slow waves crossing the pond, so the glint moves across it in bands.
    const still = clamp01((h - PONDED_M / 4) / PONDED_M);
    const wr = Math.floor(i / cols), wc = i % cols;
    nx += still * 0.07 * Math.sin(clock * 1.3 + wc * 0.55 + wr * 0.2);
    ny += still * 0.07 * Math.sin(clock * 1.1 - wr * 0.5 + wc * 0.25);
    len = Math.hypot(nx, ny, nz);
    nx /= len; ny /= len; nz /= len;
    if (!half) {
      const e = view.eye;
      const hx = LIGHT[0] + e[0], hy = LIGHT[1] + e[1], hz = LIGHT[2] + e[2];
      const hl = Math.hypot(hx, hy, hz) || 1;
      half = [hx / hl, hy / hl, hz / hl];
    }
    const lambert = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
    const glint = Math.pow(Math.max(0, nx * half[0] + ny * half[1] + nz * half[2]), 160) * still;
    const { rgb, alpha } = waterTone(h, lambert, glint);
    const ground = groundOf(poly);
    const seen = `rgb(${rgb.map((w, k) => Math.round(ground[k] + (w - ground[k]) * alpha)).join(",")})`;
    const proj = pts.map((q): [number, number] => { const [x, y] = view.project(q); return [x, y]; });
    ctx.beginPath();
    trace(ctx, proj, true);
    ctx.fillStyle = seen;
    ctx.fill();
    ctx.strokeStyle = seen;
    ctx.lineWidth = 0.75;
    ctx.stroke();
    const through = 1 - alpha;
    if (poly.lines?.length && through > 0.05) {
      for (const l of poly.lines) {
        const a = view.project(raise(l.a)), b = view.project(raise(l.b));
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.strokeStyle = `rgba(52,36,24,${((l.index ? 0.72 : 0.38) * through).toFixed(2)})`;
        ctx.lineWidth = l.index ? 1.2 : 0.7;
        ctx.stroke();
      }
    }

    // A chevron riding the flow where it gathers.
    const r = Math.floor(i / cols), c = i % cols;
    const vx = sim.vx[i], vy = sim.vy[i];
    const speed = Math.hypot(vx, vy);
    const flow = speed * h;
    // On the plot's edge, only a real outflow — a channel leaving — gets one.
    const edge = sim.edge;
    const onEdge = !Number.isNaN(edge[i]) || !Number.isNaN(edge[n + i]) || !Number.isNaN(edge[2 * n + i]) || !Number.isNaN(edge[3 * n + i]);
    if (flow < (onEdge ? 4 : 1) * STREAK_FLOW) return;
    const dx = vx / speed, dy = vy / speed;
    const phase = frac(clock * (0.35 + 0.8 * Math.min(1, speed)) + hash01(i));
    const along = (phase - 0.5) * 0.9;
    const cu = c + 0.5 + dx * along, cv = r + 0.5 - dy * along;
    const at = (du: number, dv: number): [number, number] | null => {
      const s = surfacePoint(scene, cu + du, cv + dv);
      if (!s) return null;
      const [x, y] = view.project(raise(s));
      return [x, y];
    };
    const tip = at(dx * 0.32, -dy * 0.32);
    const tail = at(-dx * 0.32, dy * 0.32);
    const wingA = at(dx * 0.05 - dy * 0.2, -dy * 0.05 - dx * 0.2);
    const wingB = at(dx * 0.05 + dy * 0.2, -dy * 0.05 + dx * 0.2);
    if (!tip || !tail || !wingA || !wingB) return;
    const fade = Math.sin(Math.PI * phase);
    const strength = Math.round(10 * fade * (0.45 + 0.5 * Math.min(1, flow / (8 * STREAK_FLOW)))) / 10;
    if (!(strength > 0)) return;
    const ink = `rgba(${FLOW_RGB.join(",")},${strength})`;
    const shapes = [[tail, tip], [wingA, tip, wingB]];
    if (queued) {
      const list = chevrons.get(ink);
      if (list) list.push(...shapes); else chevrons.set(ink, shapes);
    } else {
      ctx.beginPath();
      for (const s of shapes) trace(ctx, s, false);
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  };

  // Over a kept picture of the block, chevrons go on last, together, above all the water.
  const flush = (ctx: Ctx) => {
    ctx.lineWidth = 1.2;
    for (const [ink, shapes] of chevrons) {
      ctx.beginPath();
      for (const s of shapes) trace(ctx, s, false);
      ctx.strokeStyle = ink;
      ctx.stroke();
    }
    chevrons.clear();
  };

  const over = (ctx: Ctx, frame: Frame) => {
    const pace = rainIntensity(stormHour(sim)) / PEAK_RAIN;
    if (!(pace > 0)) return;
    const { left, top, right, bottom } = frame.box;
    if (!(right > left && bottom > top)) return;
    const w = right - left, tall = bottom - top + 40;
    const drops = Math.round(24 + 236 * Math.min(1, pace));
    ctx.lineWidth = 1;
    ctx.strokeStyle = `rgba(64,104,150,${(0.22 + 0.2 * Math.min(1, pace)).toFixed(3)})`;
    ctx.beginPath();
    for (let k = 0; k < drops; k++) {
      const fall = frac(hash01(k * 3 + 1) + clock * (0.55 + 0.35 * hash01(k * 3 + 2)));
      const y = top - 40 + fall * tall;
      const x = left + hash01(k * 3) * w - (y - top) * 0.18;
      const l = 9 + 6 * hash01(k * 7);
      ctx.moveTo(x, y);
      ctx.lineTo(x + l * 0.26, y - l);
    }
    ctx.stroke();
  };

  return { surface, flush, over, wet: (cell: number) => sim.h[cell] >= DRAWN_M };
}
