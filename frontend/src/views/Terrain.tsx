// Terrain — elevation, soil, sun, water and parcel for the plot named in the top bar.
//
// One screen per tab. Longer tables fold into drawers. Elevation is the lidar
// view, a peer of the others since it serves more than water (the owner,
// 2026-12-30). Water holds the water balance and Storm, which runs a day's
// rain over the kept lidar view in the browser.

import { useCallback, useEffect, useMemo, useState } from "react";
import { QuoteScroller, useTimezone, useTour } from "@tollbooth-dpyc/web/react";
import { formatDate, languageLocale } from "@tollbooth-dpyc/web";
import { MapPin } from "lucide-react";
import PlotsMap, { type SunControl } from "../components/PlotsMap";
import Provenance from "../components/Provenance";
import SoilCard from "../components/SoilCard";
import SoilNote from "../components/SoilNote";
import SoilProfileCard from "../components/SoilProfileCard";
import SoilTestForm from "../components/SoilTestForm";
import SunPanel from "../components/SunPanel";
import SunSpotCard from "../components/SunSpotCard";
import SunSummary from "../components/SunSummary";
import TerrainCutaway from "../components/TerrainCutaway";
import { useShare } from "../components/Share";
import { PageTitle } from "../components/ui";
import { useUnits } from "../components/Units";
import WaterStrip from "../components/WaterStrip";
import { useT } from "../i18n";
import {
  parcelOutline, soilTempProjection, waterBalance,
  type ParcelCandidate, type ParcelOutlineResult, type SoilProfileResult,
  type SoilWindowResult, type WaterBalanceResult,
} from "../lib/mcp";
import { loadSoil } from "../lib/pageLoads";
import { quoteStyles, TERRAIN_QUOTES } from "../lib/quotes";
import type { SavedRegion } from "../lib/regions";
import { saveBlock } from "../lib/saveBlock";
import {
  FIGURES, figureShown, gradeWord, pageLabel, parcelQuery, plainFault, showElevation, toggleSpot,
  TERRAIN_TABS, WATER_VIEWS, type Figure, type TerrainTab, type WaterView,
} from "../lib/terrainUi";
import {
  COVERS, curveNumber, GROUPS, groupOf, latitudeOf, MM_PER_IN, moistureFromRain, MOISTURES, RAIN_PRESETS_IN,
  RAIN_PRESETS_MM, runStorm, showPonding, showRain, showVolume, withMoisture,
  type Cover, type Group, type Moisture, type SpotState,
} from "../lib/stormRunoff";
import { LOW_SPOTS_PER_PAGE, tablePage, tablePages } from "../lib/terrainStore";
import { useTerrainRead } from "../lib/useTerrainRead";
import { clockTime } from "../lib/clock";
import { meshPoint, spotFraction, usableMesh } from "../lib/terrain3d";
import { tour } from "../lib/tour/targets";
import { useSunLayer } from "../lib/useSunLayer";
import { waterLine } from "../lib/waterLine";

const PILL = "min-h-11 shrink-0 rounded-full border px-3.5 text-[0.78125rem] font-medium";
const PILL_ON = `${PILL} border-ink bg-ink text-paper`;
const PILL_OFF = `${PILL} border-rule text-ink-soft`;

function Fault({ kind, text, onRetry }: { kind: string; text: string; onRetry?: () => void }) {
  const t = useT();
  const title = kind === "funding" ? t("views.terrain.needsFunding")
    : kind === "unavailable" ? t("views.terrain.notAvailable")
    : t("views.terrain.couldNot");
  return (
    <div className="rounded-md border border-rule bg-panel px-4 py-4 text-center" role="status">
      <p className="figure text-[1rem] font-semibold">{title}</p>
      <p className="mt-1 text-[0.78125rem] text-ink-soft">{text}</p>
      {kind !== "funding" && (
        <p className="mt-1 text-[0.75rem] text-ink-soft">{t("views.terrain.nothingCharged")}</p>
      )}
      {onRetry && (
        <button onClick={onRetry} className="mt-3 min-h-11 rounded-full border border-rule px-4 text-[0.78125rem]">
          {t("views.terrain.tryAgain")}
        </button>
      )}
    </div>
  );
}

/** While a Terrain tab reads the land: the shared quote scroller with the terrain quotes. */
function TerrainWait() {
  const t = useT();
  return (
    <div className="rounded-md border border-rule bg-panel" role="status">
      <QuoteScroller quotes={TERRAIN_QUOTES} heading={t("views.terrain.reading")} intervalMs={6500} classNames={quoteStyles} />
    </div>
  );
}

function Chip({ text, grade }: { text: string; grade: string }) {
  const word = gradeWord(grade);
  const tone = word === "Detailed" ? "text-growth" : word === "Screening" ? "text-honey" : "text-frost";
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-rule bg-paper px-2.5 py-1 font-mono text-[0.65625rem] text-ink-soft">
      <span className={`h-1.5 w-1.5 rounded-full ${word === "Detailed" ? "bg-growth" : word === "Screening" ? "bg-honey" : "bg-frost"}`} />
      {text} · <b className={`font-medium ${tone}`}>{word}</b>
    </span>
  );
}

export default function Terrain({
  region, onCost, onView,
}: {
  region: SavedRegion;
  onCost?: (sats: number) => void;
  onView?: (v: "plots" | "account") => void;
}) {
  const t = useT();
  const u = useUnits();
  const [tab, setTab] = useState<TerrainTab>(TERRAIN_TABS[0]);
  const [water, setWater] = useState<WaterView>(WATER_VIEWS[0]);
  useShare({
    title: t("views.terrain.title"),
    emoji: "⛰️",
    eyebrow: region.name,
    head: [t("views.terrain.tabs")],
    rows: TERRAIN_TABS.map((key) => [t(`views.terrain.tab.${key}`)]),
    json: { plot: region.name, tabs: [...TERRAIN_TABS] },
  });
  useTour("terrain", {
    actions: {
      "show-elevation": () => setTab("elevation"),
      "show-soil": () => setTab("soil"),
      "show-sun": () => setTab("sun"),
      "show-water": () => { setTab("water"); setWater("balance"); },
      "show-storm": () => { setTab("water"); setWater("storm"); },
      "show-parcel": () => setTab("parcel"),
    },
  });

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <PageTitle>{t("views.terrain.title")}</PageTitle>
      </div>
      <div role="tablist" aria-label={t("views.terrain.tabs")} className="mb-3 flex flex-wrap gap-1.5" {...tour("terrain.tabs")}>
        {TERRAIN_TABS.map((key) => (
          <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
            className={tab === key ? PILL_ON : PILL_OFF}>
            {t(`views.terrain.tab.${key}`)}
          </button>
        ))}
      </div>
      {tab === "elevation" && <ElevationPane region={region} unit={u.unit} onCost={onCost} />}
      {tab === "soil" && <SoilTab region={region} onCost={onCost} />}
      {tab === "sun" && <SunTab region={region} onCost={onCost} />}
      {tab === "water" && (
        <WaterTab region={region} water={water} setWater={setWater} unit={u.unit} onCost={onCost} />
      )}
      {tab === "parcel" && <ParcelTab region={region} onCost={onCost} onView={onView} />}
    </div>
  );
}

function SoilTab({ region, onCost }: { region: SavedRegion; onCost?: (sats: number) => void }) {
  const t = useT();
  const [soil, setSoil] = useState<SoilWindowResult | null>(null);
  const [soilAt, setSoilAt] = useState<Date | null>(null);
  const [profile, setProfile] = useState<SoilProfileResult | null>(null);
  const [profileAt, setProfileAt] = useState<Date | null>(null);
  const [fault, setFault] = useState<{ kind: string; text: string } | null>(null);

  const load = useCallback(async () => {
    setFault(null);
    try {
      const [temp, prof] = await Promise.all([
        soilTempProjection(region.id, 60, "cooling"),
        loadSoil(region.id),
      ]);
      if (!temp.success) setSoil(null);
      else { setSoil(temp); setSoilAt(new Date()); }
      if (!prof.success) {
        setProfile(null);
        setFault(plainFault(prof.error || t("views.terrain.soilMissing")));
      } else { setProfile(prof); setProfileAt(new Date()); }
    } catch (e) {
      setFault(plainFault(e));
    }
  }, [region.id, t]);

  useEffect(() => { void load(); }, [load]);

  if (fault && !profile && !soil) return <Fault {...fault} onRetry={() => void load()} />;
  if (!profile && !soil) return <TerrainWait />;

  return (
    <div className="grid gap-3" {...tour("terrain.soil")}>
      {profile && (
        <div>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[0.78125rem] font-medium">{t("views.terrain.soilProfile")}</span>
            <Provenance tool="goodearth_soil_profile" at={profileAt} onCost={onCost} />
          </div>
          <SoilProfileCard data={profile} />
        </div>
      )}
      {soil && (
        <div>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[0.78125rem] font-medium">{t("views.terrain.soilTemp")}</span>
            <Provenance tool="goodearth_soil_temp_projection" at={soilAt} onCost={onCost} />
          </div>
          <SoilCard data={soil} />
          <SoilNote data={soil} kind="sowing" />
        </div>
      )}
      <details className="rounded-md border border-rule bg-panel px-3 py-2">
        <summary className="min-h-11 cursor-pointer text-[0.78125rem]">{t("ui.soilTestForm.title")}</summary>
        <SoilTestForm block={region.id} />
      </details>
    </div>
  );
}

function SunTab({ region, onCost }: { region: SavedRegion; onCost?: (sats: number) => void }) {
  const t = useT();
  const sun = useSunLayer(region, true);
  const control: SunControl = {
    on: true, onToggle: () => {}, grid: sun.grid, state: sun.state, onSelect: sun.select,
    array: sun.array, onResize: sun.setArray, hideToggle: true,
  };
  if (sun.error) {
    const fault = plainFault(sun.error);
    return <Fault {...fault} />;
  }
  return (
    <div className="grid gap-2" {...tour("terrain.sun")}>
      <PlotsMap plots={[region]} activeId={region.id} onPick={() => {}} sun={control} />
      <SunPanel
        view={sun.state.view} month={sun.state.month} fullLeaf={sun.state.fullLeaf}
        leafOff={sun.result?.light.leaf_off_months ?? []}
        tilt={sun.result?.solar?.panel.tilt_deg ?? null}
        azimuth={sun.result?.solar?.panel.azimuth_deg ?? null}
        loading={sun.loading} error={sun.error}
        onView={sun.setView} onMonth={sun.setMonth} onLeaf={sun.setLeaf}
      />
      {sun.grid && (
        <SunSpotCard grid={sun.grid} result={sun.result} cell={sun.state.selected}
          month={sun.state.month} fullLeaf={sun.state.fullLeaf} onCost={onCost}
          array={sun.array} onArray={sun.setArray} />
      )}
      {sun.grid && sun.result && sun.summary && (
        <SunSummary name={region.name} summary={sun.summary} result={sun.result}
          month={sun.state.month} onMonth={sun.setMonth} onShowBest={sun.showBest} />
      )}
      {!sun.grid && !sun.loading && (
        <p className="text-[0.78125rem] text-ink-soft">{t("views.terrain.sunEmpty")}</p>
      )}
    </div>
  );
}

function WaterTab({
  region, water, setWater, unit, onCost,
}: {
  region: SavedRegion; water: WaterView; setWater: (v: WaterView) => void;
  unit: "F" | "C"; onCost?: (sats: number) => void;
}) {
  const t = useT();
  const [data, setData] = useState<WaterBalanceResult | null>(null);
  const [at, setAt] = useState<Date | null>(null);
  const [fault, setFault] = useState<{ kind: string; text: string } | null>(null);
  const [profile, setProfile] = useState<SoilProfileResult | null>(null);
  useEffect(() => {
    let live = true;
    setData(null); setFault(null); setProfile(null);
    void waterBalance(region.id).then((r) => {
      if (!live) return;
      if (!r.success) { setFault(plainFault(r.error || t("views.terrain.notAvailable"))); return; }
      setData(r); setAt(new Date());
    }).catch((e) => { if (live) setFault(plainFault(e)); });
    void loadSoil(region.id).then((r) => { if (live && r.success) setProfile(r); }).catch(() => {});
    return () => { live = false; };
  }, [region.id, t]);
  return (
    <div>
      <div role="tablist" aria-label={t("views.terrain.waterViews")} className="mb-3 flex flex-wrap items-center gap-1.5" {...tour("terrain.water")}>
        {WATER_VIEWS.map((key) => (
          <button key={key} role="tab" aria-selected={water === key} onClick={() => setWater(key)}
            className={water === key ? PILL_ON : PILL_OFF}>
            {t(`views.terrain.water.${key}`)}
          </button>
        ))}
      </div>
      {water === "balance" && (
        fault && !data ? <Fault {...fault} />
          : <BalancePane data={data} at={at} profile={profile} blockId={region.id} onCost={onCost} />
      )}
      {water === "storm" && (
        <StormPane region={region} unit={unit} balance={data} profile={profile} onCost={onCost} />
      )}
    </div>
  );
}

function ElevationPane({ region, unit, onCost }: { region: SavedRegion; unit: "F" | "C"; onCost?: (sats: number) => void }) {
  const t = useT();
  const { saved, busy, fault, run, turn } = useTerrainRead(region, onCost);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [figure, setFigure] = useState<Figure | null>(null);
  /// The marked low spot: its index across every kept page, or null.
  const [chosen, setChosen] = useState<number | null>(null);

  useEffect(() => { setPage(0); setChosen(null); }, [region.id, saved?.fingerprint]);

  const reread = async () => {
    if (await run()) { setPage(0); setChosen(null); }
  };
  const turnTo = async (next: number) => {
    if (await turn(next)) setPage(next);
  };

  if (!saved) {
    if (fault) return <Fault {...fault} onRetry={() => void reread()} />;
    return (
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-end gap-3">
          <button disabled={busy} onClick={() => void reread()} {...tour("terrain.run")}
            className="min-h-11 rounded-full border-[1.5px] border-ink bg-ink px-4 text-[0.8125rem] font-semibold text-paper disabled:opacity-50">
            {busy ? t("views.terrain.reading") : t("views.terrain.viewTerrain")}
          </button>
        </div>
        {busy && <TerrainWait />}
      </div>
    );
  }

  const data = saved.view;
  const layer = data.layers.terrain;
  const min = data.elevation_min_m.value;
  const max = data.elevation_max_m.value;
  const spots = tablePage(saved, page);
  const pages = tablePages(data.low_spots.total);
  const mesh = usableMesh(data.mesh) ? data.mesh : null;
  const shown = figureShown(figure, !!mesh);
  const mark = chosen == null ? null : saved.spots[chosen] ?? null;
  const flat = mark ? spotFraction(mark, data.rows, data.cols) : null;
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Chip text={`${layer.source} · ${layer.resolution_m} m`} grade={layer.grade} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <ReadOn at={new Date(saved.at)} />
          <button disabled={busy} onClick={() => void reread()} {...tour("terrain.run")}
            className="min-h-9 rounded-full border border-rule px-3 text-[0.75rem] disabled:opacity-50">
            {busy ? t("views.terrain.reading") : t("views.terrain.refresh")}
          </button>
        </div>
      </div>
      {busy && <TerrainWait />}
      {fault && <Fault {...fault} onRetry={() => void reread()} />}
      <div role="tablist" aria-label={t("views.terrain.figures")} className="flex items-center gap-1.5">
        {FIGURES.map((f) => (
          <button key={f} role="tab" aria-selected={shown === f || (f === "3d" && shown === "load3d")}
            onClick={() => setFigure(f)}
            className={shown === f || (f === "3d" && shown === "load3d") ? PILL_ON : PILL_OFF}>
            {t(f === "2d" ? "views.terrain.view2d" : "views.terrain.view3d")}
          </button>
        ))}
      </div>
      {shown === "3d" && mesh && (
        <TerrainCutaway mesh={mesh} boundary={region.region} grid={data} unit={unit} marker={mark ? meshPoint(mesh, mark) : null} />
      )}
      {shown === "load3d" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rule bg-panel px-4 py-3">
          <p className="text-[0.78125rem] text-ink-soft">{t("views.terrain.needs3d")}</p>
          <button disabled={busy} onClick={() => void reread()}
            className="min-h-11 rounded-full border-[1.5px] border-ink bg-ink px-4 text-[0.8125rem] font-semibold text-paper disabled:opacity-50">
            {busy ? t("views.terrain.reading") : t("views.terrain.load3d")}
          </button>
        </div>
      )}
      {shown !== "3d" && (
        <div className="grid gap-2 sm:grid-cols-2">
          <Pinned alt={t("views.terrain.hillshade")} png={data.hillshade_png} at={flat} />
          <Pinned alt={t("views.terrain.contours")} png={data.contour_png} at={flat} />
        </div>
      )}
      <div className="grid grid-cols-2 rounded-md border border-rule bg-panel sm:grid-cols-4">
        <Fact label={t("views.terrain.elevation")} value={min != null && max != null ? `${showElevation(min, unit)}–${showElevation(max, unit)}` : "—"} />
        <Fact label={t("views.terrain.relief")} value={data.relief_m.value == null ? "—" : showElevation(data.relief_m.value, unit)} />
        <Fact label={t("views.terrain.slope")} value={data.slope_deg.value == null ? "—" : `${data.slope_deg.value.toFixed(1)}°`} />
        <Fact label={t("views.terrain.lowSpots")} value={String(data.low_spots.total)} />
      </div>
      <details className="rounded-md border border-rule bg-panel px-3 py-2" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary className="min-h-11 cursor-pointer text-[0.78125rem]">{t("views.terrain.lowSpots")}</summary>
        {spots.length === 0 ? (
          <p className="pb-2 text-[0.78125rem] text-ink-soft">{t("views.terrain.noLowSpots")}</p>
        ) : (
          <table className="w-full text-[0.75rem]">
            <thead>
              <tr className="text-ink-soft">
                <th className="py-1 text-left font-medium">{t("views.terrain.lowSpot")}</th>
                <th className="py-1 text-right font-medium">{t("views.terrain.depth")}</th>
                <th className="py-1 text-right font-medium">{t("views.terrain.capacity")}</th>
              </tr>
            </thead>
            <tbody>
              {spots.map((spot, i) => {
                const index = page * LOW_SPOTS_PER_PAGE + i;
                const on = chosen === index;
                const choose = () => setChosen((c) => toggleSpot(c, index));
                return (
                <tr key={i} aria-selected={on} tabIndex={0} onClick={choose}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(); } }}
                  className={`cursor-pointer border-t border-band ${on ? "bg-band font-semibold" : ""}`}>
                  <td className="py-1">
                    <span className="inline-flex items-center gap-1">
                      {index + 1}
                      {on && <MapPin size={13} className="text-clay" aria-hidden />}
                    </span>
                  </td>
                  <td className="py-1 text-right font-mono">{showElevation(spot.max_depth_m, unit)}</td>
                  <td className="py-1 text-right font-mono">{Math.round(spot.capacity_m3)}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {spots.length > 0 && <p className="mt-1 text-[0.6875rem] text-ink-soft">{t("views.terrain.chooseSpot")}</p>}
        <p className="mt-1 text-[0.6875rem] text-ink-soft">{t("views.terrain.capacityNote")}</p>
        {pages > 1 && (
          <div className="mt-2 flex justify-end gap-2">
            <button disabled={busy || page <= 0} onClick={() => void turnTo(page - 1)} className="min-h-9 rounded-full border border-rule px-3 text-[0.75rem]">{t("views.terrain.prev")}</button>
            <span className="self-center font-mono text-[0.6875rem]">{pageLabel(page, LOW_SPOTS_PER_PAGE, data.low_spots.total)}</span>
            <button disabled={busy || page + 1 >= pages} onClick={() => void turnTo(page + 1)} className="min-h-9 rounded-full border border-rule px-3 text-[0.75rem]">{t("views.terrain.next")}</button>
          </div>
        )}
      </details>
      {data.note && <p className="text-[0.75rem] text-ink-soft">{data.note}</p>}
      <p className="text-[0.75rem] text-ink-soft">{data.caveat || t("views.terrain.caveat")}</p>
    </div>
  );
}

/** A 2D terrain picture, with a pin on the marked low spot. */
function Pinned({ alt, png, at }: { alt: string; png: string; at: { x: number; y: number } | null }) {
  return (
    <div className="relative">
      <img alt={alt} src={`data:image/png;base64,${png}`} className="block w-full rounded-md border border-rule bg-panel" />
      {at && (
        <span aria-hidden data-low-spot-pin=""
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-full text-clay drop-shadow"
          style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }}>
          <MapPin size={24} fill="currentColor" stroke="white" strokeWidth={1.5} />
        </span>
      )}
    </div>
  );
}

/** When a kept terrain view was read: the day with its year, and the time. */
function ReadOn({ at }: { at: Date }) {
  const t = useT();
  const [, zone] = useTimezone();
  const when = `${formatDate(at.toISOString(), zone, { month: "short", day: "numeric", year: "numeric" })} ${clockTime(at, zone)}`;
  return (
    <span className="data text-right text-[0.65625rem] font-normal text-ink-soft" title={t("ui.provenance.when")}>
      {t("ui.provenance.read", { time: when })}
    </span>
  );
}

function BalancePane({
  data, at, profile, blockId, onCost,
}: {
  data: WaterBalanceResult | null; at: Date | null; profile: SoilProfileResult | null;
  blockId: string; onCost?: (sats: number) => void;
}) {
  const u = useUnits();
  if (!data) return <TerrainWait />;
  return (
    <div>
      <div className="mb-1 flex justify-end">
        <Provenance tool="goodearth_water_balance" at={at} onCost={onCost} />
      </div>
      <div className="rounded-md border border-rule bg-panel px-3 pt-2.5 pb-3">
        <p className="mb-2.5 text-[0.78125rem] text-ink-soft">{waterLine(data, u.unit)}</p>
        <WaterStrip data={data} blockId={blockId} holdsMm={profile?.column.awc_root_zone_mm.value ?? null} />
        <SoilNote data={data} kind="water" />
      </div>
    </div>
  );
}

const PILL_SM = "min-h-9 shrink-0 rounded-full border px-3 text-[0.75rem] font-medium";
const PILL_SM_ON = `${PILL_SM} border-ink bg-ink text-paper`;
const PILL_SM_OFF = `${PILL_SM} border-rule text-ink-soft`;

/** One storm setting: a label and its choices, one of them on. */
function Choice<T extends string | number>({
  label, options, value, word, onPick, note, children,
}: {
  label: string; options: readonly T[]; value: T | null; word: (v: T) => string;
  onPick: (v: T) => void; note?: string; children?: React.ReactNode;
}) {
  return (
    <div className="grid gap-1">
      <span className="text-[0.6875rem] text-ink-soft">{label}</span>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-1.5">
        {options.map((o) => (
          <button key={String(o)} role="radio" aria-checked={value === o} onClick={() => onPick(o)}
            className={value === o ? PILL_SM_ON : PILL_SM_OFF}>
            {word(o)}
          </button>
        ))}
        {children}
      </div>
      {note && <span className="text-[0.65625rem] text-ink-soft">{note}</span>}
    </div>
  );
}

const STATE_TONE: Record<SpotState, string> = { holds: "bg-frost", brims: "bg-honey", spills: "bg-clay" };

/**
 * Storm: a day's rain on this plot, run in the browser on the kept lidar view,
 * the soil survey's group and the last five days of rain (stormRunoff.ts).
 */
function StormPane({
  region, unit, balance, profile, onCost,
}: {
  region: SavedRegion; unit: "F" | "C"; balance: WaterBalanceResult | null;
  profile: SoilProfileResult | null; onCost?: (sats: number) => void;
}) {
  const t = useT();
  const locale = languageLocale();
  const { saved, busy, fault, run } = useTerrainRead(region, onCost);
  const metric = unit === "C";
  const [rainMm, setRainMm] = useState(() => (metric ? RAIN_PRESETS_MM[1] : RAIN_PRESETS_IN[1] * MM_PER_IN));
  const [moisture, setMoisture] = useState<Moisture | null>(null);
  const [cover, setCover] = useState<Cover>("grass");
  const [group, setGroup] = useState<Group | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);

  useEffect(() => { setMoisture(null); setGroup(null); setChosen(null); }, [region.id]);

  const before = useMemo(
    () => (balance ? moistureFromRain(balance.days, balance.today.date, latitudeOf(region.region)) : null),
    [balance, region.region],
  );
  const surveyed = groupOf(profile?.column.hydrologic_group.value);
  const ground = moisture ?? before?.moisture ?? "normal";
  const soil = group ?? surveyed ?? "C";
  const mesh = saved && usableMesh(saved.view.mesh) ? saved.view.mesh : null;
  const result = useMemo(() => (saved && mesh
    ? runStorm({
      mesh, spots: saved.spots, gridCellM: saved.view.cell_m, rainMm,
      cn: withMoisture(curveNumber(soil, cover), ground),
    })
    : null), [saved, mesh, rainMm, soil, cover, ground]);

  if (!saved || !mesh || !result) {
    if (fault && !busy) return <Fault {...fault} onRetry={() => void run()} />;
    return (
      <div className="grid gap-3" {...tour("terrain.storm")}>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rule bg-panel px-4 py-3">
          <p className="text-[0.78125rem] text-ink-soft">{t("views.terrain.storm.needsElevation")}</p>
          <button disabled={busy} onClick={() => void run()}
            className="min-h-11 rounded-full border-[1.5px] border-ink bg-ink px-4 text-[0.8125rem] font-semibold text-paper disabled:opacity-50">
            {busy ? t("views.terrain.reading") : t("views.terrain.viewTerrain")}
          </button>
        </div>
        {busy && <TerrainWait />}
      </div>
    );
  }

  const view = saved.view;
  const presets: readonly number[] = metric ? RAIN_PRESETS_MM : RAIN_PRESETS_IN.map((p) => p * MM_PER_IN);
  const shownRain = metric ? rainMm : rainMm / MM_PER_IN;
  const spilling = result.spots.filter((s) => s.state === "spills").length;
  const biggest = Math.max(1, ...result.spots.map((s) => saved.spots[s.index].capacity_m3));
  const fullness = (fill: number) => (fill >= 10 ? ">999%" : `${Math.round(fill * 100)}%`);
  const choose = (index: number) => setChosen((c) => toggleSpot(c, index));
  return (
    <div className="grid gap-3" {...tour("terrain.storm")}>
      <div className="flex justify-end"><ReadOn at={new Date(saved.at)} /></div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid content-start gap-2.5 rounded-md border border-rule bg-panel px-3 py-3">
          <Choice label={t("views.terrain.storm.rain")} options={presets} word={(mm) => showRain(mm, unit)}
            value={presets.find((p) => Math.abs(p - rainMm) < 0.01) ?? null} onPick={setRainMm}>
            <span className="figure ml-auto text-[0.9375rem] font-semibold">{showRain(rainMm, unit)}</span>
          </Choice>
          <input type="range" aria-label={t("views.terrain.storm.rain")}
            min={metric ? 5 : 0.2} max={metric ? 200 : 8} step={metric ? 5 : 0.1} value={shownRain}
            onChange={(e) => setRainMm(Number(e.target.value) * (metric ? 1 : MM_PER_IN))}
            className="w-full accent-[var(--color-frost)]" />
          <Choice label={t("views.terrain.storm.ground")} options={MOISTURES} value={ground}
            word={(m) => t(`views.terrain.storm.${m}`)} onPick={setMoisture}
            note={before ? t("views.terrain.storm.groundFrom", { rain: showRain(before.rainMm, unit) }) : undefined} />
          <Choice label={t("views.terrain.storm.cover")} options={COVERS} value={cover}
            word={(c) => t(`views.terrain.storm.${c}`)} onPick={setCover} />
          <Choice label={t("views.terrain.storm.group")} options={GROUPS} value={soil} word={(g) => g}
            onPick={setGroup}
            note={group ? undefined : surveyed ? t("views.terrain.storm.groupFrom") : t("views.terrain.storm.groupAssumed")} />
        </div>
        <div className="relative self-start">
          <img alt={t("views.terrain.storm.map")} src={`data:image/png;base64,${view.hillshade_png}`}
            className="block w-full rounded-md border border-rule bg-panel" />
          {result.spots.map((r) => {
            const at = spotFraction(saved.spots[r.index], view.rows, view.cols);
            if (!at) return null;
            const size = 8 + 14 * Math.sqrt(saved.spots[r.index].capacity_m3 / biggest);
            return (
              <button key={r.index} aria-label={`${t("views.terrain.lowSpot")} ${r.index + 1}`} data-storm-spot={r.state}
                onClick={() => choose(r.index)}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow ${STATE_TONE[r.state]} ${chosen === r.index ? "ring-2 ring-ink" : ""}`}
                style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%`, width: size, height: size }} />
            );
          })}
        </div>
      </div>
      <div className="grid grid-cols-2 rounded-md border border-rule bg-panel sm:grid-cols-4">
        <Fact label={t("views.terrain.storm.runoff")} value={showRain(result.runoffMm, unit)} />
        <Fact label={t("views.terrain.storm.volume")} value={showVolume(result.runoffM3, unit, locale)} />
        <Fact label={t("views.terrain.storm.held")} value={showVolume(result.heldM3, unit, locale)} />
        <Fact label={t("views.terrain.storm.spilling")} value={t("views.terrain.storm.spillingOf", { n: spilling, total: result.spots.length })} />
      </div>
      <details className="rounded-md border border-rule bg-panel px-3 py-2">
        <summary className="min-h-11 cursor-pointer text-[0.78125rem]">{t("views.terrain.lowSpots")}</summary>
        {result.spots.length === 0 ? (
          <p className="pb-2 text-[0.78125rem] text-ink-soft">{t("views.terrain.noLowSpots")}</p>
        ) : (
          <div className="max-h-72 overflow-y-auto">
            <table className="w-full text-[0.75rem]">
              <thead>
                <tr className="text-ink-soft">
                  <th className="py-1 text-left font-medium">{t("views.terrain.lowSpot")}</th>
                  <th className="py-1 text-right font-medium">{t("views.terrain.storm.fill")}</th>
                  <th className="py-1 text-right font-medium">{t("views.terrain.storm.ponding")}</th>
                  <th className="py-1 text-right font-medium" />
                </tr>
              </thead>
              <tbody>
                {result.spots.map((r) => {
                  const on = chosen === r.index;
                  return (
                    <tr key={r.index} aria-selected={on} tabIndex={0} onClick={() => choose(r.index)}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(r.index); } }}
                      className={`cursor-pointer border-t border-band ${on ? "bg-band font-semibold" : ""}`}>
                      <td className="py-1">{r.index + 1}</td>
                      <td className="py-1 text-right font-mono">{fullness(r.fill)}</td>
                      <td className="py-1 text-right font-mono">{showPonding(r.pondingM, unit)}</td>
                      <td className="py-1 text-right">
                        <span className="inline-flex items-center gap-1.5">
                          <span className={`h-2 w-2 rounded-full ${STATE_TONE[r.state]}`} />
                          {t(`views.terrain.storm.${r.state}`)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </details>
      <p className="text-[0.75rem] text-ink-soft">
        {t("views.terrain.storm.method", { cn: Math.round(result.cn) })}
        {saved.spots.length < view.low_spots.total && ` ${t("views.terrain.storm.largest", { n: saved.spots.length, total: view.low_spots.total })}`}
      </p>
      <p className="text-[0.75rem] text-ink-soft">{t("views.terrain.storm.caveat")}</p>
    </div>
  );
}

function ParcelTab({
  region, onCost, onView,
}: {
  region: SavedRegion; onCost?: (sats: number) => void; onView?: (v: "plots" | "account") => void;
}) {
  const t = useT();
  const [address, setAddress] = useState("");
  const [parcelId, setParcelId] = useState("");
  const [owner, setOwner] = useState("");
  const [town, setTown] = useState("");
  const [state, setState] = useState("");
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<ParcelOutlineResult | null>(null);
  const [at, setAt] = useState<Date | null>(null);
  const [fault, setFault] = useState<{ kind: string; text: string } | null>(null);
  const [page, setPage] = useState(0);
  const [picked, setPicked] = useState<ParcelCandidate | null>(null);
  const [saved, setSaved] = useState("");

  const lookup = async (nextPage = 0, boundary?: SavedRegion["region"]) => {
    const description = parcelQuery({ address, parcelId, owner, town, state });
    if (!description && !boundary) {
      setFault({ kind: "plain", text: t("views.terrain.parcelNeed") });
      return;
    }
    setBusy(true); setFault(null); setSaved("");
    try {
      const r = await parcelOutline({
        description: description || undefined,
        state: state || undefined,
        page: nextPage,
        page_size: 20,
        boundary,
      });
      setData(r); setAt(new Date()); setPage(nextPage);
      setPicked(r.rows[0] ?? null);
    } catch (e) {
      setFault(plainFault(e));
    } finally {
      setBusy(false);
    }
  };

  const useBoundary = async () => {
    if (!picked?.geometry) return;
    try {
      await saveBlock({ ...region, region: picked.geometry as SavedRegion["region"] });
      setSaved(t("views.terrain.boundarySaved"));
    } catch (e) {
      setFault(plainFault(e));
    }
  };

  return (
    <div className="grid gap-3" {...tour("terrain.parcel")}>
      <div className="grid gap-2 sm:grid-cols-2">
        <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder={t("views.terrain.address")}
          className="min-h-11 w-full rounded border border-rule bg-white px-3 text-[1rem]" />
        <input value={parcelId} onChange={(e) => setParcelId(e.target.value)} placeholder={t("views.terrain.parcelId")}
          className="min-h-11 w-full rounded border border-rule bg-white px-3 text-[1rem]" />
        <input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder={t("views.terrain.owner")}
          className="min-h-11 w-full rounded border border-rule bg-white px-3 text-[1rem]" />
        <div className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-[1fr_5.5rem]">
          <input value={town} onChange={(e) => setTown(e.target.value)} placeholder={t("views.terrain.town")}
            className="min-h-11 w-full rounded border border-rule bg-white px-3 text-[1rem]" />
          <input value={state} onChange={(e) => setState(e.target.value)} placeholder={t("views.terrain.state")}
            className="min-h-11 w-full rounded border border-rule bg-white px-3 text-[1rem]" />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-3">
        <button disabled={busy} onClick={() => void lookup(0)}
          className="min-h-11 rounded-full border-[1.5px] border-ink bg-ink px-4 text-[0.8125rem] font-semibold text-paper disabled:opacity-50">
          {busy ? t("views.terrain.reading") : t("views.terrain.findParcel")}
        </button>
      </div>
      {busy && !fault && <TerrainWait />}
      {fault && <Fault {...fault} onRetry={() => void lookup(page)} />}
      {data && !fault && (
        <>
          <div className="flex justify-end"><Provenance tool="goodearth_parcel_outline" at={at} onCost={onCost} /></div>
          {data.rows.length === 0 ? (
            <div className="rounded-md border border-dashed border-rule px-4 py-4 text-center text-[0.78125rem] text-ink-soft">
              <p>{data.message || t("views.terrain.noParcel")}</p>
              {data.fallback === "draw_boundary" && (
                <div className="mt-3 flex flex-wrap justify-center gap-2">
                  <button onClick={() => void lookup(0, region.region)} className="min-h-11 rounded-full border border-rule px-4">
                    {t("views.terrain.useDrawn")}
                  </button>
                  <button onClick={() => onView?.("plots")} className="min-h-11 rounded-full border border-rule px-4">
                    {t("views.terrain.drawBoundary")}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border border-rule bg-panel">
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr className="text-ink-soft">
                    <th className="px-2 py-1.5 text-left font-medium">{t("views.terrain.candidate")}</th>
                    <th className="px-2 py-1.5 text-right font-medium">{t("views.terrain.acres")}</th>
                    <th className="px-2 py-1.5 text-left font-medium">{t("views.terrain.owner")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr key={row.candidate_id || row.parcel_id} className={`cursor-pointer border-t border-band ${picked === row ? "bg-band" : ""}`}
                      onClick={() => setPicked(row)}>
                      <td className="px-2 py-1.5">{row.parcel_id || row.label || row.address || "—"}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{row.acreage ?? "—"}</td>
                      <td className="px-2 py-1.5">{row.owner || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {picked && (
            <details className="rounded-md border border-rule bg-panel px-3 py-2">
              <summary className="min-h-11 cursor-pointer text-[0.78125rem]">{t("views.terrain.grandList")}</summary>
              <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 pb-2 text-[0.75rem]">
                <dt className="text-ink-soft">{t("views.terrain.town")}</dt><dd className="text-right">{picked.town || "—"}</dd>
                <dt className="text-ink-soft">{t("views.terrain.landUse")}</dt><dd className="text-right">{picked.land_use || "—"}</dd>
                <dt className="text-ink-soft">{t("views.terrain.assessed")}</dt><dd className="text-right font-mono">{picked.assessed_total ?? "—"}</dd>
                <dt className="text-ink-soft">{t("views.terrain.deed")}</dt><dd className="text-right font-mono">{[picked.deed_book, picked.deed_page].filter(Boolean).join(" / ") || "—"}</dd>
              </dl>
            </details>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="font-mono text-[0.6875rem] text-ink-soft">{pageLabel(page, data.page_size || 20, data.total)}</span>
            <button disabled={page <= 0} onClick={() => void lookup(page - 1)} className="min-h-9 rounded-full border border-rule px-3 text-[0.75rem]">{t("views.terrain.prev")}</button>
            <button disabled={page + 1 >= (data.pages || 1)} onClick={() => void lookup(page + 1)} className="min-h-9 rounded-full border border-rule px-3 text-[0.75rem]">{t("views.terrain.next")}</button>
            <button disabled={!picked?.geometry} onClick={() => void useBoundary()}
              className="min-h-11 rounded-full border-[1.5px] border-ink bg-ink px-4 text-[0.8125rem] font-semibold text-paper disabled:opacity-50">
              {t("views.terrain.useBoundary")}
            </button>
          </div>
          {saved && <p className="text-right text-[0.75rem] text-growth">{saved}</p>}
          {data.caveat && <p className="text-[0.75rem] text-ink-soft">{data.caveat}</p>}
        </>
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="px-2 py-2 text-center">
      <div className="text-[0.6875rem] text-ink-soft">{label}</div>
      <div className="figure text-[0.9375rem] font-semibold">{value}</div>
    </div>
  );
}
