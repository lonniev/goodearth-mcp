// The season-to-date total behind an accumulating measure's chart.
//
// The Almanac's Rain chart draws each day's inches, and its header says how
// many inches the season has had "so far". The running total drawn on the
// chart has to be that same figure, so it is summed here exactly as the
// server sums it for the header (almanac.running_total and the normal_total
// in almanac_window): from the first day of the season series, a missing day
// carried forward flat, each step rounded to the hundredth.

import type { Measure } from "./mcp";

const hundredths = (v: number) => Math.round(v * 100) / 100;

/// Cumulative sum that carries a gap forward flat rather than dipping.
export function runningTotal(values: (number | null | undefined)[]): number[] {
  let total = 0;
  const out: number[] = [];
  for (const v of values) {
    if (typeof v === "number") total += v;
    out.push(hundredths(total));
  }
  return out;
}

export interface Cumulative {
  /// Season-to-date total on each recorded day.
  actual: number[];
  /// The total carried on through the forecast days.
  forecast: number[];
  /// The normal season's running total, one per day of the band; empty when
  /// the server sent no band.
  normal: number[];
  /// The total on the last recorded day — the header's "so far".
  soFar: number;
  /// The normal total on the last recorded day — the header's "normally by now".
  normalByNow: number | null;
}

/// Running totals for an accumulating measure, or null for one that does not
/// accumulate (a temperature, a wind speed), which has no total to draw.
///
/// Always computed from the first day of the series, which is the season
/// start, never from a zoomed window.
export function cumulativeOf(measure: Measure): Cumulative | null {
  if (!measure.accumulates) return null;
  const act = measure.actual ?? [];
  const fc = measure.forecast ?? [];
  const band = measure.normal ?? [];
  const all = runningTotal([...act, ...fc]);
  const actual = all.slice(0, act.length);
  const forecast = all.slice(act.length);
  const normal = runningTotal(band.map((b) => b.mean));
  const soFar = actual.length ? actual[actual.length - 1] : 0;
  const normalByNow = normal.length && act.length
    ? normal[Math.min(act.length, normal.length) - 1]
    : null;
  return { actual, forecast, normal, soFar, normalByNow };
}
