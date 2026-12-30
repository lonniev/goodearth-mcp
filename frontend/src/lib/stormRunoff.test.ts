// Run: node --experimental-strip-types --test src/lib/stormRunoff.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  curveNumber, groupOf, growingSeason, latitudeOf, moistureFromRain, MM_PER_IN, pondingDepth, receivers,
  runoffMm, runStorm, settle, showPonding, showRain, showVolume, spotCell, spotState, withMoisture,
} from "./stormRunoff.ts";
import type { TerrainMesh } from "./terrain3d.ts";

const close = (a: number, b: number, tol: number, what = "") =>
  assert.ok(Math.abs(a - b) <= tol, `${what} ${a} is not within ${tol} of ${b}`);

/// A bowl: heights rise with distance from the centre cell.
function bowl(n = 5, cellM = 10): TerrainMesh {
  const mid = (n - 1) / 2;
  const heights: number[] = [];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) heights.push(100 + Math.hypot(r - mid, c - mid));
  return { rows: n, cols: n, step: 4, cell_m: cellM, min_m: 100, max_m: 103, heights };
}

/// A plane tilted down to the east, so everything runs off its east edge.
function slope(n = 4): TerrainMesh {
  const heights: number[] = [];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) heights.push(110 - c);
  return { rows: n, cols: n, step: 1, cell_m: 10, min_m: 107, max_m: 110, heights };
}

describe("SCS curve-number runoff", () => {
  it("matches TR-55's worked numbers", () => {
    // CN 80, P = 5 in: S = 2.5, Ia = 0.5, Q = 4.5² / 7 = 2.893 in.
    close(runoffMm(5 * MM_PER_IN, 80) / MM_PER_IN, 2.893, 0.001, "Q");
    // CN 61, P = 3 in: S = 6.393, Ia = 1.279, Q = 1.721² / 8.115 = 0.365 in.
    close(runoffMm(3 * MM_PER_IN, 61) / MM_PER_IN, 0.365, 0.001, "Q");
  });

  it("makes no runoff until the rain passes the initial abstraction", () => {
    assert.equal(runoffMm(0.4 * MM_PER_IN, 80), 0); // Ia = 0.5 in
    assert.equal(runoffMm(0, 98), 0);
  });

  it("never makes more runoff than rain", () => {
    for (const cn of [30, 61, 80, 98]) for (const p of [10, 50, 200]) assert.ok(runoffMm(p, cn) < p);
  });
});

describe("curve number", () => {
  it("reads TR-55 table 2-2 by group and cover", () => {
    assert.equal(curveNumber("A", "woods"), 30);
    assert.equal(curveNumber("C", "grass"), 74);
    assert.equal(curveNumber("D", "tilled"), 89);
  });

  it("reads a dual group undrained, and nothing as nothing", () => {
    assert.equal(groupOf("C/D"), "D");
    assert.equal(groupOf("b"), "B");
    assert.equal(groupOf(null), null);
    assert.equal(groupOf("not published"), null);
  });

  it("shifts for the ground before: dry lower, wet higher", () => {
    close(withMoisture(75, "dry"), 55.75, 0.01, "AMC I");
    close(withMoisture(75, "wet"), 87.34, 0.01, "AMC III");
    assert.equal(withMoisture(75, "normal"), 75);
  });
});

describe("the ground before a storm", () => {
  const day = (date: string, rain: number | null, forecast = false) => ({ date, rain_mm: rain, forecast });
  const week = (rains: (number | null)[]) => rains.map((r, i) => day(`2026-12-${String(20 + i).padStart(2, "0")}`, r));

  it("is dry, normal or wet by the five days of rain before today, dormant thresholds in winter", () => {
    assert.equal(moistureFromRain(week([0, 0, 2, 3, 1, 0]), "2026-12-26", 44)?.moisture, "dry"); // 6 mm < 0.5 in
    assert.equal(moistureFromRain(week([0, 5, 5, 5, 5, 0]), "2026-12-26", 44)?.moisture, "normal"); // 20 mm
    assert.equal(moistureFromRain(week([0, 10, 10, 10, 10, 0]), "2026-12-26", 44)?.moisture, "wet"); // 40 mm > 1.1 in
  });

  it("ignores today, the forecast, and missing rain", () => {
    const days = [...week([10, 10, null, 10, 10]), day("2026-12-25", 80), day("2026-12-26", 80, true)];
    assert.equal(moistureFromRain(days, "2026-12-25", 44)?.rainMm, 40);
  });

  it("uses the growing-season thresholds in summer, by hemisphere", () => {
    assert.equal(growingSeason(7, 44), true);
    assert.equal(growingSeason(12, 44), false);
    assert.equal(growingSeason(1, -33), true);
    const july = [1, 2, 3, 4, 5].map((d) => day(`2026-07-0${d}`, 6));
    assert.equal(moistureFromRain(july, "2026-07-06", 44)?.moisture, "dry"); // 30 mm < 1.4 in
  });

  it("says nothing on fewer than five known days", () => {
    assert.equal(moistureFromRain(week([5, 5]), "2026-12-26", 44), null);
  });

  it("finds the plot's latitude from its outline or its circle", () => {
    assert.equal(latitudeOf({ type: "Polygon", coordinates: [[[-73.2, 44.1], [-73.1, 44.1], [-73.1, 44.0]]] }), 44.1);
    assert.equal(latitudeOf({ lat: -33.9, lon: 18.4, radius_m: 50 }), -33.9);
  });
});

describe("routing on the mesh", () => {
  it("sends each cell to its steepest lower neighbour, and a pit nowhere", () => {
    const to = receivers(bowl(3));
    assert.equal(to[4], -1);
    for (const i of [0, 1, 2, 3, 5, 6, 7, 8]) assert.equal(to[i], 4);
  });

  it("skips cells outside the plot", () => {
    const mesh = bowl(3);
    mesh.heights[4] = null;
    const to = receivers(mesh);
    assert.equal(to[4], -1);
    assert.notEqual(to[1], 4);
  });

  it("places a low spot by its full-grid centre, or beside it when that cell is outside", () => {
    const mesh = bowl(5);
    assert.equal(spotCell(mesh, { cells: 1, capacity_m3: 1, max_depth_m: 0.1, row: 9, col: 9 }), 12);
    mesh.heights[12] = null;
    assert.notEqual(spotCell(mesh, { cells: 1, capacity_m3: 1, max_depth_m: 0.1, row: 9, col: 9 }), null);
    assert.equal(spotCell(mesh, { cells: 1, capacity_m3: 1, max_depth_m: 0.1 }), null);
  });
});

describe("where a low spot gathers", () => {
  it("is the pit its centre drains to, when the pit is within its reach", () => {
    const mesh = bowl(5);
    assert.equal(settle(mesh, receivers(mesh), 7, 1.5), 12); // one cell north of the pit
    assert.equal(settle(mesh, receivers(mesh), 0, 1.5), 0); // a corner, two cells off: its own cell
  });

  it("a hollow a cell off the pit still catches the bowl", () => {
    const mesh = bowl(5, 10);
    const off = { cells: 16, capacity_m3: 1e6, max_depth_m: 0.4, row: 5, col: 9 }; // mesh cell 7
    const r = runStorm({ mesh, spots: [off], gridCellM: 2.5, rainMm: 50, cn: 80 });
    assert.ok(r.spots[0].inflowM3 >= r.runoffM3);
  });
});

describe("a storm over a bowl", () => {
  const mesh = bowl(5, 10); // 25 cells of 100 m² = 2500 m², all draining to the centre
  const spot = (capacity: number) => ({ cells: 4, capacity_m3: capacity, max_depth_m: 0.4, row: 9, col: 9 });

  it("gathers the whole bowl's runoff, plus rain on the hollow itself", () => {
    const rain = 50, cn = 80;
    const q = runoffMm(rain, cn);
    const r = runStorm({ mesh, spots: [spot(1e6)], gridCellM: 2.5, rainMm: rain, cn });
    close(r.areaM2, 2500, 1e-9, "area");
    close(r.runoffM3, (q / 1000) * 2500, 1e-9, "runoff");
    const direct = ((rain - q) / 1000) * 4 * 2.5 * 2.5;
    close(r.spots[0].inflowM3, (q / 1000) * 2500 + direct, 1e-9, "inflow");
    assert.equal(r.spots[0].state, "holds");
  });

  it("spills a hollow that is too small, and reports what it holds", () => {
    const r = runStorm({ mesh, spots: [spot(5)], gridCellM: 2.5, rainMm: 75, cn: 85 });
    const s = r.spots[0];
    assert.equal(s.state, "spills");
    assert.ok(s.fill > 1);
    close(s.spillM3, s.inflowM3 - 5, 1e-9, "spill");
    close(r.heldM3, 5, 1e-9, "held");
    assert.equal(s.pondingM, 0.4);
  });

  it("makes nothing on no rain", () => {
    const r = runStorm({ mesh, spots: [spot(5)], gridCellM: 2.5, rainMm: 0, cn: 70 });
    assert.equal(r.runoffM3, 0);
    assert.equal(r.spots[0].fill, 0);
  });

  it("splits a shared cell's water by capacity", () => {
    const r = runStorm({ mesh, spots: [spot(300), spot(100)], gridCellM: 0, rainMm: 50, cn: 80 });
    close(r.spots[0].inflowM3, 3 * r.spots[1].inflowM3, 1e-9, "split");
  });

  it("passes an upstream hollow's spill on to the one below it", () => {
    const up = { cells: 1, capacity_m3: 0.01, max_depth_m: 0.1, row: 0, col: 0 };
    const down = { cells: 1, capacity_m3: 1e6, max_depth_m: 1, row: 9, col: 9 };
    const alone = runStorm({ mesh, spots: [down], gridCellM: 0, rainMm: 50, cn: 80 });
    const both = runStorm({ mesh, spots: [up, down], gridCellM: 0, rainMm: 50, cn: 80 });
    close(both.spots[1].inflowM3, alone.spots[0].inflowM3 - 0.01, 1e-9, "downstream");
  });

  it("leaves out a low spot with no place on the mesh", () => {
    const r = runStorm({ mesh, spots: [{ cells: 1, capacity_m3: 1, max_depth_m: 0.1 }], gridCellM: 1, rainMm: 50, cn: 80 });
    assert.equal(r.unplaced, 1);
    assert.equal(r.spots.length, 0);
  });
});

describe("a storm over a slope", () => {
  it("runs off the plot's low edge: a hollow upslope only gets the cells above it", () => {
    const spot = { cells: 1, capacity_m3: 1e6, max_depth_m: 0.2, row: 0, col: 1 };
    const r = runStorm({ mesh: slope(4), spots: [spot], gridCellM: 0, rainMm: 50, cn: 80 });
    const perCell = (runoffMm(50, 80) / 1000) * 100;
    close(r.spots[0].inflowM3, 2 * perCell, 1e-9, "inflow"); // its own cell and the one west of it
    assert.ok(r.heldM3 < r.runoffM3);
  });
});

describe("states and depths", () => {
  it("calls a hollow near full at three quarters and spilling at full", () => {
    assert.equal(spotState(0.5), "holds");
    assert.equal(spotState(0.75), "brims");
    assert.equal(spotState(1), "spills");
  });

  it("stands a paraboloid hollow a quarter full at half its depth, and full at full", () => {
    assert.equal(pondingDepth(0.4, 0.25), 0.2);
    assert.equal(pondingDepth(0.4, 3), 0.4);
    assert.equal(pondingDepth(0.4, 0), 0);
  });
});

describe("words for the numbers", () => {
  it("says rain in inches or millimetres", () => {
    assert.equal(showRain(50.8, "F"), "2.0 in");
    assert.equal(showRain(50.8, "C"), "51 mm");
  });

  it("says ponding in inches or centimetres, not feet", () => {
    assert.equal(showPonding(0.1524, "F"), "6.0 in");
    assert.equal(showPonding(0.15, "C"), "15 cm");
  });

  it("says volume in US gallons or cubic metres", () => {
    assert.equal(showVolume(1, "F", "en-US"), "264 gal");
    assert.equal(showVolume(1234.4, "C", "en-US"), "1,234 m³");
  });
});
