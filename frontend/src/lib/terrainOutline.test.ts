// Run: node --experimental-strip-types --test src/lib/terrainOutline.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clipOutline, clipToCell, insideRing, meshOutline, type MeshXY } from "./terrainOutline.ts";

const ring = (pts: [number, number][]): MeshXY[] => pts.map(([u, v]) => ({ u, v }));
const area = (r: MeshXY[]) => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p.u * q.v - q.u * p.v; }, 0) / 2);

/// Frogdale Farm's slanted trapezoid on a 10 × 12 mesh.
const TRAPEZOID = ring([[0, 1.6], [9.1, 0], [12, 7.4], [2.2, 10]]);
/// An L with a notch out of its north-east, its sides off the grid lines.
const ELL = ring([[0.3, 0.3], [4.7, 0.3], [4.7, 5.2], [9.6, 5.2], [9.6, 9.7], [0.3, 9.7]]);

describe("meshOutline", () => {
  it("places a polygon's box on the whole grid, north at the top", () => {
    const square = { type: "Polygon", coordinates: [[[-73.2, 44.4], [-73.1, 44.4], [-73.1, 44.5], [-73.2, 44.5], [-73.2, 44.4]]] };
    // 200 × 100 grid cells coarsened by 4: the box is 25 mesh cells wide, 50 tall.
    const out = meshOutline(square, { rows: 200, cols: 100 }, 4)!;
    assert.equal(out.length, 4, "the repeated closing position is dropped");
    const near = (p: MeshXY, u: number, v: number) => Math.abs(p.u - u) < 1e-9 && Math.abs(p.v - v) < 1e-9;
    assert.ok(near(out[0], 0, 50), "south-west corner");
    assert.ok(near(out[1], 25, 50), "south-east corner");
    assert.ok(near(out[2], 25, 0), "north-east corner");
    assert.ok(near(out[3], 0, 0), "north-west corner");
  });

  it("takes a Feature as readily as its bare geometry", () => {
    const geometry = { type: "Polygon", coordinates: [[[0, 0], [2, 0], [1, 1], [0, 0]]] };
    assert.deepEqual(meshOutline({ type: "Feature", geometry }, { rows: 4, cols: 4 }, 1), meshOutline(geometry, { rows: 4, cols: 4 }, 1));
  });

  it("traces a pin as the tool does: a 36-gon touching its box on all four sides", () => {
    const out = meshOutline({ lat: 44.2, lon: -73.3, radius_m: 100 }, { rows: 80, cols: 80 }, 1)!;
    assert.equal(out.length, 36);
    assert.ok(Math.abs(Math.min(...out.map((p) => p.u))) < 1e-9 && Math.abs(Math.max(...out.map((p) => p.u)) - 80) < 1e-9);
    assert.ok(Math.abs(Math.min(...out.map((p) => p.v))) < 1e-9 && Math.abs(Math.max(...out.map((p) => p.v)) - 80) < 1e-9);
  });

  it("gives up without a boundary, a grid size or any area", () => {
    assert.equal(meshOutline(null, { rows: 4, cols: 4 }, 1), null);
    assert.equal(meshOutline({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }, {}, 1), null);
    assert.equal(meshOutline({ type: "Polygon", coordinates: [[[0, 0], [1, 1], [2, 2], [0, 0]]] }, { rows: 4, cols: 4 }, 1), null);
    assert.equal(meshOutline({ type: "Point", coordinates: [0, 0] }, { rows: 4, cols: 4 }, 1), null);
  });
});

describe("clipToCell", () => {
  it("cuts a slanted side straight across the cell", () => {
    const piece = clipToCell(TRAPEZOID, 0, 4);
    assert.ok(piece.length >= 3);
    for (const p of piece) assert.ok(p.u >= 4 - 1e-9 && p.u <= 5 + 1e-9 && p.v >= -1e-9 && p.v <= 1 + 1e-9);
    // The side from (0, 1.6) to (9.1, 0) runs through the cell: the piece is below it.
    assert.ok(area(piece) > 0 && area(piece) < 1);
  });
  it("keeps the inside corner of a concave plot", () => {
    // Cell (5, 4) holds the L's inner corner at (4.7, 5.2).
    const piece = clipToCell(ELL, 5, 4);
    assert.ok(Math.abs(area(piece) - (1 - 0.3 * 0.2)) < 1e-9, "all but the notch's 0.3 × 0.2 corner");
  });
  it("is empty where the plot is not", () => {
    assert.deepEqual(clipToCell(ELL, 2, 7), []);
  });
});

describe("clipOutline", () => {
  for (const [name, r] of [["a slanted trapezoid", TRAPEZOID], ["a concave L", ELL]] as const) {
    it(`covers exactly ${name}, no more and no less`, () => {
      const out = clipOutline(r, 10, 12);
      let covered = 0;
      for (let i = 0; i < out.state.length; i++) {
        if (out.state[i] === 1) covered += 1;
        if (out.state[i] === 2) covered += area(out.pieces.get(i)!);
      }
      assert.ok(Math.abs(covered - area(r)) < 1e-9, `${covered} vs ${area(r)}`);
    });
    it(`walks ${name}'s outline in cell-sized steps, end to end`, () => {
      const { perimeter } = clipOutline(r, 10, 12);
      for (let i = 0; i < perimeter.length; i++) {
        const s = perimeter[i], next = perimeter[(i + 1) % perimeter.length];
        assert.deepEqual(s.b, next.a, "each step starts where the last ended");
        assert.ok(Math.floor(Math.min(s.a.u, s.b.u) + 1e-9) >= Math.ceil(Math.max(s.a.u, s.b.u) - 1e-9) - 1, "never crosses a column line");
        assert.ok(Math.floor(Math.min(s.a.v, s.b.v) + 1e-9) >= Math.ceil(Math.max(s.a.v, s.b.v) - 1e-9) - 1, "never crosses a row line");
      }
    });
  }
  it("leaves the L's notch empty and fills its arms", () => {
    const out = clipOutline(ELL, 10, 12);
    assert.equal(out.state[2 * 12 + 7], 0, "the notch");
    assert.equal(out.state[7 * 12 + 2], 1, "deep in an arm");
    assert.equal(out.state[0], 2, "the corner cell the boundary cuts");
    assert.equal(insideRing(ELL, 7, 2), false);
  });
  it("gives the ring's turning: clockwise on the map is positive", () => {
    assert.ok(clipOutline(TRAPEZOID, 10, 12).area > 0);
    assert.ok(clipOutline([...TRAPEZOID].reverse(), 10, 12).area < 0);
  });
});
