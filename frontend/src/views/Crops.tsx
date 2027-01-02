// Flora — the block's plantings and where each one stands. More than the
// commercial crops: the orchard, the hedgerow and the cutting bed are here too.
//
// The ledger is one priced call for the whole block, so adding a ninth
// planting costs arithmetic rather than another round trip. The form validates
// the way the server does, so a grower is corrected here rather than by a
// failed paid call.

import { isoDay } from "../lib/zone";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import CropLedger, { type LedgerRow } from "../components/CropLedger";
import { remembered } from "../lib/undoEvents";
import Term from "../components/Term";
import { useUnits } from "../components/Units";
import { useShare } from "../components/Share";
import { cropsSheet } from "../lib/exports";
import Provenance from "../components/Provenance";
import SoilNote from "../components/SoilNote";
import { Pager } from "../components/RecordTable";
import SearchBox from "../components/SearchBox";
import { apply as applyFilter, isOn as filterOn, NO_FILTER, summarise as filterWords,
  type LedgerFilter as Filter } from "../lib/ledgerFilter";
import { baseBounds, parseBase } from "../lib/baseTemp";
import { QuoteScroller, TableFilter, Tx, useLanguageLocale, useTimezone } from "@tollbooth-dpyc/web/react";
import { clockTime } from "../lib/clock";
import { AGRARIAN_QUOTES, AGRARIAN_SOURCE, researchWait, quoteStyles } from "../lib/quotes";
import { blockItemList, blockItemSave, cropGddStatus, cropSuitability, diseaseRisk, plantProfile, plantingWindow,
  treeSuitability, treeYear,
  type CropLedgerResult, type DiseaseRiskResult, type PlantingWindowResult, type SuitabilityResult,
  type TreeAssessment, type TreeSuitabilityResult,
  type TreeYearResult, type Verdict } from "../lib/mcp";
import { makePlanting, plantingCodec, SEEDLING,
  type Planting, type PlantingStage } from "../lib/plantings";
import SpeciesPicker from "../components/SpeciesPicker";
import SpeciesFinder from "../components/SpeciesFinder";
import type { Chosen } from "../lib/basket";
import { FLORA, isFungus, searchSpecies, speciesByIds, type SpeciesHit } from "../lib/species";
import { companions as askCompanions } from "../lib/mcp";
import { applyTaken, lookupBy, plantingDiff, type FieldDiff } from "../lib/refreshRow";
import { HUES, HUE_GLYPH, MONTHS, monthsBetween, searchFor, toChosen, type CompanionRow, type Hue } from "../lib/companions";
import { useBlockItems, type ItemSort } from "../lib/blockItems";
import { reportCodec, type FieldReport } from "../lib/reports";
import { lastUnit, makeHarvest, summarize, type HarvestInput } from "../lib/harvests";
import { cropWatch } from "../lib/diseaseRows";
import type { SuccessionRow } from "../lib/mcp";
import { baseName, toPlantings } from "../lib/successions";
import SuccessionRows from "../components/SuccessionRows";
import RotationPanel from "../components/RotationPanel";
import { fromRow, repeatDraft, rotation,
  type RepeatDraft, type RotationPlanting, type SeasonRow } from "../lib/rotation";
import { familiesFor } from "../lib/family";
import { draftFromLot, lotLine, lotsFor, seedCodec, type SeedLot } from "../lib/seeds";
import { useSubmit } from "../lib/useSubmit";
import { fillFrom, mayFill, provenance, type Fill } from "../lib/profileFill";
import LifeCycleStory from "../components/LifeCycleStory";
import { heatStages, wildlifeRows } from "../lib/lifeCycle";
import { wildlifeCodec } from "../lib/wildlifeModels";
import { withId } from "../lib/submit";
import type { SavedRegion } from "../lib/regions";
import { Empty, ErrorBox, Field, FIELD, Glyph, ICON, IconButton, PageTitle, Pill,
  Section, TABLE_FILTER } from "../components/ui";
import { useTour } from "@tollbooth-dpyc/web/react";
import AddPanel, { showForm } from "../components/AddPanel";
import { tour } from "../lib/tour/targets";
import CommunityObservations from "../components/CommunityObservations";
import { useT, WORDS } from "../i18n";
import FaultText from "../components/FaultText";

const shortDate = (iso: string, locale: string) =>
  new Date(iso + "T12:00:00").toLocaleDateString(locale, { month: "short", day: "numeric" });

/// One glyph vocabulary, two questions.
///
/// An annual is marked on whether it FINISHES; a perennial on whether it
/// SURVIVES. Sharing the glyphs and the tones is deliberate — ✓ means "this is
/// fine here" on both halves of the library, and a reader should not have to
/// learn two alphabets to scan one grid.
const MARK_CROP = {
  comfortable: { glyph: "✓", ink: "text-growth", tone: "border-growth/50 bg-growth/8" },
  tight:       { glyph: "⚠", ink: "text-honey",  tone: "border-honey/50 bg-honey/8" },
  marginal:    { glyph: "⚠", ink: "text-honey",  tone: "border-honey/60 bg-honey/12" },
  too_short:   { glyph: "✕", ink: "text-clay",   tone: "border-clay/40 bg-clay/8 opacity-60" },
  unknown:     null,
} as const;

const MARK_TREE = {
  hardy:    { glyph: "✓", ink: "text-growth", tone: "border-growth/50 bg-growth/8" },
  marginal: { glyph: "⚠", ink: "text-honey",  tone: "border-honey/50 bg-honey/8" },
  risky:    { glyph: "⚠", ink: "text-honey",  tone: "border-honey/60 bg-honey/12" },
  too_cold: { glyph: "✕", ink: "text-clay",   tone: "border-clay/40 bg-clay/8 opacity-60" },
  unrated:  null,
  unknown:  null,
} as const;

/// The three design fields off the form, present only when given. Height is
/// kept in inches, the record's unit; a bloom span needs both ends.
/// The stages ticked in a plant's life cycle, and the base they count heat at.
interface ChosenStages { stages: PlantingStage[]; baseF?: number }
const NO_STAGES: ChosenStages = { stages: [] };
/// A new planting has no events on the record yet.
const NO_TRACKED: ReadonlySet<string> = new Set();

function look(f: FormData): { flowerColor?: Hue; heightIn?: number; bloomMonths?: number[] } {
  const color = String(f.get("color") ?? "");
  const height = String(f.get("height") ?? "").trim();
  const from = Number(f.get("bloom_from") ?? 0);
  const to = Number(f.get("bloom_to") ?? 0);
  const months = from && to ? monthsBetween(from, to) : [];
  return {
    ...((HUES as readonly string[]).includes(color) ? { flowerColor: color as Hue } : {}),
    ...(height ? { heightIn: Number(height) } : {}),
    ...(months.length ? { bloomMonths: months } : {}),
  };
}

export default function Crops({
  region, onCost,
}: {
  region: SavedRegion;
  onCost: (sats: number) => void;
}) {
  const u = useUnits();
  const t = useT();
  const locale = useLanguageLocale();
  const short = (iso: string) => shortDate(iso, locale);
  // The grower's record, read from the server under their npub — not from
  // this browser. What they saved on the laptop is what the phone shows.
  // Order, search and paging are the database's — it sorts every planting on
  // the block, not the twenty in hand. Search runs on submit, never per
  // keystroke: a read costs sats.
  const [sort, setSort] = useState<ItemSort>("name");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [pageNo, setPageNo] = useState(0);
  const [search, setSearch] = useState("");
  /// What the grower is asking of the list. Nothing, usually.
  const [filter, setFilter] = useState<Filter>(NO_FILTER);

  /// A filter has to see the whole block, not a page of it.
  ///
  /// Heat status is computed for the rows the ledger was SENT, so filtering a
  /// page of twenty would answer "among the first twenty" while the pager
  /// beneath went on counting the block — a lie with a number on it. While a
  /// filter is on the ledger reads in one page, at the same ceiling the seed
  /// shelf and the observations already use, and the pager stands down.
  const narrowed = filterOn(filter);

  const { items: plantings, save: storePlanting, saveMany: storeMany,
          retire: retirePlanting,
          loading: plantingsLoading, error: plantingsError,
          unknownBlock: plantingsUnknown, total, page, pages } =
    useBlockItems<Planting>(region.id, "planting", plantingCodec, undefined, {
      sortCol: sort, sortDir: dir, page: narrowed ? 0 : pageNo, search,
      pageSize: narrowed ? 200 : 20,
    });

  // This season's cuts, to put what each planting GAVE beside what it was
  // projected to do. They are field observations, dated rather than seasonal,
  // so the season is a date range; the newest come first, so a page that
  // cannot hold them all drops the oldest note rather than today's cut.
  // From the earliest set-out on the ledger, or a year back. It was Jan 1,
  // which split a winter crop's cuts at midnight on Dec 31: greens cut in
  // December and January read as one cut in January.
  const yearAgo = isoDay(new Date(Date.now() - 365 * 86_400_000));
  const cutsSince = plantings.reduce((m, p) => (p.setOut && p.setOut < m ? p.setOut : m), yearAgo);
  const { items: seen, save: storeSeen, total: seenTotal } =
    useBlockItems<FieldReport>(region.id, "observation", reportCodec, undefined, {
      since: cutsSince, sortCol: "observed_on", sortDir: "desc", pageSize: 200,
    });
  const harvests = useMemo(() => summarize(seen), [seen]);
  const [cutting, setCutting] = useState("");

  /// The seed shelf: every lot on this plot, whatever season it was packed
  /// for. One read, sorted by crop, and every lot rides in it — a shelf is a
  /// few dozen packets, not a ledger to page through.
  const { items: lots, save: storeLot, retire: retireLot } =
    useBlockItems<SeedLot>(region.id, "seed", seedCodec, undefined, {
      sortCol: "name", sortDir: "asc", pageSize: 200,
    });
  const [savingLot, setSavingLot] = useState(false);

  async function saveLot(l: SeedLot): Promise<string | null> {
    setSavingLot(true);
    try { await storeLot(l); return null; }
    catch (e) { return String((e as Error).message ?? e); }
    finally { setSavingLot(false); }
  }

  function removeLot(l: SeedLot) {
    remembered({
      kind: "seed", blockId: region.id,
      label: t("views.crops.seedLabel", { crop: `${l.crop}${l.variety ? ` · ${l.variety}` : ""}` }),
      item: seedCodec.to(l),
    });
    void retireLot(l.id).catch((e) => setFormErr(String(e.message ?? e)));
  }

  const [seeding, setSeeding] = useState("");
  /// Which planting's companions are open — the third expansion, and like
  /// the other two the only one open on the page.
  const [companioning, setCompanioning] = useState("");
  /// Which planting is open beside its profile (🧠).
  const [refreshing, setRefreshing] = useState("");
  const show = useMemo(() => ({ temp: (f: number) => u.showTemp(f), dd: (n: number) => u.showDD(n) }), [u]);
  const askRefresh = useCallback(async (p: Planting) => {
    const r = await plantProfile(region.id, {
      ...lookupBy(p.crop, p), ...(p.setOut ? { set_out: p.setOut } : {}),
    });
    if (!r.success) throw new Error(r.error || t("views.crops.err.lookup"));
    return plantingDiff(p, r, show);
  }, [region.id, show, t]);
  async function saveRefresh(p: Planting, taken: FieldDiff<Planting>[]) {
    await storePlanting(applyTaken(p, taken, new Set(taken.map((d) => d.field))));
    setRefreshing("");
  }

  /// The sowing date and the packet, written onto the PLANTING.
  ///
  /// Both are facts about this planting: two successions from one packet each
  /// have their own day. Either may be blank — a clove has a day and no
  /// packet, and a packet may be named before the day is decided.
  async function bindSeed(p: Planting, sownOn: string, seedLotId: string): Promise<string | null> {
    setSavingRow(true);
    try {
      await storePlanting({ ...p, sownOn: sownOn || undefined, seedLotId: seedLotId || undefined });
      return null;
    } catch (e) {
      return String((e as Error).message ?? e);
    } finally {
      setSavingRow(false);
    }
  }

  async function saveHarvest(p: Planting, h: HarvestInput, id: string): Promise<string | null> {
    const made = makeHarvest(p, region.id, h, { id });
    if (typeof made === "string") return made;
    try {
      await storeSeen(made);
      setCutting("");
      return null;
    } catch (e) {
      return String((e as Error).message ?? e);
    }
  }

  function sortBy(col: ItemSort) {
    if (col === sort) setDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSort(col); setDir("asc"); }
    setPageNo(0);
  }

  /// The planting open for editing, and the draft being typed into it.
  const [editing, setEditing] = useState("");
  const [draft, setDraft] = useState<Planting | null>(null);
  const [savingRow, setSavingRow] = useState(false);

  async function commitRow() {
    if (!draft) return;
    if (!draft.crop.trim()) { setFormErr(t("views.crops.err.needCrop")); return; }
    setSavingRow(true); setFormErr("");
    try {
      await storePlanting(draft);
      setEditing(""); setDraft(null);
    } catch (e) {
      setFormErr(String((e as Error).message ?? e));
    } finally { setSavingRow(false); }
  }
  const [ledger, setLedger] = useState<CropLedgerResult | null>(null);
  /// The plantings with where each stands, for the share button in the top bar.
  useShare(useMemo(() => cropsSheet(region, plantings, ledger, u.unit, total), [region, plantings, ledger, u.unit, total]));
  /// The add form, folded until it is wanted.
  const [addOpen, setAddOpen] = useState(false);
  useTour("crops", { actions: { "open-add": () => setAddOpen(true) } });
  /// Disease risk for this block, joined to the plantings by each model's own
  /// "developed for" list. Its own call because it reads HOURS, not the heat
  /// curve the ledger is built on.
  const [sick, setSick] = useState<DiseaseRiskResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ranAt, setRanAt] = useState<Date | null>(null);
  const [, zone] = useTimezone();
  const [formErr, setFormErr] = useState("");
  const submit = useSubmit("pl", setFormErr);

  // ── Picking a plant fills the rest ────────────────────────────────────
  //
  // A grower should not have to know a degree-day figure, a height or a bloom
  // month, and a guessed heat target wrecks every date the ledger gives. The
  // server looks the plant up (`plant_profile`) and fits it to this plot. The
  // fields are uncontrolled, so this reads and writes them by name, and only
  // ever into a field that is empty or still holds what it wrote last.
  const formRef = useRef<HTMLFormElement>(null);
  const filled = useRef<Fill>({});
  /// The plant the form was last filled for, so a change of Planted refits it.
  const lookedUp = useRef<SpeciesHit | null>(null);
  /// Where the filled figures came from, for their tooltip.
  const [filledFrom, setFilledFrom] = useState("");
  const [looking, setLooking] = useState(false);
  const fillFor = useCallback(async (h: SpeciesHit) => {
    const form = formRef.current;
    if (!form) return;
    lookedUp.current = h;
    const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null;
    const setOut = field("setout")?.value ?? "";
    setLooking(true);
    try {
      const r = await plantProfile(region.id, {
        taxon_id: h.id, scientific_name: h.scientificName,
        ...(h.commonName ? { common_name: h.commonName } : {}),
        ...(setOut ? { set_out: setOut } : {}),
      });
      // A different plant picked while this one was being looked up wins.
      if (lookedUp.current !== h) return;
      if (!r.success) { setFormErr(r.error || t("views.crops.err.lookup")); return; }
      const want = fillFrom(r, u);
      for (const [name, value] of Object.entries(want) as [keyof Fill, string][]) {
        const el = field(name);
        if (!el) continue;
        if (el instanceof HTMLInputElement && el.type === "checkbox") {
          if (!el.checked) { el.checked = true; filled.current[name] = value; }
        } else if (mayFill(el.value, filled.current[name])) {
          el.value = value;
          filled.current[name] = value;
        }
      }
      setFilledFrom(provenance(r));
    } catch (e) {
      setFormErr((e as Error).message);
    } finally {
      setLooking(false);
    }
  }, [region.id, u, t]);
  /// Planted moves the heat window, so a plant already looked up is refitted.
  const refit = useCallback(() => {
    if (lookedUp.current) void fillFor(lookedUp.current);
  }, [fillFor]);
  /// What the last row-click put on the ledger, so a tap is not silent.
  /// What the last add put on the ledger, so the act is not silent.
  const [added, setAdded] = useState("");
  const [fit, setFit] = useState<SuitabilityResult | null>(null);
  const [fitAt, setFitAt] = useState<Date | null>(null);
  const [fitBusy, setFitBusy] = useState(false);
  const [treeFit, setTreeFit] = useState<TreeSuitabilityResult | null>(null);
  const [treeAt, setTreeAt] = useState<Date | null>(null);
  const [treeBusy, setTreeBusy] = useState(false);
  const [year, setYear] = useState<TreeYearResult | null>(null);
  const [yearAt, setYearAt] = useState<Date | null>(null);
  const [yearBusy, setYearBusy] = useState(false);
  /// The add form's crop field, held here so a chiclet can fill it. The
  /// species is a fact about this country; what you do with it is yours.
  /// A name handed to the picker from elsewhere on the page.
  const [seed, setSeed] = useState("");
  /// A past planting the add form was filled from, by a tap in Rotation. The
  /// form's fields are uncontrolled, so a new draft remounts it (`formKey`)
  /// with these as its defaults.
  const [repeating, setRepeating] = useState<RepeatDraft | null>(null);
  const [formKey, setFormKey] = useState(0);
  // A fresh draft is a fresh form: nothing it holds came from this page.
  useEffect(() => { filled.current = {}; lookedUp.current = null; setFilledFrom(""); }, [formKey, region.id]);
  /// A planting is rated on heat if it carries a target, and on winter if it
  /// is a perennial, and **these overlap**: alfalfa is a perennial that also
  /// answers "750 GDD per cutting". Membership is by what a row carries, never
  /// by a category, so nothing reaches a call that would have to invent the
  /// figure it is missing.
  ///
  /// Memoised because the checks below read them: a check made when the plot
  /// changed, before its plantings arrived, used to keep the empty list and
  /// send it — a paid call refused for having nothing in it.
  const heatRated = useMemo(() => plantings.filter((p) => p.gddTarget != null), [plantings]);
  const winterRated = useMemo(() => plantings.filter(
    (p) => p.perennial || p.chillHours != null || p.hardyToF != null), [plantings]);

  /// iNaturalist's own photograph for each saved taxon, one request for the
  /// whole ledger. Decoration: a row that cannot get one still draws.
  const [thumbs, setThumbs] = useState<Map<number, SpeciesHit>>(new Map());
  const taxonKey = plantings.map((p) => p.taxonId ?? 0).sort().join(",");
  useEffect(() => {
    const ids = plantings.map((p) => p.taxonId).filter((n): n is number => !!n);
    if (!ids.length) return;
    const ac = new AbortController();
    void speciesByIds(ids, ac.signal).then((m) => {
      if (!ac.signal.aborted) setThumbs(m);
    });
    return () => ac.abort();
    // Keyed on the ids themselves: re-fetching because a set-out date changed
    // would spend a request to be handed the same pictures.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taxonKey]);

  /// What the picker has chosen but the form has not yet saved.
  const [picked, setPicked] = useState<SpeciesHit | null>(null);
  /// The stages ticked in its life cycle, and the base they count at.
  const [chosenStages, setChosenStages] = useState<ChosenStages>(NO_STAGES);
  const [when, setWhen] = useState<PlantingWindowResult | null>(null);
  const [whenAt, setWhenAt] = useState<Date | null>(null);
  const [whenBusy, setWhenBusy] = useState(false);


  /// Disease risk, once per block rather than once per planting.
  ///
  /// Its own call because it reads hours where the ledger reads the heat
  /// curve, and a quiet failure here must cost the crop rows nothing — a
  /// grower opening this page came for their plantings.
  const askForCompanions = useCallback(
    (pl: Planting, kind: "synergy" | "design") => askCompanions(region.id, pl.id, kind),
    [region.id],
  );

  const runDisease = useCallback(async () => {
    try {
      const r = await diseaseRisk(region.id);
      setSick(r.success ? r : null);
    } catch { setSick(null); }
  }, [region]);

  useEffect(() => { void runDisease(); }, [runDisease]);

  const run = useCallback(async (list: Planting[]) => {
    if (!list.length) { setLedger(null); return; }
    setBusy(true); setError("");
    try {
      const r = await cropGddStatus(
        region.id,
        list.map((p) => ({
          // Which saved planting this is. Two successions of one crop are two
          // choices the grower made, and nothing else on the row tells them
          // apart — they share a name, a target and often a base temperature.
          ref: p.id,
          crop: p.crop,
          // Omitted rather than defaulted: the server reads a missing target
          // or set-out as a presence row and reports it as untracked, where a
          // fabricated value would be rejected and cost the whole ledger.
          ...(p.gddTarget != null ? { gdd_target: p.gddTarget } : {}),
          ...(p.setOut ? { set_out: p.setOut } : {}),
          ...(p.baseTempF != null ? { base_temp: p.baseTempF } : {}),
          // Sent so the ledger can say "perennial" rather than listing the
          // fields an annual would have had.
          ...(p.perennial ? { perennial: true } : {}),
          ...(p.chillHours != null ? { chill_hours: p.chillHours } : {}),
          ...(p.hardyToF != null ? { hardy_to_f: p.hardyToF } : {}),
          ...(p.stages?.length ? { stages: p.stages } : {}),
        })),
        region.baseTempF,
      );
      if (!r.success) { setError(r.error || t("views.crops.err.ledger")); return; }
      setLedger(r); setRanAt(new Date());
    } catch (e) {
      setError((e as Error).message);
    } finally { setBusy(false); }
  }, [region, t]);

  useEffect(() => { void run(plantings); }, [run, plantings]);

  // "What can I grow here" is not a lookup — it is this block's own frost-free
  // heat budget against each crop's need.
  //
  // It used to rate a bundled library of 146 plants. It rates the ledger now:
  // the grower's own choices, against their own figures. A shorter answer, and
  // the only one this service is in a position to give — nobody publishes a
  // cultivar's heat target, so a number we did not get from the grower would
  // be a number we made up.
  const checkFit = useCallback(async () => {
    if (!heatRated.length) return;
    setFitBusy(true); setError("");
    try {
      const r = await cropSuitability(
        region.id,
        // Only what carries a heat target. "Does it finish before frost" is a
        // question a peony is not asked, and sending one would mean inventing
        // the number it deliberately does not have. This is NOT "annuals":
        // alfalfa is a perennial and belongs in both calls.
        heatRated.map((c) => ({
          crop: c.crop, gdd_target: c.gddTarget!,
          base_temp: c.baseTempF ?? region.baseTempF,
          frost_hardy: c.frostHardy ?? false,
        })),
      );
      if (!r.success) { setError(r.error || t("views.crops.err.suitability")); return; }
      setFit(r); setFitAt(new Date());
    } catch (e) { setError((e as Error).message); }
    finally { setFitBusy(false); }
  }, [region, heatRated, t]);

  // "How much heat does it need" and "when does it go in" are different
  // questions. This is the second one, from the block's own frost and soil.
  const checkWhen = useCallback(async () => {
    if (!heatRated.length) return;
    setWhenBusy(true); setError("");
    try {
      const r = await plantingWindow(
        region.id,
        heatRated.map((c) => ({
          crop: c.crop, gdd_target: c.gddTarget!,
          base_temp: c.baseTempF ?? region.baseTempF,
          frost_hardy: c.frostHardy ?? false,
        })),
      );
      if (!r.success) { setError(r.error || t("views.crops.err.window")); return; }
      setWhen(r); setWhenAt(new Date());
    } catch (e) { setError((e as Error).message); }
    finally { setWhenBusy(false); }
  }, [region, heatRated, t]);

  /// Succession schedules, per crop, asked for one crop at a time — a tomato
  /// is not succession-sown, and asking for it would spend a fare on nothing.
  const [plans, setPlans] = useState<Record<string, { every: number; rows: SuccessionRow[] }>>({});
  const [planning, setPlanning] = useState("");
  const [addingPlan, setAddingPlan] = useState("");

  async function planSuccessions(cropName: string, every: number) {
    const src = heatRated.find((p) => p.crop === cropName);
    if (!src) return;
    if (!every) { setPlans(({ [cropName]: _gone, ...rest }) => rest); return; }
    setPlanning(cropName); setError("");
    try {
      const r = await plantingWindow(region.id, [{
        crop: src.crop, gdd_target: src.gddTarget!,
        base_temp: src.baseTempF ?? region.baseTempF,
        frost_hardy: src.frostHardy ?? false,
        succession_days: every,
      }]);
      if (!r.success) { setError(r.error || t("views.crops.err.succession")); return; }
      setPlans((p) => ({ ...p, [cropName]: { every, rows: r.crops[0]?.successions ?? [] } }));
    } catch (e) { setError((e as Error).message); }
    finally { setPlanning(""); }
  }

  /// What grew on this plot, season by season — asked for, because reading
  /// every planting ever recorded here, removed ones included, is a paid read.
  const [rotationRows, setRotationRows] = useState<SeasonRow[] | null>(null);
  const [rotationMore, setRotationMore] = useState("");
  const [rotationBusy, setRotationBusy] = useState(false);
  useEffect(() => { setRotationRows(null); setRotationMore(""); }, [region.id]);

  async function readRotation() {
    setRotationBusy(true); setError("");
    try {
      const r = await blockItemList(region.id, "planting", {
        include_retired: true, sort_col: "starts_on", sort_dir: "desc", page_size: 200,
      });
      if (!r.success) { setError(r.error || t("views.crops.err.record")); return; }
      const rows = (r.items ?? []).map(fromRow);
      const fams = await familiesFor(rows.map((p) => p.taxonId).filter((n): n is number => n != null));
      setRotationRows(rotation(rows, fams));
      setRotationMore((r.total ?? 0) > rows.length
        ? t("views.crops.rotationLatest", { n: rows.length, total: r.total }) : "");
    } catch (e) {
      setError((e as Error).message);
    } finally { setRotationBusy(false); }
  }

  /// Plant a crop from Rotation again: the same plant, with the figures the
  /// grower gave it, in the add form — and nothing saved until they choose the
  /// day and press add. A crop recorded without a species seeds the picker's
  /// search instead, since the form needs a plant picked.
  async function plantAgain(p: RotationPlanting, season: number) {
    const d = repeatDraft(p);
    setFormErr("");
    if (d.taxonId) {
      const hit = (await speciesByIds([d.taxonId])).get(d.taxonId);
      setSeed("");
      setPicked(hit ?? {
        id: d.taxonId, scientificName: d.scientificName ?? d.searchFor,
        commonName: d.commonName ?? null, rank: null, matched: null, thumb: null, observations: 0,
      });
    } else {
      setPicked(null);
      setSeed(d.searchFor);
    }
    setRepeating(d);
    setFormKey((k) => k + 1);
    setAdded(t("views.crops.fromSeason", { crop: p.crop, season }));
    showForm(setAddOpen, "new-planting");
  }

  /// A companion the grower tapped goes to the planting form to be confirmed
  /// — the day it goes in is hers to choose, and so is whether it goes in at
  /// all. A row with a taxon is picked outright; one without is searched by
  /// its binomial and the first hit offered, which the picker shows for what
  /// it is.
  async function pickCompanion(row: CompanionRow) {
    setFormErr("");
    const chosen = toChosen(row);
    let hit: SpeciesHit | undefined;
    if (chosen) {
      hit = (await speciesByIds([chosen.taxonId])).get(chosen.taxonId) ?? {
        id: chosen.taxonId, scientificName: chosen.scientificName ?? chosen.name,
        commonName: chosen.name, rank: null, matched: null, thumb: null, observations: 0,
      };
    } else {
      hit = (await searchSpecies(searchFor(row), FLORA))[0];
    }
    setSeed(hit ? "" : searchFor(row));
    setPicked(hit ?? null);
    setRepeating(null);
    setFormKey((k) => k + 1);
    setAdded(t("views.crops.chooseDay", { crop: row.name }));
    showForm(setAddOpen, "new-planting");
  }

  /// Seed of a plant this plot's ledger does not hold.
  ///
  /// It has nowhere to live now that a lot sits in its plant's own row, and
  /// it must not simply vanish — a packet on the shelf is a thing the grower
  /// owns. Naming it here, with the plant it needs, is the honest end.
  const orphans = lots.filter((l) => !plantings.some((p) =>
    (l.taxonId && p.taxonId ? l.taxonId === p.taxonId
      : baseName(p.crop).toLowerCase() === l.crop.trim().toLowerCase())));

  /// Put the plant this packet is seed of onto the ledger.
  ///
  /// The one place a jump to the add-form is still right: there is genuinely
  /// no row for it yet, which is the whole reason the packet is stranded.
  async function plantForLot(l: SeedLot) {
    const d = draftFromLot(l);
    setFormErr("");
    if (d.taxonId) {
      const hit = (await speciesByIds([d.taxonId])).get(d.taxonId);
      setSeed("");
      setPicked(hit ?? {
        id: d.taxonId, scientificName: d.scientificName ?? d.searchFor,
        commonName: d.commonName ?? null, rank: null, matched: null, thumb: null, observations: 0,
      });
    } else {
      setPicked(null);
      setSeed(d.searchFor);
    }
    setRepeating(d);
    setFormKey((k) => k + 1);
    showForm(setAddOpen, "new-planting");
  }

  /// Every sowing of the plan onto the ledger, in one write and one fare.
  async function addPlan(cropName: string) {
    const plan = plans[cropName];
    const src = heatRated.find((p) => p.crop === cropName);
    if (!plan || !src) return;
    setAddingPlan(cropName); setFormErr("");
    try {
      const { made, skipped } = toPlantings(src, plan.rows, plantings, region.id);
      if (made.length) await storeMany(made);
      setAdded(skipped
        ? t("views.crops.successionsAddedSkipped", { count: made.length, crop: baseName(src.crop), skipped })
        : t("views.crops.successionsAdded", { count: made.length, crop: baseName(src.crop) }));
    } catch (e) {
      setFormErr(String((e as Error).message ?? e));
    } finally { setAddingPlan(""); }
  }

  const verdictOf = (crop: string): Verdict | null =>
    fit?.crops.find((r) => r.crop === crop)?.verdict ?? null;

  // The tree year: when spring reached this ground, and what the sap did.
  // Read from the block's own record, so nothing is passed to it.
  const checkYear = useCallback(async () => {
    setYearBusy(true); setError("");
    try {
      const r = await treeYear(region.id);
      if (!r.success) { setError(r.error || t("views.crops.err.treeYear")); return; }
      setYear(r); setYearAt(new Date());
    } catch (e) { setError((e as Error).message); }
    finally { setYearBusy(false); }
  }, [region, t]);

  const treeOf = (crop: string): TreeAssessment | null =>
    treeFit?.trees.find((r) => r.tree === crop) ?? null;

  // "Will it live here?" — the perennial half of "what can I grow", against
  // every winter on record. Rates the perennials on the ledger.
  const checkTrees = useCallback(async () => {
    if (!winterRated.length) return;
    setTreeBusy(true); setError("");
    try {
      const r = await treeSuitability(
        region.id,
        winterRated.map((c) => ({
          tree: c.crop,
          ...(c.chillHours != null ? { chill_hours: c.chillHours } : {}),
          ...(c.hardyToF != null ? { hardy_to_f: c.hardyToF } : {}),
        })),
      );
      if (!r.success) { setError(r.error || t("views.crops.err.trees")); return; }
      setTreeFit(r); setTreeAt(new Date());
    } catch (e) { setError((e as Error).message); }
    finally { setTreeBusy(false); }
  }, [region, winterRated, t]);


  function add(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!picked) { setFormErr(t("views.crops.err.pick")); return; }
    const f = new FormData(e.currentTarget);
    // Typed in the scale on screen, held in the Fahrenheit the record keeps —
    // and only a temperature the service accepts, refused here in the
    // grower's own scale rather than by the record in Fahrenheit.
    const parsed = parseBase(String(f.get("base") ?? ""), u);
    if (parsed.error) { setFormErr(parsed.error); return; }
    const target = String(f.get("target") ?? "").trim();
    const label = String(f.get("label") ?? "").trim();
    // Stages chosen from its life cycle count heat at the life cycle's base.
    // A different Base on the form would count them on another scale.
    const stages = chosenStages.stages;
    if (stages.length && parsed.f != null && chosenStages.baseF != null
        && Math.abs(parsed.f - chosenStages.baseF) > 0.5) {
      setFormErr(t("views.crops.err.baseMismatch", {
        stages: `${Math.round(u.temp(chosenStages.baseF))}${u.tempUnit}`,
        base: `${Math.round(u.temp(parsed.f))}${u.tempUnit}`,
      }));
      return;
    }
    const base = parsed.f ?? (stages.length ? chosenStages.baseF : undefined);
    // With stages and no target typed, the last stage is where it is going.
    const targetF = target ? u.ddToF(Number(target)) : stages[stages.length - 1]?.gdd;

    const made = makePlanting(
      // The grower's own label wins when they gave one — "Zinnia · succession
      // 4" is how they will find the row again — and the catalogue's common
      // name stands in when they did not.
      label || picked.commonName || picked.scientificName,
      targetF,
      String(f.get("setout") ?? ""), region.id, base,
      {
        // Blank on both counts is how a perennial is entered: it is on the
        // record, and it is not being paced.
        ...(targetF != null ? {} : { perennial: true }),
        ...(stages.length ? { stages } : {}),
        ...(f.get("hardy") ? { frostHardy: true } : {}),
        ...(f.get("taps") ? { taps: true } : {}),
        ...(look(f)),
        taxonId: picked.id,
        scientificName: picked.scientificName,
        commonName: picked.commonName ?? undefined,
      },
    );
    if (typeof made === "string") { setFormErr(made); return; }
    setFormErr("");
    // Captured now. `currentTarget` is nulled the moment this handler returns,
    // so reading it after the await would throw.
    const form = e.currentTarget;
    const named = picked.commonName ?? picked.scientificName;
    // One press, one row. Four identical Winter wheat rows came from here:
    // fire-and-forget, no disabled control, and a fresh id per press for the
    // upsert to miss. The ledger is cleared only once the write LANDS —
    // a failure leaves the form as the grower left it, ready to try again.
    submit.run(async (key) => {
      await storePlanting(withId(made, key));
      setAdded(t("views.crops.onLedger", { crop: named }));
      setPicked(null);
      setChosenStages(NO_STAGES);
      form.reset();
      filled.current = {};
      lookedUp.current = null;
      setFilledFrom("");
      // A reset returns the fields to their defaults, which after a Rotation
      // tap are that crop's figures. Clear the draft so the form is empty.
      if (repeating) { setRepeating(null); setFormKey((k) => k + 1); }
    });
  }

  /// Put a basket of chosen plants on the ledger in ONE write.
  ///
  /// They arrive as presence rows — a plant that is here, with no set-out and
  /// no heat target. That is a real state the ledger already knows: an apple
  /// planted in 2019 has neither, and inventing them would put fabricated
  /// dates into every answer that follows.
  const [addingMany, setAddingMany] = useState(false);
  /// Which kingdom the finder is looking through. Fungi are here and not on
  /// Fauna: a mushroom is raised, fruits and is picked, which is a planting's
  /// record and not an animal's.
  const [near, setNear] = useState<"plants" | "fungi">("plants");
  async function addChosen(chosen: Chosen[]) {
    if (!chosen.length) return;
    setAddingMany(true);
    try {
      const made = chosen.map((c) => makePlanting(
        c.name, undefined, "", region.id, undefined,
        {
          perennial: true,
          taxonId: c.taxonId,
          scientificName: c.scientificName,
          commonName: c.name,
        },
      )).filter((m): m is Planting => typeof m !== "string");
      await storeMany(made);
      setAdded(t("views.crops.manyOnLedger", { n: made.length }));
    } catch (e) {
      setFormErr(String((e as Error).message ?? e));
    } finally { setAddingMany(false); }
  }

  /// The record, decorated by whatever the season had to say about it.
  ///
  /// Joined on `ref` — the saved item's own id, echoed back untouched. It used
  /// to be joined on the crop NAME, which meant two successions of one crop
  /// were the same row to this code. They are two choices the grower made.
  const ledgerRows: LedgerRow[] = plantings.map((planting) => {
    const status = ledger?.plantings?.find(
      (r) => (r.ref && r.ref === planting.id) || (!r.ref && r.crop === planting.crop),
    );
    const missed = ledger?.untracked?.find(
      (u) => (u.ref && u.ref === planting.id) || (!u.ref && u.crop === planting.crop),
    );
    return {
      planting, status, reason: missed?.reason,
      watch: cropWatch(sick, planting.crop),
      harvest: harvests.get(planting.id),
    };
  });

  /// The rows the question is about. `lotsFor` is the same join the seed row
  /// uses, so "has seed" here and a green mark there can never disagree.
  const shown = applyFilter(ledgerRows, filter,
    (r) => lotsFor(r.planting.crop, r.planting.taxonId, lots).length > 0);

  /// Remove a row, and remember it. The record retires the row rather than
  /// deleting it, so the undo below restores the row that was there — this
  /// keeps a copy of what it looked like so the bar can name it and the
  /// restore can re-save it under the same id.
  const remove = (id: string) => {
    const p = plantings.find((x) => x.id === id);
    if (p) remembered({
      kind: "planting", blockId: region.id, label: p.crop,
      item: plantingCodec.to(p) as Record<string, unknown>,
    });
    void retirePlanting(id).catch((e) => setFormErr(String(e.message ?? e)));
  };

  return (
    <>
      <PageTitle>{t("views.crops.title")}</PageTitle>

      {error && (
        <ErrorBox>{error}</ErrorBox>
      )}

      {/* ── Add a planting ─────────────────────────────────────────────── */}
      <AddPanel label={t("views.crops.newPlanting")} open={addOpen} onOpen={setAddOpen}>
      <form key={formKey} id="new-planting" ref={formRef} onSubmit={add} className="mb-4 rounded-md border border-rule bg-panel p-4">
        {/* The Pests form's shape: every caption on one line, every box one
            height, each as wide as what goes in it, and the act at the end of
            the flow. It was a four-column grid whose boxes stretched to fill
            their cells, so the page read as a different app from Pests. */}
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2.5">
          {/* "Species", as on Fauna. It said "Plant" until the box learned to
              find fungi, and a shiitake under that word reads as a mistake.
              No htmlFor: the picker's suggestions are buttons, and a tap
              inside a label can be handed to the label's input instead — on
              the iPad the grower tapped "sugar maple", the caret went back
              into the box, and nothing was chosen. */}
          <Field label={t("views.crops.species")} width="min-w-[15rem] flex-1" tour="crops.species">
            <SpeciesPicker
              kingdom={FLORA}
              value={picked && {
                commonName: picked.commonName ?? undefined,
                scientificName: picked.scientificName,
                thumb: picked.thumb,
              }}
              seed={seed}
              onPick={(h) => {
                setPicked(h); setSeed("");
                // A fungus has no heat target or bloom to fill; its year is below.
                if (!isFungus(h)) void fillFor(h);
              }}
              onClear={() => { setPicked(null); lookedUp.current = null; }}
              placeholder={t("views.crops.speciesPlaceholder")} />
          </Field>
          <Field label={t("views.crops.yourName")} htmlFor="pl-label" width="min-w-[12rem] flex-1" tour="crops.label">
            <input id="pl-label" name="label" placeholder={t("views.crops.yourNamePlaceholder")} className={FIELD}
              defaultValue={repeating?.label ?? ""} />
          </Field>
          <Field label={t("views.crops.gddTarget")} htmlFor="pl-target" width="w-[7rem]" tour="crops.target"
            hint={
              <Term of="gdd_target">
                {t("views.crops.gddTargetHint")}
              </Term>
            }>
            <input id="pl-target" name="target" inputMode="numeric" placeholder={looking ? "…" : "780"}
              className={FIELD} title={filledFrom || undefined}
              defaultValue={repeating?.gddTargetF != null
                ? String(Math.round(u.degreeDays(repeating.gddTargetF))) : ""} />
          </Field>
          <Field label={t("views.crops.planted")} htmlFor="pl-setout" width="w-[10rem]" tour="crops.setout">
            <input id="pl-setout" name="setout" type="date" className={FIELD} onBlur={refit} />
          </Field>
          {/* A number field bounded to what the service accepts, in the
              reader's scale. `submit` checks it again: a number field still
              lets a thumb type 780 into it. */}
          <Field label={t("views.crops.base", { unit: u.tempUnit })} htmlFor="pl-base" width="w-[7rem]" tour="crops.base"
            hint={
              <Term of="base_temp">
                {t("views.crops.baseHint", { plot: region.name, base: u.showTemp(region.baseTempF) })}
              </Term>
            }>
            <input id="pl-base" name="base" type="number" inputMode="decimal" step="1"
              defaultValue={repeating?.baseTempF != null
                ? String(Math.round(u.temp(repeating.baseTempF))) : ""}
              min={baseBounds(u).min} max={baseBounds(u).max}
              placeholder={String(Math.round(u.temp(region.baseTempF)))}
              className={FIELD} />
          </Field>
          {/* How it looks — for Design companions. All three are the grower's
              own facts and all three are optional; a planting without them is
              simply not paired by colour. A native select, so a phone shows its
              own picker; the caption is a label FOR it, never around it. */}
          <Field label={t("views.crops.flower")} htmlFor="pl-color" width="w-auto" tour="crops.flower">
            <select id="pl-color" name="color" defaultValue="" className={`${FIELD} w-auto pr-8`}>
              <option value="">—</option>
              {HUES.map((h) => <option key={h} value={h}>{HUE_GLYPH[h]} {h}</option>)}
            </select>
          </Field>
          <Field label={t("views.crops.height")} htmlFor="pl-height" width="w-[6rem]" tour="crops.height">
            <input id="pl-height" name="height" type="number" inputMode="decimal" step="1" min={1} max={600}
              placeholder="30" className={FIELD} />
          </Field>
          <Field label={t("views.crops.blooms")} htmlFor="pl-bloom-from" width="w-auto" tour="crops.blooms">
            <span className="flex items-center gap-1">
              <select id="pl-bloom-from" name="bloom_from" defaultValue="" aria-label={t("views.crops.bloomsFrom")} className={`${FIELD} w-auto pr-7`}>
                <option value="">—</option>
                {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
              </select>
              <select name="bloom_to" defaultValue="" aria-label={t("views.crops.bloomsTo")} className={`${FIELD} w-auto pr-7`}>
                <option value="">—</option>
                {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
              </select>
            </span>
          </Field>
          <span className="flex flex-wrap items-center gap-x-4 pt-3.5 text-[0.75rem]">
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" name="hardy" className="size-4" {...tour("crops.hardy")}
                defaultChecked={!!repeating?.frostHardy} />
              {t("views.crops.handlesFrost")}
            </label>
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" name="taps" className="size-4" {...tour("crops.taps")}
                defaultChecked={!!repeating?.taps} />
              {t("views.crops.sapProducer")}
            </label>
          </span>
          <span className="ml-auto pt-3.5">
            <IconButton path={ICON.seed} label={t("views.crops.planting")} hideLabel form="new-planting" tour="crops.add"
              title={t("views.crops.addPlanting")} disabled={submit.busy} />
          </span>
        </div>
        {/* A first lookup has its sources read and edited; a kept one fills
            the form before this line could be read. */}
        {looking && <p role="status" className="mt-2 text-[0.75rem] text-ink-soft">{researchWait()}</p>}
        {formErr && <p className="mt-2 text-[0.75rem] text-clay"><FaultText>{formErr}</FaultText></p>}
        {added && !formErr && <p className="mt-2 text-[0.75rem] text-growth">{added}</p>}
      </form>
      {/* Its year, looked up. A plant's ticked stages ride on the planting Add
          saves. A fungus fruits when the weather says, never from a set-out,
          so its events are kept as watches on Fauna, where any year so timed is. */}
      {picked && !isFungus(picked) && (
        <LifeCycleStory region={region} subject="plant"
          who={{ taxonId: picked.id, scientificName: picked.scientificName,
                 commonName: picked.commonName ?? undefined }}
          tracked={NO_TRACKED} onCost={onCost}
          onChoose={(chosen, r) => setChosenStages({ stages: heatStages(chosen), baseF: r.base_temp_f })} />
      )}
      {picked && isFungus(picked) && (
        <LifeCycleStory region={region} subject="fungus"
          who={{ taxonId: picked.id, scientificName: picked.scientificName,
                 commonName: picked.commonName ?? undefined }}
          tracked={NO_TRACKED} onCost={onCost}
          trackLabel={(n) => t("views.crops.watchThese", { n })}
          onTrack={async (chosen) => {
            const name = picked.commonName || picked.scientificName;
            const rows = wildlifeRows(name, chosen, region.id,
              { scientificName: picked.scientificName, emoji: "🍄", role: "watch" });
            const res = await blockItemSave(region.id, "wildlife", { items: rows.map(wildlifeCodec.to) });
            if (!res?.success) throw new Error(res?.error || t("views.crops.err.watches"));
            setAdded(t("views.crops.onFauna", { n: chosen.length }));
            setPicked(null);
          }} />
      )}
      </AddPanel>

      {/* One row where there were three. The heading carries its own reading
          time rather than sending it to the far right, and the frost sentence
          is gone — the Dashboard carries frost, and the questions that
          sentence was answering are the filter's now. */}
      <div className="mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Section emoji="🌱" first tour="crops.ledgerhead"
          title={ranAt
            ? t("views.crops.ledgerAt", { time: clockTime(ranAt, zone) })
            : t("views.crops.ledger")}>
          {plantings.length > 0 && (
            <Provenance tool="goodearth_crop_gdd_status" at={ranAt} onCost={onCost} hideTime />
          )}
        </Section>
        <div className="ml-auto flex items-center gap-2">
          <span {...tour("crops.filter")}>
          <TableFilter classNames={TABLE_FILTER} clearLabel={t("views.crops.clear")} clearPlacement="panel"
            onClear={() => { setFilter(NO_FILTER); setPageNo(0); }}
            questions={{
              value: filter, summary: filterWords(filter),
              onChange: (f) => { setFilter(f); setPageNo(0); },
              icon: <Glyph path={ICON.filter} size={16} />,
              questions: [
                { kind: "toggle", key: "readyBeforeFrost", label: t("views.crops.filter.readyBeforeFrost") },
                { kind: "toggle", key: "hasSeed", label: t("views.crops.filter.hasSeed") },
                { kind: "number", key: "withinDays", label: t("views.crops.filter.within"), unit: t("views.crops.filter.days") },
                { kind: "number", key: "gddUnder", label: t("views.crops.filter.heatLeft"), unit: "GDD" },
              ],
            }} />
          </span>
          <span {...tour("crops.search")}>
          <SearchBox value={search} placeholder={t("views.crops.searchPlaceholder")}
            onSearch={(q) => { setSearch(q); setPageNo(0); }} />
          </span>
        </div>
      </div>

      {busy && !ledger ? (
        <div className="rounded-md border border-rule bg-panel">
          <QuoteScroller quotes={AGRARIAN_QUOTES} source={AGRARIAN_SOURCE} heading={t("views.crops.reading")} intervalMs={6500} classNames={quoteStyles} />
        </div>
      ) : ledger ? (
        <>
          <CropLedger tour="crops.ledger"
            rows={shown} sort={sort} dir={dir} onSort={sortBy}
            editing={editing} draft={draft} saving={savingRow}
            onEdit={(pl) => { setEditing(pl.id); setDraft(pl); }}
            onDraft={setDraft}
            onCancel={() => { setEditing(""); setDraft(null); }}
            onCommit={commitRow}
            onDelete={remove}
            seeding={{
              open: seeding,
              onOpen: (pl) => { setSeeding(pl.id); setCutting(""); setCompanioning(""); setRefreshing(""); },
              onClose: () => setSeeding(""),
              lotsFor: (pl) => lotsFor(pl.crop, pl.taxonId, lots),
              onBind: bindSeed,
              onSaveLot: (_pl, l) => saveLot(l),
              onRetireLot: removeLot,
              saving: savingLot || savingRow,
            }}
            harvesting={{
              open: cutting,
              onOpen: (pl) => { setCutting(pl.id); setSeeding(""); setCompanioning(""); setRefreshing(""); },
              onClose: () => setCutting(""),
              unitFor: (crop) => lastUnit(seen, crop),
              onSave: saveHarvest,
            }}
            companioning={{
              open: companioning,
              onOpen: (pl) => { setCompanioning(pl.id); setSeeding(""); setCutting(""); setRefreshing(""); },
              onClose: () => setCompanioning(""),
              ask: askForCompanions,
              onPick: pickCompanion,
              onCost,
            }}
            refreshing={{
              open: refreshing,
              onOpen: (pl) => { setRefreshing(pl.id); setSeeding(""); setCutting(""); setCompanioning(""); },
              onClose: () => setRefreshing(""),
              ask: askRefresh,
              onSave: saveRefresh,
              onCost,
            }}
          />
          {/* The pager counts the block. While a filter is on the block is
              already all here and the count that matters is what answered,
              so the pager stands down rather than counting past a list it is
              not describing. */}
          {narrowed ? (
            <p className="data mt-1 text-[0.6875rem] text-ink-soft">
              {t("views.crops.shownOf", { n: shown.length, total: plantings.length })}
              {total > plantings.length ? t("views.crops.filteringFirst", { n: plantings.length, total }) : ""}
            </p>
          ) : (
            <Pager page={page} pages={pages} total={total} noun="planting"
              onPage={setPageNo} />
          )}
          {orphans.length > 0 && (
            <p className="data mt-1 flex flex-wrap items-center gap-x-1.5 text-[0.6875rem] text-ink-soft">
              <span>{t("views.crops.orphanSeed")}</span>
              {orphans.map((l) => (
                <button key={l.id} onClick={() => void plantForLot(l)}
                  title={t("views.crops.addToLedger", { crop: l.crop })}
                  className="min-h-9 rounded px-1 underline decoration-dotted underline-offset-2 active:bg-band">
                  {l.crop}{l.variety ? ` · ${l.variety}` : ""}
                </button>
              ))}
            </p>
          )}
          {seenTotal > seen.length && (
            <p className="data mt-1 text-[0.6875rem] text-ink-soft">
              {t("views.crops.harvestTotals", { n: seen.length, total: seenTotal })}
            </p>
          )}
        </>
      ) : plantingsLoading ? (
        <Empty>{t("views.crops.readingRecord", { plot: region.name })}</Empty>
      ) : plantingsUnknown ? (
        <ErrorBox>{t("views.crops.unknownBlock")}</ErrorBox>
      ) : plantingsError ? (
        // The record is the truth here, so a failure to read it must say so.
        // Showing an empty page would claim this ground grows nothing.
        <ErrorBox>{t("views.crops.readFailed", { plot: region.name, err: plantingsError })}</ErrorBox>
      ) : (
        <Empty>
          {search
            ? t("views.crops.noMatch")
            : t("views.crops.empty", { plot: region.name })}
        </Empty>
      )}

      {/* ── Rotation ───────────────────────────────────────────────── */}
      <Section emoji="🔄" title={t("views.crops.rotation")} tour="crops.rotation">
        {!rotationRows && (
          <Pill onClick={() => void readRotation()} disabled={rotationBusy} active>
            {rotationBusy ? t("views.crops.readingShort") : t("views.crops.whatGrewHere")}
          </Pill>
        )}
      </Section>
      {rotationRows ? (
        <RotationPanel rows={rotationRows} more={rotationMore}
          onRepeat={(p, season) => void plantAgain(p, season)} />
      ) : (
        <p className="mb-3 text-[0.78125rem] leading-relaxed text-ink-soft">
          {t("views.crops.rotationIntro")}
        </p>
      )}

      {/* ── Grows here ─────────────────────────────────────────────── */}
      <Section emoji="🌾" title={t("views.crops.growsHere")} tour="crops.fit">
        {!fit && (
          <Pill onClick={checkFit} disabled={fitBusy || !heatRated.length} active
            title={heatRated.length ? undefined : t("views.crops.noHeatTarget")}>
            {fitBusy ? t("views.crops.brainReading") : t("views.crops.what")}
          </Pill>
        )}
        {/* The perennial half of the same question, and a separate call
            because it is a separate one: an annual is rated on whether it
            finishes before frost, a tree on whether it lives through the
            winter. Asked on its own so a grower with no trees never pays for
            an answer about them. */}
        {!treeFit && (
          <Pill onClick={checkTrees} disabled={treeBusy || !winterRated.length}
            title={winterRated.length ? undefined : t("views.crops.noWinterFigure")}>
            {treeBusy ? t("views.crops.treesReading") : t("views.crops.trees")}
          </Pill>
        )}
        {fit && <Provenance tool="goodearth_crop_suitability" at={fitAt} onCost={onCost} />}
        {!year && (
          <Pill onClick={checkYear} disabled={yearBusy}>
            {yearBusy ? t("views.crops.yearReading") : t("views.crops.thisYear")}
          </Pill>
        )}
        {treeFit && <Provenance tool="goodearth_tree_suitability" at={treeAt} onCost={onCost} />}
        {year && <Provenance tool="goodearth_tree_year" at={yearAt} onCost={onCost} />}
      </Section>

      {/* The tree year: spring dated for this block, and the sap. Stats, in
          the shape the Almanac uses — a date and what it is measured against,
          not a paragraph about the Spring Index. */}
      {year && (
        <div className="mb-3 rounded-md border border-rule border-l-4 border-l-honey bg-panel px-4 py-3">
          <p className="text-[0.8125rem]">{year.summary}</p>
          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
            {year.spring && ([
              ["🌱", t("views.crops.firstLeaf"), year.spring.first_leaf],
              ["🌸", t("views.crops.firstBloom"), year.spring.first_bloom],
            ] as const).map(([emoji, label, s]) => s?.on && (
              <span key={emoji} className="text-[0.78125rem]">
                <span className="mr-1">{emoji}</span>
                <b className="figure text-[0.875rem]">{short(s.on)}</b>
                <span className="data ml-1.5 text-[0.6875rem] text-ink-soft">
                  {label}
                  {s.days_from_normal != null && (
                    <> · {s.days_from_normal === 0 ? t("views.crops.onNormal")
                      : s.days_from_normal < 0
                        ? t("views.crops.daysEarly", { n: Math.abs(s.days_from_normal) })
                        : t("views.crops.daysLate", { n: Math.abs(s.days_from_normal) })}</>
                  )}
                </span>
              </span>
            ))}
            {year.sap && year.sap.cycles > 0 && (
              <span className="text-[0.78125rem]">
                <span className="mr-1">🍁</span>
                <b className="figure text-[0.875rem]">{year.sap.cycles}</b>
                <span className="data ml-1.5 text-[0.6875rem] text-ink-soft">
                  {year.sap.started_on
                    ? t("views.crops.sapDaysFrom", { date: short(year.sap.started_on) })
                    : t("views.crops.sapDays")}
                  {year.sap.state === "over" && t("views.crops.sapOver")}
                  {year.sap.state === "paused" && t("views.crops.sapPaused")}
                </span>
              </span>
            )}
            {/* An open window with no sap day yet is an answer, and a tapped
                block used to show nothing at all until the first thaw. */}
            {year.sap && year.sap.cycles === 0 && year.sap.state === "not_started" && (
              <span className="data text-[0.6875rem] text-ink-soft">
                {t("views.crops.sapWindowOpen")}
              </span>
            )}
          </div>
          {/* Which trees brought the sap section up, so it is obvious why it
              is here and why a neighbouring block has none. */}
          {year.tapped.length > 0 && (
            <p className="data mt-1.5 text-[0.6875rem] text-ink-soft">
              {t("views.crops.tapped", { trees: year.tapped.join(" · ") })}
            </p>
          )}
        </div>
      )}

      {treeFit && (
        <div className="mb-3 rounded-md border border-rule border-l-4 border-l-growth bg-panel px-4 py-3">
          <p className="text-[0.8125rem]">{treeFit.summary}</p>
          {treeFit.chill && (
            <p className="data mt-1 text-[0.71875rem] text-ink-soft">
              {t("views.crops.chillLine", {
                median: treeFit.chill.median_hours ?? "", lowest: treeFit.chill.lowest_hours ?? "",
                winters: treeFit.chill.winters_on_record ?? "", window: treeFit.chill.window ?? "",
              })}
            </p>
          )}
        </div>
      )}

      {fit ? (
        <div className="mb-3 rounded-md border border-rule border-l-4 border-l-growth bg-panel px-4 py-3">
          <p className="text-[0.8125rem]">
            {fit.budget.gdd_by_base["50"] != null ? (
              <Tx ns={WORDS} k="views.crops.budgetWithHeat" vars={{
                days: fit.budget.frost_free_days ?? "",
                gdd: Math.round(fit.budget.gdd_by_base["50"]).toLocaleString(locale),
                seasons: fit.budget.seasons_on_record,
              }} components={{ days: <b className="figure text-[1rem]" />, b: <b /> }} />
            ) : (
              <Tx ns={WORDS} k="views.crops.budget" vars={{
                days: fit.budget.frost_free_days ?? "", seasons: fit.budget.seasons_on_record,
              }} components={{ days: <b className="figure text-[1rem]" /> }} />
            )}
          </p>
          <p className="mt-1 text-[0.78125rem] text-ink-soft">{fit.summary}</p>
        </div>
      ) : (
        <p className="mb-3 text-[0.78125rem] leading-relaxed text-ink-soft">
          {t("views.crops.fitIntro")}
        </p>
      )}

      {/* ── What the ledger came back rated ─────────────────────────────
          This IS the answer to "what grows here", and it is now about the
          grower's own rows rather than a bundled library. A chiclet per saved
          planting, its ✓/⚠/✕ from `fit` for an annual and from `treeFit` for a
          perennial — different question, different call, same glyph. */}
      {(fit || treeFit || when) && plantings.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {plantings.map((pl) => {
            const tree = treeOf(pl.crop);
            const v = verdictOf(pl.crop);
            const mark = tree ? MARK_TREE[tree.hardiness.verdict] : v ? MARK_CROP[v] : null;
            const tone = mark?.tone ?? "border-rule bg-panel";
            const row = fit?.crops.find((r) => r.crop === pl.crop);
            const w = when?.crops.find((r) => r.crop === pl.crop);
            const thumb = pl.taxonId ? thumbs.get(pl.taxonId)?.thumb : null;
            return (
              <span key={pl.id}
                title={[
                  pl.scientificName,
                  tree?.hardiness.note, tree?.chill.note, row?.note,
                  w && t("views.crops.out", { date: w.earliest_out ? short(w.earliest_out) : "—" }),
                ].filter(Boolean).join(" — ")}
                className={`flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-[0.78125rem] ${tone}`}>
                {thumb
                  ? <img src={thumb} alt="" width={20} height={20}
                      className="size-5 rounded-full object-cover" />
                  : <span aria-hidden="true">{SEEDLING}</span>}
                <span className="font-medium">{pl.crop}</span>
                {mark && <span className={`text-[0.6875rem] ${mark.ink}`}>{mark.glyph}</span>}
                {w?.sow_now && (
                  <span className="rounded-full bg-growth/15 px-1.5 text-[0.625rem] font-semibold text-growth">{t("views.crops.now")}</span>
                )}
              </span>
            );
          })}
        </div>
      )}

      {fit && (
        <p className="data mt-2 text-[0.65625rem] text-ink-soft">
          <span className="text-growth">{t("views.crops.legend.comfortable")}</span>{" · "}
          <span className="text-honey">{t("views.crops.legend.tight")}</span>{" · "}
          <span className="text-clay">{t("views.crops.legend.tooShort")}</span>
        </p>
      )}

      {/* ── When to sow ────────────────────────────────────────────── */}
      <Section emoji="🌱" title={t("views.crops.whenToSow")} tour="crops.sow">
        {!when && (
          <Pill onClick={checkWhen} disabled={whenBusy || !heatRated.length} active
            title={heatRated.length ? undefined : t("views.crops.noHeatTarget")}>
            {whenBusy ? t("views.crops.brainReading") : t("views.crops.when")}
          </Pill>
        )}
        {when && <Provenance tool="goodearth_planting_window" at={whenAt} onCost={onCost} />}
      </Section>

      {when ? (
        <>
          <div className="mb-2.5 rounded-md border border-rule border-l-4 border-l-frost bg-panel px-4 py-3">
            <p className="text-[0.8125rem]">
              {when.season != null && when.season > new Date().getFullYear() && (
                <b className="mr-1.5">{t("views.crops.planning", { season: when.season })}</b>
              )}
              <Tx ns={WORDS} k="views.crops.frostMedians" vars={{
                spring: when.frost.last_spring_median ? short(when.frost.last_spring_median) : "",
                fall: when.frost.first_fall_median ? short(when.frost.first_fall_median) : "",
                seasons: when.frost.seasons_on_record,
              }} components={{ b: <b /> }} />
            </p>
            <SoilNote data={when} kind="sowing" />
            {Object.keys(when.soil_warming).length > 0 && (
              <p className="mt-1 text-[0.78125rem] text-ink-soft">
                {t("views.crops.soilReaches", {
                  list: Object.entries(when.soil_warming)
                    .sort(([a], [b]) => Number(a) - Number(b))
                    .map(([temp, d]) => t("views.crops.soilOn", { temp: u.showTemp(Number(temp)), date: short(d) }))
                    .join(" · "),
                })}
              </p>
            )}
            {when.sow_now.length > 0 && (
              <p className="mt-1.5 text-[0.8125rem]">
                <b>{t("views.crops.inWindowNow")}</b> {when.sow_now.join(", ")}
              </p>
            )}
          </div>
          <div className="mb-3 overflow-x-auto rounded-md border border-rule bg-panel [-webkit-overflow-scrolling:touch]">
            <table className="w-full text-[0.8125rem]">
              <thead><tr>
                {[t("views.crops.col.plant"), t("views.crops.col.seedIndoors"), t("views.crops.col.out"),
                  t("views.crops.col.lastSowing"), t("views.crops.col.window"), t("views.crops.col.successions")].map((h) => (
                  <th key={h} className="data border-b-[1.5px] border-ink px-3 py-2.5 text-left text-[0.625rem] font-medium uppercase tracking-[.1em] text-ink-soft">{h}</th>
                ))}
              </tr></thead>
              <tbody>
                {/* Every row here is already on the ledger, so there is
                    nothing to add and no filter to apply — the table answers
                    for what the grower chose rather than offering a catalogue
                    to choose from. */}
                {when.crops.map((r) => (
                  <Fragment key={r.crop}>
                  <tr
                    className={`border-b border-rule last:border-b-0 ${
                      r.state === "will_not_fit" ? "opacity-50" : ""}`}>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span className="font-semibold">{r.crop}</span>
                      {/* The packet beside the crop it sows. Facts off the
                          shelf; what they mean for this sowing is the
                          grower's to weigh. */}
                      {lotsFor(r.crop, plantings.find((p) => p.crop === r.crop)?.taxonId, lots)
                        .map((l) => lotLine(l)).filter(Boolean).slice(0, 2).map((line) => (
                          <div key={line} className="data text-[0.65625rem] text-ink-soft">🌰 {line}</div>
                        ))}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{r.start_seed_indoors ? short(r.start_seed_indoors) : <span className="text-ink-soft">{t("views.crops.directSow")}</span>}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{r.earliest_out ? short(r.earliest_out) : "—"}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{r.latest_out ? short(r.latest_out) : "—"}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {r.state === "will_not_fit"
                        ? <span className="rounded-full bg-clay/15 px-2 py-0.5 text-[0.6875rem] font-semibold text-clay">{t("views.crops.wontFit")}</span>
                        : r.state === "year_round"
                          ? <span className="text-ink-soft">{t("views.crops.anyTime")}</span>
                        : r.state === "narrow"
                          ? <span className="rounded-full bg-honey/15 px-2 py-0.5 text-[0.6875rem] font-semibold text-honey">{t("views.crops.narrow", { n: r.window_days ?? "" })}</span>
                          : <span className="text-ink-soft">{t("views.crops.windowDays", { n: r.window_days ?? "" })}</span>}
                      {r.sow_now && <span className="ml-1.5 rounded-full bg-growth/15 px-2 py-0.5 text-[0.6875rem] font-semibold text-growth">{t("views.crops.now")}</span>}
                    </td>
                    <td className="px-3 py-2">
                      {/* A native select, so a phone shows its own picker. */}
                      <select
                        aria-label={t("views.crops.sowInSuccession", { crop: r.crop })}
                        value={plans[r.crop]?.every ?? 0}
                        disabled={r.state === "will_not_fit" || planning === r.crop}
                        onChange={(e) => void planSuccessions(r.crop, Number(e.target.value))}
                        className="min-h-9 rounded-md border border-rule bg-white px-2 text-[0.78125rem] disabled:opacity-40"
                      >
                        <option value={0}>{planning === r.crop ? t("views.crops.readingShort") : "—"}</option>
                        {[7, 10, 14, 21, 28].map((d) => (
                          <option key={d} value={d}>{t("views.crops.everyDays", { n: d })}</option>
                        ))}
                      </select>
                    </td>
                  </tr>
                  {plans[r.crop] && (
                    <tr className="border-b border-rule bg-growth/5 last:border-b-0">
                      <td colSpan={6} className="px-3 py-2.5">
                        <div className="sticky left-3 max-w-[calc(100vw-3.5rem)]">
                          <SuccessionRows crop={baseName(r.crop)} every={plans[r.crop].every}
                            rows={plans[r.crop].rows} adding={addingPlan === r.crop}
                            onAdd={() => void addPlan(r.crop)} />
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mb-2 text-[0.75rem] text-ink-soft">
            {t("views.crops.datesAre")}
          </p>
          <p className="mb-4 text-[0.75rem] leading-relaxed text-ink-soft">
            <Tx ns={WORDS} k="views.crops.tenderOut" components={{ b: <b /> }} />
          </p>
        </>
      ) : (
        <p className="mb-3 text-[0.78125rem] leading-relaxed text-ink-soft">
          <Tx ns={WORDS} k="views.crops.sowIntro" components={{ i: <i /> }} />
        </p>
      )}

      {/* ── Nearby ─────────────────────────────────────────────────────
          One chooser, the same on every page. This was a grid of chiclets
          where a tap filled a field and scrolled you back to a form — a
          grower who wanted six plants did that six times. There are 2,267
          plants recorded around one block, so a grid was never going to be
          the shape of it. */}
      <CommunityObservations blockName={region.name} tour="crops.community">
        <SpeciesFinder
          block={region.id}
          blockName={region.name}
          kingdom={near}
          kingdoms={[
            { key: "plants", label: t("views.crops.kingdom.plants") },
            { key: "fungi", label: t("views.crops.kingdom.fungi") },
          ]}
          onKingdom={(k) => setNear(k as "plants" | "fungi")}
          adding={addingMany}
          hint={t("views.crops.communityHint")}
          onAdd={addChosen}
        />
      </CommunityObservations>
    </>
  );
}
