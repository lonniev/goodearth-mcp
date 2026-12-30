// The lidar terrain view kept per plot, and no fare printed beside a button.
// Run: node --experimental-strip-types --test src/lib/terrainStore.test.ts

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Region, TerrainViewResult } from "./mcp.ts";

const store = new Map<string, string>();
let refuseWrites = false;
let quota = Infinity;
const size = () => [...store.values()].reduce((n, v) => n + v.length, 0);
const localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (refuseWrites) throw new Error("SecurityError");
    const before = store.get(k)?.length ?? 0;
    if (size() - before + v.length > quota) throw new Error("QuotaExceededError");
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
(globalThis as { window?: unknown }).window = { localStorage };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });

const { configureTollbooth } = await import("@tollbooth-dpyc/web");
configureTollbooth({ slug: "goodearth", appName: "Good Earth", mcpUrl: "/mcp", operatorUrl: "" } as never);

const {
  forgetSavedTerrain, fromRead, geometryFingerprint, hasTablePage, loadTerrain,
  LOW_SPOTS_PER_PAGE, readPageFor, saveTerrain, tablePage, tablePages, withMoreSpots,
} = await import("./terrainStore.ts");

const farm: Region = { type: "Polygon", coordinates: [[[-73.2, 44.1], [-73.1, 44.1], [-73.1, 44.2], [-73.2, 44.1]]] };
const redrawn: Region = { type: "Polygon", coordinates: [[[-73.2, 44.1], [-73.15, 44.1], [-73.1, 44.2], [-73.2, 44.1]]] };

function view(total: number, page = 0, pageSize = 100): TerrainViewResult {
  const pages = Math.ceil(total / pageSize);
  const start = page * pageSize;
  const items = Array.from({ length: Math.max(0, Math.min(pageSize, total - start)) }, (_, i) => ({
    cells: 10, capacity_m3: 1000 - start - i, max_depth_m: 0.2, row: 1, col: 2, kind: "capacity",
  }));
  return {
    success: true,
    elevation_min_m: { value: 100 }, elevation_max_m: { value: 130 },
    relief_m: { value: 30 }, slope_deg: { value: 4.2 },
    layers: { terrain: { source: "Vermont VCGI 2023 QL1", resolution_m: 0.35, grade: "detailed" } },
    hillshade_png: "iVBORw0KGgo=", contour_png: "iVBORw0KGgo=",
    low_spots: { items, total, page, page_size: pageSize, pages, label: "capacity, not storm ponding" },
    note: "", caveat: "", as_of: "2026-12-30",
  } as unknown as TerrainViewResult;
}

beforeEach(() => { store.clear(); refuseWrites = false; quota = Infinity; });

describe("a terrain view kept for the viewer", () => {
  it("is shown again for the same plot and boundary", () => {
    const fp = geometryFingerprint(farm);
    const saved = fromRead(fp, view(12), 0, 1_000);
    assert.equal(saveTerrain("frogdale", saved), true);
    // A remount reads it back, pictures and all, without asking the tool.
    const back = loadTerrain("frogdale", fp);
    assert.ok(back);
    assert.equal(back.at, 1_000);
    assert.equal(back.view.hillshade_png, "iVBORw0KGgo=");
    assert.equal(back.spots.length, 12);
  });

  it("is not shown for another plot", () => {
    const fp = geometryFingerprint(farm);
    saveTerrain("frogdale", fromRead(fp, view(3), 0));
    assert.equal(loadTerrain("elsewhere", fp), null);
  });

  it("is dropped once the boundary is redrawn", () => {
    saveTerrain("frogdale", fromRead(geometryFingerprint(farm), view(3), 0));
    assert.equal(loadTerrain("frogdale", geometryFingerprint(redrawn)), null);
    // The same outline written with its keys in another order is the same boundary.
    const reordered = { coordinates: (farm as { coordinates: number[][][] }).coordinates, type: "Polygon" } as Region;
    assert.ok(loadTerrain("frogdale", geometryFingerprint(reordered)));
  });

  it("is replaced by a refresh", () => {
    const fp = geometryFingerprint(farm);
    saveTerrain("frogdale", fromRead(fp, view(3), 0, 1_000));
    const fresh = { ...view(4), hillshade_png: "fresh" };
    saveTerrain("frogdale", fromRead(fp, fresh, 0, 2_000));
    const back = loadTerrain("frogdale", fp)!;
    assert.equal(back.at, 2_000);
    assert.equal(back.view.hillshade_png, "fresh");
    assert.equal(back.spots.length, 4);
  });

  it("ignores a damaged or failed copy", () => {
    const fp = geometryFingerprint(farm);
    store.set("goodearth:terrain-view:v1::{frogdale}", "{not json");
    store.set("goodearth:terrain-view:v1::frogdale", "{not json");
    assert.equal(loadTerrain("frogdale", fp), null);
    saveTerrain("frogdale", { ...fromRead(fp, view(1), 0), view: { ...view(1), success: false } });
    assert.equal(loadTerrain("frogdale", fp), null);
  });

  it("is kept per patron", () => {
    const fp = geometryFingerprint(farm);
    store.set("goodearth:patron_npub:v1", "npub-a");
    saveTerrain("frogdale", fromRead(fp, view(2), 0));
    store.set("goodearth:patron_npub:v1", "npub-b");
    assert.equal(loadTerrain("frogdale", fp), null);
    store.set("goodearth:patron_npub:v1", "npub-a");
    assert.ok(loadTerrain("frogdale", fp));
  });
});

describe("a browser that will not keep it", () => {
  it("does not throw when storage refuses", () => {
    refuseWrites = true;
    assert.equal(saveTerrain("frogdale", fromRead(geometryFingerprint(farm), view(2), 0)), false);
    refuseWrites = false;
    assert.equal(loadTerrain("frogdale", geometryFingerprint(farm)), null);
  });

  it("drops the oldest saved views to make room when the store is full", () => {
    const fp = geometryFingerprint(farm);
    const one = JSON.stringify(fromRead(fp, view(2), 0, 1)).length;
    quota = Math.floor(one * 2.5);
    assert.equal(saveTerrain("a", fromRead(fp, view(2), 0, 1_000)), true);
    assert.equal(saveTerrain("b", fromRead(fp, view(2), 0, 2_000)), true);
    assert.equal(saveTerrain("c", fromRead(fp, view(2), 0, 3_000)), true);
    assert.equal(loadTerrain("a", fp), null, "the oldest went");
    assert.ok(loadTerrain("b", fp));
    assert.ok(loadTerrain("c", fp));
  });

  it("gives up quietly when even an empty store is too small", () => {
    quota = 10;
    assert.equal(saveTerrain("a", fromRead(geometryFingerprint(farm), view(2), 0)), false);
  });

  it("works with no storage at all", () => {
    const w = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {};
    try {
      assert.equal(loadTerrain("a", "x"), null);
      assert.equal(saveTerrain("a", fromRead("x", view(1), 0)), false);
      forgetSavedTerrain();
    } finally {
      (globalThis as { window?: unknown }).window = w;
    }
  });
});

describe("forgetting the ground", () => {
  it("forgets this patron's saved views and leaves another's", () => {
    const fp = geometryFingerprint(farm);
    store.set("goodearth:patron_npub:v1", "npub-b");
    saveTerrain("other", fromRead(fp, view(1), 0));
    store.set("goodearth:patron_npub:v1", "npub-a");
    saveTerrain("frogdale", fromRead(fp, view(1), 0));
    store.set("goodearth:regions:v1:npub-a", "[]");
    forgetSavedTerrain();
    assert.equal(loadTerrain("frogdale", fp), null);
    assert.equal(store.get("goodearth:regions:v1:npub-a"), "[]");
    store.set("goodearth:patron_npub:v1", "npub-b");
    assert.ok(loadTerrain("other", fp));
  });
});

describe("low-spot pages", () => {
  it("pages 20 at a time from one read of up to 100, without another read", () => {
    const saved = fromRead(geometryFingerprint(farm), view(45), 0);
    assert.equal(LOW_SPOTS_PER_PAGE, 20);
    assert.equal(tablePages(45), 3);
    for (const p of [0, 1, 2]) assert.equal(hasTablePage(saved, p), true, `page ${p}`);
    assert.equal(tablePage(saved, 0).length, 20);
    assert.equal(tablePage(saved, 2).length, 5);
    assert.equal(tablePage(saved, 1)[0].capacity_m3, 1000 - 20);
  });

  it("asks for the next tool page only past the hundredth low spot", () => {
    let saved = fromRead(geometryFingerprint(farm), view(130, 0), 0);
    assert.equal(saved.view.low_spots.pages, 2);
    assert.equal(hasTablePage(saved, 4), true, "spots 81–100 are kept");
    assert.equal(hasTablePage(saved, 5), false, "spots 101–120 are on the next tool page");
    assert.equal(readPageFor(5), 1);
    saved = withMoreSpots(saved, view(130, 1), 1);
    assert.equal(saved.spots.length, 130);
    assert.equal(hasTablePage(saved, 5), true);
    assert.equal(hasTablePage(saved, 6), true);
    assert.equal(tablePage(saved, 6).length, 10);
    assert.equal(tablePage(saved, 5)[0].capacity_m3, 1000 - 100);
    // A page out of order is not spliced in.
    assert.equal(withMoreSpots(saved, view(130, 1), 1).spots.length, 130);
  });

  it("has one page when there are no low spots", () => {
    const saved = fromRead(geometryFingerprint(farm), view(0), 0);
    assert.equal(tablePages(0), 1);
    assert.deepEqual(tablePage(saved, 0), []);
  });
});

describe("no fare beside a widget", () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

  it("prints no Cost label next to the Terrain buttons", () => {
    const terrain = src("../views/Terrain.tsx");
    assert.doesNotMatch(terrain, /views\.terrain\.cost/);
    assert.doesNotMatch(terrain, /setPrice|\{price\b/);
    assert.doesNotMatch(terrain, />\s*Cost/);
  });

  it("keeps the Cost word off every page but Prices", () => {
    for (const lang of ["en", "es", "fr", "hi", "ja", "zh"]) {
      assert.doesNotMatch(src(`../i18n/${lang}/views.ts`), /"views\.terrain\.cost"/, lang);
    }
  });

  it("still has the Prices page", () => {
    assert.match(src("../views/Prices.tsx"), /export default/);
  });
});
