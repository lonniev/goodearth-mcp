// Run: node --experimental-strip-types --test src/lib/funding.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { asksTopUp, fundingNeed, TOP_UP_HREF } from "./funding.ts";
import { routeFromHash } from "./route.ts";

const REFUSAL = "Insufficient balance: 2 sats available, 125 required for goodearth_sunlight. "
  + "Top up with purchase_credits then check_payment, or with request_topup_url.";

describe("fundingNeed", () => {
  it("reads the two numbers out of Good Earth's refusal, alone or inside a page's sentence", () => {
    assert.deepEqual(fundingNeed(REFUSAL), { have: 2, need: 125 });
    assert.deepEqual(fundingNeed(new Error(`The plantings could not be read: ${REFUSAL}`)), { have: 2, need: 125 });
  });

  it("leaves another service's balance, and every other fault, alone", () => {
    for (const said of [
      "Insufficient balance: 2 sats available, 5 required for fielddata_current. Top up.",
      "The weather service did not answer.", "", null, undefined,
    ]) assert.equal(fundingNeed(said), null);
  });
});

describe("the Top Up link", () => {
  it("opens the account page, and only that link asks for the section", () => {
    assert.equal(routeFromHash(TOP_UP_HREF).view, "account");
    assert.ok(asksTopUp(TOP_UP_HREF));
    assert.ok(!asksTopUp("#/account"));
    assert.ok(!asksTopUp("#/plots?block=topup"));
  });

  it("aims at a section the shared wallet draws", () => {
    const at = new URL("../../node_modules/@tollbooth-dpyc/web/dist/react/TopUp.js", import.meta.url);
    assert.match(readFileSync(at, "utf8"), /tb-wallet-topup/);
  });
});
