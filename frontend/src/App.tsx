// Good Earth — app root.
//
// Identity is the fleet's, not ours: NpubGate, the proof envelope,
// the session nsec, and the Nostr profile panel are shared modules. What is
// specific to Good Earth is everything below the gate — the region scoping and
// the views that read from it.

import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import AppShell, { type ViewKey } from "./components/AppShell";
import { DEFAULT_VIEW, GUEST_VIEW, onRouteChange, permalink, routeFromHash, writeView } from "./lib/route";
import { isPublic } from "./lib/views";
import Hive, { hiveMood } from "./components/Hive";
import Bees from "./components/Bees";
import { DebugPanel, NpubGate, QuoteScroller } from "@tollbooth-dpyc/web/react";
import { themeOf } from "./lib/prefs";
import { usePrefs } from "./lib/usePrefs";
import LinkMiss from "./components/LinkMiss";
import FirstRun from "./components/FirstRun";
import GuestShell from "./components/GuestShell";
import { UnitProvider } from "./components/Units";
import { ShareProvider } from "./components/Share";
import Welcome from "./views/Welcome";
import { showTemp, type Unit } from "./lib/units";
import { AGRARIAN_QUOTES, AGRARIAN_SOURCE, quoteStyles } from "./lib/quotes";
import {
  AVATAR_EVENT, avatarFor, fetchProfile, getStoredNpub, hydrateAvatarFromNostr,
  isLoggedIn, logOut, onProofExpired, syncProperties,
} from "@tollbooth-dpyc/web";
import { blockList, type BlockRow, type FrostWindowResult } from "./lib/mcp";
import {
  EXAMPLE_ID, EXAMPLE_REGION, getActiveRegionId, hydrate, latOf, listRegions, setActiveRegionId,
  type SavedRegion,
} from "./lib/regions";
import { migrateToBlocks } from "./lib/migrateBlocks";
import { peerOf, WARM_AFTER_MS } from "./lib/peerPage";
import { warmPage } from "./lib/pageLoads";
import { forgetAll } from "./lib/pageCache";
import { TourProvider, Tx, useTour } from "@tollbooth-dpyc/web/react";
import { tr, useT, WORDS } from "./i18n";
import { TOURS } from "./lib/tour/copy";

// Each page past the front door is its own chunk, fetched the first time it opens.
const LifeOfAPest = lazy(() => import("./views/LifeOfAPest"));
const LifeOfAPlant = lazy(() => import("./views/LifeOfAPlant"));
const LifeOfAnAnimal = lazy(() => import("./views/LifeOfAnAnimal"));
const LifeOfATree = lazy(() => import("./views/LifeOfATree"));
const LifeOfADisease = lazy(() => import("./views/LifeOfADisease"));
const Glossary = lazy(() => import("./views/Glossary"));
const HowTo = lazy(() => import("./views/HowTo"));
const HeatLedger = lazy(() => import("./views/HeatLedger"));
const Crops = lazy(() => import("./views/Crops"));
const Pests = lazy(() => import("./views/Pests"));
const FieldReports = lazy(() => import("./views/FieldReports"));
const Almanac = lazy(() => import("./views/Almanac"));
const Wildlife = lazy(() => import("./views/Wildlife"));
const References = lazy(() => import("./views/References"));
const Prices = lazy(() => import("./views/Prices"));
const About = lazy(() => import("./views/About"));
const TodoView = lazy(() => import("./views/Todo"));
const Plots = lazy(() => import("./views/Plots"));
const Terrain = lazy(() => import("./views/Terrain"));
const Account = lazy(() => import("./views/Account"));

/// What shows while a page's chunk arrives: the same agrarian quotes as a slow forecast.
const pageLoading = <QuoteScroller quotes={AGRARIAN_QUOTES} source={AGRARIAN_SOURCE} intervalMs={6500} classNames={quoteStyles} />;

/** Read by index.html before the app runs; keep the two in step. */
const PAPER_KEY = "goodearth:paper:v1";


/// The day's high — the temperature that decides whether bees are working.
///
/// This used to read tonight's low on the coldest ground, which is a FROST
/// question, not a foraging one. Bees do not fly at night, so a 78 °F autumn
/// afternoon with a 55 °F night showed a single bee dozing at the door.
function todayHigh(f: FrostWindowResult | null): number | null {
  return f?.nights?.[0]?.high_f ?? null;
}


/// A watch is live if any night in the outlook reaches at least a frost watch.
function frostWatchLive(f: FrostWindowResult | null): boolean {
  return !!f?.nights?.some((n) => n.level !== "clear");
}

/// The top bar's conditions line. Quiet, and only what we actually know.
///
/// Glyphs carry the category so the eye can skip to the number it wants
/// without reading the words — the same trick the Almanac uses, and the reason
/// that page scans faster than a sentence does.
function conditions(f: FrostWindowResult | null, unit: Unit) {
  const n = f?.nights?.[0];
  if (!n) return null;
  const cold = n.low_ground_f <= 40;
  const cloud = n.cloud_pct == null ? null
    : n.cloud_pct >= 70 ? "☁️" : n.cloud_pct >= 30 ? "⛅" : "🌙";
  const wind = n.wind_mph == null ? null
    : n.wind_mph >= 25 ? "💨" : n.wind_mph >= 13 ? "🌬️" : "🍃";
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5">
      <span>
        <span className="mr-1">{cold ? "🥶" : "🌡️"}</span>
        <Tx ns={WORDS} k="ui.app.tonight" components={{
          temp: <b className="figure text-[0.9375rem] text-ink">{showTemp(n.low_ground_f, unit)}</b>,
          soft: <span className="text-ink-soft" />,
        }} />
      </span>
      {wind && (
        <span><span className="mr-1">{wind}</span>{Math.round(n.wind_mph!)} mph</span>
      )}
      {cloud && (
        <span><span className="mr-1">{cloud}</span>{tr("ui.app.cloud", { n: Math.round(n.cloud_pct!) })}</span>
      )}
      {n.dew_point_f != null && (
        <span><span className="mr-1">💧</span>{tr("ui.app.dew", { temp: showTemp(n.dew_point_f, unit) })}</span>
      )}
    </span>
  );
}

export default function App() {
  const [signedIn, setSignedIn] = useState(isLoggedIn);
  const t = useT();
  const [notice, setNotice] = useState<string | undefined>();
  // The URL owns the view, so a refresh keeps the tab the reader was on.
  // A hash that NAMES a view wins for everyone — a bookmark of `#/ledger`
  // should still take a returning grower there, and take a stranger to the
  // gate and then there. It is the empty hash that differs: the bare domain
  // means "show me what this is" to a visitor and "my farm" to a grower.
  const [view, setView] = useState<ViewKey>(
    () => routeFromHash(window.location.hash).view ?? (isLoggedIn() ? DEFAULT_VIEW : GUEST_VIEW),
  );
  /// The plot a permalink asked for, held until the record can answer for it —
  /// through the sign-in gate, and through a switch of npub.
  const [wanted, setWanted] = useState(() => routeFromHash(window.location.hash).block);
  /// The plot My Plots should frame on its map, once.
  const [frameId, setFrameId] = useState<string | null>(null);
  const [avatar, setAvatar] = useState(() => avatarFor(getStoredNpub()));
  const [displayName, setDisplayName] = useState("");
  const [spent, setSpent] = useState(0);
  const [frost, setFrost] = useState<FrostWindowResult | null>(null);
  const [prefs, setPrefs] = usePrefs();
  /// Whether a visitor has asked to sign in. Separate from `signedIn` so the
  /// gate is somewhere they CHOSE to go rather than the wall they hit.
  const [asking, setAsking] = useState(false);
  /// Whether the server's blocks have arrived. Used in exactly two places —
  /// the My Plots caption and its save button — and threaded no
  /// further, because everything else reads the cache and does not care.
  const [blocksSynced, setBlocksSynced] = useState(false);
  /// Whether the grower has asked to see the worked example. Until they do, a
  /// patron with no ground is ASKED for some rather than handed Vermont.
  const [showingExample, setShowingExample] = useState(false);

  const [region, setRegion] = useState<SavedRegion>(() => {
    const all = listRegions();
    const id = getActiveRegionId();
    return all.find((r) => r.id === id) ?? all[0];
  });

  // Keep the URL and the state pointing at each other: this writes the hash
  // when a tab is picked, and follows it when the reader uses back, forward,
  // or opens a link.
  useEffect(() => { writeView(view, wanted); }, [view, wanted]);

  // One attribute on the root, and every token follows — including inside the
  // SVG charts, which read the same custom properties the buttons do. Set here
  // rather than in a provider because the guest shell and the app shell both
  // need it and neither is the other's parent.
  // The browser chrome follows too: a static theme-color would paint Summer's
  // blush above an Autumn page. The paper is also remembered, so the next
  // load paints this season's colour before the app runs (see index.html).
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = themeOf(prefs, latOf(region.region));
    const paper = getComputedStyle(root).getPropertyValue("--color-paper").trim();
    if (!paper) return;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", paper);
    try { localStorage.setItem(PAPER_KEY, paper); } catch { /* private mode: next load starts on the default */ }
  }, [prefs, region]);
  useEffect(() => onRouteChange((v, block) => { setView(v); setWanted(block); },
    signedIn ? DEFAULT_VIEW : GUEST_VIEW), [signedIn]);

  // A paid call can bounce for an expired proof from anywhere; the gate
  // re-arms rather than stranding the grower on a page that will not load.
  useEffect(() => onProofExpired((m) => { setSignedIn(false); setNotice(m); }), []);

  // Who is signed in belongs to that npub alone. Signing out drops the last
  // patron's name and spend here rather than leaving them for the
  // next npub to wear — and a profile read still in flight for the old npub
  // is ignored when it lands.
  useEffect(() => {
    setDisplayName("");
    setSpent(0);
    if (!signedIn) return;
    let live = true;
    const npub = getStoredNpub();
    void hydrateAvatarFromNostr(npub);
    // The grower's settings follow their account: settle this device with it.
    void syncProperties(npub);
    const sync = () => setAvatar(avatarFor(npub));
    sync();
    window.addEventListener(AVATAR_EVENT, sync);
    void fetchProfile(npub).then((p) => {
      if (live && p) setDisplayName(p.display_name || p.name || "");
    });
    return () => { live = false; window.removeEventListener(AVATAR_EVENT, sync); };
  }, [signedIn]);

  // Start the page the reader is most likely to open next.
  //
  // The Dashboard and the Almanac are two readings of the same week, and a
  // grower checking the season reads both — so whichever one is on screen,
  // the other one's headline call goes out behind it and is waiting by the
  // time they tap across. What they then pay for is the wait on ONE page
  // rather than on two.
  //
  // Behind it, deliberately: the page in front of them is asking for its own
  // answers right now, and a call thrown in beside those competes for the
  // same connection and the same upstream quota. The peer is wanted soon, not
  // first. Cancelled if they move on before it goes out, because a reader who
  // has already left for My Plots has answered the question this was guessing
  // at.
  // Held by value, not by the region object: a new object with the same plot
  // and the same base would otherwise restart the timer on every render and
  // the warm would never actually fire.
  const ground = useMemo(
    () => (region?.id ? { id: region.id, baseTempF: region.baseTempF } : null),
    [region?.id, region?.baseTempF],
  );
  useEffect(() => {
    if (!signedIn || !ground) return;
    const peer = peerOf(view);
    if (!peer) return;
    const t = window.setTimeout(() => warmPage(peer, ground), WARM_AFTER_MS);
    return () => window.clearTimeout(t);
  }, [signedIn, view, ground]);

  // A held answer is about this grower's ground and must not outlive them.
  useEffect(() => { if (!signedIn) forgetAll(); }, [signedIn]);

  // The blocks the server holds become the truth behind the cache. The grower
  // sees their ground immediately from localStorage and it is confirmed a
  // moment later, so this is a content update rather than a loading gate —
  // no spinner, and no route that waits.
  useEffect(() => {
    // The next npub's blocks have not arrived just because the last one's did.
    if (!signedIn) { setBlocksSynced(false); return; }
    let live = true;
    void (async () => {
      await migrateToBlocks();
      const res = await blockList().catch(() => null);
      if (!live || !res?.success) return;
      // Seeded means the grower has saved NOTHING, and that is a fact to write
      // down rather than a reason to skip the write.
      //
      // This used to return early on the assumption that "the worked example
      // is already what the cache shows". It was not: the cache could hold
      // another patron's blocks, and returning here left them standing. A new
      // npub signed in and kept looking at a farm that was not theirs.
      const rows: SavedRegion[] = res.seeded ? [] : res.blocks.map((b: BlockRow) => ({
        id: b.block_id,
        name: b.name,
        region: b.geometry,
        baseTempF: b.base_temp_f ?? 50,
        areaHa: b.area_ha ?? undefined,
        sampleCount: b.sample_count ?? undefined,
        aliases: b.aliases ?? [],
        groups: b.groups ?? [],
      }));
      hydrate(rows);
      // Through `listRegions` rather than `rows`, so an empty record lands on
      // the worked example. `rows[0] ?? cur` kept the stale block precisely
      // when there was nothing to replace it with.
      const shown = listRegions();
      setRegion((cur) => shown.find((r) => r.id === cur.id) ?? shown[0] ?? cur);
      setBlocksSynced(true);
    })();
    return () => { live = false; };
  }, [signedIn]);

  const pickRegion = useCallback((r: SavedRegion) => {
    setActiveRegionId(r.id);
    setRegion(r);
    // A plot chosen by hand outranks the one a link asked for.
    setWanted(null);
  }, []);

  // Open the plot a permalink named. The cache answers at once when it can;
  // only the record may say the plot is not there, so the request is kept
  // until the record has arrived.
  useEffect(() => {
    if (!signedIn || !wanted) return;
    const found = listRegions().find((r) => r.id === wanted);
    if (!found) return;
    setActiveRegionId(found.id);
    setRegion(found);
    if (!blocksSynced) return;
    if (view === "plots") setFrameId(found.id);
    setWanted(null);
  }, [signedIn, wanted, blocksSynced, view]);

  /// Asked for, and not among this npub's plots. Said rather than hidden: the
  /// alternative is another plot's numbers under a link that named this one.
  const linkMissed = signedIn && blocksSynced && !!wanted
    && !listRegions().some((r) => r.id === wanted);

  const here = window.location.origin + window.location.pathname;
  // My Plots lists every plot, so a link there belongs to one plot's editor.
  const link = view === "plots" ? undefined
    : permalink(here, view, region.id === EXAMPLE_ID ? null : region.id);

  const onCost = useCallback((sats: number) => {
    if (sats > 0) setSpent((s) => s + sats);
  }, []);

  // A visitor gets the front door, not a password box.
  //
  // The gate still guards everything that names a grower or spends their
  // sats — `isPublic` is the list, and it holds only pages that read no block
  // and bill nothing. What changed is that a stranger can now read what this
  // is before being asked who they are, and `#/plant` in a shared link opens
  // rather than bouncing.
  if (!signedIn) {
    const login = () => { setSignedIn(true); setNotice(undefined); };
    if (asking || !isPublic(view)) {
      // The sign-in page gets the log too: the proof request and receive are
      // the calls a patron who cannot get in needs to see. The reading pages
      // below call nothing that logs, so they go without.
      return (
        <TourProvider tours={TOURS}>
          <SignInTour />
          <NpubGate onLogin={login} notice={notice} welcome={t("ui.app.welcome")} />
          <DebugPanel />
        </TourProvider>
      );
    }
    return (
      <TourProvider tours={TOURS}>
      <ShareProvider link={permalink(here, view)}>
      <GuestShell view={view} onView={setView} onSignIn={() => setAsking(true)}>
      <Suspense fallback={pageLoading}>
        {view === "welcome" && <Welcome onView={setView} onSignIn={() => setAsking(true)} />}
        {view === "plant" && <LifeOfAPlant />}
        {view === "pest" && <LifeOfAPest />}
        {view === "tree" && <LifeOfATree />}
        {view === "animal" && <LifeOfAnAnimal />}
        {view === "disease" && <LifeOfADisease />}
        {view === "glossary" && <Glossary />}
        {view === "about" && <About />}
        {view === "references" && <References />}
        {view === "prices" && <Prices />}
        {/* How each page is used — free, so a stranger can read what they
            would be signing in for. Spelled out per key, as the public views
            are above, because the test that keeps a guide from 404ing for one
            side of the gate reads these lines. */}
        {view === "how-plots" && <HowTo page="plots" onView={setView} />}
        {view === "how-ledger" && <HowTo page="ledger" onView={setView} />}
        {view === "how-almanac" && <HowTo page="almanac" onView={setView} />}
        {view === "how-terrain" && <HowTo page="terrain" onView={setView} />}
        {view === "how-crops" && <HowTo page="crops" onView={setView} />}
        {view === "how-pests" && <HowTo page="pests" onView={setView} />}
        {view === "how-wildlife" && <HowTo page="wildlife" onView={setView} />}
        {view === "how-todo" && <HowTo page="todo" onView={setView} />}
        {view === "how-reports" && <HowTo page="reports" onView={setView} />}
      </Suspense>
      </GuestShell>
      </ShareProvider>
      </TourProvider>
    );
  }

  return (
    <>
      {/* The skep in the rail's foot reads the same night the frost card does,
          so the two can never disagree: tonight's low on the coldest ground
          against the 55°F flight threshold, and shut on a live frost watch. */}
      <UnitProvider value={prefs.units}>
      <TourProvider tours={TOURS}>
      {/* Around the shell, not inside it: a page publishes what it has to
          give and the top bar's share button reads it. */}
      <ShareProvider link={link}>
      <AppShell
        view={view}
        onView={setView}
        npub={getStoredNpub()}
        avatar={avatar}
        displayName={displayName}
        region={region}
        onRegion={pickRegion}
        conditions={conditions(frost, prefs.units)}
        hive={prefs.bees ? <Hive mood={hiveMood(todayHigh(frost), frostWatchLive(frost))} /> : undefined}
      >
      {linkMissed && (
        <LinkMiss onDismiss={() => setWanted(null)}
          onSwitch={() => { logOut(); setAsking(true); setSignedIn(false); }} />
      )}
      <Suspense fallback={pageLoading}>
        {view === "ledger" && (
          // A patron with no ground of their own is asked for some. The
          // example is one tap away and says what it is; it used to be the
          // whole first impression, unlabelled and 500 miles from most people.
          blocksSynced && region.id === EXAMPLE_REGION.id && !showingExample ? (
            <FirstRun
              onSaved={(r) => { pickRegion(r); setShowingExample(false); }}
              onDraw={() => setView("plots")}
              onExample={() => setShowingExample(true)}
            />
          ) : (
            <HeatLedger region={region} onCost={onCost} onFrost={setFrost} onView={setView} />
          )
        )}
        {/* Prefs travel down rather than being read again inside the view.
            A view writing localStorage on its own would be overwritten the
            next time this component saved ITS copy — the chart order would
            survive until someone changed the season, and then quietly not. */}
        {view === "almanac" && (
          <Almanac region={region} onCost={onCost}
            chartOrder={prefs.chartOrder}
            onChartOrder={(o) => setPrefs({ ...prefs, chartOrder: o })} />
        )}
        {view === "crops" && <Crops region={region} onCost={onCost} />}
        {view === "wildlife" && <Wildlife region={region} onCost={onCost} />}
        {view === "pests" && <Pests region={region} onCost={onCost} />}
        {view === "reports" && <FieldReports region={region} onCost={onCost} />}
        {view === "plots" && (
          <Plots active={region} onPick={pickRegion} synced={blocksSynced}
            frameId={frameId} onFrameDone={() => setFrameId(null)}
            onSaved={(r) => { pickRegion(r); setView("ledger"); }} />
        )}
        {view === "terrain" && (
          <Terrain region={region} onCost={onCost}
            onView={(v) => setView(v)} />
        )}
        {view === "todo" && <TodoView region={region} onCost={onCost} onView={setView} />}
        {view === "references" && <References />}
        {view === "prices" && <Prices />}
        {view === "about" && <About />}
        {/* Free reading, and not only for strangers — a grower who wants to
            know what a biofix is should not have to sign out to find out. */}
        {view === "welcome" && (
          <Welcome onView={setView} onSignIn={() => {}} signedIn />
        )}
        {view === "plant" && <LifeOfAPlant />}
        {view === "pest" && <LifeOfAPest />}
        {view === "tree" && <LifeOfATree />}
        {view === "animal" && <LifeOfAnAnimal />}
        {view === "disease" && <LifeOfADisease />}
        {view === "glossary" && <Glossary />}
        {view === "how-plots" && <HowTo page="plots" onView={setView} />}
        {view === "how-ledger" && <HowTo page="ledger" onView={setView} />}
        {view === "how-almanac" && <HowTo page="almanac" onView={setView} />}
        {view === "how-terrain" && <HowTo page="terrain" onView={setView} />}
        {view === "how-crops" && <HowTo page="crops" onView={setView} />}
        {view === "how-pests" && <HowTo page="pests" onView={setView} />}
        {view === "how-wildlife" && <HowTo page="wildlife" onView={setView} />}
        {view === "how-todo" && <HowTo page="todo" onView={setView} />}
        {view === "how-reports" && <HowTo page="reports" onView={setView} />}
        {view === "account" && (
          <Account spent={spent} prefs={prefs} onPrefs={setPrefs} region={region}
            onForgotten={() => {
              setSignedIn(false);
              setRegion(listRegions()[0]);
              setView(GUEST_VIEW);
              setNotice(t("ui.app.forgotten"));
            }}
            onSignOut={() => { logOut(); setSignedIn(false); }} />
        )}
      </Suspense>
      </AppShell>
      </ShareProvider>
      </TourProvider>
      </UnitProvider>

      {/* The foragers work the whole page. pointer-events:none throughout, so
          a bee can never swallow a tap on a frost warning. */}
      <Bees mood={hiveMood(todayHigh(frost), frostWatchLive(frost))}
        tempF={todayHigh(frost)} enabled={prefs.bees} />

      {/* Last, so the room it keeps for itself is the page's last thing. */}
      <DebugPanel />
    </>
  );
}

/// The sign-in page's tour. The gate's markup is the package's, so this sits
/// beside it rather than in it.
function SignInTour() {
  useTour("signin");
  return null;
}
