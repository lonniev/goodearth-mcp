// Run: node --experimental-strip-types --test src/lib/terrain3d.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arrange, autoExaggeration, buildScene, clampCamera, contourStep, defaultCamera, draw, EXAGGERATIONS,
  makeView, meshPoint, orbit, spotFraction, surfacePoint, TILT_MAX, TILT_MIN, usableMesh, zoomBy,
  type Ctx, type TerrainMesh,
} from "./terrain3d.ts";

/// A square of flat ground, every cell inside.
function flat(rows: number, cols: number, h = 100, cell = 1): TerrainMesh {
  return { rows, cols, step: 1, cell_m: cell, min_m: h, max_m: h, heights: new Array(rows * cols).fill(h) };
}

/// A slanted trapezoid rising 22 m to the south, null outside — Frogdale Farm's shape.
function trapezoid(rows = 60, cols = 80): TerrainMesh {
  const heights: (number | null)[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const inside = c >= (rows - r) * 0.25 && c <= cols - r * 0.15;
      heights.push(inside ? 120 + (22 * r) / rows + 2 * Math.sin(c / 9) : null);
    }
  }
  return { rows, cols, step: 12, cell_m: 4.2, min_m: 118, max_m: 144, heights };
}

describe("usableMesh", () => {
  it("takes a mesh whose heights fill its grid", () => {
    assert.equal(usableMesh(trapezoid()), true);
  });
  it("refuses a view kept before the 3D cutaway, or a broken mesh", () => {
    assert.equal(usableMesh(undefined), false);
    assert.equal(usableMesh({ ...flat(3, 3), heights: [1, 2] }), false);
    assert.equal(usableMesh({ ...flat(3, 3), heights: new Array(9).fill(null) }), false);
  });
});

describe("autoExaggeration", () => {
  it("lifts gentle farm relief and leaves flat ground alone", () => {
    const farm = trapezoid();
    const ex = autoExaggeration(farm);
    assert.ok((EXAGGERATIONS as readonly number[]).includes(ex));
    assert.ok(ex >= 2, `22 m over 336 m should be lifted, got ${ex}`);
    assert.equal(autoExaggeration(flat(4, 4)), 1);
  });
});

describe("camera", () => {
  it("keeps the tilt between the horizon and overhead limits", () => {
    const c = defaultCamera(trapezoid());
    assert.equal(orbit(c, 0, 10_000).tilt, TILT_MAX);
    assert.equal(orbit(c, 0, -10_000).tilt, TILT_MIN);
  });
  it("turns all the way round", () => {
    const c = clampCamera({ azimuth: 0, tilt: 30, zoom: 1, exaggeration: 1 });
    assert.equal(orbit(c, 900, 0).azimuth, clampCamera({ ...c, azimuth: -360 }).azimuth);
    assert.ok(Math.abs(orbit(c, 450, 0).azimuth) <= 180);
  });
  it("zooms within limits", () => {
    const c = clampCamera({ azimuth: 0, tilt: 30, zoom: 1, exaggeration: 1 });
    assert.equal(zoomBy(c, 100).zoom, 5);
    assert.equal(zoomBy(c, 0.01).zoom, 0.6);
  });
});

describe("contourStep", () => {
  it("is a round step in the reader's unit, about fifteen lines at most", () => {
    assert.equal(contourStep(22, "C"), 2);
    assert.ok(Math.abs(contourStep(22, "F") - 5 * 0.3048) < 1e-9);
    assert.equal(contourStep(3, "C"), 0.5);
  });
});

describe("the cutaway block", () => {
  it("has one quad per plot cell and walls only where the plot ends", () => {
    const scene = buildScene(flat(3, 4), 1, 1);
    const surface = scene.polys.filter((p) => p.kind === "surface");
    const walls = scene.polys.filter((p) => p.kind === "wall");
    assert.equal(surface.length, 12);
    // The perimeter is 2 × (3 + 4) = 14 cell edges, each in three bands.
    assert.equal(walls.length, 14 * 3);
  });

  it("drops its walls below the lowest ground", () => {
    const scene = buildScene(trapezoid(), 2, 2);
    const lowestSurface = Math.min(...scene.polys.filter((p) => p.kind === "surface").flatMap((p) => p.pts.map((q) => q[2])));
    const lowestWall = Math.min(...scene.polys.filter((p) => p.kind === "wall").flatMap((p) => p.pts.map((q) => q[2])));
    assert.ok(lowestWall < lowestSurface);
  });

  it("puts nothing where the plot is not", () => {
    const m = trapezoid();
    const scene = buildScene(m, 2, 2);
    const cells = m.heights.filter((h) => h !== null).length;
    assert.equal(scene.polys.filter((p) => p.kind === "surface").length, cells);
  });

  it("keeps the plot's proportions", () => {
    const m = flat(20, 60, 50, 2);
    const scene = buildScene(m, 1, 1);
    const xs = scene.polys.flatMap((p) => p.pts.map((q) => q[0]));
    const ys = scene.polys.flatMap((p) => p.pts.map((q) => q[1]));
    assert.equal(Math.max(...xs) - Math.min(...xs), 120);
    assert.equal(Math.max(...ys) - Math.min(...ys), 40);
  });

  it("draws contour lines across sloping ground", () => {
    const scene = buildScene(trapezoid(), 2, 2);
    const lines = scene.polys.reduce((n, p) => n + (p.lines?.length ?? 0), 0);
    assert.ok(lines > 50);
  });

  it("lights slopes facing the north-west sun brighter than slopes facing away", () => {
    // A ridge running north–south: the west half faces west, the east half east.
    const heights: number[] = [];
    for (let r = 0; r < 4; r++) for (const h of [100, 101, 101, 100]) heights.push(h);
    const scene = buildScene({ rows: 4, cols: 4, step: 1, cell_m: 1, min_m: 100, max_m: 101, heights }, 1, 100);
    const surface = scene.polys.filter((p) => p.kind === "surface");
    const lum = (i: number) => surface[i].fill.match(/\d+/g)!.map(Number).reduce((s, v) => s + v, 0);
    // Row 1: cell 4 faces west (toward the sun), cell 7 faces east.
    assert.ok(lum(4) > lum(7));
  });
});

describe("the view", () => {
  it("shows the wall facing the viewer and hides the one behind", () => {
    const scene = buildScene(flat(2, 2), 1, 1);
    const fromSouth = makeView(scene, { azimuth: 0, tilt: 30, zoom: 1, exaggeration: 1 }, 400, 300);
    assert.equal(fromSouth.faces([0, -1, 0]), true);
    assert.equal(fromSouth.faces([0, 1, 0]), false);
    const fromNorth = makeView(scene, { azimuth: 180, tilt: 30, zoom: 1, exaggeration: 1 }, 400, 300);
    assert.equal(fromNorth.faces([0, 1, 0]), true);
    const walls = arrange(scene, fromSouth).filter((d) => d.kind === "wall");
    // Only the south side: 2 cell edges × 3 bands.
    assert.equal(walls.length, 6);
  });

  it("points north up the screen when standing to the south", () => {
    const scene = buildScene(flat(2, 2), 1, 1);
    const [nx, ny] = makeView(scene, { azimuth: 0, tilt: 40, zoom: 1, exaggeration: 1 }, 400, 300).north;
    assert.ok(Math.abs(nx) < 1e-9 && ny < 0);
    const [ex] = makeView(scene, { azimuth: 90, tilt: 40, zoom: 1, exaggeration: 1 }, 400, 300).north;
    assert.ok(Math.abs(ex) > 0.99);
  });

  it("paints far to near and fits the block on the canvas at any angle", () => {
    const scene = buildScene(trapezoid(), 2, 2);
    for (const azimuth of [0, 45, 135, -90]) {
      const list = arrange(scene, makeView(scene, { azimuth, tilt: 40, zoom: 1, exaggeration: 2 }, 600, 400));
      for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].depth >= list[i].depth);
      for (const d of list) for (const [x, y] of d.pts) assert.ok(x >= 0 && x <= 600 && y >= 0 && y <= 400);
    }
  });
});

describe("low-spot markers", () => {
  it("land on the 2D pictures at the cell's centre", () => {
    assert.deepEqual(spotFraction({ row: 49.5, col: 9.5 }, 100, 20), { x: 0.5, y: 0.5 });
    assert.equal(spotFraction({ row: 3 }, 100, 20), null);
    assert.equal(spotFraction({ row: 3, col: 3 }, undefined, 20), null);
  });

  it("land in the mesh cell that covers them", () => {
    const m = trapezoid();
    assert.deepEqual(meshPoint(m, { row: 119.5, col: 239.5 }), { u: 20, v: 10 });
    assert.equal(meshPoint(m, { row: 5000, col: 1 }), null);
    assert.equal(meshPoint(m, {}), null);
  });

  it("sit on the ground", () => {
    const scene = buildScene(flat(4, 4, 100), 2, 1);
    const p = surfacePoint(scene, 2, 2)!;
    assert.deepEqual(p, [0, 0, 0]);
  });

  it("are drawn as a pin", () => {
    const scene = buildScene(trapezoid(), 2, 2);
    const calls: string[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (_t, k) => (typeof k === "string" && !["fillStyle", "strokeStyle", "lineWidth", "lineJoin", "lineCap", "font", "textAlign", "textBaseline"].includes(k)
        ? (..._a: unknown[]) => { calls.push(k); }
        : undefined),
      set: () => true,
    }) as unknown as Ctx;
    draw(ctx, scene, defaultCamera(trapezoid()), 600, 400, 2, null);
    const without = calls.filter((c) => c === "arc").length;
    calls.length = 0;
    draw(ctx, scene, defaultCamera(trapezoid()), 600, 400, 2, { u: 40, v: 30 });
    assert.equal(calls.filter((c) => c === "arc").length, without + 1);
    assert.ok(calls.includes("ellipse"));
  });
});
