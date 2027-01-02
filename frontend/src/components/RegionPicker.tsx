// Active-region picker. Switching re-scopes the whole app, so it sits in the
// top bar beside the sat chip rather than inside any one view.

import { saveBlock } from "../lib/saveBlock";
import { useUnits } from "./Units";
import { useEffect, useRef, useState } from "react";
import FolderTree from "./FolderTree";
import { tour } from "../lib/tour/targets";
import { matching, revealPlot, ungrouped } from "../lib/plotGroups";
import { readOpenGroups, writeOpenGroups } from "../lib/openGroups";
import {
  deleteRegion, EXAMPLE_ID, listRegions, parsePastedGeoJSON, pinRegion,
  type SavedRegion,
} from "../lib/regions";
import { useT } from "../i18n";
import FaultText from "./FaultText";

export default function RegionPicker({
  active, onPick,
}: {
  active: SavedRegion;
  onPick: (r: SavedRegion) => void;
}) {
  const u = useUnits();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState<"pin" | "poly" | null>(null);
  const [regions, setRegions] = useState<SavedRegion[]>(() => listRegions());

  /// Re-read the list, because a block can be saved from OUTSIDE this
  /// component and this held a snapshot taken when it mounted.
  ///
  /// `AppShell` mounts once, so the snapshot was taken at first paint — before
  /// the server's blocks arrive, and before a first-run grower saves the block
  /// proposed around them. Both wrote to the store and neither could tell this
  /// list about it, so the dropdown went on offering the worked example alone
  /// while the bar above it named the ground they had just drawn.
  ///
  /// Two moments are enough to catch every writer: the active block changing
  /// (which is what `pickRegion` and the server sync both do) and the dropdown
  /// being opened (which is the only time the list is read).
  useEffect(() => { setRegions(listRegions()); }, [active.id, open]);
  /// The folders open here are the ones open on My Plots, with every folder
  /// holding the plot being worked opened too, so it is in sight.
  const [folders, setFolders] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (open) setFolders(revealPlot(readOpenGroups(), active));
    else setQuery("");
  }, [open, active]);
  const [err, setErr] = useState("");
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) { setOpen(false); setAdding(null); setErr(""); }
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  const [saving, setSaving] = useState(false);

  /// Ground goes to the RECORD first. Saving only to this browser is the state
  /// that lost a block: the server then reported the patron had none, and the
  /// cache was cleared to match. See `saveBlock`.
  async function commit(result: SavedRegion | string) {
    if (typeof result === "string") { setErr(result); return; }
    setSaving(true); setErr("");
    try {
      const saved = await saveBlock(result);
      setRegions(listRegions());
      onPick(saved);
      setAdding(null); setOpen(false);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const detail = active.id === EXAMPLE_ID
    // Said in the one place a reader always sees, because the example is
    // otherwise indistinguishable from ground they drew.
    ? t("ui.regionPicker.workedExample")
    : active.sampleCount
      ? (active.areaHa
          ? t("ui.regionPicker.areaSamples", { ha: active.areaHa.toFixed(1), n: active.sampleCount })
          : t("ui.regionPicker.samples", { n: active.sampleCount }))
      : t("ui.regionPicker.notMeasured");

  /// One plot to pick, with its groups when it is listed outside its folders.
  function row(r: SavedRegion, withGroups: boolean) {
    return (
      <div className="flex items-center">
        <button
          role="option"
          aria-selected={r.id === active.id}
          onClick={() => { onPick(r); setOpen(false); }}
          className={`min-h-11 flex-1 truncate rounded px-2 text-left text-[0.8125rem] active:bg-band ${
            r.id === active.id ? "font-semibold" : ""
          }`}
        >
          {r.name}
          {r.id === EXAMPLE_ID && (
            <span className="ml-2 rounded-full bg-band px-1.5 py-0.5 text-[0.625rem] font-semibold text-ink-soft">
              {t("ui.regionPicker.example")}
            </span>
          )}
          <span className="data ml-2 text-[0.625rem] text-ink-soft">
            {withGroups && r.groups?.length ? r.groups.join(" · ")
              : "lat" in r.region ? t("ui.regionPicker.pin", { m: r.region.radius_m }) : t("ui.regionPicker.polygon")}
          </span>
        </button>
        {r.id !== EXAMPLE_ID && (
          <button
            onClick={() => setRegions(deleteRegion(r.id))}
            aria-label={t("ui.regionPicker.forget", { name: r.name })}
            className="flex h-11 w-11 items-center justify-center text-[1.125rem] text-ink-soft active:text-clay"
          >
            ×
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="relative" ref={box}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        {...tour("shell.plot")}
        className="flex min-h-11 items-center gap-2 rounded-md border-[1.5px] border-ink bg-panel px-3 text-[0.84375rem] font-semibold"
      >
        {active.name}
        <small className="data text-[0.65625rem] font-normal text-ink-soft">{detail}</small>
        <span className="text-[0.625rem] text-ink-soft">▼</span>
      </button>

      {/* Above Leaflet: its panes sit at 400 and its controls at 1000, and
          the maps on My Plots and the Almanac begin right under this bar. */}
      {open && (
        <div className="absolute left-0 top-full z-[1100] mt-1.5 w-[min(22rem,calc(100vw-2rem))] rounded-md border border-rule bg-panel p-2 shadow-lg">
          <div className="eyebrow px-2 pb-1">{t("ui.regionPicker.yourGround")}</div>
          {regions.length > 7 && (
            <input value={query} onChange={(e) => setQuery(e.target.value)} type="search"
              placeholder={t("ui.regionPicker.find")} aria-label={t("ui.regionPicker.find")}
              className="mb-1 min-h-11 w-full rounded border border-rule bg-white px-2 text-[1rem] text-ink focus:border-honey focus:outline-none" />
          )}
          <div role="listbox" className="max-h-80 overflow-auto overscroll-contain">
            {query.trim() ? (
              <ul>{matching(regions, query).map((r) => <li key={r.id}>{row(r, true)}</li>)}</ul>
            ) : (
              <>
                <FolderTree plots={regions.filter((r) => r.id !== EXAMPLE_ID)} stacked
                  open={folders} onOpen={(next) => setFolders(writeOpenGroups(next))}
                  plot={(r) => row(r, false)} />
                <ul>{ungrouped(regions).map((r) => <li key={r.id}>{row(r, false)}</li>)}</ul>
              </>
            )}
          </div>

          <div className="mt-2 flex gap-2 border-t border-rule pt-2">
            <button onClick={() => { setAdding("pin"); setErr(""); }}
              className="min-h-11 flex-1 rounded border-[1.5px] border-ink px-3 text-[0.78125rem] font-semibold active:bg-ink active:text-paper">
              {t("ui.regionPicker.addPin")}
            </button>
            <button onClick={() => { setAdding("poly"); setErr(""); }}
              className="min-h-11 flex-1 rounded border-[1.5px] border-ink px-3 text-[0.78125rem] font-semibold active:bg-ink active:text-paper">
              {t("ui.regionPicker.pastePolygon")}
            </button>
          </div>

          {adding === "pin" && (
            <form
              className="mt-2 space-y-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void commit(pinRegion(
                  String(f.get("name") ?? ""),
                  Number(f.get("lat")), Number(f.get("lon")), Number(f.get("r")),
                  f.get("base") ? u.toF(Number(f.get("base"))) : 50,
                ));
              }}
            >
              <Field name="name" label={t("ui.regionPicker.name")} placeholder={t("ui.regionPicker.namePlaceholder")} />
              <div className="flex gap-1.5">
                <Field name="lat" label={t("ui.regionPicker.latitude")} placeholder="44.48" />
                <Field name="lon" label={t("ui.regionPicker.longitude")} placeholder="-73.21" />
              </div>
              <div className="flex gap-1.5">
                <Field name="r" label={t("ui.regionPicker.radius")} placeholder="800" />
                <Field name="base" label={t("ui.regionPicker.base", { unit: u.tempUnit })}
                  placeholder={String(Math.round(u.temp(50)))} />
              </div>
              <button disabled={saving}
                className="min-h-11 w-full rounded bg-ink text-[0.8125rem] font-semibold text-paper disabled:opacity-40">
                {saving ? t("ui.regionPicker.saving") : t("ui.regionPicker.saveBlock")}</button>
            </form>
          )}

          {adding === "poly" && (
            <form
              className="mt-2 space-y-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void commit(parsePastedGeoJSON(
                  String(f.get("json") ?? ""), String(f.get("name") ?? ""),
                  f.get("base") ? u.toF(Number(f.get("base"))) : 50,
                ));
              }}
            >
              <Field name="name" label={t("ui.regionPicker.name")} placeholder={t("ui.regionPicker.namePlaceholder")} />
              <label className="block text-[0.6875rem] text-ink-soft">
                {t("ui.regionPicker.geojson")}
                <textarea name="json" rows={4}
                  placeholder='{"type":"Polygon","coordinates":[[[-73.24,44.44], …]]}'
                  className="data mt-0.5 w-full rounded border border-rule bg-white px-2 py-2 text-[1rem] focus:border-honey focus:outline-none" />
              </label>
              <Field name="base" label={t("ui.regionPicker.base", { unit: u.tempUnit })}
                  placeholder={String(Math.round(u.temp(50)))} />
              <button disabled={saving}
                className="min-h-11 w-full rounded bg-ink text-[0.8125rem] font-semibold text-paper disabled:opacity-40">
                {saving ? t("ui.regionPicker.saving") : t("ui.regionPicker.saveBlock")}</button>
            </form>
          )}

          {err && <div className="mt-2 rounded border border-clay/30 bg-clay/10 p-2 text-[0.71875rem] text-clay"><FaultText>{err}</FaultText></div>}
        </div>
      )}
    </div>
  );
}

function Field({ name, label, placeholder }: { name: string; label: string; placeholder: string }) {
  return (
    <label className="block flex-1 text-[0.6875rem] text-ink-soft">
      {label}
      <input name={name} placeholder={placeholder}
        className="mt-0.5 min-h-11 w-full rounded border border-rule bg-white px-2 text-[1rem] text-ink focus:border-honey focus:outline-none" />
    </label>
  );
}
