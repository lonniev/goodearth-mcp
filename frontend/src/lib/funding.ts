// A paid call refused because the patron's Good Earth balance is too low.
//
// The server says it in words written for an agent: it names tools to call.
// A grower needs the two numbers and a way to the Top Up section, so the page
// says those (components/FaultText). Only Good Earth's own refusal counts:
// another service's balance is not topped up here.

const SHORT = /insufficient balance: (\d+) sats available, (\d+) required for goodearth_\w+/i;

export interface FundingNeed {
  have: number;
  need: number;
}

export function fundingNeed(text: unknown): FundingNeed | null {
  const found = SHORT.exec(text instanceof Error ? text.message : String(text ?? ""));
  return found ? { have: Number(found[1]), need: Number(found[2]) } : null;
}

/// The account page, opened at its Top Up section.
export const TOP_UP_HREF = "#/account?topup";

export function asksTopUp(hash: string): boolean {
  return /^#\/account\?topup\b/i.test(hash);
}
