// The soil by depth: one row per GlobalSoilMap band, one badge per figure.
//
// Every figure says where it came from under it — surveyed by the USDA,
// modelled by SoilGrids (with the model's 5–95% range), or the grower's own
// lab test with its date — because a modelled pH and a measured one look
// exactly alike once they are a number on a screen.

import type { SoilBand, SoilValue } from "../lib/mcp";
import { bulkDensity, soilBadge, soilDepth, soilSpan, textureWord } from "../lib/soilLine";
import { useUnits } from "./Units";
import { useT } from "../i18n";

const TONE: Record<string, string> = {
  surveyed: "text-ink-soft",
  modeled: "text-honey",
  measured: "text-growth",
};

function Cell({ v, shown, places = 1 }: { v: SoilValue<unknown>; shown: string; places?: number }) {
  const t = useT();
  return (
    <td className="px-2 py-1.5 align-top">
      <span className="figure block text-[0.8125rem]">{v.value == null ? t("ui.soilProfileCard.unknown") : shown}</span>
      <span className={`data block text-[0.5625rem] leading-tight ${TONE[v.source] ?? "text-ink-soft"}`}
        title={v.reason ?? undefined}>
        {v.value == null ? "" : soilBadge(v, places)}
      </span>
    </td>
  );
}

const fixed = (v: SoilValue, places: number) => (v.value == null ? "" : v.value.toFixed(places));

export default function SoilBands({ bands }: { bands: SoilBand[] }) {
  const t = useT();
  const { unit } = useUnits();
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[44rem] border-collapse text-left">
        <caption className="sr-only">{t("ui.soilBands.caption")}</caption>
        <thead>
          <tr className="border-b border-rule text-[0.65625rem] text-ink-soft">
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.depth")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.texture")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.sandSiltClay")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.ph")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.organicCarbon")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.bulkDensity")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.cec")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.fragments")}</th>
            <th className="px-2 py-1 font-normal">{t("ui.soilBands.awc")}</th>
          </tr>
        </thead>
        <tbody>
          {bands.map((b) => {
            const partial = b.covered_cm != null && b.covered_cm > 0 && b.covered_cm < b.bottom_cm - b.top_cm;
            return (
              <tr key={b.label} className="border-b border-rule/60">
                <th scope="row" className="data whitespace-nowrap px-2 py-1.5 align-top text-[0.75rem] font-normal"
                  title={partial ? t("ui.soilBands.partial", { depth: soilDepth(b.covered_cm ?? 0, unit) }) : undefined}>
                  {soilSpan(b.top_cm, b.bottom_cm, unit)}{partial ? "*" : ""}
                </th>
                <Cell v={b.texture_class} shown={b.texture_class.value ? textureWord(b.texture_class.value) : ""} />
                <Cell v={b.clay_pct}
                  shown={[b.sand_pct, b.silt_pct, b.clay_pct].map((v) => (v.value == null ? "—" : Math.round(v.value))).join(" / ")}
                  places={0} />
                <Cell v={b.ph_h2o} shown={fixed(b.ph_h2o, 1)} />
                <Cell v={b.organic_carbon_pct} shown={fixed(b.organic_carbon_pct, 2)} places={2} />
                <Cell v={b.bulk_density} shown={b.bulk_density.value == null ? "" : bulkDensity(b.bulk_density.value, unit)} places={2} />
                <Cell v={b.cec} shown={fixed(b.cec, 1)} />
                <Cell v={b.coarse_fragments_pct} shown={fixed(b.coarse_fragments_pct, 0)} places={0} />
                <Cell v={b.awc} shown={fixed(b.awc, 2)} places={2} />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
