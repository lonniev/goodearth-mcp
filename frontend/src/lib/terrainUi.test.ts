// Run: node --experimental-strip-types --test src/lib/terrainUi.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  FIGURES, figureShown, gradeWord, pageLabel, parcelQuery, plainFault, showElevation, TERRAIN_TABS, toggleSpot,
  WATER_VIEWS,
} from "./terrainUi.ts";

describe("terrain tabs", () => {
  it("are Elevation, Soil, Sun, Water and Parcel, Elevation first", () => {
    assert.deepEqual([...TERRAIN_TABS], ["elevation", "soil", "sun", "water", "parcel"]);
  });

  it("Water holds the water balance and Storm; Trench is gone", () => {
    assert.deepEqual([...WATER_VIEWS], ["balance", "storm"]);
  });

  it("every tab and Water view has its words, and Trench and the coming-later notes have none", async () => {
    const en = (await import("../i18n/en.ts")).default as Record<string, string>;
    for (const k of TERRAIN_TABS) assert.ok(en[`views.terrain.tab.${k}`], k);
    for (const k of WATER_VIEWS) assert.ok(en[`views.terrain.water.${k}`], k);
    const gone = Object.keys(en).filter((k) => /trench|comingLater|stormLater|runStorm/i.test(k));
    assert.deepEqual(gone, []);
  });

  it("the page draws Elevation as its own tab, not inside Water", () => {
    const page = readFileSync(new URL("../views/Terrain.tsx", import.meta.url), "utf8");
    assert.match(page, /tab === "elevation" && <ElevationPane /);
    assert.match(page, /water === "storm" && \(\s*<StormPane /);
    assert.doesNotMatch(page, /trench|LaterPane/i);
  });
});

describe("plainFault", () => {
  it("names an empty balance as funding", () => {
    assert.equal(plainFault("Insufficient credit balance").kind, "funding");
  });

  it("names a source outage as unavailable", () => {
    assert.equal(plainFault("The lidar source did not answer").kind, "unavailable");
  });

  it("does not pass raw JSON through", () => {
    const said = plainFault('{"error":"boom","trace":[1,2]}');
    assert.equal(said.text.includes("{"), false);
  });
});

describe("showElevation", () => {
  it("uses feet for a Fahrenheit reader and metres otherwise", () => {
    assert.equal(showElevation(100, "F"), "328 ft");
    assert.equal(showElevation(100, "C"), "100.0 m");
  });
});

describe("parcelQuery", () => {
  it("joins the fields a lookup was given", () => {
    assert.equal(parcelQuery({ parcelId: "387-120-11531", town: "Middlebury", state: "VT" }),
      "387-120-11531, Middlebury, VT");
  });
});

describe("pageLabel", () => {
  it("names the slice on screen", () => {
    assert.equal(pageLabel(0, 20, 2), "1–2 of 2");
    assert.equal(pageLabel(0, 20, 0), "0 of 0");
  });
});

describe("gradeWord", () => {
  it("capitalises the three grades", () => {
    assert.equal(gradeWord("detailed"), "Detailed");
    assert.equal(gradeWord("screening"), "Screening");
    assert.equal(gradeWord("standard"), "Standard");
  });
});

describe("2D or 3D cutaway", () => {
  it("offers both", () => {
    assert.deepEqual([...FIGURES], ["2d", "3d"]);
  });

  it("opens on the cutaway when the view carries one", () => {
    assert.equal(figureShown(null, true), "3d");
    assert.equal(figureShown("2d", true), "2d");
  });

  it("shows a view kept before the cutaway in 2D, and asks before reading it again for 3D", () => {
    assert.equal(figureShown(null, false), "2d");
    assert.equal(figureShown("3d", false), "load3d");
  });
});

describe("toggleSpot", () => {
  it("marks a low spot, moves the mark, and clears it when chosen again", () => {
    assert.equal(toggleSpot(null, 3), 3);
    assert.equal(toggleSpot(3, 5), 5);
    assert.equal(toggleSpot(5, 5), null);
  });
});
