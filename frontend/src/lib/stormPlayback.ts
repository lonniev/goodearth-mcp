// Storm's playback: play, pause, replay and the timeline, kept apart from the
// canvas so it is tested without a browser (StormCutaway.tsx drives it).

import { RAIN_HOURS, STORM_HOURS } from "./stormFluid.ts";

/// The whole storm, rain and drain-down, plays in this many seconds.
export const PLAY_SECONDS = 30;
export const HOURS_PER_SECOND = STORM_HOURS / PLAY_SECONDS;
/// Where a reader who asks for less motion starts: past the peak, the hollows full.
export const STILL_HOUR = 16;
/// The longest gap one frame may cover (a tab left in the background).
const MAX_FRAME_MS = 100;

export interface Playback {
  playing: boolean;
  /// The storm hour wanted on screen.
  hour: number;
  /// Counts the starts over: a new one means the water is cleared off the plot.
  run: number;
}

export type PlaybackAction =
  | { type: "toggle" }
  | { type: "replay" }
  | { type: "scrub"; hour: number }
  /// The water has reached this hour.
  | { type: "reached"; hour: number }
  /// The rain, ground, cover or soil changed: the storm is run again.
  | { type: "inputs" };

const clampHour = (h: number) => Math.min(STORM_HOURS, Math.max(0, Number.isFinite(h) ? h : 0));

export function startPlayback(reducedMotion: boolean): Playback {
  return reducedMotion ? { playing: false, hour: STILL_HOUR, run: 0 } : { playing: true, hour: 0, run: 0 };
}

export function playback(state: Playback, action: PlaybackAction): Playback {
  switch (action.type) {
    case "toggle":
      if (state.playing) return { ...state, playing: false };
      return state.hour >= STORM_HOURS ? { playing: true, hour: 0, run: state.run + 1 } : { ...state, playing: true };
    case "replay":
      return { playing: true, hour: 0, run: state.run + 1 };
    case "scrub":
      return { ...state, playing: false, hour: clampHour(action.hour) };
    case "reached": {
      if (!state.playing) return state;
      const hour = clampHour(action.hour);
      return { ...state, playing: hour < STORM_HOURS, hour };
    }
    case "inputs":
      // Playing, the new storm starts again from its first drop; paused, it is shown at the same hour.
      return state.playing ? { playing: true, hour: 0, run: state.run + 1 } : state;
  }
}

/// Where the water should be after `elapsedMs` more of playing from `hour`.
export function nextHour(hour: number, elapsedMs: number): number {
  const ms = Math.min(MAX_FRAME_MS, Math.max(0, elapsedMs));
  return clampHour(hour + (ms / 1000) * HOURS_PER_SECOND);
}

export function stormPhase(hour: number): "raining" | "draining" {
  return hour < RAIN_HOURS ? "raining" : "draining";
}
