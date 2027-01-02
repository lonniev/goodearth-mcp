// A lab soil test, typed in from the report.
//
// Only the figures a grower has: the day, how deep the core went, and any of
// pH, organic matter, P, K, CEC and nitrate. The server checks each against an
// honest range and says which one it refused, so this checks only that what
// was typed is a number. Depth is entered in the reader's unit and sent in cm.

import { useState } from "react";
import { recordSoilTest } from "../lib/mcp";
import { FIGURES, readTest, type Figure } from "../lib/soilTest";
import { forgetSoil } from "../lib/pageLoads";
import QuantityField from "./QuantityField";
import { CELL, Field } from "./ui";
import { useUnits } from "./Units";
import { useT } from "../i18n";
import FaultText from "./FaultText";

const today = () => new Date().toISOString().slice(0, 10);

export default function SoilTestForm({ block }: { block: string }) {
  const t = useT();
  const { unit } = useUnits();
  const [day, setDay] = useState(today());
  const [depth, setDepth] = useState("");
  const [depthUnit, setDepthUnit] = useState(unit === "F" ? "in" : "cm");
  const [figures, setFigures] = useState<Partial<Record<Figure, string>>>({});
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [problem, setProblem] = useState("");

  async function record() {
    const test = readTest(t, day, depth, depthUnit, figures);
    setSaid("");
    if (typeof test === "string") { setProblem(test); return; }
    setProblem(""); setBusy(true);
    try {
      const r = await recordSoilTest(block, test);
      forgetSoil(block);
      setSaid(t("ui.soilTestForm.recorded", { bands: r.bands_covered.join(", ") }));
      setFigures({}); setDepth("");
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2">
      <p className="data text-[0.65625rem] text-ink-soft">{t("ui.soilTestForm.hint")}</p>
      <div className="mt-1.5 flex flex-wrap gap-2">
        <Field label={t("ui.soilTestForm.testedOn")} htmlFor={`soil-day-${block}`} width="w-40">
          <input id={`soil-day-${block}`} type="date" value={day} max={today()}
            onChange={(e) => setDay(e.target.value)} className={`mt-0.5 min-h-11 ${CELL}`} />
        </Field>
        <QuantityField id={`soil-depth-${block}`} label={t("ui.soilTestForm.depth")} width="w-40"
          amount={depth} unit={depthUnit} units={["cm", "in"]} placeholder="15" unitPlaceholder="cm"
          onAmount={setDepth} onUnit={setDepthUnit} />
        {FIGURES.map(([key, label]) => (
          <Field key={key} label={t(label)} htmlFor={`soil-${key}-${block}`} width="w-28">
            <input id={`soil-${key}-${block}`} inputMode="decimal" value={figures[key] ?? ""}
              onChange={(e) => setFigures({ ...figures, [key]: e.target.value })}
              className={`mt-0.5 min-h-11 ${CELL}`} />
          </Field>
        ))}
      </div>
      <button onClick={() => void record()} disabled={busy}
        className="mt-2 min-h-11 rounded-full border border-ink bg-ink px-4 text-[0.78125rem] font-medium text-paper disabled:opacity-40">
        {busy ? t("ui.soilTestForm.recording") : t("ui.soilTestForm.record")}
      </button>
      {said && <p className="mt-1.5 text-[0.78125rem] text-growth">{said}</p>}
      {problem && <p className="mt-1.5 text-[0.78125rem] text-clay"><FaultText>{problem}</FaultText></p>}
    </div>
  );
}
