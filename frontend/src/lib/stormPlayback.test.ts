import { test } from "node:test";
import assert from "node:assert/strict";
import { HOURS_PER_SECOND, nextHour, playback, startPlayback, STILL_HOUR, stormPhase, type Playback } from "./stormPlayback.ts";
import { STORM_HOURS } from "./stormFluid.ts";

test("it starts playing from the first drop, or still at the full hollows for less motion", () => {
  assert.deepEqual(startPlayback(false), { playing: true, hour: 0, run: 0 });
  assert.deepEqual(startPlayback(true), { playing: false, hour: STILL_HOUR, run: 0 });
  assert.ok(STILL_HOUR > 12 && STILL_HOUR < 24, "past the peak, still raining");
});

test("play and pause", () => {
  let s: Playback = { playing: true, hour: 5, run: 2 };
  s = playback(s, { type: "toggle" });
  assert.deepEqual(s, { playing: false, hour: 5, run: 2 });
  s = playback(s, { type: "toggle" });
  assert.deepEqual(s, { playing: true, hour: 5, run: 2 }, "play picks up where it paused");
  // Play at the end starts over, with the plot cleared.
  assert.deepEqual(playback({ playing: false, hour: STORM_HOURS, run: 2 }, { type: "toggle" }), { playing: true, hour: 0, run: 3 });
});

test("replay starts over and plays", () => {
  assert.deepEqual(playback({ playing: false, hour: 20, run: 0 }, { type: "replay" }), { playing: true, hour: 0, run: 1 });
  assert.deepEqual(playback({ playing: true, hour: 9, run: 4 }, { type: "replay" }), { playing: true, hour: 0, run: 5 });
});

test("the timeline scrubs to an hour and holds it there", () => {
  assert.deepEqual(playback({ playing: true, hour: 3, run: 1 }, { type: "scrub", hour: 14.5 }), { playing: false, hour: 14.5, run: 1 });
  assert.equal(playback({ playing: false, hour: 3, run: 0 }, { type: "scrub", hour: 99 }).hour, STORM_HOURS);
  assert.equal(playback({ playing: false, hour: 3, run: 0 }, { type: "scrub", hour: -2 }).hour, 0);
  assert.equal(playback({ playing: false, hour: 3, run: 0 }, { type: "scrub", hour: Number.NaN }).hour, 0);
});

test("the clock follows the water while playing and stops at the end", () => {
  assert.deepEqual(playback({ playing: true, hour: 3, run: 1 }, { type: "reached", hour: 3.2 }), { playing: true, hour: 3.2, run: 1 });
  assert.deepEqual(playback({ playing: true, hour: 27.9, run: 1 }, { type: "reached", hour: 28 }), { playing: false, hour: STORM_HOURS, run: 1 });
  const paused = { playing: false, hour: 10, run: 0 };
  assert.equal(playback(paused, { type: "reached", hour: 11 }), paused, "a paused storm does not move");
});

test("a new rain, ground, cover or soil replays a playing storm and holds a paused one", () => {
  assert.deepEqual(playback({ playing: true, hour: 17, run: 3 }, { type: "inputs" }), { playing: true, hour: 0, run: 4 });
  const held = { playing: false, hour: 17, run: 3 };
  assert.equal(playback(held, { type: "inputs" }), held);
});

test("frames advance the hour at the playback pace, a long gap counting as one short frame", () => {
  assert.ok(Math.abs(nextHour(2, 1000 / 60) - (2 + HOURS_PER_SECOND / 60)) < 1e-12);
  assert.equal(nextHour(2, 5000), nextHour(2, 100));
  assert.equal(nextHour(2, -10), 2);
  assert.equal(nextHour(STORM_HOURS - 0.01, 100), STORM_HOURS);
});

test("rain, then the drain-down", () => {
  assert.equal(stormPhase(0), "raining");
  assert.equal(stormPhase(23.9), "raining");
  assert.equal(stormPhase(24), "draining");
});
