// The view in the URL — what a refresh, a link, and a back button get.
//
// Run: node --experimental-strip-types --test src/lib/route.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { VIEW_KEYS } from "./views.ts";
import { DEFAULT_VIEW, hashFor, permalink, routeFromHash, viewFromHash, writeView } from "./route.ts";

describe("viewFromHash", () => {
  it("reads the view a refresh will land on", () => {
    assert.equal(viewFromHash("#/almanac"), "almanac");
    assert.equal(viewFromHash("#/wildlife"), "wildlife");
  });

  it("accepts a hash written without the slash", () => {
    assert.equal(viewFromHash("#crops"), "crops");
  });

  it("is case-insensitive, because a pasted link may not be", () => {
    assert.equal(viewFromHash("#/Almanac"), "almanac");
  });

  it("returns null for a hash that names no view", () => {
    // Null rather than the default: the caller decides what to fall back to,
    // and a typo'd link must not silently look like a deliberate one.
    assert.equal(viewFromHash("#/nonsense"), null);
    assert.equal(viewFromHash("#/"), null);
    assert.equal(viewFromHash(""), null);
  });

  it("does not accept a prefix of a real view", () => {
    assert.equal(viewFromHash("#/alma"), null);
    assert.equal(viewFromHash("#/almanacs"), null);
  });

  it("round-trips every view the app can show", () => {
    // The routable set and the switchable set are one list. If they were two,
    // a view could be reachable in the app and rejected by the URL, and the
    // symptom would be a link that quietly lands on the ledger instead.
    for (const v of VIEW_KEYS) assert.equal(viewFromHash(`#/${v}`), v);
  });

  it("has a default that is itself a real view", () => {
    assert.ok((VIEW_KEYS as readonly string[]).includes(DEFAULT_VIEW));
  });
});

describe("a permalink to a plot", () => {
  const SITE = "https://goodearth.tollbooth-dpyc.com/";

  it("names the view and the plot, and reads back as both", () => {
    const url = permalink(SITE, "plots", "a1B2");
    assert.equal(url, `${SITE}#/plots?block=a1B2`);
    assert.deepEqual(routeFromHash(new URL(url).hash), { view: "plots", block: "a1B2" });
  });

  it("carries an id with characters a URL would swallow", () => {
    const id = "bench & hollow #2?";
    assert.equal(routeFromHash(hashFor("terrain", id)).block, id);
  });

  it("keeps the view when a query follows it", () => {
    assert.equal(viewFromHash("#/Almanac?block=x"), "almanac");
    assert.deepEqual(routeFromHash("#/plots?block="), { view: "plots", block: null });
  });

  it("names no plot on a page that reads none", () => {
    assert.equal(permalink(SITE, "glossary", "a1"), `${SITE}#/glossary`);
  });

  it("drops the opened plot without adding a history entry", () => {
    const calls: string[] = [];
    const location = { hash: "#/plots?block=a1" };
    (globalThis as { window?: unknown }).window = {
      location,
      history: { replaceState: (_: unknown, __: string, u: string) => { calls.push(u); location.hash = u; } },
    };
    try {
      writeView("plots", "a1");
      assert.deepEqual(calls, []);
      writeView("plots");
      assert.deepEqual(calls, ["#/plots"]);
      writeView("almanac");
      assert.equal(location.hash, "#/almanac");
      assert.equal(calls.length, 1, "a change of tab is a history entry");
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});
