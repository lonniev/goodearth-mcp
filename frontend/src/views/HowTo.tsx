// How a page is used — the (?) in the top bar opens one of these.
//
// Three parts, always in this order. First the phenomenon: what is happening
// on the ground the page describes, because a control is meaningless until
// the reader knows what the number under it is. Then the page's controls,
// grouped by what they do to the record — add, read, change, remove — so a
// grower who wants to delete something can skip to the verb. Last, the same
// work from an agent: the web app is one client of the MCP server, and a
// grower with Claude.ai connected can do everything here by asking for it.
//
// The content lives beside this file in `howto/`, one module per page, as
// data in the `Guide` shape. This file knows how to draw a guide and nothing
// about any particular one.

import { Claim, Facts } from "../components/Diagram";
import { TourButton } from "../components/Tour";
import { ICON, IconButton } from "../components/ui";
import { GUIDE_META, type GuidedView } from "../lib/guides";
import type { ViewKey } from "../lib/views";
import type { Guide } from "./howto/types";
import { useT, type Translate } from "../i18n";
import { almanac } from "./howto/almanac";
import { crops } from "./howto/crops";
import { ledger } from "./howto/ledger";
import { pests } from "./howto/pests";
import { plots } from "./howto/plots";
import { terrain } from "./howto/terrain";
import { reports } from "./howto/reports";
import { todo } from "./howto/todo";
import { wildlife } from "./howto/wildlife";

/// Each guide is drawn in the language on screen, so each is a function of the words.
const GUIDES: Record<GuidedView, (t: Translate) => Guide> = {
  plots, ledger, almanac, terrain, crops, pests, wildlife, todo, reports,
};

export default function HowTo({ page, onView }: {
  page: GuidedView;
  onView: (v: ViewKey) => void;
}) {
  const t = useT();
  const meta = GUIDE_META[page];
  const g = GUIDES[page](t);
  return (
    <article>
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="figure mb-1 text-[1.5rem] font-bold">
            <span className="mr-1.5" aria-hidden="true">{meta.emoji}</span>
            {t("views.howTo.title", { page: meta.title })}
          </h1>
          <p className="eyebrow">{meta.eyebrow}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <IconButton path={ICON.frame} label={t("views.howTo.open", { page: meta.title })} tone="quiet"
            title={t("views.howTo.goTo", { page: meta.title })} onClick={() => onView(page)} />
          {/* The same page, with its tour running: the guide in motion. */}
          <TourButton page={page} onView={onView} />
          <IconButton path={ICON.ask} label={t("views.howTo.guides")} tone="quiet"
            title={t("views.howTo.allGuides")} onClick={() => onView("welcome")} />
        </div>
      </div>

      <Claim>{g.claim}</Claim>
      <div className="space-y-3 text-[0.84375rem] leading-relaxed">{g.phenomenon}</div>
      {g.facts && <Facts items={g.facts} />}

      {/* ── Using the page ───────────────────────────────────────────── */}
      <h2 className="figure mt-7 mb-1 text-[1.125rem] font-semibold">
        <span className="mr-0.5">🧭</span>{t("views.howTo.using")}
      </h2>
      <p className="mb-3 text-[0.78125rem] text-ink-soft">
        {t("views.howTo.usingIntro")}
      </p>
      {g.using.map((u) => (
        <section key={u.heading} className="mb-4">
          <h3 className="figure mb-1.5 text-[0.9375rem] font-semibold">
            <span className="mr-1" aria-hidden="true">{u.emoji}</span>{u.heading}
          </h3>
          <dl className="divide-y divide-rule rounded-md border border-rule bg-panel">
            {u.steps.map(([control, does], i) => (
              <div key={i} className="grid gap-x-4 gap-y-1 px-3.5 py-2.5 sm:grid-cols-[11rem_1fr]">
                <dt className="text-[0.8125rem] font-semibold">{control}</dt>
                <dd className="text-[0.8125rem] leading-relaxed text-ink">{does}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}

      {/* ── From an agent ────────────────────────────────────────────── */}
      <h2 className="figure mt-7 mb-1 text-[1.125rem] font-semibold">
        <span className="mr-0.5">🤖</span>{t("views.howTo.fromAgent")}
      </h2>
      <p className="mb-3 text-[0.84375rem] leading-relaxed">{g.agent.lead}</p>
      <div className="rounded-md border border-rule border-l-4 border-l-honey bg-panel px-4 py-3">
        <p className="eyebrow">{t("views.howTo.youSay")}</p>
        <p className="mt-1 text-[0.84375rem] italic leading-relaxed">{t("views.howTo.quoted", { say: g.agent.say })}</p>
        <p className="eyebrow mt-3">{t("views.howTo.theAgent")}</p>
        <p className="mt-1 text-[0.84375rem] leading-relaxed">{g.agent.does}</p>
        <p className="mt-2.5 flex flex-wrap gap-1.5">
          {g.agent.tools.map((tool) => (
            <code key={tool} className="data rounded-full border border-rule bg-paper px-2 py-0.5 text-[0.65625rem]">
              {tool}
            </code>
          ))}
        </p>
      </div>
      <p className="mt-3 text-[0.78125rem] leading-relaxed text-ink-soft">
        {t("views.howTo.share")}
      </p>
      <p className="mt-3 text-[0.78125rem] leading-relaxed text-ink-soft">
        {t("views.howTo.connecting")}
      </p>
    </article>
  );
}
