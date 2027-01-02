// Field Reports — what you saw, and what the block learned from it.
//
// Capture is designed for someone standing in a field holding a tablet in one
// hand: a tag is one tap, the date defaults to today, and location is offered
// rather than demanded. Nothing else is required to file a report.
//
// The panel above the form is the point of the whole feature. Each report
// measures the gap between what the model predicted and what the ground did,
// and enough of them turn a 9 km grid into this block's own calendar. That is
// the one thing here that gets better the longer a farm uses it.

import { isoDay } from "../lib/zone";
import { useCallback, useEffect, useMemo, useState } from "react";
import Provenance from "../components/Provenance";
import { QuoteScroller, useLanguageLocale } from "@tollbooth-dpyc/web/react";
import { AGRARIAN_QUOTES, AGRARIAN_SOURCE, quoteStyles } from "../lib/quotes";
import { calibration, type CalibrationResult } from "../lib/mcp";
import { boundsFrom, fetchObservations, searchUsers,
  type INatObservation } from "../lib/inaturalist";
import { geoJSONToRing, lonScaleAt, withinRing } from "../lib/geo";
import { useBlockItems } from "../lib/blockItems";
import { useShare } from "../components/Share";
import { reportsSheet } from "../lib/exports";
import {
  makeReport, reportCodec, TAGS,
  toObservations, type FieldReport, type ReportTag,
} from "../lib/reports";
import type { SavedRegion } from "../lib/regions";
import { ErrorBox, FIELD, ICON, IconButton, Note, TrashGlyph } from "../components/ui";
import AddPanel from "../components/AddPanel";
import { useSubmit } from "../lib/useSubmit";
import { withId } from "../lib/submit";
import { useTour } from "@tollbooth-dpyc/web/react";
import { tour } from "../lib/tour/targets";
import { useT, type Translate } from "../i18n";
import FaultText from "../components/FaultText";

const today = () => isoDay();
const nice = (iso: string, locale: string) =>
  new Date(iso + "T12:00:00").toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });

/// The confidence the service reports, in words. The key is the service's own
/// value; an unknown one is shown as it came.
const confidenceWord = (t: Translate, c: string): string => ({
  provisional: t("views.fieldReports.confidence.provisional"),
  early: t("views.fieldReports.confidence.early"),
  firming: t("views.fieldReports.confidence.firming"),
  settled: t("views.fieldReports.confidence.settled"),
} as Record<string, string>)[c] ?? c;

const CONFIDENCE: Record<string, string> = {
  provisional: "bg-band text-ink-soft",
  early: "bg-band text-ink-soft",
  firming: "bg-honey/15 text-honey",
  settled: "bg-growth/15 text-growth",
};

/// The iNaturalist handle, per patron. See `regions.ts` for why every store
/// holding a person's own data carries their npub in its key.
function inatKey(): string {
  try {
    return `goodearth:inat-user:${window.localStorage.getItem("goodearth:patron_npub:v1") ?? ""}`;
  } catch {
    return "goodearth:inat-user";
  }
}

export default function FieldReports({
  region, onCost,
}: { region: SavedRegion; onCost: (sats: number) => void }) {
  const t = useT();
  const locale = useLanguageLocale();
  // Observations are the most valuable thing a grower produces here, so they
  // live on their record under their npub rather than in one browser.
  const { items: reports, save: storeReport, retire: retireReport, reload: reloadReports,
          loading: reportsLoading, error: reportsError,
          unknownBlock: reportsUnknown, pendingIds: reportsWaiting } =
    useBlockItems<FieldReport>(region.id, "observation", reportCodec);
  /// The reports as one table, for the share button in the top bar.
  useShare(useMemo(() => reportsSheet(region, reports), [region, reports]));
  /// The add form, folded until it is wanted.
  const [addOpen, setAddOpen] = useState(false);
  useTour("reports", { actions: {
    "open-add": () => setAddOpen(true),
    "pick-tag:first_bloom": () => { setAddOpen(true); setTag("first_bloom"); },
  } });
  const [tag, setTag] = useState<ReportTag>("frost");
  const [cal, setCal] = useState<CalibrationResult | null>(null);
  const [ranAt, setRanAt] = useState<Date | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = useSubmit("fr", setErr);
  const [msg, setMsg] = useState("");
  const [here, setHere] = useState<{ lat: number; lng: number } | null>(null);
  const [inatUser, setInatUser] = useState(() => {
    // Scoped: an iNaturalist handle names a person, and the next npub on this
    // browser is not them.
    try { return window.localStorage.getItem(inatKey()) ?? ""; } catch { return ""; }
  });
  /// Handles matching what is typed, so a grower who half-remembers their
  /// login can pick it rather than guess and be told 422.
  const [handles, setHandles] = useState<
    { login: string; name: string | null; observations: number }[]>([]);
  /// Only once the grower has typed in the box this visit. The remembered
  /// handle used to be searched the moment the page opened, so the chooser
  /// stood open over a field that already held the right answer.
  const [typed, setTyped] = useState(false);
  useEffect(() => {
    const q = inatUser.trim();
    // Nothing to suggest once the field already holds an exact handle, and
    // nothing to suggest for an email — the message on the failed fetch says
    // more about that than a silent empty list would.
    if (!typed || q.length < 2 || q.includes("@") || handles.some((h) => h.login === q)) {
      setHandles([]);
      return;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => {
      void searchUsers(q, ac.signal)
        .then((r) => { if (!ac.signal.aborted) setHandles(r); })
        .catch(() => { /* a suggestion is a convenience, never an error */ });
    }, 250);
    return () => { ac.abort(); clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inatUser, typed]);

  const [inat, setInat] = useState<INatObservation[] | null>(null);
  const [inatBusy, setInatBusy] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());


  const run = useCallback(async (list: FieldReport[]) => {
    const obs = toObservations(list);
    if (!obs.length) { setCal(null); return; }
    setBusy(true); setErr("");
    try {
      const r = await calibration(region.id, obs, region.baseTempF);
      if (!r.success) { setErr(r.error || t("views.fieldReports.err.calibration")); return; }
      setCal(r); setRanAt(new Date());
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  }, [region, t]);

  useEffect(() => { void run(reports); }, [run, reports]);

  function pin() {
    if (!navigator.geolocation) { setMsg(t("views.fieldReports.noLocation")); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => { setHere({ lat: p.coords.latitude, lng: p.coords.longitude }); },
      () => setMsg(t("views.fieldReports.locationFailed")),
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  }

  function file(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const made = makeReport({
      regionId: region.id,
      tag,
      observedOn: String(f.get("on") || today()),
      note: String(f.get("note") || "").trim(),
      ...(here ?? {}),
      ...(tag === "first_bloom" || tag === "emergence" || tag === "pest"
        ? {
            crop: String(f.get("crop") || "").trim(),
            stage: String(f.get("stage") || "").trim() || undefined,
            gddTarget: f.get("target") ? Number(f.get("target")) : undefined,
            setOut: String(f.get("setout") || "") || undefined,
          }
        : {}),
    });
    if (typeof made === "string") { setErr(made); return; }
    setErr("");
    const form = e.currentTarget;
    submit.run(async (key) => {
      await storeReport(withId(made, key));
      form.reset();
      setHere(null);
    });
  }

  // The block's own bounding box, so an import brings back the farm rather
  // than the grower's holiday photographs.
  function regionBounds() {
    if ("lat" in region.region) {
      const d = region.region.radius_m / 111_320;
      // Longitude narrows toward the poles, so the box has to widen. This was
      // a hardcoded 1.4 — which is 1/cos(44.45°), the latitude of one farm in
      // Vermont, and a third wrong in either direction anywhere else.
      const w = d * lonScaleAt(region.region.lat);
      return {
        swlat: region.region.lat - d, swlng: region.region.lon - w,
        nelat: region.region.lat + d, nelng: region.region.lon + w,
      };
    }
    const ring = geoJSONToRing(region.region);
    if (!ring.length) return undefined;
    return boundsFrom({
      min_lat: Math.min(...ring.map((p) => p.lat)),
      min_lon: Math.min(...ring.map((p) => p.lng)),
      max_lat: Math.max(...ring.map((p) => p.lat)),
      max_lon: Math.max(...ring.map((p) => p.lng)),
    });
  }

  async function pullINat() {
    setInatBusy(true); setErr(""); setMsg("");
    try {
      try { window.localStorage.setItem(inatKey(), inatUser.trim()); } catch { /* noop */ }
      const fetched = await fetchObservations({
        user: inatUser,
        bounds: regionBounds(),
        since: `${new Date().getFullYear() - 1}-01-01`,
      });

      // The fetch is bounded by a BOX and the block is a polygon. On an
      // L-shaped or a diagonal farm the difference is a lot of somebody
      // else's ground, so the ring has the last word. An observation with no
      // coordinates is kept: the grower asked for their own records, and a
      // location they chose to obscure is not grounds for dropping one.
      const ring = "lat" in region.region ? [] : geoJSONToRing(region.region);
      const rows = ring.length >= 3
        ? fetched.filter((o) =>
            o.lat == null || o.lng == null || withinRing({ lat: o.lat, lng: o.lng }, ring))
        : fetched;
      const outside = fetched.length - rows.length;

      setInat(rows);
      setPicked(new Set(rows.filter((r) => r.flowering).map((r) => r.id)));
      if (!rows.length) {
        setMsg(outside > 0
          ? t("views.fieldReports.inat.allOutside", { n: outside, plot: region.name })
          : t("views.fieldReports.inat.none", { user: inatUser, plot: region.name }));
      } else if (outside > 0) {
        setMsg(t("views.fieldReports.inat.someOutside", { n: rows.length, plot: region.name, outside }));
      }
    } catch (e) { setErr((e as Error).message); }
    finally { setInatBusy(false); }
  }

  function importPicked() {
    if (!inat) return;
    let added = 0;
    for (const o of inat) {
      if (!picked.has(o.id) || !o.observed_on) continue;
      // A flowering annotation IS a bloom observation and can calibrate.
      // Anything else is a sighting: real, worth keeping, and not something
      // the model predicted, so it stays a note.
      const made = makeReport({
        regionId: region.id,
        tag: o.flowering ? "first_bloom" : "note",
        observedOn: o.observed_on,
        note: `${o.species}${o.scientificName ? ` (${o.scientificName})` : ""} — iNaturalist #${o.id}`,
        ...(o.lat != null && o.lng != null ? { lat: o.lat, lng: o.lng } : {}),
        ...(o.flowering ? { crop: o.species, stage: "flowering" } : {}),
      });
      if (typeof made !== "string") { void storeReport(made); added++; }
    }
    void reloadReports();
    setInat(null);
    setMsg(added
      ? t("views.fieldReports.inat.imported", { n: added })
      : t("views.fieldReports.inat.nothingSelected"));
  }

  const needsCrop = tag === "first_bloom" || tag === "emergence" || tag === "pest";
  const calibrating = tag === "first_bloom" || tag === "emergence";
  const usable = toObservations(reports).length;

  return (
    <>
      <h1 className="figure mb-3.5 text-[1.375rem] font-bold">{t("views.fieldReports.title")}</h1>

      {/* ── File one ───────────────────────────────────────────────────── */}
      <AddPanel label={t("views.fieldReports.newObservation")} open={addOpen} onOpen={setAddOpen}>
      <form onSubmit={file} className="mb-4 rounded-md border border-rule bg-panel p-4">
        {/* Quick picks, not the vocabulary. Only frost and the stage kinds
            reach the calibration model; everything else is recorded either
            way, so a closed list only ever hid that a grower may report
            whatever they actually saw. */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex flex-wrap items-center gap-1.5" {...tour("reports.tags")}>
          {TAGS.filter((x) => x.pick !== false).map((x) => (
            <button key={x.key} type="button" onClick={() => setTag(x.key)}
              className={`min-h-11 rounded-full border px-4 text-[0.8125rem] font-medium ${
                tag === x.key ? "border-ink bg-ink text-paper" : "border-rule active:bg-band"}`}>
              {x.label}
            </button>
          ))}
          </span>
          <input
            value={TAGS.some((x) => x.key === tag) ? "" : tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder={t("views.fieldReports.typeWhatYouSaw")} {...tour("reports.custom")}
            className="h-11 min-w-[12rem] flex-1 rounded-full border border-rule bg-white px-4 text-[0.8125rem] focus:border-honey focus:outline-none"
          />
        </div>

        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div className="grid flex-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block text-[0.6875rem] text-ink-soft" {...tour("reports.on")}>{t("views.fieldReports.seenOn")}
            <input name="on" type="date" defaultValue={today()}
              className={FIELD} /></label>

          {needsCrop && (
            <label className="block text-[0.6875rem] text-ink-soft" {...tour("reports.crop")}>{t("views.fieldReports.crop")}
              <input name="crop" placeholder={t("views.fieldReports.cropPlaceholder")}
                className={FIELD} /></label>
          )}
          {calibrating && (
            <>
              <label className="block text-[0.6875rem] text-ink-soft" {...tour("reports.setout")}>{t("views.fieldReports.setOut")}
                <input name="setout" type="date"
                  className={FIELD} /></label>
              <label className="block text-[0.6875rem] text-ink-soft" {...tour("reports.target")}>{t("views.fieldReports.expectedAt")}
                <input name="target" inputMode="numeric" placeholder="1200"
                  className={FIELD} /></label>
            </>
          )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button title={t("views.fieldReports.addObservation")} disabled={submit.busy} {...tour("reports.add")}
              className="flex min-h-11 items-center gap-1.5 rounded-full border-[1.5px] border-ink bg-ink px-3.5 text-[0.78125rem] font-semibold text-paper disabled:opacity-40">
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true">
                <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
              </svg>
              {t("views.fieldReports.observation")}
            </button>
            <button type="button" onClick={pin} title={t("views.fieldReports.useMyLocation")} {...tour("reports.here")}
              className={`flex min-h-11 items-center gap-1.5 rounded-full border px-3.5 text-[0.78125rem] ${
                here ? "border-growth/50 bg-growth/8" : "border-rule text-ink-soft active:bg-band"}`}>
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true">
                <path d="M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z" />
              </svg>
              {here ? `${here.lat.toFixed(5)}, ${here.lng.toFixed(5)}` : t("views.fieldReports.here")}
            </button>
          </div>
        </div>

        <label className="mt-3 block text-[0.6875rem] text-ink-soft">{t("views.fieldReports.note")}
          <textarea name="note" rows={2} placeholder={t("views.fieldReports.notePlaceholder")}
            className="mt-0.5 w-full rounded border border-rule bg-white px-2.5 py-2 text-[1rem] focus:border-honey focus:outline-none" /></label>

        {msg && <p className="mt-2 text-[0.78125rem] text-ink-soft">{msg}</p>}
      </form>
      </AddPanel>

      {/* ── Your observations ────────────────────────────────────────── */}
      <h2 className="figure mb-2.5 flex items-baseline gap-2.5 text-[1.125rem] font-semibold">
        {t("views.fieldReports.yourObservations")}
        {usable > 0 && <Provenance tool="goodearth_calibration" at={ranAt} onCost={onCost} />}
      </h2>

      {busy && !cal ? (
        <div className="rounded-md border border-rule bg-panel"><QuoteScroller quotes={AGRARIAN_QUOTES} source={AGRARIAN_SOURCE} heading={t("views.fieldReports.reading")} intervalMs={6500} classNames={quoteStyles} /></div>
      ) : cal ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Bias title={t("views.fieldReports.heat")} s={cal.heat} percent />
          <Bias title={t("views.fieldReports.firstFrost")} s={cal.first_frost} />
          {Object.keys(cal.corrections).length > 0 && (
            <p className="sm:col-span-2 rounded-md border border-rule border-l-4 border-l-growth bg-panel px-3.5 py-2.5 text-[0.8125rem]">
              {t("views.fieldReports.applied")}{" "}
              {cal.corrections.heat_multiplier != null && (
                <b>{t("views.fieldReports.appliedHeat", { x: cal.corrections.heat_multiplier })}</b>
              )}
              {cal.corrections.heat_multiplier != null && cal.corrections.first_frost_offset_days != null && " · "}
              {cal.corrections.first_frost_offset_days != null && (
                <b>{t("views.fieldReports.appliedFrost", {
                  n: `${cal.corrections.first_frost_offset_days > 0 ? "+" : ""}${cal.corrections.first_frost_offset_days}`,
                })}</b>
              )}
            </p>
          )}
        </div>
      ) : (
        <div className="rounded-md border border-dashed border-rule bg-panel/60 p-5 text-[0.8125rem] leading-relaxed text-ink-soft">
          {t("views.fieldReports.nothingYet")}
        </div>
      )}

      {err && <p className="mt-3 rounded-md border border-clay/30 bg-clay/10 p-3 text-[0.8125rem] text-clay"><FaultText>{err}</FaultText></p>}


      {/* ── Import ─────────────────────────────────────────────────────── */}
      <h2 className="figure mt-7 mb-2.5 text-[1.125rem] font-semibold">🔭 {t("views.fieldReports.importHeading")}</h2>
      <div className="rounded-md border border-rule bg-panel p-4" {...tour("reports.inat")}>
        <div className="flex flex-wrap items-end gap-2">
          {/* A div, not a label element: the suggestions below are buttons, and a
              tap inside a label can be handed to its input instead. */}
          <div className="relative block flex-1 text-[0.6875rem] text-ink-soft" style={{ minWidth: 180 }}>
            {t("views.fieldReports.handle")} <span className="opacity-60">{t("views.fieldReports.notEmail")}</span>
            {/* `autoComplete="off"` and a name that says nothing about email,
                because the browser will otherwise offer one — and iNaturalist
                answers an email address with a 422 that used to reach the
                grower as a bare number. */}
            <input value={inatUser} name="inat-handle" autoComplete="off"
              aria-label={t("views.fieldReports.handle")}
              onChange={(e) => { setTyped(true); setInatUser(e.target.value); }}
              placeholder={t("views.fieldReports.handlePlaceholder")}
              className={FIELD} />
            {handles.length > 0 && (
              <div className="absolute z-20 mt-1 w-full overflow-hidden rounded-md border border-rule bg-panel shadow-lg">
                {handles.map((h) => (
                  <button key={h.login} type="button"
                    onClick={() => { setInatUser(h.login); setHandles([]); }}
                    className="flex w-full items-center gap-2 border-b border-rule px-2.5 py-2 text-left last:border-b-0 active:bg-band">
                    <b className="text-[0.8125rem] text-ink">{h.login}</b>
                    {h.name && <span className="truncate text-[0.6875rem]">{h.name}</span>}
                    <span className="data ml-auto shrink-0 text-[0.65625rem]">
                      {h.observations.toLocaleString(locale)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {/* Search, not Import. This writes nothing: it fetches and lists,
              and the record is only touched by "Import n selected" below,
              after the grower has picked. A button that claims to import and
              does not is worse than one with a duller name. */}
          <IconButton path={ICON.search} label={inatBusy ? t("views.fieldReports.searching") : t("views.fieldReports.search")}
            onClick={pullINat} disabled={inatBusy || !inatUser.trim()} />
        </div>
        <p className="mt-2 text-[0.75rem] leading-relaxed text-ink-soft">
          {t("views.fieldReports.withinBoundaries")}
        </p>

        {inat && inat.length > 0 && (
          <>
            <div className="mt-3 max-h-64 overflow-auto overscroll-contain rounded border border-rule">
              {inat.map((o) => (
                <label key={o.id}
                  className="flex min-h-11 items-center gap-3 border-b border-rule px-3 py-2 last:border-b-0">
                  <input type="checkbox" checked={picked.has(o.id)}
                    onChange={() => setPicked((s) => {
                      const n = new Set(s);
                      if (n.has(o.id)) n.delete(o.id); else n.add(o.id);
                      return n;
                    })}
                    className="h-5 w-5 shrink-0 accent-[color:var(--color-growth)]" />
                  <span className="min-w-0 flex-1 text-[0.8125rem]">
                    {o.species}
                    {o.flowering && <span className="ml-1.5 rounded-full bg-growth/12 px-2 py-0.5 text-[0.65625rem] font-semibold text-growth">{t("views.fieldReports.flowering")}</span>}
                    <span className="data ml-2 text-[0.6875rem] text-ink-soft">{o.observed_on}</span>
                  </span>
                </label>
              ))}
            </div>
            <button onClick={importPicked}
              className="mt-3 min-h-11 rounded border-[1.5px] border-ink bg-ink px-5 text-[0.8125rem] font-semibold text-paper">
              {t("views.fieldReports.importSelected", { n: picked.size })}
            </button>
          </>
        )}
      </div>

      {/* ── The log ────────────────────────────────────────────────────── */}
      {/* The record is the truth here. An empty page would claim this ground
          has never been walked, so a read that failed says so instead. */}
      {reportsLoading && <Note>{t("views.fieldReports.readingFor", { plot: region.name })}</Note>}
      {!reportsLoading && reportsUnknown && (
        <ErrorBox>{t("views.fieldReports.unknownBlock")}</ErrorBox>
      )}
      {!reportsLoading && reportsError && (
        <ErrorBox>{t("views.fieldReports.readFailed", { err: reportsError })}</ErrorBox>
      )}
      {reports.length > 0 && (
        <>
          <h2 className="figure mt-7 mb-2.5 text-[1.125rem] font-semibold" {...tour("reports.log")}>
            {t("views.fieldReports.log")} <span className="text-[0.8125rem] font-normal text-ink-soft">
              {t("views.fieldReports.logCount", { count: reports.length, usable })}
            </span>
          </h2>
          <ul className="space-y-2">
            {reports.map((r) => {
              const tg = TAGS.find((x) => x.key === r.tag);
              return (
                <li key={r.id} className="flex items-start gap-3 rounded-md border border-rule bg-panel px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <span className="text-[0.8125rem] font-semibold">{tg?.label}</span>
                    {r.crop && <span className="text-[0.8125rem]"> · {r.crop}</span>}
                    {r.amount != null && (
                      <span className="text-[0.8125rem]"> · {r.amount}{r.unit ? ` ${r.unit}` : ""}</span>
                    )}
                    <span className="data ml-2 text-[0.6875rem] text-ink-soft">{nice(r.observedOn, locale)}</span>
                    {reportsWaiting.has(r.id) && (
                      <span className="ml-2 text-[0.65625rem] text-ink-soft">{t("views.fieldReports.waiting")}</span>
                    )}
                    {r.lat != null && (
                      <span className="data ml-2 text-[0.625rem] text-ink-soft">
                        {r.lat.toFixed(4)}, {r.lng!.toFixed(4)}
                      </span>
                    )}
                    {r.note && <p className="mt-0.5 text-[0.78125rem] text-ink-soft">{r.note}</p>}
                  </div>
                  <button onClick={() => void retireReport(r.id)}
                    aria-label={t("views.fieldReports.deleteLabel")} title={t("views.fieldReports.remove")}
                    className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-ink-soft active:text-clay"><TrashGlyph /></button>
                </li>
              );
            })}
          </ul>
        </>
      )}

    </>
  );
}

function Bias({ title, s, percent = false }: {
  title: string;
  s: { median?: number; n?: number; confidence?: string; reading?: string; applicable?: boolean;
       rejected_as_implausible?: number };
  /// A heat bias, shown as a percentage; otherwise a count of days.
  percent?: boolean;
}) {
  const t = useT();
  const pct = percent && s.median != null ? s.median * 100 : s.median;
  const shown = pct == null ? ""
    : `${pct > 0 ? "+" : ""}${Math.abs(pct) < 10 ? pct.toFixed(1) : pct.toFixed(0)}`;
  return (
    <div className="rounded-md border border-rule bg-panel px-3.5 py-3">
      <div className="flex items-baseline gap-2">
        <span className="eyebrow">{title}</span>
        {s.confidence && (
          <span className={`rounded-full px-2 py-0.5 text-[0.65625rem] font-semibold ${
            CONFIDENCE[s.confidence] ?? "bg-band text-ink-soft"}`}>
            {confidenceWord(t, s.confidence)}
          </span>
        )}
      </div>
      <div className={`figure mt-1 text-[1.5rem] ${s.applicable ? "" : "opacity-45"}`}>
        {pct == null ? "—" : percent
          ? t("views.fieldReports.biasPct", { v: shown })
          : t("views.fieldReports.biasDays", { v: shown })}
      </div>
      <p className="mt-1 text-[0.78125rem] leading-relaxed text-ink-soft">{s.reading}</p>
      {!!s.rejected_as_implausible && (
        <p className="data mt-1 text-[0.625rem] text-ink-soft">
          {t("views.fieldReports.setAside", { n: s.rejected_as_implausible })}
        </p>
      )}
    </div>
  );
}
