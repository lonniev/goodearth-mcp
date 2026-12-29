// The running total on an accumulating chart ends where the header's "so far" does.
// Run: node --experimental-strip-types --test src/lib/cumulative.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cumulativeOf, runningTotal } from "./cumulative.ts";
import type { Measure } from "./mcp.ts";

/// The server's own sums, ported: almanac.running_total for the season so far,
/// and the normal_total in almanac_window, which adds the band's means over the
/// recorded days only and rounds once.
function serverRunningTotal(values: (number | null)[]): number[] {
  let total = 0;
  return values.map((v) => { if (typeof v === "number") total += v; return Math.round(total * 100) / 100; });
}
function serverHeader(act: (number | null)[], band: { mean: number }[] | null) {
  return {
    actual_total: act.length ? serverRunningTotal(act)[act.length - 1] : 0,
    normal_total: band ? Math.round(band.slice(0, act.length).reduce((s, b) => s + b.mean, 0) * 100) / 100 : undefined,
  };
}

/// A season of daily rain from Sep 1, with dry spells, a few gaps in the
/// record, and a wet fortnight ahead in the forecast.
function rainSeason(): Measure {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const day = () => (rnd() < 0.62 ? 0 : Math.round(rnd() * 180) / 100);
  const actual: (number | null)[] = Array.from({ length: 120 }, (_, i) => (i % 37 === 11 ? null : day()));
  const forecast: (number | null)[] = Array.from({ length: 14 }, day);
  const normal = Array.from({ length: 134 }, () => {
    const mean = Math.round(rnd() * 30) / 100;
    return { min: 0, mean, max: mean * 2 };
  });
  return { unit: "in", actual, forecast, normal, accumulates: true, ...serverHeader(actual, normal) };
}

describe("the running total on an accumulating chart", () => {
  it("ends on the last recorded day at the header's so-far figure", () => {
    const m = rainSeason();
    const c = cumulativeOf(m)!;
    assert.equal(c.actual.length, m.actual.length);
    assert.equal(c.soFar, m.actual_total);
    assert.equal(c.actual[c.actual.length - 1], m.actual_total);
  });

  it("passes the normal total through the header's normally-by-now figure", () => {
    const m = rainSeason();
    const c = cumulativeOf(m)!;
    assert.ok(Math.abs(c.normalByNow! - m.normal_total!) <= 0.011,
      "normal " + c.normalByNow + " vs header " + m.normal_total);
  });

  it("carries on through the forecast from where the season stands", () => {
    const m = rainSeason();
    const c = cumulativeOf(m)!;
    const expected = runningTotal([...m.actual, ...m.forecast]).slice(m.actual.length);
    assert.deepEqual(c.forecast, expected);
    assert.ok(c.forecast[0] >= c.soFar);
  });

  it("carries a missing day forward flat rather than dipping", () => {
    assert.deepEqual(runningTotal([0.5, null, 0.25, undefined]), [0.5, 0.5, 0.75, 0.75]);
  });

  it("is not drawn for a measure that does not accumulate", () => {
    const m: Measure = { ...rainSeason(), accumulates: false };
    assert.equal(cumulativeOf(m), null);
  });

  it("has no normal line when the server sent no band", () => {
    const m: Measure = { ...rainSeason(), normal: null };
    const c = cumulativeOf(m)!;
    assert.deepEqual(c.normal, []);
    assert.equal(c.normalByNow, null);
  });
});

describe("the chart draws the total from the season start", () => {
  const src = readFileSync(new URL("../components/MeasureChart.tsx", import.meta.url), "utf8");

  it("sums the whole series, not the zoomed window", () => {
    assert.match(src, /cumulativeOf\(measure\)/);
    assert.doesNotMatch(src, /cumulativeOf\([^)]*(zoom|dLo|slice)/);
  });

  it("draws it only for a measure that accumulates", () => {
    assert.match(src, /measure\.accumulates \? cumulativeOf/);
  });
});
