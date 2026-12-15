// One line under a weather answer, when the plot's kept soil profile adds to it.
//
// "Adjusted for your soil" only where the soil changed what the answer says
// (the water bucket). Where it only explains — wet spells lasting longer on
// slow-draining ground — it is a plain note. Nothing shows when no profile is
// kept: the answer is the weather's alone, as it always was.

import type { SoilAddition } from "../lib/mcp";
import { useT } from "../i18n";

export default function SoilNote({ data, kind }: { data: SoilAddition; kind: "water" | "disease" | "sowing" }) {
  const t = useT();
  const soil = data.soil;
  if (!soil?.used) return null;
  let line = "";
  if (kind === "water" && data.soil_adjusted && soil.pct_full != null) {
    line = soil.days_to_empty != null
      ? t("ui.soilNote.water", { pct: soil.pct_full, days: soil.days_to_empty })
      : t("ui.soilNote.waterNoDays", { pct: soil.pct_full });
  } else if (kind === "disease" && soil.note) {
    line = t("ui.soilNote.disease");
  } else if (kind === "sowing" && soil.caution) {
    line = t("ui.soilNote.sowing");
  }
  if (!line) return null;
  return (
    <p className="data mt-1.5 text-[0.6875rem] text-ink-soft">
      {data.soil_adjusted && (
        <span className="mr-1.5 rounded-full bg-band px-2 py-0.5 text-[0.625rem] text-ink">{t("ui.soilNote.adjusted")}</span>
      )}
      {line}
    </p>
  );
}
