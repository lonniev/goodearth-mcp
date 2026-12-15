// A lab soil test as typed into the plot editor, read into what the server takes.
//
// Only that each figure is a number is checked here. The server holds the
// honest ranges (pH 3–11 and so on) and names the one it refuses, so they are
// said once, where they are enforced. Depth is typed in the reader's unit and
// always sent in centimetres.

import type { SoilTestInput } from "./mcp.ts";
import type { MessageKey } from "../i18n/en.ts";
import type { Translate } from "../i18n/index.ts";

export const FIGURES = [
  ["ph", "ui.soilTestForm.ph"],
  ["om_pct", "ui.soilTestForm.om"],
  ["p_ppm", "ui.soilTestForm.p"],
  ["k_ppm", "ui.soilTestForm.k"],
  ["cec", "ui.soilTestForm.cec"],
  ["nitrate_ppm", "ui.soilTestForm.nitrate"],
] as const satisfies readonly (readonly [keyof SoilTestInput, MessageKey])[];

export type Figure = (typeof FIGURES)[number][0];

/// The test as the server takes it, or the reason it is not one yet.
export function readTest(
  t: Translate, day: string, depth: string, depthUnit: string, figures: Partial<Record<Figure, string>>,
): SoilTestInput | string {
  if (!day) return t("ui.soilTestForm.needsDate");
  const d = Number(depth.replace(",", "."));
  if (!depth.trim() || !Number.isFinite(d) || d <= 0) return t("ui.soilTestForm.needsDepth");
  const test: SoilTestInput = { tested_on: day, depth_cm: /^in/i.test(depthUnit.trim()) ? d * 2.54 : d };
  for (const [key, label] of FIGURES) {
    const raw = (figures[key] ?? "").trim();
    if (!raw) continue;
    const n = Number(raw.replace(",", "."));
    if (!Number.isFinite(n)) return t("ui.soilTestForm.notNumber", { field: t(label) });
    test[key] = n;
  }
  if (FIGURES.every(([key]) => test[key] == null)) return t("ui.soilTestForm.needsResult");
  return test;
}

