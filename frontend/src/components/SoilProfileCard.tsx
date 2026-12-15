// The soil under the plot: one line to read, a few facts, and the bands below.
//
// The line comes first because it is the answer ("moderately well drained
// clay, moderately acid, holds about 106 mm of water in the root zone"). The
// facts that hold for the whole column sit under it. The six depth bands are
// folded away: most visits want the line, and the table is there for the
// grower who wants the figures.

import { useState } from "react";
import type { SoilProfileResult } from "../lib/mcp";
import { drainageWord, soilDepth, soilLine, soilWater } from "../lib/soilLine";
import SoilBands from "./SoilBands";
import Term from "./Term";
import { useUnits } from "./Units";
import { useT } from "../i18n";

function Fact({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="leading-tight">
      <span className="block text-[0.6875rem] text-ink-soft">{label}</span>
      <b className="figure block text-[0.9375rem] font-semibold">{children}</b>
    </span>
  );
}

export default function SoilProfileCard({ data }: { data: SoilProfileResult }) {
  const t = useT();
  const { unit } = useUnits();
  const [open, setOpen] = useState(false);
  const col = data.column;
  const none = t("ui.soilProfileCard.unknown");
  const restrictive = col.restrictive_depth_cm.value != null
    ? t("ui.soilProfileCard.restrictiveAt", {
        kind: col.restrictive_kind.value ?? "", depth: soilDepth(col.restrictive_depth_cm.value, unit),
      })
    : col.restrictive_depth_cm.reason === "none_recorded" ? t("ui.soilProfileCard.noneRecorded") : none;
  const lab = col.lab
    ? (["p_ppm", "k_ppm", "nitrate_ppm"] as const)
        .filter((k) => col.lab?.[k].value != null)
        .map((k) => `${k.split("_")[0].toUpperCase()} ${col.lab?.[k].value}${col.lab?.[k].stale ? ` (${t("ui.soilProfileCard.stale")})` : ""}`)
    : [];

  return (
    <div className="mb-3 rounded-md border border-rule bg-panel px-3 pt-2.5 pb-3">
      <p className="mb-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[0.78125rem] text-ink-soft">
        <span>{soilLine(data, unit)}</span>
        <Term of="awc" />
      </p>

      {data.bands.length > 0 && (data.coverage !== "none") && (
        <div className="flex flex-wrap gap-x-6 gap-y-2.5">
          {col.component?.name && (
            <Fact label={t("ui.soilProfileCard.component")}>
              {col.component.pct != null
                ? t("ui.soilProfileCard.componentPct", { name: col.component.name, pct: Math.round(col.component.pct) })
                : col.component.name}
            </Fact>
          )}
          <Fact label={t("ui.soilProfileCard.drainage")}>
            {col.drainage_class.value ? drainageWord(col.drainage_class.value) : none}
          </Fact>
          <Fact label={<>{t("ui.soilProfileCard.hydrologicGroup")}<Term of="hydrologic_group" /></>}>
            {col.hydrologic_group.value ?? none}
          </Fact>
          <Fact label={t("ui.soilProfileCard.restrictive")}>{restrictive}</Fact>
          <Fact label={t("ui.soilProfileCard.rootZone")}>
            {col.awc_root_zone_mm.value != null ? soilWater(col.awc_root_zone_mm.value, unit) : none}
          </Fact>
        </div>
      )}

      {lab.length > 0 && (
        <p className="data mt-2 text-[0.6875rem] text-growth">{t("ui.soilProfileCard.lab", { figures: lab.join(" · ") })}</p>
      )}

      {data.bands.some((b) => b.texture_class.value != null || b.ph_h2o.value != null) && (
        <details className="mt-2.5" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
          <summary className="min-h-9 cursor-pointer text-[0.75rem] text-ink-soft">{t("ui.soilProfileCard.showBands")}</summary>
          {open && <div className="mt-1.5"><SoilBands bands={data.bands} /></div>}
        </details>
      )}
    </div>
  );
}
