// Storm in 3D: the plot's cutaway (TerrainCutaway) with the storm's water
// running across it — lib/stormFluid.ts for the water, lib/stormWater3d.ts to
// paint it, lib/stormPlayback.ts for play, pause, replay and the timeline.
//
// The water advances inside requestAnimationFrame within a few milliseconds a
// frame; a jump on the timeline catches up over the next frames. A reader who
// asks for less motion is shown the storm past its peak, still, and can press
// Play.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Pause, Play, Repeat } from "lucide-react";
import { useT } from "../i18n";
import TerrainCutaway from "./TerrainCutaway";
import { advanceToHour, createStormSim, resetStormSim, STORM_HOURS, stormHour } from "../lib/stormFluid";
import { nextHour, playback, startPlayback, stormPhase } from "../lib/stormPlayback";
import { FLOW_RGB, POND_RGB, SHEET_RGB, waterLayer } from "../lib/stormWater3d";
import type { Scene, TerrainMesh } from "../lib/terrain3d";

const ROUND = "grid h-9 w-9 shrink-0 place-items-center rounded-full border border-rule bg-panel text-ink shadow-sm";
/// Milliseconds of each frame the water may take.
const FRAME_BUDGET_MS = 10;

const reducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
  && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function Swatch({ rgb, label, alpha = 0.85 }: { rgb: number[]; label: string; alpha?: number }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span aria-hidden className="h-2.5 w-2.5 rounded-sm border border-rule" style={{ background: `rgba(${rgb.join(",")},${alpha})` }} />
      {label}
    </span>
  );
}

export default function StormCutaway({ mesh, boundary, grid, unit, marker, runoffM }: {
  mesh: TerrainMesh;
  boundary: unknown;
  grid: { rows?: number; cols?: number };
  unit: "F" | "C";
  marker: { u: number; v: number } | null;
  /// The storm's runoff depth, metres (stormRunoff.ts).
  runoffM: number;
}) {
  const t = useT();
  const still = useMemo(reducedMotion, []);
  const [play, dispatch] = useReducer(playback, still, startPlayback);
  const sim = useMemo(() => createStormSim(mesh, runoffM), [mesh, runoffM]);
  const [clock, setClock] = useState(0);
  const playing = useRef(play);
  playing.current = play;

  // A new storm replays (or, paused, is shown at the same hour).
  const firstSim = useRef(sim);
  useEffect(() => { if (sim !== firstSim.current) dispatch({ type: "inputs" }); }, [sim]);

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let shownHour = -1;
    let run = playing.current.run;
    const loop = (now: number) => {
      const elapsed = now - last;
      last = now;
      const p = playing.current;
      if (p.run !== run) { run = p.run; resetStormSim(sim); }
      const target = p.playing ? nextHour(stormHour(sim), elapsed) : p.hour;
      const done = advanceToHour(sim, target, { now: () => performance.now(), deadline: performance.now() + FRAME_BUDGET_MS });
      const at = stormHour(sim);
      if (p.playing) dispatch({ type: "reached", hour: at });
      // Repaint while the water moves; paused and caught up, the picture holds.
      // Asked for less motion, it is painted once the water is there.
      if (p.playing || (at !== shownHour && (done || !still))) {
        shownHour = at;
        setClock(now / 1000);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [sim, still]);

  // A new overlay each painted frame: the cutaway repaints its kept projection with it.
  const overlay = useCallback((scene: Scene) => waterLayer(sim, scene, clock), [sim, clock]);
  const hour = play.playing ? stormHour(sim) : play.hour;
  const phase = stormPhase(hour);

  return (
    <TerrainCutaway mesh={mesh} boundary={boundary} grid={grid} unit={unit} marker={marker}
      label={t("views.terrain.storm.cutaway")} overlay={overlay}>
      <div className="grid gap-1.5 border-t border-rule bg-panel/95 px-2 py-2" data-storm-playback="">
        <div className="flex items-center gap-2">
          <button aria-label={play.playing ? t("views.terrain.storm.pause") : t("views.terrain.storm.play")}
            title={play.playing ? t("views.terrain.storm.pause") : t("views.terrain.storm.play")}
            aria-pressed={play.playing} onClick={() => dispatch({ type: "toggle" })} className={ROUND}>
            {play.playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button aria-label={t("views.terrain.storm.replay")} title={t("views.terrain.storm.replay")}
            onClick={() => dispatch({ type: "replay" })} className={ROUND}>
            <Repeat size={15} />
          </button>
          <input type="range" aria-label={t("views.terrain.storm.timeline")} min={0} max={STORM_HOURS} step={0.25}
            value={hour} onChange={(e) => dispatch({ type: "scrub", hour: Number(e.target.value) })}
            className="min-w-0 flex-1 accent-[var(--color-frost)]" />
          <span className="w-[6.5rem] shrink-0 text-right font-mono text-[0.6875rem] text-ink" aria-live="off">
            {t("views.terrain.storm.hour", { h: Math.floor(hour) })}
            <span className="block text-[0.625rem] text-ink-soft">{t(`views.terrain.storm.${phase}`)}</span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-ink-soft">
          <Swatch rgb={SHEET_RGB} label={t("views.terrain.storm.sheet")} alpha={0.55} />
          <Swatch rgb={POND_RGB} label={t("views.terrain.storm.ponded")} />
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="grid h-2.5 w-3.5 place-items-center rounded-sm text-[0.625rem] font-bold leading-none"
              style={{ background: `rgb(${POND_RGB.join(",")})`, color: `rgb(${FLOW_RGB.join(",")})` }}>›</span>
            {t("views.terrain.storm.spilling")}
          </span>
        </div>
      </div>
    </TerrainCutaway>
  );
}
