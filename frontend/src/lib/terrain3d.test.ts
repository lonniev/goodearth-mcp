// Run: node --experimental-strip-types --test src/lib/terrain3d.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arrange, autoExaggeration, buildScene, clampCamera, contourStep, defaultCamera, draw, EXAGGERATIONS,
  makeView, meshPoint, orbit, sampleHeight, spotFraction, surfacePoint, TILT_MAX, TILT_MIN, usableMesh, zoomBy,
  type Ctx, type TerrainMesh,
} from "./terrain3d.ts";
import { insideRing, type MeshXY } from "./terrainOutline.ts";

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

/// The trapezoid()'s own boundary, in mesh units.
const TRAPEZOID_OUTLINE: MeshXY[] = [{ u: 15, v: 0 }, { u: 80, v: 0 }, { u: 71, v: 60 }, { u: 0, v: 60 }];

describe("sampleHeight", () => {
  it("reads a cell corner as the mean of the plot cells that meet there", () => {
    const m = flat(2, 2);
    m.heights = [100, 102, 104, 106];
    assert.equal(sampleHeight(m, 1, 1), 103);
    assert.equal(sampleHeight(m, 0.5, 0), 100.5);
  });
  it("reads past the plot's cells from the nearest ones, with no spike", () => {
    // Only the middle cell of a 3 × 3 mesh is plot; its corners are 100.
    const heights: (number | null)[] = new Array(9).fill(null);
    heights[4] = 100;
    const m: TerrainMesh = { rows: 3, cols: 3, step: 1, cell_m: 1, min_m: 100, max_m: 100, heights };
    for (const [u, v] of [[0, 0], [0.5, 2.7], [3, 3], [1.5, 0.2]]) assert.equal(sampleHeight(m, u, v), 100);
  });
  it("blends smoothly into a null neighbour instead of dropping to it", () => {
    const t = trapezoid();
    let worst = 0;
    for (let v = 0.25; v < 60; v += 0.5) {
      for (let u = 0.25; u < 80; u += 0.5) {
        const a = sampleHeight(t, u, v)!, b = sampleHeight(t, u + 0.5, v)!;
        worst = Math.max(worst, Math.abs(a - b));
      }
    }
    assert.ok(worst < 2, `largest half-cell step ${worst} m`);
  });
});

describe("buildScene along the plot's boundary", () => {
  const wallsOf = (scene: ReturnType<typeof buildScene>) => scene.polys.filter((p) => p.kind === "wall");
  const key = (n: number[]) => n.map((v) => v.toFixed(6)).join(",");

  it("gives each side of the plot one flat wall, facing out", () => {
    const scene = buildScene(trapezoid(), 2, 2, TRAPEZOID_OUTLINE);
    const normals = new Set(wallsOf(scene).map((w) => key(w.normal!)));
    assert.equal(normals.size, 4, "one facing per side, no staircase of cell edges");
    // Each wall's outward normal points away from the plot.
    const { cell_m: cell, rows, cols } = trapezoid();
    for (const w of wallsOf(scene)) {
      const mx = (w.pts[0][0] + w.pts[1][0]) / 2, my = (w.pts[0][1] + w.pts[1][1]) / 2;
      const u = (mx + w.normal![0] * 0.2) / cell + cols / 2, v = rows / 2 - (my + w.normal![1] * 0.2) / cell;
      assert.equal(insideRing(TRAPEZOID_OUTLINE, u, v), false);
    }
  });

  it("faces the same way whichever way the boundary was drawn", () => {
    const a = new Set(wallsOf(buildScene(trapezoid(), 2, 2, TRAPEZOID_OUTLINE)).map((w) => key(w.normal!)));
    const b = new Set(wallsOf(buildScene(trapezoid(), 2, 2, [...TRAPEZOID_OUTLINE].reverse())).map((w) => key(w.normal!)));
    assert.deepEqual([...a].sort(), [...b].sort());
  });

  it("tops every wall on the surface's own edge, so no crack shows between them", () => {
    const scene = buildScene(trapezoid(), 2, 2, TRAPEZOID_OUTLINE);
    const rim = new Set(scene.polys.filter((p) => p.kind === "surface").flatMap((p) => p.pts.map((q) => key(q))));
    const tops = wallsOf(scene).filter((_, i) => i % 3 === 0); // the topsoil band of each step
    for (const w of tops) {
      assert.ok(rim.has(key(w.pts[0])) && rim.has(key(w.pts[1])), "wall top on a surface vertex");
    }
  });

  it("keeps the surface inside the boundary and covers all of it", () => {
    const scene = buildScene(trapezoid(), 2, 2, TRAPEZOID_OUTLINE);
    const { cell_m: cell, rows, cols } = trapezoid();
    let a = 0;
    for (const p of scene.polys.filter((q) => q.kind === "surface")) {
      let s = 0;
      for (let i = 0; i < p.pts.length; i++) {
        const q = p.pts[i], r = p.pts[(i + 1) % p.pts.length];
        s += q[0] * r[1] - r[0] * q[1];
        const u = q[0] / cell + cols / 2, v = rows / 2 - q[1] / cell;
        assert.ok(insideRing(TRAPEZOID_OUTLINE, u, v) || TRAPEZOID_OUTLINE.some((_, k) => {
          const e0 = TRAPEZOID_OUTLINE[k], e1 = TRAPEZOID_OUTLINE[(k + 1) % 4];
          return Math.abs((e1.u - e0.u) * (v - e0.v) - (e1.v - e0.v) * (u - e0.u)) < 1e-6;
        }), "every surface point is inside or on the boundary");
      }
      a += Math.abs(s) / 2;
    }
    const expected = (65 + 71) / 2 * 60 * cell * cell;
    assert.ok(Math.abs(a - expected) / expected < 1e-9);
  });

  it("draws whole cells with cell-edge walls when there is no boundary", () => {
    const walls = wallsOf(buildScene(trapezoid(), 2, 2, null));
    const normals = new Set(walls.map((w) => key(w.normal!)));
    assert.deepEqual([...normals].sort(), [key([0, 1, 0]), key([1, 0, 0]), key([0, -1, 0]), key([-1, 0, 0])].sort());
    assert.deepEqual(buildScene(trapezoid(), 2, 2).polys.length, buildScene(trapezoid(), 2, 2, null).polys.length);
  });
});
