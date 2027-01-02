// The Sun layer's controls: what to show, which month, whether the trees are
// in leaf, and what the colours mean. One strip under the map, spread
// across its width — over the map it hid a third of the ground it coloured.

import { QuoteScroller } from "@tollbooth-dpyc/web/react";
import { quoteStyles, TERRAIN_QUOTES } from "../lib/quotes";
import { MONTHS } from "../lib/companions";
import { bareSpan, css, KWH_RAMP, SUN_STOPS, type SunView } from "../lib/sunGrid";
import { tour } from "../lib/tour/targets";
import { Tx, useLanguageLocale } from "@tollbooth-dpyc/web/react";
import { tr, useT, WORDS } from "../i18n";
import type { MessageKey } from "../i18n/en";
import FaultText from "./FaultText";

const RAMP = `linear-gradient(90deg, ${SUN_STOPS.map(([h, c]) => `${css(c)} ${(h / 12) * 100}%`).join(", ")})`;

export default function SunPanel({
  view, month, fullLeaf, leafOff, tilt, azimuth, loading, error,
  onView, onMonth, onLeaf,
}: {
  view: SunView;
  month: number;
  fullLeaf: boolean;
  /// The service's leaf-off months, 1-based; empty when the trees never go bare.
  leafOff: number[];
  tilt: number | null;
  azimuth: number | null;
  loading: boolean;
  error: string;
  onView: (v: SunView) => void;
  onMonth: (m: number) => void;
  onLeaf: (full: boolean) => void;
}) {
  const t = useT();
  const locale = useLanguageLocale();
  const bare = bareSpan(leafOff, MONTHS);
  return (
    <div className="mt-2 rounded-md border border-rule bg-panel px-3 py-2">
      {error ? (
        <p className="text-[0.75rem] text-clay"><FaultText>{error}</FaultText></p>
      ) : loading ? (
        <QuoteScroller quotes={TERRAIN_QUOTES} heading={t("ui.sunPanel.casting")} intervalMs={6500} classNames={quoteStyles} />
      ) : (
        // One row on a tablet, wrapping to two or three on a phone: the
        // view, then the month (or the panel), the leaf, and the key last.
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          {/* Two glyphs, no words: a sprout for the garden's light, a bolt
              for the power a panel would make. */}
          <div className="flex shrink-0 overflow-hidden rounded-md border border-ink/30" role="group" aria-label={t("ui.sunPanel.whatToShow")} {...tour("terrain.sunview")}>
            {(["garden", "solar"] as SunView[]).map((v) => {
              const label = v === "garden" ? t("ui.sunPanel.garden") : t("ui.sunPanel.solar");
              return (
                <button key={v} onClick={() => onView(v)} aria-pressed={view === v}
                  aria-label={label} title={label}
                  className={`flex h-10 w-11 items-center justify-center ${view === v ? "bg-ink text-paper" : "text-ink active:bg-band"}`}>
                  <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor"
                    strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {v === "garden"
                      ? <path d="M12 22V10M12 10c-5 0-8-3-8-8 5 0 8 3 8 8zM12 14c0-4 3-7 8-7 0 5-3 8-8 8" />
                      : <path d="M13 2L4 14h7l-1 8 9-12h-7z" />}
                  </svg>
                </button>
              );
            })}
          </div>

          {view === "garden" ? (
            <div className="flex min-w-[14rem] flex-1 items-center gap-2">
              <label htmlFor="sun-month" className="text-[0.6875rem] text-ink-soft">{t("ui.sunPanel.month")}</label>
              <input id="sun-month" type="range" min={0} max={11} step={1} value={month}
                onChange={(e) => onMonth(Number(e.target.value))}
                aria-label={t("ui.sunPanel.month")}
                className="h-11 flex-1 accent-[color:var(--color-honey)]" />
              <span className="data w-[2.5rem] shrink-0 text-[0.75rem]">{MONTHS[month]}</span>
            </div>
          ) : (
            <p className="min-w-[14rem] flex-1 text-[0.75rem] text-ink-soft">
              {t("ui.sunPanel.fixed")}
              {tilt !== null && <Tx ns={WORDS} k="ui.sunPanel.tilted" vars={{ tilt }} components={{ b: <b className="data text-ink" /> }} />}
              {azimuth !== null && <Tx ns={WORDS} k="ui.sunPanel.facing" vars={{ facing: facing(azimuth) }} components={{ b: <b className="text-ink" /> }} />}
              {t("ui.sunPanel.wholeYear")}
            </p>
          )}

          {bare && (
            <button onClick={() => onLeaf(!fullLeaf)} aria-pressed={!fullLeaf}
              className={`min-h-9 shrink-0 rounded-full border px-3 text-[0.75rem] font-medium ${
                fullLeaf ? "border-rule text-ink-soft" : "border-growth bg-growth/10 text-growth"
              }`}>
              {fullLeaf ? t("ui.sunPanel.fullLeaf") : `🍂 ${bare}`}
            </button>
          )}

          <div className="min-w-[16rem] flex-1">
            {view === "garden" ? (
              <>
                <p className="text-[0.65625rem] text-ink-soft">{t("ui.sunPanel.hours", { month: MONTHS[month] })}</p>
                <div className="mt-0.5 h-2.5 rounded-sm" style={{ background: RAMP }} />
                <div className="mt-0.5 flex justify-between text-[0.65625rem] text-ink-soft">
                  <span>{t("ui.sunPanel.fullShade")}</span><span>{t("ui.sunPanel.partShade")}</span><span>{t("ui.sunPanel.fullSun")}</span>
                </div>
              </>
            ) : (
              <>
                <p className="text-[0.65625rem] text-ink-soft">{t("ui.sunPanel.kwhKey")}</p>
                <div className="mt-0.5 h-2.5 rounded-sm" style={{ background: RAMP }} />
                <div className="data relative mt-0.5 h-3.5 text-[0.625rem] text-ink-soft">
                  {[0, 1, 2, 3, 4].map((i) => (
                    <span key={i} className={`absolute ${i === 0 ? "" : i === 4 ? "-translate-x-full" : "-translate-x-1/2"}`} style={{ left: `${i * 25}%` }}>
                      {(KWH_RAMP.lo + ((KWH_RAMP.hi - KWH_RAMP.lo) * i) / 4).toLocaleString(locale)}
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const COMPASS: MessageKey[] = [
  "ui.sunPanel.north", "ui.sunPanel.northEast", "ui.sunPanel.east", "ui.sunPanel.southEast",
  "ui.sunPanel.south", "ui.sunPanel.southWest", "ui.sunPanel.west", "ui.sunPanel.northWest",
];

/// A compass word for a panel's facing, so the panel reads "facing south" not "180°".
/// In the language on screen: call it at render.
export function facing(azimuth: number): string {
  return tr(COMPASS[Math.round(((azimuth % 360) + 360) % 360 / 45) % 8]);
}
