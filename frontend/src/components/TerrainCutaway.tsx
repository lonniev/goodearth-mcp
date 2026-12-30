// The 3D cutaway of a plot: drag to turn, pinch, scroll or the buttons to
// zoom, a vertical-exaggeration choice, and a reset. The drawing is
// lib/terrain3d.ts; this measures the canvas and handles the pointer. Storm
// paints its water on the same block through `overlay` and puts its playback
// bar under it through `children`. A full-screen button pops the whole frame
// out over the page (lib/cutawayPopout.ts) — the same canvas, camera and
// playback, only resized — so it works the same on iPad Safari, iPhone and
// desktop without the Fullscreen API.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { useT } from "../i18n";
import {
  buildScene, contourStep, defaultCamera, EXAGGERATIONS, LEGEND_STOPS, orbit, paintBlock, prepare, render, zoomBy,
  type Camera, type Scene, type SceneLayer, type TerrainMesh,
} from "../lib/terrain3d";
import { meshOutline } from "../lib/terrainOutline";
import { showElevation } from "../lib/terrainUi";
import { closesPopout } from "../lib/cutawayPopout";
import { ICON } from "./ui";

const ROUND = "grid h-9 w-9 place-items-center rounded-full border border-rule bg-panel/90 text-ink shadow-sm";

export default function TerrainCutaway({ mesh, boundary, grid, unit, marker, label, overlay, children }: {
  mesh: TerrainMesh;
  /// The plot as saved (GeoJSON polygon or pin): the block is cut along it.
  boundary: unknown;
  /// The full lidar grid the mesh was coarsened from, which spans the plot's box.
  grid: { rows?: number; cols?: number };
  unit: "F" | "C";
  /// The chosen low spot, in mesh-cell units, or null.
  marker: { u: number; v: number } | null;
  /// What the canvas says to a screen reader, when not the plain cutaway's words.
  label?: string;
  /// Painted with the block; a new one repaints it.
  overlay?: (scene: Scene) => SceneLayer;
  /// Shown under the canvas, inside the frame.
  children?: ReactNode;
}) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const popButton = useRef<HTMLButtonElement>(null);
  const [cam, setCam] = useState<Camera>(() => defaultCamera(mesh));
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [popped, setPopped] = useState(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());

  useEffect(() => { setCam(defaultCamera(mesh)); }, [mesh]);

  // Popped out: the page behind holds still, Escape comes back, and focus
  // stays on the full-screen button as it moves between the two places.
  useEffect(() => {
    if (!popped) return;
    const body = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const esc = (e: globalThis.KeyboardEvent) => { if (closesPopout(e.key)) setPopped(false); };
    document.addEventListener("keydown", esc);
    popButton.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = body;
      document.removeEventListener("keydown", esc);
      popButton.current?.focus({ preventScroll: true });
    };
  }, [popped]);

  const lo = mesh.min_m, hi = mesh.max_m;
  // Without a boundary or the grid's size, the block is drawn from whole cells.
  const outline = useMemo(() => meshOutline(boundary, { rows: grid.rows, cols: grid.cols }, mesh.step), [boundary, grid.rows, grid.cols, mesh.step]);
  const scene = useMemo(
    () => buildScene(mesh, cam.exaggeration, contourStep((hi ?? 0) - (lo ?? 0), unit), outline),
    [mesh, outline, cam.exaggeration, unit, lo, hi],
  );

  // Follow the canvas's size on screen; draw at the device's pixel density.
  // Popping out moves the frame, so it is measured again then too.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [popped]);

  // The block projected once per camera and size; an overlay repaints from it.
  const prepared = useMemo(() => {
    if (!size.w || !size.h) return null;
    const dpr = Math.min(3, typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
    return prepare(scene, cam, size.w, size.h, dpr);
  }, [scene, cam, size]);

  // With an overlay, the block is painted once per camera and copied under it each frame.
  const layered = !!overlay;
  const kept = useMemo(() => {
    if (!prepared || !layered || typeof document === "undefined") return null;
    const pic = document.createElement("canvas");
    pic.width = Math.round(prepared.width * prepared.dpr);
    pic.height = Math.round(prepared.height * prepared.dpr);
    const ctx = pic.getContext("2d");
    if (!ctx) return null;
    paintBlock(ctx, prepared);
    return pic;
  }, [prepared, layered]);

  useEffect(() => {
    const el = canvas.current;
    if (!el || !prepared) return;
    const raf = requestAnimationFrame(() => {
      const { width, height, dpr } = prepared;
      if (el.width !== Math.round(width * dpr)) el.width = Math.round(width * dpr);
      if (el.height !== Math.round(height * dpr)) el.height = Math.round(height * dpr);
      const ctx = el.getContext("2d");
      if (ctx) render(ctx, prepared, marker, overlay?.(prepared.scene), kept);
    });
    return () => cancelAnimationFrame(raf);
  }, [prepared, marker, overlay, kept]);

  // The wheel zooms the block, not the page (React's wheel handler cannot stop the scroll).
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      setCam((c) => zoomBy(c, Math.exp(-e.deltaY * 0.0015)));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  const down = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    const all = pointers.current;
    const was = all.get(e.pointerId);
    if (!was) return;
    if (all.size === 1) {
      setCam((c) => orbit(c, e.clientX - was.x, e.clientY - was.y));
    } else if (all.size === 2) {
      const other = [...all.entries()].find(([id]) => id !== e.pointerId)![1];
      const before = Math.hypot(was.x - other.x, was.y - other.y);
      const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      if (before > 0) setCam((c) => zoomBy(c, after / before));
    }
    all.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const up = (e: PointerEvent<HTMLCanvasElement>) => { pointers.current.delete(e.pointerId); };
  const key = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const step: Record<string, () => Camera> = {
      ArrowLeft: () => orbit(cam, -20, 0), ArrowRight: () => orbit(cam, 20, 0),
      ArrowUp: () => orbit(cam, 0, 15), ArrowDown: () => orbit(cam, 0, -15),
      "+": () => zoomBy(cam, 1.2), "=": () => zoomBy(cam, 1.2), "-": () => zoomBy(cam, 1 / 1.2),
    };
    const next = step[e.key];
    if (next) { e.preventDefault(); setCam(next()); }
  };

  const popLabel = popped ? t("ui.fullscreenButton.exit") : t("ui.fullscreenButton.enter");
  const view = (
    <div data-cutaway-frame="" data-popped={popped ? "" : undefined}
      role={popped ? "dialog" : undefined} aria-modal={popped || undefined} aria-label={popped ? (label ?? t("views.terrain.cutaway")) : undefined}
      className={popped
        ? "fixed inset-0 z-[1100] flex flex-col overflow-hidden bg-[radial-gradient(ellipse_at_top,#ffffff,#efe7dc)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
        : "overflow-hidden rounded-md border border-rule bg-[radial-gradient(ellipse_at_top,#ffffff,#efe7dc)]"}>
      <div className={popped ? "relative min-h-0 flex-1" : "relative"}>
        <canvas ref={canvas} role="img" tabIndex={0} aria-label={label ?? t("views.terrain.cutaway")}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key}
          className={`block w-full cursor-grab touch-none select-none outline-none active:cursor-grabbing ${popped
            ? "h-full"
            : "h-[clamp(14rem,44vh,30rem)]"}`}
          data-terrain-cutaway="" />
        <div role="group" aria-label={t("views.terrain.exaggeration")} title={t("views.terrain.exaggeration")}
          className="absolute right-2 top-2 flex items-center gap-0.5 rounded-full border border-rule bg-panel/90 p-0.5 shadow-sm">
          <span aria-hidden className="px-1.5 font-mono text-[0.6875rem] text-ink-soft">↕</span>
          {EXAGGERATIONS.map((x) => (
            <button key={x} aria-pressed={cam.exaggeration === x} onClick={() => setCam((c) => ({ ...c, exaggeration: x }))}
              className={`min-h-8 min-w-8 rounded-full px-1.5 font-mono text-[0.71875rem] ${cam.exaggeration === x ? "bg-ink text-paper" : "text-ink-soft"}`}>
              {x}×
            </button>
          ))}
        </div>
        <div className="absolute bottom-2 right-2 flex gap-1.5">
          <button aria-label={t("views.terrain.zoomIn")} title={t("views.terrain.zoomIn")} onClick={() => setCam((c) => zoomBy(c, 1.25))} className={ROUND}><Plus size={16} /></button>
          <button aria-label={t("views.terrain.zoomOut")} title={t("views.terrain.zoomOut")} onClick={() => setCam((c) => zoomBy(c, 0.8))} className={ROUND}><Minus size={16} /></button>
          <button aria-label={t("views.terrain.resetView")} title={t("views.terrain.resetView")} onClick={() => setCam(defaultCamera(mesh))} className={ROUND}><RotateCcw size={15} /></button>
          <button ref={popButton} aria-label={popLabel} title={popLabel} aria-pressed={popped}
            onClick={() => setPopped((p) => !p)} className={ROUND} data-cutaway-popout="">
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true">
              <path d={popped ? ICON.collapse : ICON.expand} />
            </svg>
          </button>
        </div>
        {lo != null && hi != null && (
          <div className="absolute bottom-2 left-2 flex items-center gap-1.5 rounded-full border border-rule bg-panel/90 px-2.5 py-1 font-mono text-[0.6875rem] text-ink shadow-sm">
            <span>{showElevation(lo, unit)}</span>
            <span aria-hidden className="h-2 w-16 rounded-full" style={{ background: `linear-gradient(90deg, ${LEGEND_STOPS.join(", ")})` }} />
            <span>{showElevation(hi, unit)}</span>
          </div>
        )}
      </div>
      {children}
    </div>
  );
  // Moved to the body while popped out, so no scrolling or clipped ancestor
  // can hold it; React keeps the same canvas, camera and playback.
  return popped ? createPortal(view, document.body) : view;
}
