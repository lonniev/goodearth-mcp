import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceToHour, BASE_STEP_S, createStormSim, FLOW_SECONDS_PER_HOUR, rainFraction, rainIntensity, RAIN_HOURS,
  resetStormSim, stepStormSim, STORM_HOURS, stormHour, stormSummary, type StormSim,
} from "./stormFluid.ts";
import type { TerrainMesh } from "./terrain3d.ts";

function mesh(rows: number, cols: number, z: (r: number, c: number) => number | null, cell = 1): TerrainMesh {
  const heights: (number | null)[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) heights.push(z(r, c));
  const hs = heights.filter((v): v is number => v != null);
  return { rows, cols, step: 1, cell_m: cell, min_m: Math.min(...hs), max_m: Math.max(...hs), heights };
}

const water = (s: StormSim) => s.h.reduce((a, b) => a + b, 0) * s.area;
const run = (s: StormSim, seconds: number) => stepStormSim(s, seconds);
const sane = (s: StormSim) => s.h.every((v) => Number.isFinite(v) && v >= 0);

// A plane falling to the south (row grows southward), 1 m cells.
const slope = mesh(20, 20, (r) => 2 - 0.05 * r);

test("rain falls 0 → 1 over the day, peaked at noon, and stops", () => {
  assert.equal(rainFraction(0), 0);
  assert.equal(rainFraction(RAIN_HOURS), 1);
  assert.equal(rainFraction(30), 1);
  let last = 0;
  for (let h = 0.25; h <= 24; h += 0.25) {
    const f = rainFraction(h);
    assert.ok(f >= last - 1e-12, `monotone at ${h}`);
    last = f;
  }
  assert.ok(Math.abs(rainFraction(12) - 0.5) < 1e-6);
  assert.ok(rainIntensity(12) > 4 * rainIntensity(2));
  assert.equal(rainIntensity(24), 0);
  assert.equal(rainIntensity(26), 0);
  // The pace integrates to the whole day.
  let sum = 0;
  for (let h = 0; h < 24; h += 0.01) sum += rainIntensity(h + 0.005) * 0.01;
  assert.ok(Math.abs(sum - 1) < 1e-3);
});

test("water on a slope runs downhill and leaves at the low edge", () => {
  const s = createStormSim(slope, 0);
  for (let c = 6; c < 14; c++) s.h[2 * 20 + c] = 0.1;
  const start = water(s);
  const rowOfMass = () => { let m = 0, w = 0; s.h.forEach((v, i) => { m += v * Math.floor(i / 20); w += v; }); return m / w; };
  run(s, 20);
  assert.ok(rowOfMass() > 4, "the water moved south");
  assert.ok(s.exitedM3 < 0.05 * start, "little has left yet");
  run(s, 400);
  assert.ok(sane(s));
  assert.ok(s.exitedM3 > 0.9 * start, `most left: ${s.exitedM3} of ${start}`);
  // It left over the south edge: the upslope half is dry.
  let north = 0;
  for (let i = 0; i < 10 * 20; i++) north += s.h[i];
  assert.ok(north < 1e-4);
  const v = s.vy.reduce((a, b) => a + b, 0);
  assert.ok(v <= 0, "the flow is southward");
});

// The same slope with a flat-floored pit in rows 4–8, cols 8–12: its floor
// 0.3 m below the south rim, which is the lowest way out.
const pitRows = [4, 8], pitCols = [8, 12];
const inPit = (r: number, c: number) => r >= pitRows[0] && r <= pitRows[1] && c >= pitCols[0] && c <= pitCols[1];
const ground = (r: number) => 1 + 0.02 * (20 - r);
const floor = ground(8) - 0.3;
const rim = ground(9);
const pitted = mesh(21, 21, (r, c) => (inPit(r, c) ? floor : ground(r)));
const capacity = (rim - floor) * 25;

function fillPit(volume: number): StormSim {
  const s = createStormSim(pitted, 0);
  for (let r = pitRows[0]; r <= pitRows[1]; r++) for (let c = pitCols[0]; c <= pitCols[1]; c++) s.h[r * 21 + c] = volume / 25;
  return s;
}
const level = (s: StormSim) => floor + s.h[6 * 21 + 10];

test("a hollow under its rim holds all its water, level and still", () => {
  const s = fillPit(capacity * 0.5);
  run(s, 600);
  assert.ok(sane(s));
  assert.ok(s.exitedM3 < 1e-9);
  assert.ok(Math.abs(level(s) - (floor + (rim - floor) * 0.5)) < 0.01);
  for (let r = pitRows[0]; r <= pitRows[1]; r++) for (let c = pitCols[0]; c <= pitCols[1]; c++) {
    assert.ok(Math.abs(floor + s.h[r * 21 + c] - level(s)) < 0.005, "the pond is level");
  }
});

test("a hollow past its rim fills to the rim, spills over the low side and the water runs on downhill", () => {
  const s = fillPit(capacity * 1.3);
  run(s, 15);
  // Spilled water is running south of the pit, nothing has gone north.
  assert.ok(s.h[13 * 21 + 10] > 1e-4, "the spill reaches downhill");
  for (let c = 0; c < 21; c++) assert.ok(s.h[2 * 21 + c] < 1e-9, "uphill stays dry");
  run(s, 1500);
  assert.ok(sane(s));
  assert.ok(Math.abs(level(s) - rim) < 0.02, `level ${level(s)} near the rim ${rim}`);
  assert.ok(s.exitedM3 > capacity * 0.3 * 0.8, `the excess left: ${s.exitedM3}`);
});

function bumpy(): TerrainMesh {
  // Rolling ground with two hollows and a few cells out of the plot.
  return mesh(32, 28, (r, c) => {
    if ((r - 3) ** 2 + (c - 3) ** 2 < 6 || (r > 28 && c > 24)) return null;
    return 5 + 0.04 * (32 - r) + 0.3 * Math.sin(c / 4) - 0.8 * Math.exp(-((r - 10) ** 2 + (c - 14) ** 2) / 8)
      - 0.5 * Math.exp(-((r - 22) ** 2 + (c - 9) ** 2) / 6);
  }, 2.5);
}

test("no water is made or lost over a whole storm", () => {
  const s = createStormSim(bumpy(), 0.04);
  for (const hour of [3, 12, 20, STORM_HOURS]) {
    advanceToHour(s, hour);
    assert.ok(sane(s));
    const left = water(s) + s.exitedM3;
    assert.ok(Math.abs(left - s.inM3) <= 1e-9 * Math.max(1, s.inM3), `hour ${hour}: ${left} vs ${s.inM3}`);
  }
  const cells = s.valid.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(s.inM3 - 0.04 * cells * s.area) < 1e-9 * s.inM3, "every drop of the runoff fell");
});

test("no runoff, no water", () => {
  const s = createStormSim(bumpy(), 0);
  advanceToHour(s, STORM_HOURS);
  assert.ok(s.h.every((v) => v === 0));
  const sum = stormSummary(s);
  assert.equal(sum.totalWaterM3, 0);
  assert.equal(sum.exitedM3, 0);
  assert.equal(sum.maxDepthM, 0);
});

test("a bigger storm ponds deeper and sends more off the plot", () => {
  const at = (runoff: number) => { const s = createStormSim(bumpy(), runoff); advanceToHour(s, 18); return stormSummary(s); };
  const small = at(0.005), big = at(0.06);
  assert.ok(big.maxDepthM > small.maxDepthM);
  assert.ok(big.exitedM3 > 5 * small.exitedM3);
});

test("steep ground and a cloudburst stay stable: never negative, never NaN", () => {
  const cliff = mesh(24, 24, (r, c) => (c < 12 ? 20 : 0) + Math.sin(r) * 2 + (r % 5 === 0 ? -3 : 0), 0.5);
  const s = createStormSim(cliff, 2);
  for (let hour = 2; hour <= STORM_HOURS; hour += 2) {
    advanceToHour(s, hour);
    assert.ok(sane(s), `hour ${hour}`);
    assert.ok(s.fL.every(Number.isFinite) && s.vx.every(Number.isFinite) && s.vy.every(Number.isFinite));
    assert.ok(Math.abs(water(s) + s.exitedM3 - s.inM3) < 1e-8 * s.inM3);
  }
});

test("the same hour is the same water, however the frames fall", () => {
  const a = createStormSim(bumpy(), 0.03);
  advanceToHour(a, 14);
  const b = createStormSim(bumpy(), 0.03);
  for (let k = 0; k < 5000 && stormHour(b) < 14; k++) stepStormSim(b, 0.37);
  assert.equal(stormHour(b), 14);
  assert.deepEqual([...b.h], [...a.h]);
});

test("the clock: steps, hours, summary, going back and the end", () => {
  const s = createStormSim(bumpy(), 0.03);
  stepStormSim(s, BASE_STEP_S * 0.6);
  assert.equal(s.steps, 0, "a part step waits");
  stepStormSim(s, BASE_STEP_S * 0.6);
  assert.equal(s.steps, 1, "and is carried into the next");
  stepStormSim(s, FLOW_SECONDS_PER_HOUR);
  assert.equal(s.steps, 1 + FLOW_SECONDS_PER_HOUR / BASE_STEP_S);
  advanceToHour(s, 10);
  const wet = water(s);
  assert.ok(wet > 0 && stormSummary(s).isRaining);
  advanceToHour(s, 5);
  assert.equal(stormHour(s), 5);
  assert.ok(water(s) < wet);
  advanceToHour(s, 99);
  const end = stormSummary(s);
  assert.equal(end.hour, STORM_HOURS);
  assert.equal(end.progress, 1);
  assert.equal(end.isRaining, false);
  assert.equal(end.rainRate, 0);
  stepStormSim(s, 100);
  assert.equal(stormHour(s), STORM_HOURS, "the storm ends");
  resetStormSim(s);
  assert.equal(stormHour(s), 0);
  assert.equal(water(s), 0);
  assert.equal(s.exitedM3, 0);
});

test("a deadline stops the run part way and the next call carries on", () => {
  const s = createStormSim(bumpy(), 0.03);
  let calls = 0;
  const done = advanceToHour(s, 10, { now: () => ++calls, deadline: 0 });
  assert.equal(done, false);
  assert.ok(stormHour(s) > 0 && stormHour(s) < 10);
  assert.equal(advanceToHour(s, 10), true);
  assert.equal(stormHour(s), 10);
});
