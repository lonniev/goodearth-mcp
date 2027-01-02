// Almanac — what the season is doing, beside what it is doing to the plants.
//
// Degree days are the crop's clock. This is everything else a grower reads a
// season by: how warm, how humid, how wet, how much sun, and where the sun and
// moon are in their own cycles.
//
// Each measure gets its own small chart rather than one crowded overlay,
// because degrees, inches and hours cannot share an axis honestly. The shape
// is identical across them so the eye learns it once.

import { useUnits } from "../components/Units";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import MeasureChart from "../components/MeasureChart";
import Barometer from "../components/Barometer";
import Provenance from "../components/Provenance";
import RadarMap from "../components/RadarMap";
import ForecastCard from "../components/ForecastCard";
import { readingTime } from "../lib/readingTime";
import { trendLift } from "../lib/trend";
import { QuoteScroller, useLanguageLocale } from "@tollbooth-dpyc/web/react";
import { AGRARIAN_QUOTES, AGRARIAN_SOURCE, quoteStyles } from "../lib/quotes";
import { type AlmanacResult, type MeasureKey, type StormSignal } from "../lib/mcp";
import Term from "../components/Term";
import { dayTrend, stormIsNow, stormLevel, stormWhen } from "../lib/storm";
import { clock } from "../lib/dryingLine";
import { loadAlmanac } from "../lib/pageLoads";
import { skillChip } from "../lib/forecastSkill";
import StationNow, { Stat } from "../components/StationNow";
import { showRain } from "../lib/units";
import type { SavedRegion } from "../lib/regions";
import { dropIndex, mergeOrder, moveItem } from "../lib/reorder";
import { ChartFrame } from "../components/ui";
import { useShare } from "../components/Share";
import { almanacSheet } from "../lib/exports";
import { useTour } from "@tollbooth-dpyc/web/react";
import { tour } from "../lib/tour/targets";
import { useT, type Translate } from "../i18n";
import FaultText from "../components/FaultText";

const series = (t: Translate): { key: MeasureKey; label: string; emoji: ReactNode; color?: string }[] => [
  { key: "temp_max",  label: t("views.almanac.series.tempMax"),  emoji: "🌡️" },
  { key: "temp_min",  label: t("views.almanac.series.tempMin"),  emoji: "🌙", color: "var(--color-frost)" },
  { key: "dew_point", label: t("views.almanac.series.dewPoint"), emoji: "💧", color: "var(--color-frost)" },
  { key: "precip",    label: t("views.almanac.series.precip"),   emoji: "🌧️", color: "var(--color-frost)" },
  { key: "sunshine",  label: t("views.almanac.series.sunshine"), emoji: "☀️", color: "var(--color-honey)" },
  { key: "daylight",  label: t("views.almanac.series.daylight"), emoji: "🌅", color: "var(--color-honey)" },
  { key: "wind_max",  label: t("views.almanac.series.wind"),     emoji: "🌬️" },
  // Beside the dew point on purpose. The dew point is how much water the air
  // holds; this is how close it is to holding all it can, which is what
  // decides whether a leaf stays wet — and the same water reads 90% at dawn
  // and 50% by noon because the air warmed, not because anything dried.
  { key: "humidity",  label: t("views.almanac.series.humidity"), emoji: "💦", color: "var(--color-frost)" },
  // The day's mean sea-level pressure. The storm signal reads the HOURLY
  // series server-side — a daily mean smooths away the three-hour fall.
  { key: "pressure",  label: t("views.almanac.series.pressure"), emoji: <Barometer /> },
];

const time = (iso: string | null) => (iso ? iso.slice(11, 16) : "—");
const day = (iso: string, locale: string) =>
  new Date(iso + "T12:00:00").toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });

export default function Almanac({
  region, onCost, chartOrder, onChartOrder,
}: {
  region: SavedRegion;
  onCost: (sats: number) => void;
  /// Saved measure keys, left to right. Empty means the order they ship in.
  chartOrder: string[];
  onChartOrder: (order: string[]) => void;
}) {
  const u = useUnits();
  const t = useT();
  const locale = useLanguageLocale();
  const SERIES = useMemo(() => series(t), [t]);
  const skillScale = {
    tempDelta: (f: number) => `${+u.degreeDays(f).toFixed(1)}${u.tempUnit.trim()}`,
    pressureDelta: (hpa: number) => `${+u.pressure(hpa).toFixed(2)} ${u.pressureUnit.trim()}`,
  };
  const [data, setData] = useState<AlmanacResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ranAt, setRanAt] = useState<Date | null>(null);
  /// The fortnight day whose forecast is open, by its place in the fortnight.
  const [opened, setOpened] = useState<number | null>(null);
  const [shown, setShown] = useState<Set<MeasureKey>>(
    () => new Set<MeasureKey>(["temp_max", "dew_point", "precip", "sunshine"]),
  );

  /// The chiclets in their arranged order, which is also the order the charts
  /// stack in. `mergeOrder` is what keeps a measure added after somebody
  /// arranged their row — humidity, say — from vanishing for them.
  const ordered = mergeOrder(chartOrder, SERIES.map((x) => x.key))
    .map((k) => SERIES.find((x) => x.key === k))
    .filter((x): x is (typeof SERIES)[number] => !!x);

  /// The drag. A press that never travels is a tap and still toggles the
  /// chiclet — the row keeps doing what it always did, and rearranging is
  /// something the same gesture grows into.
  const [dragging, setDragging] = useState<number | null>(null);
  const row = useRef<HTMLDivElement | null>(null);
  const grab = useRef<{ index: number; x: number; moved: boolean } | null>(null);

  const centersOf = () => {
    const kids = Array.from(row.current?.children ?? []) as HTMLElement[];
    return kids.map((el) => el.getBoundingClientRect())
      .map((r) => r.left + r.width / 2);
  };

  function onDown(e: React.PointerEvent, index: number) {
    grab.current = { index, x: e.clientX, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onMove(e: React.PointerEvent) {
    const g = grab.current;
    if (!g) return;
    // A few pixels of slack, so a tap with a shaky hand is still a tap.
    if (!g.moved && Math.abs(e.clientX - g.x) < 6) return;
    g.moved = true;
    setDragging(g.index);
    const to = dropIndex(centersOf(), e.clientX);
    if (to !== g.index) {
      onChartOrder(moveItem(ordered.map((x) => x.key), g.index, to));
      g.index = to;
      setDragging(to);
    }
  }

  function onUp(e: React.PointerEvent, key: MeasureKey) {
    const g = grab.current;
    grab.current = null;
    setDragging(null);
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    if (!g?.moved) toggle(key);
  }

  const run = useCallback(async () => {
    setBusy(true); setError("");
    try {
      const r = await loadAlmanac(region);
      if (!r.success) { setError(r.error || t("views.almanac.err.read")); return; }
      setData(r); setRanAt(new Date());
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }, [region, t]);

  useEffect(() => { void run(); }, [run]);

  const toggle = (k: MeasureKey) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k); else n.add(k);
      return n;
    });

  const c = data?.conditions;
  /// The ten days ahead against the record, through the share button in the
  /// top bar. Every number is already on this page, so it asks for nothing.
  useTour("almanac");
  useShare(useMemo(() => (data ? almanacSheet(data, region.name, u.unit) : null), [data, region.name, u.unit]));
  /// The rain on the radar, on request and remembered on this device: a map
  /// on every visit would push the fortnight and the charts down the page.
  const [radar, setRadar] = useState(() => { try { return localStorage.getItem(RADAR_KEY) === "1"; } catch { return false; } });
  const toggleRadar = () => setRadar((v) => { try { localStorage.setItem(RADAR_KEY, v ? "0" : "1"); } catch { /* a private window */ } return !v; });

  return (
    <>
      <div className="mb-3.5 flex items-baseline gap-3">
        <h1 className="figure text-[1.625rem] font-bold">{t("views.almanac.title")}</h1>
        <span className="text-[0.8125rem] text-ink-soft">{region.name}</span>
        <button onClick={toggleRadar} aria-pressed={radar}
          title={t("views.almanac.radar")}
          aria-label={t("views.almanac.radar")}
          {...tour("almanac.radar")}
          className={`ml-auto inline-flex h-11 w-11 shrink-0 items-center justify-center self-center rounded border text-[1.125rem] ${
            radar ? "border-ink bg-ink" : "border-rule active:bg-band"}`}>
          🌧️
        </button>
      </div>

      <StationNow block={region.id} />

      {error && (
        <div className="mb-4 rounded-md border border-clay/30 bg-clay/10 p-3 text-[0.8125rem] text-clay"><FaultText>{error}</FaultText></div>
      )}

      {/* ── The barometer's warning ────────────────────────────────────── */}
      {data?.pressure && data.pressure.level !== "none" && (
        <StormBanner storm={data.pressure} />
      )}

      {/* ── Today ──────────────────────────────────────────────────────── */}
      {c && (
        <div className="mb-4 rounded-md border border-rule bg-panel px-4 py-3.5" {...tour("almanac.today")}>
          {/* Equal cells, one anatomy each. Today's sky is a reading like the
              rest, so it takes the same cell rather than a wider one — the eye
              compares them across a single axis. The order is the station card's. */}
          <div className="grid grid-cols-2 gap-y-4 sm:grid-cols-4 lg:grid-cols-7">
            <Stat emoji={c.sky.emoji} label={c.sky.label}
              value={`${c.high_f != null ? Math.round(u.temp(c.high_f)) : "—"}° / ${c.low_f != null ? Math.round(u.temp(c.low_f)) : "—"}°`} />
            <Stat emoji="💧" label={t("views.almanac.stat.dewPoint")} value={c.dew_point_f != null ? u.showTemp(c.dew_point_f) : "—"} />
            <Stat emoji="💦" label={t("views.almanac.stat.humidity")} value={c.humidity_pct != null ? `${Math.round(c.humidity_pct)}%` : "—"} />
            <Stat emoji={c.wind.emoji} label={t("views.almanac.stat.wind")}
              value={c.wind.speed_mph != null ? `${Math.round(c.wind.speed_mph)} mph` : "—"}
              sub={c.wind.from ? t("views.almanac.stat.windFrom", { arrow: c.wind.arrow ?? "", from: c.wind.from }) : undefined} />
            {/* The barometer: the hourly reading now, and which way it is
                going. The arrow is the tendency, which is the half that
                forecasts; the figure alone is a dull number. */}
            <Stat emoji={<Barometer />} label={t("views.almanac.stat.pressure")}
              value={data?.pressure ? u.showPressure(data.pressure.now_hpa)
                : c.pressure_hpa != null ? u.showPressure(c.pressure_hpa) : "—"}
              sub={data?.pressure?.tendency
                ? `${ARROW[data.pressure.tendency.direction]} ${data.pressure.tendency.words}`
                : undefined} />
            <Stat emoji="🌧️" label={t("views.almanac.stat.chanceOfRain")}
              value={c.precip_chance_pct != null ? `${Math.round(c.precip_chance_pct)}%` : "—"} />
            <Stat emoji="🌧️" label={t("views.almanac.stat.rainRate")} sub={t("views.almanac.stat.whileItFalls")}
              value={c.rain_rate_in_h != null ? `${showRain(c.rain_rate_in_h, u.unit)}/h` : "—"} />
            <Stat emoji="🌧️" label={t("views.almanac.stat.rainToday")}
              value={c.precip_in != null ? showRain(c.precip_in, u.unit) : "—"} />
            <Stat emoji="🌅" label={t("views.almanac.stat.sun")}
              value={`${time(c.sunrise)}–${time(c.sunset)}`}
              sub={c.daylight_hours != null ? t("views.almanac.stat.hDaylight", { h: c.daylight_hours.toFixed(1) }) : undefined} />
            <Stat emoji="☀️" label={t("views.almanac.stat.sunStrength")} sub={t("views.almanac.stat.daylightAverage")}
              value={c.sun_wm2 != null ? `${Math.round(c.sun_wm2)} W/m²` : "—"} />
            <Stat emoji="☀️" label={t("views.almanac.stat.sunshine")}
              value={c.sunshine_hours != null ? `${c.sunshine_hours.toFixed(1)} h` : "—"}
              sub={c.sunshine_fraction != null ? t("views.almanac.stat.pctDaylight", { pct: Math.round(c.sunshine_fraction * 100) }) : undefined} />
            <Stat emoji="☀️" label="UV" sub={t("views.almanac.stat.peak")}
              value={c.uv_index != null ? c.uv_index.toFixed(0) : "—"} />
            {/* The daily swing in day length was a sentence that ended in a
                line telling the grower why to care. The figure is the useful
                half; it reads as a reading like its neighbours. */}
            <Stat emoji="⏳" label={t("views.almanac.stat.dayLength")}
              value={data?.sun.daylight_change_min_per_day != null
                ? `${data.sun.daylight_change_min_per_day > 0 ? "+" : "−"}${Math.abs(data.sun.daylight_change_min_per_day).toFixed(1)} min`
                : "—"}
              sub={t("views.almanac.stat.aDay")} />
            {data?.moon && (
              <Stat emoji={data.moon.emoji} label={data.moon.name.toLowerCase()}
                value={t("views.almanac.stat.lit", { pct: Math.round(data.moon.illumination * 100) })}
                sub={data.moon.next_full ? t("views.almanac.stat.full", { date: day(data.moon.next_full, locale) }) : undefined} />
            )}
          </div>
        </div>
      )}

      {/* ── The rain, now ──────────────────────────────────────────────── */}
      {radar && <RadarMap region={region} />}

      {/* ── The fortnight ──────────────────────────────────────────────── */}
      {data && data.upcoming.length > 0 && (
        /* A fixed-width scroller left the right third of a wide screen empty
           while hiding days off the edge. A grid spends the whole width and
           wraps instead of scrolling, so the fortnight is all on screen. */
        <div className="mb-5 grid grid-cols-4 gap-1.5 sm:grid-cols-7 lg:grid-cols-[repeat(14,minmax(0,1fr))]" {...tour("almanac.fortnight")}>
          {/* Each card rides a few pixels higher on a warmer day, so the
              fortnight's warming or cooling shows before a number is read.
              A transform, not a margin: the grid rows keep their height. */}
          {(() => {
            const lift = trendLift(data.upcoming.map((d) =>
              d.high_f != null && d.low_f != null ? (d.high_f + d.low_f) / 2 : null), TREND_PX);
            const baro = u.pressure;
            const decimals = u.unit === "F" ? 2 : 0;
            return data.upcoming.map((u, i) => (
            <button key={u.date} type="button" onClick={() => setOpened(i)}
              title={t("views.almanac.dayForecast")}
              style={{ transform: `translateY(${-lift[i]}px)` }}
              className="flex flex-col items-center gap-0.5 rounded-md border border-rule bg-panel px-1 py-2.5 active:bg-band">
              <span className="data text-[0.65625rem] text-ink-soft">
                {new Date(u.date + "T12:00:00").toLocaleDateString(locale, { weekday: "short" })}
              </span>
              <span className="text-[1.5rem] leading-none">{u.sky.emoji}</span>
              <span className="figure text-[0.9375rem]">
                {u.high_f != null ? Math.round(u.high_f) : "—"}°
                <span className="text-ink-soft">/{u.low_f != null ? Math.round(u.low_f) : "—"}°</span>
              </span>
              {/* The rain row is always drawn, blank when there is no chance
                  of any. It used to be omitted, which lifted every row below
                  it — so a dry Monday put its humidity where its neighbours
                  put their rain, and fourteen cells stopped lining up. A
                  reserved line costs nothing and keeps the strip readable
                  across. */}
              <span className="data text-[0.65625rem] text-frost" title={t("views.almanac.chanceOfRain")}>
                {u.precip_chance_pct ? `🌧️${Math.round(u.precip_chance_pct)}%` : "\u00A0"}
              </span>
              <span className="data text-[0.65625rem] text-ink-soft"
                title={t("views.almanac.avgHumidity")}>
                {u.humidity_pct != null ? `💦${Math.round(u.humidity_pct)}%` : "\u00A0"}
              </span>
              {/* The day's mean pressure, with which way it moved from the day
                  before. Always drawn, for the same reason as the rain row. */}
              <span className="data text-[0.65625rem] text-ink-soft"
                title={t("views.almanac.avgPressure")}>
                {u.pressure_hpa != null
                  ? `${dayArrow(u.pressure_hpa, data.upcoming[i - 1]?.pressure_hpa)}${baro(u.pressure_hpa).toFixed(decimals)}`
                  : "\u00A0"}
              </span>
              <span className="data text-[0.65625rem] text-ink-soft">{u.wind.emoji}{u.wind.from ?? ""}</span>
            </button>
            ));
          })()}
        </div>
      )}
      {data && opened != null && data.upcoming[opened] && (
        <ForecastCard days={data.upcoming} index={opened} onIndex={setOpened}
          place={region.name} issued={readingTime(data) ?? ranAt ?? new Date()}
          storm={data.pressure ?? null}
          onClose={() => setOpened(null)} />
      )}

      {/* ── Measures ───────────────────────────────────────────────────── */}
      <h2 className="figure mb-2 flex items-baseline gap-2.5 text-[1.125rem] font-semibold">
        {t("views.almanac.seasonSoFar")}
        <Provenance tool="goodearth_almanac" at={ranAt} onCost={onCost} from={readingTime(data)} />
      </h2>

      {/* Left to right here is top to bottom below. Drag one along the row to
          move its chart up or down the page; a tap still just shows or hides
          it. The arrangement is remembered on this device, beside the season
          and the units. */}
      <div ref={row} className="mb-1.5 flex flex-wrap gap-1.5 select-none" {...tour("almanac.chiclets")}>
        {ordered.map((s, i) => (
          <button key={s.key}
            onPointerDown={(e) => onDown(e, i)}
            onPointerMove={onMove}
            onPointerUp={(e) => onUp(e, s.key)}
            onPointerCancel={() => { grab.current = null; setDragging(null); }}
            title={t("views.almanac.dragChiclet", { label: s.label })}
            className={`min-h-11 cursor-grab touch-none rounded-full border px-3.5 text-[0.78125rem] ${
              dragging === i ? "scale-105 cursor-grabbing shadow-md" : ""} ${
              shown.has(s.key) ? "border-ink bg-ink text-paper" : "border-rule active:bg-band"}`}>
            {s.emoji} {s.label}
          </button>
        ))}
      </div>
      <p className="data mb-3 text-[0.65625rem] text-ink-soft">
        {t("views.almanac.tapOrDrag")}
      </p>

      {busy && !data ? (
        <div className="rounded-md border border-rule bg-panel">
          <QuoteScroller quotes={AGRARIAN_QUOTES} source={AGRARIAN_SOURCE} heading={t("views.almanac.reading")} intervalMs={6500} classNames={quoteStyles} />
        </div>
      ) : data ? (
        <div className="space-y-3">
          {ordered.filter((s) => shown.has(s.key)).map((s) => (
            <ChartFrame key={s.key} label={s.label}>
              <MeasureChart measure={data.measures[s.key]}
                dates={data.dates} forecastDates={data.forecast_dates}
                label={s.label} emoji={s.emoji} color={s.color}
                skill={skillChip(data.skill, s.key, skillScale)} />
            </ChartFrame>
          ))}
          <p className="data text-[0.65625rem] text-ink-soft">
            {t("views.almanac.legend", { n: data.normals_span_years })}
          </p>
        </div>
      ) : null}
    </>
  );
}

/// How far the warmest day in the fortnight rides above the coolest. Enough to
/// see a trend across fourteen cards, little enough to keep the strip compact.
const TREND_PX = 10;

/// Whether the radar map is open, kept on this device beside the chart order.
const RADAR_KEY = "goodearth.almanac.radar";

const ARROW: Record<"rising" | "falling" | "steady", string> = {
  rising: "↗", falling: "↘", steady: "→",
};

/// A day-to-day move worth an arrow. A daily MEAN moves a hectopascal or two
/// on an ordinary day; under that it is drawn level so the strip does not
/// flicker.
function dayArrow(today: number, before: number | null | undefined): string {
  const t = dayTrend(today, before);
  return t == null ? "" : t === "steady" ? "→" : t === "rising" ? "↗" : "↘";
}

/// The barometer's warning, when it has one. Said as a reading — how far, how
/// fast, by when — and never as advice: what to do before a storm is the
/// grower's call.
function StormBanner({ storm }: { storm: StormSignal }) {
  const u = useUnits();
  const t = useT();
  const severe = storm.level === "severe";
  const w = storm.worst;
  const ahead = stormWhen(storm);
  const when = !w ? "" : stormIsNow(storm) ? ahead : t("views.almanac.storm.by", { day: ahead, time: clock(w.at) });
  return (
    <div className={`mb-4 rounded-md border border-rule border-l-4 bg-panel px-4 py-3 ${
      severe ? "border-l-clay" : "border-l-honey"}`} {...tour("almanac.storm")}>
      <span className="eyebrow flex items-center gap-1.5">
        🌀 {stormLevel(storm)}
        <Term of="pressure_tendency" />
      </span>
      {w && (
        <p className="mt-1 text-[0.8125rem]">
          {w.change_24h_hpa != null && w.change_24h_hpa < 0
            ? t("views.almanac.storm.fallsAndDay", {
              fall: u.showPressure(w.fall_3h_hpa, u.unit === "F" ? 2 : 1), when,
              day: u.showPressure(-w.change_24h_hpa, u.unit === "F" ? 2 : 1),
            })
            : t("views.almanac.storm.falls", { fall: u.showPressure(w.fall_3h_hpa, u.unit === "F" ? 2 : 1), when })}
        </p>
      )}
      <p className="data mt-1 text-[0.65625rem] text-ink-soft">
        {t("views.almanac.storm.from", { h: storm.horizon_h })}
      </p>
    </div>
  );
}

