import { test } from "node:test";
import assert from "node:assert/strict";
import { buildScene, defaultCamera, hiddenCells, paintBlock, prepare, render, type Ctx, type TerrainMesh } from "./terrain3d.ts";
import { advanceToHour, createStormSim, PONDED_M, STORM_HOURS } from "./stormFluid.ts";
import { cornerDepths, depthShare, DRAWN_M, hash01, waterColor, waterLayer } from "./stormWater3d.ts";

function mesh(rows: number, cols: number, z: (r: number, c: number) => number | null, cell = 2): TerrainMesh {
  const heights: (number | null)[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) heights.push(z(r, c));
  const hs = heights.filter((v): v is number => v != null);
  return { rows, cols, step: 1, cell_m: cell, min_m: Math.min(...hs), max_m: Math.max(...hs), heights };
}

/// A canvas that records what is painted.
function recorder() {
  const fills: string[] = [];
  const strokes: string[] = [];
  let lineTos = 0;
  let images = 0;
  const ctx = {
    fillStyle: "", strokeStyle: "", lineWidth: 1, lineJoin: "round", lineCap: "round", font: "", textAlign: "left", textBaseline: "alphabetic",
    beginPath() {}, moveTo() {}, closePath() {}, arc() {}, clearRect() {}, save() {}, restore() {}, setTransform() {}, fillText() {}, ellipse() {},
    lineTo() { lineTos++; },
    drawImage() { images++; },
    fill() { fills.push(String(ctx.fillStyle)); },
    stroke() { strokes.push(String(ctx.strokeStyle)); },
  };
  return { ctx: ctx as unknown as Ctx, fills, strokes, lineTos: () => lineTos, images: () => images };
}

const bowl = mesh(12, 12, (r, c) => (r === 0 && c === 0 ? null : 3 + 0.02 * (12 - r) - 0.6 * Math.exp(-((r - 6) ** 2 + (c - 6) ** 2) / 6)));
const isBlueish = (fill: string) => { const m = fill.match(/^rgba?\((\d+),(\d+),(\d+)/); return !!m && Number(m[3]) > Number(m[1]) && Number(m[3]) > Number(m[2]); };

test("corner depth is the mean of the plot cells meeting there", () => {
  const s = createStormSim(mesh(2, 2, (r, c) => (r === 1 && c === 1 ? null : 1)), 0);
  s.h[0] = 0.4; s.h[1] = 0.2; s.h[2] = 0;
  const d = cornerDepths(s);
  assert.equal(d[0], 0.4);
  assert.ok(Math.abs(d[1] - 0.3) < 1e-12);
  assert.ok(Math.abs(d[4] - 0.2) < 1e-12, "the centre: three plot cells, one dry");
  assert.equal(d[8], 0, "the corner only the out-of-plot cell touches");
});

test("shallow water is light and see-through, standing water deep blue and fuller", () => {
  assert.equal(depthShare(0.001), 0);
  assert.equal(depthShare(1), 1);
  const parse = (s: string) => s.match(/[\d.]+/g)!.map(Number);
  const film = parse(waterColor(0.002, 0.7, 0)), pond = parse(waterColor(0.5, 0.7, 0));
  assert.ok(film[3] < pond[3], "a pond is less see-through");
  assert.ok(film[1] > pond[1] && film[0] > pond[0], "a film is lighter");
  const glint = parse(waterColor(0.5, 0.7, 1));
  assert.ok(glint[0] > pond[0] + 100, "a glint washes toward white");
  for (let k = 0; k < 50; k++) { const v = hash01(k); assert.ok(v >= 0 && v < 1); }
});

test("a dry storm paints no water and no rain once it is over", () => {
  const scene = buildScene(bowl, 2, 1);
  const frame = prepare(scene, defaultCamera(bowl), 400, 300, 1);
  const s = createStormSim(bowl, 0);
  advanceToHour(s, STORM_HOURS);
  const rec = recorder();
  render(rec.ctx, frame, null, waterLayer(s, scene, 3));
  const plain = recorder();
  render(plain.ctx, frame, null);
  assert.equal(rec.fills.length, plain.fills.length, "no water");
  assert.equal(rec.lineTos(), plain.lineTos(), "nothing over the block either");
});

test("mid-storm the wet cells get water and the block gets rain; the hollow ponds", () => {
  const scene = buildScene(bowl, 2, 1);
  const frame = prepare(scene, defaultCamera(bowl), 400, 300, 1);
  const s = createStormSim(bowl, 0.08);
  advanceToHour(s, 14);
  const wet = [...s.h].filter((h) => h >= DRAWN_M).length;
  assert.ok(wet > 20);
  assert.ok(s.h[6 * 12 + 6] > PONDED_M, "the hollow holds standing water");
  const rec = recorder();
  render(rec.ctx, frame, null, waterLayer(s, scene, 3));
  const plain = recorder();
  render(plain.ctx, frame, null);
  assert.equal(rec.fills.length - plain.fills.length, wet, "one sheet of water per wet cell");
  // Each sheet is solid: the ground seen through it, bluer than the ground.
  const sheets = rec.fills.filter((f) => !plain.fills.includes(f));
  assert.ok(sheets.length > 0 && sheets.every((f) => f.startsWith("rgb(")));
  const ponded = rec.fills.filter(isBlueish).length;
  assert.ok(ponded > plain.fills.filter(isBlueish).length, "standing water shows blue");
  assert.ok(rec.strokes.some((st) => st.startsWith("rgba(64,104,150")), "rain falls");
  // Gathered flow gets a chevron; the thin sheet does not.
  assert.ok(!rec.strokes.some((st) => st.startsWith("rgba(236,248,255")), "no chevrons on a thin sheet");
  const runs = 5 * 12 + 3;
  s.h[runs] = 0.05; s.vx[runs] = 0.6; s.vy[runs] = 0;
  const flowing = recorder();
  render(flowing.ctx, frame, null, waterLayer(s, scene, 0.3));
  assert.ok(flowing.strokes.some((st) => st.startsWith("rgba(236,248,255")), "chevrons ride gathered flow");
  // After the rain, the drain-down: no rain is drawn.
  advanceToHour(s, 26);
  const after = recorder();
  render(after.ctx, frame, null, waterLayer(s, scene, 3));
  assert.ok(!after.strokes.some((st) => st.startsWith("rgba(64,104,150")));
});

test("a layer for another mesh paints nothing", () => {
  const scene = buildScene(bowl, 2, 1);
  const s = createStormSim(mesh(3, 3, () => 1), 0.1);
  assert.deepEqual(waterLayer(s, scene, 0), {});
});

test("nearer ground hides the cells behind a ridge, and nothing on open ground", () => {
  const open = mesh(16, 16, () => 1);
  const flat = prepare(buildScene(open, 1, 1), { azimuth: 0, tilt: 30, zoom: 1, exaggeration: 1 }, 400, 300, 1);
  assert.equal(hiddenCells(flat).reduce((a, b) => a + b, 0), 0);
  // A wall of ground across row 12, near the viewer standing south.
  const ridged = mesh(16, 16, (r) => (r === 12 ? 12 : 1));
  const frame = prepare(buildScene(ridged, 1, 1), { azimuth: 0, tilt: 20, zoom: 1, exaggeration: 1 }, 400, 300, 1);
  const hidden = hiddenCells(frame);
  assert.equal(hidden[11 * 16 + 8], 1, "just behind the ridge");
  assert.equal(hidden[14 * 16 + 8], 0, "in front of it");
  assert.equal(hiddenCells(frame), hidden, "worked out once per frame");
});

test("with a kept picture, only the water is painted, unless the water lies behind a ridge", () => {
  const scene = buildScene(bowl, 2, 1);
  const frame = prepare(scene, defaultCamera(bowl), 400, 300, 1);
  const kept = recorder();
  paintBlock(kept.ctx, frame);
  const s = createStormSim(bowl, 0.08);
  advanceToHour(s, 14);
  const layer = waterLayer(s, scene, 1);
  const quick = recorder();
  render(quick.ctx, frame, null, layer, {} as CanvasImageSource);
  assert.equal(quick.images(), 1, "the block is copied");
  const wetCells = [...s.h].filter((h) => h >= DRAWN_M).length;
  assert.equal(quick.fills.length, wetCells + 3, "no ground painted again: the water, and the compass's dial and needles");
  const ridged = mesh(16, 16, (r) => (r === 12 ? 12 : 1));
  const rs = buildScene(ridged, 1, 1);
  const rf = prepare(rs, { azimuth: 0, tilt: 20, zoom: 1, exaggeration: 1 }, 400, 300, 1);
  const behind = createStormSim(ridged, 0);
  behind.h[11 * 16 + 8] = 0.1;
  const full = recorder();
  render(full.ctx, rf, null, waterLayer(behind, rs, 1), {} as CanvasImageSource);
  assert.equal(full.images(), 0, "painted whole, so the ridge still hides the water");
  assert.ok(full.fills.length > 200);
});
