// Run: node --experimental-strip-types --test src/lib/terrainUi.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FIGURES, figureShown, gradeWord, pageLabel, parcelQuery, plainFault, showElevation, TERRAIN_TABS, toggleSpot,
} from "./terrainUi.ts";

describe("terrain tabs", () => {
  it("are Soil, Sun, Water and Parcel", () => {
    assert.deepEqual([...TERRAIN_TABS], ["soil", "sun", "water", "parcel"]);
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
