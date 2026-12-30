import { test } from "node:test";
import assert from "node:assert/strict";
import { closesPopout } from "./cutawayPopout.ts";

test("Escape closes the popped-out cutaway", () => {
  assert.equal(closesPopout("Escape"), true);
  assert.equal(closesPopout("Esc"), true);
});

test("other keys stay with the canvas", () => {
  for (const k of ["Enter", " ", "ArrowLeft", "+", "-", "e"]) assert.equal(closesPopout(k), false);
});
