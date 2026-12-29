// App shell — persistent rail, top bar, and the content well.
//
// The rail carries the full Good Earth surface. Views whose tool has not
// shipped yet are present but dimmed rather than hidden: a grower should be
// able to see where the app is going, and a dimmed row is honest where an
// enabled row that leads to an empty page is not.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { centreOn, scrolls } from "../lib/railScroll";
import { Avatar } from "@tollbooth-dpyc/web/react";
import Boundary from "./Boundary";
import FullscreenButton from "./FullscreenButton";
import GuideButton from "./GuideButton";
import OutboxChip from "./OutboxChip";
import { ShareButton } from "./Share";
import UndoChip from "./UndoChip";
import RegionPicker from "./RegionPicker";
import type { SavedRegion } from "../lib/regions";
import { applyOrder, move, readCollapsed, readOrder, writeCollapsed, writeOrder } from "../lib/navOrder";

// The view set lives in lib/views so the router can import it without
// reaching into a component. Re-exported here because every view already
// imports ViewKey from the shell.
import type { ViewKey } from "../lib/views";
import { tour } from "../lib/tour/targets";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n/en";

export { VIEW_KEYS, type ViewKey } from "../lib/views";

interface RailItem {
  key: ViewKey;
  /// The rail's word for the view: a key, read when the rail is drawn so it
  /// follows a change of language.
  label: MessageKey;
  icon: ReactNode;
  ready: boolean;
  /// Shown on hover when the view is not yet available (a key, like label).
  soon?: MessageKey;
}

const I = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor"
    strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.85 }}>
    {d}
  </svg>
);

export const RAIL: RailItem[] = [
  { key: "plots", label: "ui.appShell.rail.myPlots", ready: true,
    icon: I(<><path d="M1 6l7-3 8 3 7-3v15l-7 3-8-3-7 3z" /><path d="M8 3v15M16 6v15" /></>) },
  { key: "ledger", label: "ui.appShell.rail.dashboard", ready: true,
    icon: I(<><path d="M3 20h18M4 16c3-7 6-9 8-9s5 2 8 9" /></>) },
  { key: "almanac", label: "ui.appShell.rail.almanac", ready: true,
    // A cloud raining, not a sun: the sun now means the Sun layer on the map
    // and the screen's own brightness, and the Almanac is the weather.
    icon: I(<><path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2" /><path d="M16 14v6M8 14v6M12 16v6" /></>) },
  { key: "terrain", label: "ui.appShell.rail.terrain", ready: true,
    icon: I(<><path d="M2 19l6-9 4 5 3-4 7 8z" /><circle cx="12" cy="6" r="2" /></>) },
  { key: "crops", label: "ui.appShell.rail.flora", ready: true,
    icon: I(<><path d="M12 22V10M12 10c-5 0-8-3-8-8 5 0 8 3 8 8zM12 14c0-4 3-7 8-7 0 5-3 8-8 8" /></>) },
  { key: "pests", label: "ui.appShell.rail.pests", ready: true,
    icon: I(<><circle cx="12" cy="13" r="6" /><path d="M12 7V4M8 8L5 5M16 8l3-3M4 13H1M23 13h-3M6 18l-3 3M18 18l3 3" /></>) },
  { key: "wildlife", label: "ui.appShell.rail.fauna", ready: true,
    icon: I(<><path d="M4 14c0-4 3-7 8-7s8 3 8 7" /><path d="M8 7L6 3M16 7l2-4" /><circle cx="9" cy="13" r="1" /><circle cx="15" cy="13" r="1" /><path d="M12 16v3" /></>) },
  { key: "todo", label: "ui.appShell.rail.tasks", ready: true,
    icon: I(<><path d="M9 11l2 2 4-4" /><rect x="3" y="4" width="18" height="16" rx="2" /></>) },
  { key: "reports", label: "ui.appShell.rail.fieldReports", ready: true,
    icon: I(<><path d="M4 4h12l4 4v12H4z" /><path d="M8 12h8M8 16h8" /></>) },
  // The four life-cycle guides. One rail entry rather than five, because the
  // Welcome page already indexes them and "Plants, Insects, Trees, Animals"
  // beside "Flora, Pests, Fauna" would be two vocabularies for one rail.
  // They were reachable by URL and by nothing else once a grower signed in —
  // free pages the app stopped offering the moment somebody had an npub.
  { key: "welcome", label: "ui.appShell.rail.guides", ready: true,
    icon: I(<><path d="M3 5a2 2 0 0 1 2-2h5v16H5a2 2 0 0 0-2 2z" /><path d="M21 5a2 2 0 0 0-2-2h-5v16h5a2 2 0 0 1 2 2z" /></>) },
  { key: "glossary", label: "ui.appShell.rail.words", ready: true,
    icon: I(<><path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2" /><path d="M9 20h6M12 4v16" /></>) },
  { key: "references", label: "ui.appShell.rail.references", ready: true,
    icon: I(<><path d="M4 5a2 2 0 0 1 2-2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" /><path d="M15 3v5h5M8 13h8M8 17h5" /></>) },
  // A price tag: every tool's fare and how long a top-up lasts.
  { key: "prices", label: "ui.appShell.rail.prices", ready: true,
    icon: I(<><path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z" /><circle cx="7.5" cy="7.5" r="1.5" /></>) },
  { key: "about", label: "ui.appShell.rail.about", ready: true,
    icon: I(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>) },
];

interface Props {
  view: ViewKey;
  onView: (v: ViewKey) => void;
  npub: string;
  avatar: string;
  displayName: string;
  region: SavedRegion;
  onRegion: (r: SavedRegion) => void;
  conditions?: ReactNode;
  /// The skep, handed in by the app so the shell does not need to know what a
  /// bee is. It sits in the foot of the rail.
  hive?: ReactNode;
  children: ReactNode;
}

export default function AppShell({
  view, onView, npub, avatar, displayName, region, onRegion,
  conditions, hive, children,
}: Props) {
  const t = useT();
  const [order, setOrder] = useState<string[] | null>(() => readOrder());
  const [collapsed, setCollapsed] = useState(() => readCollapsed());
  const [editing, setEditing] = useState(false);
  const items = applyOrder(RAIL, order);

  useEffect(() => { writeCollapsed(collapsed); }, [collapsed]);

  function reorder(from: number, to: number) {
    const next = move(items, from, to).map((i) => i.key);
    setOrder(next);
    writeOrder(next);
  }

  // On a phone this rail is a bottom bar: thirteen items and 838 px of them in
  // a 390 px window. It has always scrolled, so nothing was unreachable — but
  // it always opened at the left, so a grower on Tasks or References was
  // looking at a bar that did not contain the page they were on, with nothing
  // to say which way to swipe.
  const rail = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const nav = rail.current;
    if (!nav || !scrolls(nav.clientWidth, nav.scrollWidth)) return;
    const here = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (!here) return;
    nav.scrollTo({
      left: centreOn(here.offsetLeft, here.offsetWidth, nav.clientWidth, nav.scrollWidth),
      behavior: "smooth",
    });
  }, [view, items]);

  // `flex-1 min-h-0`, not `h-full`: #root is a column, and the debug log's
  // spacer below this takes its height out of the viewport rather than
  // pushing the rail off the bottom of it.
  return (
    <div className={`grid min-h-0 flex-1 grid-cols-1 grid-rows-[56px_1fr_56px] md:grid-rows-[56px_1fr] ${
      collapsed ? "md:grid-cols-[64px_1fr]" : "md:grid-cols-[200px_1fr]"
    }`}>
      <nav ref={rail} aria-label={t("ui.appShell.views")}
        className="row-start-3 flex gap-0.5 overflow-x-auto overscroll-x-contain bg-ink p-1.5 text-rail-ink [-webkit-overflow-scrolling:touch] md:row-span-2 md:row-start-1 md:flex-col md:p-4">
        <div className="hidden items-center justify-between pl-2 pt-1 pb-4 md:flex">
          {!collapsed && (
            <span>
              <span className="figure text-[1.3125rem] font-bold text-paper">Good </span>
              <span className="figure text-[1.3125rem] font-normal italic text-honey">Earth</span>
            </span>
          )}
          <button
            onClick={() => { setCollapsed((c) => !c); setEditing(false); }}
            aria-label={collapsed ? t("ui.appShell.expandRail") : t("ui.appShell.collapseRail")}
            title={collapsed ? t("ui.appShell.expand") : t("ui.appShell.collapse")}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded text-[0.9375rem] text-rail-ink hover:bg-white/10"
          >
            {collapsed ? "»" : "«"}
          </button>
        </div>

        {items.map((it, i) => {
          const active = it.key === view;
          const label = t(it.label);
          return (
            <div key={it.key} className="flex shrink-0 items-center gap-0.5">
              <button
                onClick={() => it.ready && !editing && onView(it.key)}
                disabled={!it.ready}
                title={it.ready ? label : it.soon && t(it.soon)}
                aria-current={active ? "page" : undefined}
                className={[
                  "flex min-h-11 flex-1 shrink-0 items-center gap-2.5 rounded-md px-2.5 py-2 text-[0.84375rem] font-medium",
                  "flex-col gap-1 text-[0.625rem] md:flex-row md:gap-2.5 md:text-[0.84375rem]",
                  collapsed ? "md:justify-center md:px-0" : "",
                  active ? "bg-paper text-ink" : "text-rail-ink",
                  it.ready ? "hover:bg-white/10" : "cursor-default opacity-40",
                ].join(" ")}
              >
                {it.icon}
                <span className={collapsed ? "md:hidden" : ""}>{label}</span>
              </button>

              {/* Reordering by buttons rather than by drag. A long-press drag
                  on a touchscreen fights the browser's own text selection and
                  scroll, and gets it wrong often enough that people stop
                  trying — two arrows always work. */}
              {editing && !collapsed && (
                <span className="hidden shrink-0 flex-col md:flex">
                  <button onClick={() => reorder(i, i - 1)} disabled={i === 0}
                    aria-label={t("ui.appShell.moveUp", { label })}
                    className="flex h-5 w-6 items-center justify-center text-[0.6875rem] text-rail-ink hover:bg-white/10 disabled:opacity-25">▲</button>
                  <button onClick={() => reorder(i, i + 1)} disabled={i === items.length - 1}
                    aria-label={t("ui.appShell.moveDown", { label })}
                    className="flex h-5 w-6 items-center justify-center text-[0.6875rem] text-rail-ink hover:bg-white/10 disabled:opacity-25">▼</button>
                </span>
              )}
            </div>
          );
        })}

        <div className="hidden flex-1 md:block" />

        {!collapsed && (
          <button
            onClick={() => setEditing((e) => !e)}
            className="hidden min-h-11 items-center gap-2 rounded-md px-2.5 text-[0.75rem] text-rail-ink/70 hover:bg-white/10 md:flex"
          >
            {editing ? `✓ ${t("ui.appShell.done")}` : `⇅ ${t("ui.appShell.reorder")}`}
          </button>
        )}
        {/* The skep. It reads the same night the frost card does, so the foot
            of the rail can never disagree with the page. */}
        {hive && <div className="-mx-2 hidden pt-3 md:block">{hive}</div>}
      </nav>

      <header className="col-start-1 row-start-1 flex items-center gap-3.5 border-b border-rule bg-paper px-4 md:col-start-2 md:px-5">
        <RegionPicker active={region} onPick={onRegion} />
        <div {...tour("shell.conditions")} className="hidden text-[0.78125rem] text-ink-soft lg:block">{conditions}</div>

        {/* Balance and sign-out live on the account page now. Two persistent
            chrome elements for things a grower touches rarely cost more room
            than they earned, and the rail foot they free is where the skep
            belongs. */}
        {/* One right-aligned group, so the account chip keeps its corner when
            the full-screen button has nothing to offer on this device. */}
        <div className="ml-auto flex shrink-0 items-center gap-2">
        <UndoChip blockId={region.id} />
        <OutboxChip />
        {/* How the page on screen is used. Nothing on a page with no guide. */}
        <GuideButton view={view} onView={onView} />
        {/* What the page has to give, as a table or as JSON. Nothing while
            the page has nothing yet. */}
        <ShareButton />
        <FullscreenButton />
        <button
          onClick={() => onView("account")}
          {...tour("shell.account")}
          aria-current={view === "account" ? "page" : undefined}
          title={displayName || t("ui.appShell.yourAccount")}
          className={`flex min-h-11 shrink-0 items-center gap-2 rounded-full border-[1.5px] px-2 py-1 text-[0.75rem] ${
            view === "account" ? "border-ink bg-ink text-paper" : "border-rule text-ink-soft active:bg-band"
          }`}
        >
          <Avatar value={avatar} size={26} />
          <span className="hidden max-w-[9rem] truncate sm:block">
            {displayName || (npub ? `${npub.slice(0, 8)}…` : t("ui.appShell.account"))}
          </span>
        </button>
        </div>
      </header>

      <main className="relative col-start-1 row-start-2 overflow-auto px-5 pt-5 pb-16 md:col-start-2 md:px-6">
        {/* Keyed on the view so a failure on one page clears when the grower
            moves to another, rather than following them around. */}
        <Boundary key={view} what={t("ui.appShell.thisPage")}>{children}</Boundary>
      </main>
    </div>
  );
}
