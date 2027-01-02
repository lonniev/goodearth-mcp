// Rename a plot, and set the other names it answers to.
//
// An alias is only needed for a name that shares no words with the saved one:
// "North Farm" already finds "North Farm (east parcel)". The hint says so,
// because a grower who does not know that will fill the list with fragments.

import { useState, type ReactNode } from "react";
import { CELL, ICON, IconButton, RowActions } from "./ui";
import { cleanAliases, withAlias } from "../lib/aliases";
import { saveBlock } from "../lib/saveBlock";
import { permalink } from "../lib/route";
import { toClipboard } from "./Share";
import PlotStation from "./PlotStation";
import { listRegions, type SavedRegion } from "../lib/regions";
import { allGroups, cleanPath, withGroup } from "../lib/plotGroups";
import { useT } from "../i18n";
import FaultText from "./FaultText";

export default function PlotEditor({ plot, tools, onDone }: {
  plot: SavedRegion;
  /// The page's own acts on this plot, beside its link.
  tools?: ReactNode;
  /// The saved plot, or null when the grower cancelled.
  onDone: (saved: SavedRegion | null) => void;
}) {
  const t = useT();
  const [name, setName] = useState(plot.name);
  const [aliases, setAliases] = useState<string[]>(plot.aliases ?? []);
  const [entry, setEntry] = useState("");
  const [groups, setGroups] = useState<string[]>(plot.groups ?? []);
  const [groupEntry, setGroupEntry] = useState("");
  /// Every group the grower already uses, offered as a tap.
  const known = allGroups(listRegions()).filter((g) => !groups.includes(g));

  function addGroup(path: string) {
    const g = cleanPath(path);
    if (g) setGroups(withGroup(groups, g, true));
    setGroupEntry("");
  }
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  const [linked, setLinked] = useState(false);
  async function copyLink() {
    const url = permalink(window.location.origin + window.location.pathname, "plots", plot.id);
    if (!await toClipboard(url, t("ui.share.whatLink", { title: plot.name }))) return;
    setLinked(true);
    setTimeout(() => setLinked(false), 1600);
  }

  function add() {
    setAliases(withAlias(aliases, entry, name));
    setEntry("");
  }

  async function commit() {
    const n = name.trim();
    if (!n) { setErr(t("ui.plotEditor.needsName")); return; }
    // A name typed but not yet added is one the grower meant to keep.
    const final = cleanAliases(entry.trim() ? [...aliases, entry] : aliases, n);
    const typed = cleanPath(groupEntry);
    const finalGroups = typed ? withGroup(groups, typed, true) : groups;
    setSaving(true); setErr("");
    try {
      onDone(await saveBlock({ ...plot, name: n, aliases: final, groups: finalGroups }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const keys = (e: React.KeyboardEvent, enter: () => void) => {
    if (e.key === "Enter") { e.preventDefault(); enter(); }
    if (e.key === "Escape") onDone(null);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-end gap-1">
        <label className="min-w-[14rem] flex-1 text-[0.6875rem] text-ink-soft">
          {t("ui.plotEditor.name")}
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => keys(e, () => void commit())}
            className={`mt-0.5 min-h-11 ${CELL}`} />
        </label>
        <div className="flex items-center gap-1.5 self-end">
          <IconButton path={linked ? ICON.done : ICON.link} label={t("ui.plotEditor.copyLink", { name: plot.name })} tone="quiet" hideLabel
            tour="plots.link" onClick={() => void copyLink()} />
          {tools}
          <RowActions onCommit={() => void commit()} onCancel={() => onDone(null)} saving={saving} what={name || t("ui.plotEditor.plot")} />
        </div>
      </div>

      <p className="mt-2.5 text-[0.6875rem] text-ink-soft">{t("ui.plotEditor.alsoCalled")}</p>
      {aliases.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-1.5">
          {aliases.map((a) => (
            <li key={a} className="flex items-center rounded-full bg-band pl-3 text-[0.78125rem]">
              {a}
              <button onClick={() => setAliases(aliases.filter((x) => x !== a))}
                aria-label={t("ui.plotEditor.remove", { name: a })}
                className="inline-flex h-9 w-9 items-center justify-center text-ink-soft active:text-clay">×</button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        <input value={entry} onChange={(e) => setEntry(e.target.value)}
          onKeyDown={(e) => keys(e, add)}
          placeholder={t("ui.plotEditor.anotherName")}
          className={`min-h-11 flex-1 ${CELL}`} />
        <IconButton path={ICON.add} label={t("ui.plotEditor.addName")} tone="quiet" hideLabel onClick={add} disabled={!entry.trim()} />
      </div>
      <p className="data mt-1.5 text-[0.65625rem] text-ink-soft">
        {t("ui.plotEditor.aliasHint")}
      </p>

      <PlotStation block={plot.id} />

      <p className="mt-3 text-[0.6875rem] text-ink-soft">{t("ui.plotEditor.groups")}</p>
      {groups.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-1.5">
          {groups.map((g) => (
            <li key={g} className="flex items-center rounded-full bg-band pl-3 text-[0.78125rem]">
              {g}
              <button onClick={() => setGroups(groups.filter((x) => x !== g))}
                aria-label={t("ui.plotEditor.takeOutOf", { group: g })}
                className="inline-flex h-9 w-9 items-center justify-center text-ink-soft active:text-clay">×</button>
            </li>
          ))}
        </ul>
      )}
      {known.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-1.5">
          {known.map((g) => (
            <li key={g}>
              <button onClick={() => addGroup(g)}
                className="min-h-9 rounded-full border border-dashed border-rule px-3 text-[0.75rem] text-ink-soft active:bg-band">
                + {g}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        <input value={groupEntry} onChange={(e) => setGroupEntry(e.target.value)}
          onKeyDown={(e) => keys(e, () => addGroup(groupEntry))}
          placeholder={t("ui.plotEditor.groupPlaceholder")}
          className={`min-h-11 flex-1 ${CELL}`} />
        <IconButton path={ICON.add} label={t("ui.plotEditor.addGroup")} tone="quiet" hideLabel
          onClick={() => addGroup(groupEntry)} disabled={!cleanPath(groupEntry)} />
      </div>
      <p className="data mt-1.5 text-[0.65625rem] text-ink-soft">
        {t("ui.plotEditor.slashHint")}
      </p>
      {err && <p className="mt-1.5 text-[0.78125rem] text-clay"><FaultText>{err}</FaultText></p>}
    </div>
  );
}
