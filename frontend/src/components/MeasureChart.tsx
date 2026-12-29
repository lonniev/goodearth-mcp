// One measure, three horizons: what is normal here, what has happened, and
// what is coming.
//
// Small and stacked rather than one crowded chart, because the measures do not
// share a unit — degrees, inches and hours on one axis is a picture nobody can
// read. Each keeps the same shape so the eye learns it once: grey band behind
// is the normal range, the solid line is this season, dashed is the forecast.

import { useUnits } from "./Units";
import { type ReactNode, useMemo, useRef } from "react";
import type { Measure } from "../lib/mcp";
import { dateTicks, labelFits, spaceTicks } from "../lib/dateTicks";
import { drawWidth } from "../lib/chartBox";
import { cumulativeOf } from "../lib/cumulative";
import { useBoxWidth } from "../lib/useBoxWidth";
import { useFrameHeight } from "../lib/useFrameHeight";
import { useChartFrame } from "./ui";
import { useChartZoom, windowToDomain } from "../lib/useChartZoom";
import Term from "./Term";
import ZoomControls, { AxisZoom } from "./ZoomControls";
import { Tx } from "@tollbooth-dpyc/web/react";
import { useT, WORDS } from "../i18n";

/// Height, gutters and type are pixels; the WIDTH is the box's own. It was a
/// fixed 740-unit drawing held at a 520 px minimum, which on a phone ran each
/// chart 229 px past the right edge of its card — cutting off exactly the
/// recent weeks and the forecast.
const L = 46, RIGHT_PAD = 14, T_TOP = 10;
/// Top margin when the season total's axis names its unit above the plot,
/// clear of the axis's highest label.
const T_TOTAL = 20;
/// The right gutter when an accumulating measure carries its season total on
/// a second axis there: room for a label such as "43.04".
const RIGHT_AXIS = 40;
/// The season total is drawn in the accrual green the Heat Ledger uses for
/// progress, so it reads apart from the daily readings in their own colour.
const TOTAL = "var(--color-growth)";
/// The height on the page. Full screen takes the height the frame has left —
/// a wide, short strip across an iPad was most of a screen of nothing.
const H_INLINE = 150, H_FULL_MAX = 2000;
/// Room under the plot for the date labels.
const AXIS_H = 32;

export default function MeasureChart({
  measure, dates, forecastDates, label, emoji, color = "var(--color-growth)", zoomable = true, skill,
}: {
  measure: Measure;
  dates: string[];
  forecastDates: string[];
  label: string;
  emoji?: ReactNode;
  color?: string;
  zoomable?: boolean;
  /// How often the forecast for this measure was right here lately.
  skill?: { pct: number; title: string; says: string[] } | null;
}) {
  const u = useUnits();
  const t = useT();
  const { ref: box, width: boxW } = useBoxWidth<HTMLDivElement>();
  const W = drawWidth(boxW);
  // An accumulating measure (rain) also shows its season-to-date total, on a
  // right-hand axis of its own. Summed from the season start, whatever the
  // zoom window shows.
  const cum = useMemo(() => (measure.accumulates ? cumulativeOf(measure) : null), [measure]);
  const R = W - (cum ? RIGHT_AXIS : RIGHT_PAD);
  const card = useRef<HTMLDivElement | null>(null);
  const H = useFrameHeight({ inline: H_INLINE, max: H_FULL_MAX, width: W, card });
  const B = H - AXIS_H;
  const T = cum ? T_TOTAL : T_TOP;
  // On the page, the frame's enlarge button sits over the card's top right
  // corner, exactly where the season total's axis writes its unit and its
  // highest label. Full screen moves that button up beside the title.
  const { full } = useChartFrame();
  // The gutters are fixed pixels, so the drag zones are this drawing's own
  // fractions rather than the 740-wide defaults.
  const { zoom, zoomX, zoomY, reset, isZoomed, svgRef } =
    useChartZoom({ plotLeft: L / W, plotBottom: B / H });

  const view = useMemo(() => {
    const act = measure.actual ?? [];
    const fc = measure.forecast ?? [];
    const band = measure.normal ?? [];
    const all = [...act, ...fc, ...band.flatMap((b) => [b.min, b.max])]
      .filter((v): v is number => typeof v === "number");
    if (all.length < 2) return null;

    const total = act.length + fc.length;
    const lo0 = Math.min(...all), hi0 = Math.max(...all);
    const pad = (hi0 - lo0) * 0.08 || 1;

    const [dLo, dHi] = windowToDomain(zoom.x, 0, Math.max(total - 1, 1));
    const [vLo, vHi] = windowToDomain(zoom.y, lo0 - pad, hi0 + pad);

    const x = (i: number) => L + ((i - dLo) * (R - L)) / Math.max(dHi - dLo, 1e-6);
    const y = (v: number) => B - ((v - vLo) * (B - T)) / Math.max(vHi - vLo, 1e-6);

    const path = (vals: (number | null)[], offset = 0) => {
      let d = "", pen = false;
      vals.forEach((v, i) => {
        if (v == null) { pen = false; return; }
        d += `${pen ? "L" : "M"}${x(i + offset).toFixed(1)} ${y(v).toFixed(1)}`;
        pen = true;
      });
      return d;
    };

    let bandPath = "";
    if (band.length > 1) {
      // As far right as the chart goes. The band used to stop at the last
      // recorded day, which left the forecast with nothing behind it —
      // exactly where a reader is asking "is that a lot?". A server that
      // still sends the shorter band simply draws the shorter band.
      const n = Math.min(band.length, total);
      const up = band.slice(0, n).map((b, i) => `${x(i).toFixed(1)} ${y(b.max).toFixed(1)}`);
      const dn = band.slice(0, n).reverse().map((b, i) => `${x(n - 1 - i).toFixed(1)} ${y(b.min).toFixed(1)}`);
      bandPath = `M${up.join(" L")} L${dn.join(" L")} Z`;
    }

    // Months, then weeks, then days, chosen by how much is on screen. This
    // used to emit month labels only, so a six-week window showed two labels
    // and nothing between them — the closer you looked, the less it said.
    const combined = [...dates, ...forecastDates];
    const ticks = spaceTicks(
      dateTicks(dLo, dHi, (d) => combined[d] ?? null)
        .map((tk) => ({ i: tk.d, label: tk.label, major: tk.major }))
        // On the plot, and wholly inside the drawing: a label half past the
        // right edge reads as a different word.
        .filter((tk) => x(tk.i) >= L - 1 && labelFits(x(tk.i) + 2, tk.label, W)),
      (tk) => x(tk.i) + 2,
    );

    const mid = (vLo + vHi) / 2;
    const gridVals = [vLo + (vHi - vLo) * 0.15, mid, vHi - (vHi - vLo) * 0.15];

    // The season total's own scale: from zero to the highest total drawn,
    // the forecast's and the normal's included. Not zoomed with the daily
    // axis, so the whole climb stays in view.
    let totals: null | {
      y2: (v: number) => number;
      actualPath: string;
      forecastPath: string;
      normalPath: string;
      ticks: number[];
      end: { i: number; v: number } | null;
    } = null;
    if (cum) {
      const top = Math.max(0, ...cum.actual, ...cum.forecast, ...cum.normal);
      const hi = top > 0 ? top * 1.06 : 1;
      const y2 = (v: number) => B - (v * (B - T)) / hi;
      const line = (vals: number[], offset: number) =>
        vals.map((v, k) => `${k ? "L" : "M"}${x(k + offset).toFixed(1)} ${y2(v).toFixed(1)}`).join(" ");
      const lastActual = cum.actual.length - 1;
      totals = {
        y2,
        actualPath: line(cum.actual, 0),
        // Starts on the last recorded day's total, so the dashed forecast
        // carries on from where the season stands rather than jumping.
        forecastPath: cum.forecast.length
          ? line(lastActual >= 0 ? [cum.actual[lastActual], ...cum.forecast] : cum.forecast,
            lastActual >= 0 ? lastActual : 0)
          : "",
        normalPath: line(cum.normal.slice(0, total), 0),
        ticks: [0.25, 0.5, 0.75, 1].map((f) => top * f),
        end: lastActual >= 0 ? { i: lastActual, v: cum.actual[lastActual] } : null,
      };
    }

    return { x, y, path, bandPath, ticks, gridVals, act, fc, total, totals };
  }, [measure, cum, zoom, dates, forecastDates, W, R, B]);

  if (!view) {
    return (
      <div className="rounded-md border border-rule bg-panel p-4 text-[0.78125rem] text-ink-soft">
        {emoji} {t("ui.measureChart.notEnough", { label })}
      </div>
    );
  }

  const { x, y, path, bandPath, ticks, gridVals, act, fc, totals } = view;
  // Inches, hours and mph mean the same thing in both scales; a degree series
  // and a pressure series are converted, and the axis says which scale it is
  // in. The shape is untouched — a linear rescale of the labels, not of the
  // data. Pressure reads in inHg beside °F, to the hundredth a barometer shows.
  const degrees = measure.unit === "°F";
  const barometric = measure.unit === "hPa";
  const decimals = measure.unit === "in" ? 2 : measure.unit === "hours" ? 1
    : barometric && u.unit === "F" ? 2 : 0;
  const show = (v: number) =>
    (degrees ? u.temp(v) : barometric ? u.pressure(v) : v).toFixed(decimals);
  const unitLabel = degrees ? u.tempUnit.trim()
    : barometric ? u.pressureUnit.trim() : measure.unit;

  return (
    <div ref={card} className={`rounded-md border border-rule bg-panel px-2.5 pt-2.5 pb-1.5 ${cum && !full ? "pr-16" : ""}`}>
      <div className={`mb-1 flex flex-wrap items-baseline gap-2 px-1 ${cum ? "pr-11" : ""}`}>
        <span className="figure text-[0.9375rem] font-semibold">
          {emoji && <span className="mr-1.5">{emoji}</span>}{label}
        </span>
        {skill && (
          <Term
            align="left"
            label={
              <span aria-label={skill.title} className="data rounded-full bg-band px-1.5 py-[1px] text-[0.65625rem] text-ink-soft">
                🎯 {skill.pct}%
              </span>
            }
          >
            {skill.says.map((line) => <span key={line} className="mb-1 block last:mb-0">{line}</span>)}
          </Term>
        )}
        {measure.accumulates ? (
          <span className="text-[0.78125rem] text-ink-soft">
            <Tx ns={WORDS} k="ui.measureChart.soFar"
              vars={{ total: measure.actual_total?.toFixed(2) ?? "", unit: unitLabel }}
              components={{ b: <b className="figure text-ink" /> }} />
            {measure.normal_total != null && ` · ${t("ui.measureChart.normallyByNow", { n: measure.normal_total.toFixed(2) })}`}
          </span>
        ) : (
          <span className="text-[0.78125rem] text-ink-soft">
            <Tx ns={WORDS} k="ui.measureChart.latest"
              vars={{ value: measure.latest != null ? show(measure.latest) : "—", unit: unitLabel }}
              components={{ b: <b className="figure text-ink" /> }} />
            {measure.normal_today && ` · ${t("ui.measureChart.normal", { n: show(measure.normal_today.mean) })}`}
          </span>
        )}
        {totals && (
          <span className="flex flex-wrap items-center gap-1.5 text-[0.65625rem] text-ink-soft">
            <span className="data inline-flex items-center gap-1 rounded-full bg-band px-1.5 py-[1px]">
              <svg width="16" height="6" aria-hidden="true"><line x1="0" x2="16" y1="3" y2="3" stroke={TOTAL} strokeWidth="2.4" /></svg>
              {t("ui.measureChart.seasonTotal")}
            </span>
            {totals.normalPath && (
              <span className="data inline-flex items-center gap-1 rounded-full bg-band px-1.5 py-[1px]">
                <svg width="16" height="6" aria-hidden="true"><line x1="0" x2="16" y1="3" y2="3" stroke="var(--color-ink-soft)" strokeWidth="1.4" strokeDasharray="3 2" /></svg>
                {t("ui.measureChart.normalTotal")}
              </span>
            )}
          </span>
        )}
      </div>

      {/* The value control sits beside the value axis it scales. It used to be
          a button in the row below labelled "GDD" — on a chart of degrees,
          inches or hours. */}
      <div className="flex items-stretch">
      {zoomable && <AxisZoom onZoom={zoomY} label={unitLabel || label} />}
      <div ref={box} className="min-w-0 flex-1">
      <svg ref={svgRef} data-plot viewBox={`0 0 ${W} ${H}`}
        className={`ge-chart block h-auto w-full touch-none select-none ${isZoomed ? "cursor-grab" : ""}`}
        role="img" aria-label={t("ui.measureChart.aria", { label })}>
        <defs>
          <clipPath id={`clip-${label.replace(/\W/g, "")}`}>
            <rect x={L} y={T} width={R - L} height={B - T} />
          </clipPath>
        </defs>

        {gridVals.map((g, i) => (
          <g key={i}>
            <line x1={L} x2={R} y1={y(g)} y2={y(g)} stroke="var(--color-rule)" strokeWidth={1} strokeDasharray="1 4" />
            <text x={L - 6} y={y(g) + 3} textAnchor="end" fontSize={9} fill="var(--color-ink-soft)" fontFamily="var(--font-data)">
              {show(g)}
            </text>
          </g>
        ))}

        <g clipPath={`url(#clip-${label.replace(/\W/g, "")})`}>
          {bandPath && <path d={bandPath} fill="var(--color-band)" />}
          <path d={path(act)} fill="none" stroke={color} strokeWidth={1.8} />
          {fc.length > 0 && (
            <path d={path(fc, act.length)} fill="none" stroke={color} strokeWidth={1.8} strokeDasharray="5 3" />
          )}
          {totals && (
            <>
              {totals.normalPath && (
                <path d={totals.normalPath} fill="none" stroke="var(--color-ink-soft)" strokeWidth={1.2}
                  strokeDasharray="3 3" opacity={0.7} />
              )}
              <path d={totals.actualPath} fill="none" stroke={TOTAL} strokeWidth={2.2} opacity={0.9} />
              {totals.forecastPath && (
                <path d={totals.forecastPath} fill="none" stroke={TOTAL} strokeWidth={2.2} strokeDasharray="5 3" opacity={0.9} />
              )}
              {totals.end && (
                <circle cx={x(totals.end.i)} cy={totals.y2(totals.end.v)} r={3} fill={TOTAL} />
              )}
            </>
          )}
        </g>

        {/* A month boundary is drawn darker than the days inside it, so the
            coarse structure survives the detail — a ruler shows centimetres
            without hiding the millimetres. */}
        {ticks.map((tk) => (
          <text key={tk.i} x={x(tk.i) + 2} y={B + 14} fontSize={9}
            fill={tk.major ? "var(--color-ink)" : "var(--color-ink-soft)"}
            fontFamily="var(--font-data)">
            {tk.label}
          </text>
        ))}
        <line x1={L} x2={R} y1={B} y2={B} stroke="var(--color-ink)" strokeWidth={1.2} />

        {/* The season total's axis, on the right, in the total's own colour. */}
        {totals && (
          <g data-total-axis>
            <line x1={R} x2={R} y1={T} y2={B} stroke={TOTAL} strokeWidth={1} opacity={0.6} />
            {totals.ticks.map((g, i) => (
              <g key={i}>
                <line x1={R} x2={R + 3} y1={totals.y2(g)} y2={totals.y2(g)} stroke={TOTAL} strokeWidth={1} opacity={0.6} />
                <text x={R + 5} y={totals.y2(g) + 3} fontSize={9} fill={TOTAL} fontFamily="var(--font-data)">
                  {g.toFixed(decimals)}
                </text>
              </g>
            ))}
            <text x={W - 2} y={11} textAnchor="end" fontSize={8} fill={TOTAL} fontFamily="var(--font-data)">
              {t("ui.measureChart.totalUnit", { unit: unitLabel })}
            </text>
          </g>
        )}
      </svg>
      </div>
      </div>

      {zoomable && (
        <ZoomControls onZoomX={zoomX} onReset={reset} isZoomed={isZoomed} />
      )}
    </div>
  );
}
