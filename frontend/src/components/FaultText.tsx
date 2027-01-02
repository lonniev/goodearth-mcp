// A failure, in words for the person reading the page.
//
// When Good Earth refused a paid call for want of sats, that is the two
// numbers and a link to Top Up. Anything else is said as it came.

import { useLanguageLocale } from "@tollbooth-dpyc/web/react";
import type { ReactNode } from "react";
import { useT } from "../i18n";
import { fundingNeed, TOP_UP_HREF, type FundingNeed } from "../lib/funding";

/// "You have 2 sats, and this needs 125."
export function useFundingWords(): (need: FundingNeed) => string {
  const t = useT();
  const locale = useLanguageLocale();
  return ({ have, need }) => t("ui.funding.short", { have: have.toLocaleString(locale), need: need.toLocaleString(locale) });
}

export function TopUpLink() {
  const t = useT();
  return (
    <a href={TOP_UP_HREF}
      className="inline-flex min-h-11 items-center rounded-full border border-ink bg-ink px-4 text-[0.78125rem] font-medium text-paper">
      {t("ui.funding.topUp")}
    </a>
  );
}

export default function FaultText({ children }: { children: ReactNode }) {
  const words = useFundingWords();
  const need = typeof children === "string" ? fundingNeed(children) : null;
  if (!need) return <>{children}</>;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-2">
      <span>{words(need)}</span>
      <TopUpLink />
    </span>
  );
}
