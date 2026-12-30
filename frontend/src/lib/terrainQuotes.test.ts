// Run: node --experimental-strip-types --test src/lib/terrainQuotes.test.ts
//
// The Terrain page shows the terrain quotes while it reads the land, and the
// hillshade/contour images are encoded on the server (see tests/test_terrain_view.py).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { LANGUAGES } from "@tollbooth-dpyc/web";
import en from "../i18n/en.ts";
import { TERRAIN_QUOTES } from "./quotes.ts";

const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("terrain quotes", () => {
  it("are seven lines, each with an author and a work", () => {
    assert.equal(TERRAIN_QUOTES.length, 7);
    for (const q of TERRAIN_QUOTES) {
      assert.ok(q.text.trim().length > 0);
      assert.match(q.author, /^(Henry David Thoreau|John Muir|Gilbert White), /);
    }
  });

  it("are translated in every language", async () => {
    for (const { code } of LANGUAGES) {
      const words = (await import(`../i18n/${code}.ts`)).default as Record<string, string>;
      for (let i = 1; i <= TERRAIN_QUOTES.length; i++) {
        const text = words[`lib.quotes.terrain.${i}`];
        assert.ok(text && text.trim().length > 0, `${code} lib.quotes.terrain.${i}`);
      }
    }
    assert.equal(Object.keys(en).filter((k) => k.startsWith("lib.quotes.terrain.")).length, 7);
  });

  it("show on the Terrain page while Soil, Elevation, the water balance, Storm's elevation and Parcel are read, and while Elevation is refreshed", () => {
    const terrain = src("../views/Terrain.tsx");
    assert.match(terrain, /quotes=\{TERRAIN_QUOTES\}/);
    assert.equal(terrain.match(/<TerrainWait \/>/g)?.length, 6);
    assert.match(terrain, /\{busy && <TerrainWait \/>\}/);
  });

  it("show on the Sun tab while the light is cast", () => {
    assert.match(src("../components/SunPanel.tsx"), /loading \? \(\s*<QuoteScroller quotes=\{TERRAIN_QUOTES\}/);
  });
});
