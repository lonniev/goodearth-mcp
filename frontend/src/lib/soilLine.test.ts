import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setLanguage } from "@tollbooth-dpyc/web";
import type { SoilBand, SoilProfileResult, SoilValue } from "./mcp.ts";
import { bulkDensity, holdsLine, phClass, soilBadge, soilDepth, soilLine, soilSpan, soilWater } from "./soilLine.ts";
import { readTest } from "./soilTest.ts";
import { registerGoodEarth, tr } from "../i18n/index.ts";

await registerGoodEarth();

const v = <T,>(value: T | null, over: Partial<SoilValue<T>> = {}): SoilValue<T> => ({
  value, source: "surveyed", derived: false, p05: null, p95: null, as_of: "2026-09-09",
  reason: value == null ? "not_provided_by_source" : null, ...over,
});

const band = (over: Partial<SoilBand> = {}): SoilBand => ({
  top_cm: 0, bottom_cm: 5, label: "0-5cm",
  sand_pct: v(15.9), silt_pct: v(25.6), clay_pct: v(58.5), texture_class: v("clay", { derived: true }),
  ph_h2o: v(5.9), organic_carbon_pct: v(2.32), bulk_density: v(1.3), cec: v(31.1),
  coarse_fragments_pct: v(0), awc: v(0.16), total_n: v<number>(null),
  ...over,
});

/// The Vergennes clay at Panton, Vermont, as the tool returns it.
const vergennes = (over: Partial<SoilProfileResult> = {}): SoilProfileResult => ({
  success: true, block_id: "b1", as_of: "2026-09-09", fetched_at: "2026-12-15T12:00:00+00:00",
  coverage: "surveyed", source: "ssurgo", components: [],
  bands: [band()],
  column: {
    component: { name: "Vergennes", pct: 88 },
    drainage_class: v("Moderately well drained"),
    hydrologic_group: v("D"),
    restrictive_depth_cm: v<number>(null, { reason: "none_recorded" }),
    restrictive_kind: v<string>(null, { reason: "none_recorded" }),
    awc_root_zone_mm: v(106.4, { derived: true }),
  },
  tests_applied: [], cached: false, next_refresh_on: null, note: "", sources: [],
  ...over,
});

describe("the soil card's line", () => {
  it("reads like the spec's example", () => {
    assert.equal(soilLine(vergennes(), "C"),
      "Moderately well drained clay, moderately acid, holds about 106 mm of water in the root zone.");
  });

  it("follows the units toggle for the water", () => {
    assert.match(soilLine(vergennes(), "F"), /holds about 4\.2 in of water/);
  });

  it("says a modelled profile is modelled", () => {
    const modeled = vergennes({
      coverage: "modeled", source: "soilgrids",
      column: { ...vergennes().column, drainage_class: v<string>(null, { source: "modeled" }), component: null },
    });
    assert.equal(soilLine(modeled, "C"),
      "Modelled, not surveyed: Clay, moderately acid, holds about 106 mm of water in the root zone.");
  });

  it("names water as the survey's answer, not a gap", () => {
    const water = vergennes({
      bands: [band({ texture_class: v<string>(null, { reason: "not_soil" }) })],
      column: { ...vergennes().column, component: { name: "Water", pct: 100 } },
    });
    assert.match(soilLine(water, "C"), /maps this plot as Water/);
  });

  it("says plainly when nothing covers the plot", () => {
    assert.equal(soilLine(vergennes({ coverage: "none" }), "C"), "No soil survey or soil model covers this plot.");
  });

  it("is translated whole, word order and all", async () => {
    await setLanguage("fr");
    assert.equal(soilLine(vergennes(), "C"),
      "Sol modérément bien drainé, texture argile, pH modérément acide, retient environ 106 mm d'eau dans la zone racinaire.");
    await setLanguage("ja");
    assert.equal(soilLine(vergennes(), "C"), "排水やや良好の埴土、中程度の酸性、根域に約 106 mm の水を保持。");
    await setLanguage("en");
  });
});

describe("soil units", () => {
  it("converts depth, water and bulk density only for display", () => {
    assert.equal(soilDepth(15, "C"), "15 cm");
    assert.equal(soilDepth(15, "F"), "5.9 in");
    assert.equal(soilDepth(100, "F"), "39 in");
    assert.equal(soilSpan(0, 5, "C"), "0–5 cm");
    assert.equal(soilSpan(0, 5, "F"), "0–2 in");
    assert.equal(soilWater(106.4, "C"), "106 mm");
    assert.equal(soilWater(106.4, "F"), "4.2 in");
    assert.equal(bulkDensity(1.3, "C"), "1.30 g/cm³");
    assert.equal(bulkDensity(1.3, "F"), "81 lb/ft³");
  });

  it("gives the WaterStrip its one line", () => {
    assert.equal(holdsLine(106.4, "C"), "This plot's soil holds about 106 mm in its first metre.");
  });
});

describe("pH words", () => {
  it("follows the USDA reaction classes", () => {
    assert.equal(phClass(4.0), "extremelyAcid");
    assert.equal(phClass(5.4), "stronglyAcid");
    assert.equal(phClass(5.9), "moderatelyAcid");
    assert.equal(phClass(6.4), "slightlyAcid");
    assert.equal(phClass(7.0), "neutral");
    assert.equal(phClass(8.2), "moderatelyAlkaline");
    assert.equal(phClass(9.5), "veryStronglyAlkaline");
  });
});

describe("the badge under a figure", () => {
  it("says where each figure came from", () => {
    assert.equal(soilBadge(v(5.9)), "Surveyed · USDA");
    assert.equal(soilBadge(v(17.5, { source: "modeled", p05: 0.5, p95: 78.4 })), "Modelled · SoilGrids (0.5–78.4)");
    assert.equal(soilBadge(v(6.6, { source: "measured", as_of: "2026-04-02" })), "Your lab test · 2026-04-02");
  });
});

describe("a soil test typed into the plot editor", () => {
  const t = tr;
  it("reads a test, depth converted to cm", () => {
    assert.deepEqual(readTest(t, "2026-04-02", "6", "in", { ph: "6.4", p_ppm: "30" }),
      { tested_on: "2026-04-02", depth_cm: 6 * 2.54, ph: 6.4, p_ppm: 30 });
    assert.deepEqual(readTest(t, "2026-04-02", "15", "cm", { om_pct: "4,5" }),
      { tested_on: "2026-04-02", depth_cm: 15, om_pct: 4.5 });
  });

  it("says what is missing rather than sending half a test", () => {
    assert.equal(readTest(t, "", "15", "cm", { ph: "6" }), "Say the day the sample was taken.");
    assert.equal(readTest(t, "2026-04-02", "", "cm", { ph: "6" }), "Say how deep the sample went.");
    assert.equal(readTest(t, "2026-04-02", "15", "cm", {}), "Fill in at least one result.");
    assert.equal(readTest(t, "2026-04-02", "15", "cm", { ph: "six" }), "pH needs a number.");
  });
});
