// The soil card's one line, and the units every soil figure is shown in.
//
// "Moderately well drained clay, moderately acid, holds about 106 mm of water
// in the root zone." The drainage and the texture first, because they are
// what the ground IS and they do not change; the pH second, because it is the
// figure a grower acts on; the water last, because it is what the next dry
// spell will draw on.
//
// The wire is metric end to end — cm of depth, mm of water, g/cm³ — and the
// record never depends on the toggle. These convert on the way to the screen.

import type { SoilBand, SoilProfileResult, SoilValue } from "./mcp.ts";
import type { Unit } from "./units.ts";
import { tr } from "../i18n/index.ts";
import type { MessageKey } from "../i18n/en.ts";

const CM_PER_IN = 2.54;
const MM_PER_IN = 25.4;
/// 1 g/cm³ = 62.428 lb/ft³.
const LBFT3_PER_GCM3 = 62.428;

/// A depth from centimetres: "15 cm" or "5.9 in".
export function soilDepth(cm: number, unit: Unit): string {
  if (unit === "F") {
    const inches = cm / CM_PER_IN;
    return `${inches >= 10 ? Math.round(inches) : inches.toFixed(1).replace(/\.0$/, "")} in`;
  }
  return `${Math.round(cm)} cm`;
}

/// A band's span, "0–5 cm" or "0–2 in", so one unit sign serves both ends.
export function soilSpan(top: number, bottom: number, unit: Unit): string {
  const one = (cm: number) => soilDepth(cm, unit).replace(/ (cm|in)$/, "");
  return `${one(top)}–${one(bottom)} ${unit === "F" ? "in" : "cm"}`;
}

/// Water the soil holds, from millimetres: "106 mm" or "4.2 in".
export function soilWater(mm: number, unit: Unit): string {
  return unit === "F" ? `${(mm / MM_PER_IN).toFixed(1)} in` : `${Math.round(mm)} mm`;
}

/// Bulk density, from g/cm³: "1.30 g/cm³" or "81 lb/ft³".
export function bulkDensity(g: number, unit: Unit): string {
  return unit === "F" ? `${Math.round(g * LBFT3_PER_GCM3)} lb/ft³` : `${g.toFixed(2)} g/cm³`;
}

/// The USDA pH reaction classes (Soil Survey Manual), lower bound of each.
const PH_CLASSES: [number, string][] = [
  [9.1, "veryStronglyAlkaline"], [8.5, "stronglyAlkaline"], [7.9, "moderatelyAlkaline"],
  [7.4, "slightlyAlkaline"], [6.6, "neutral"], [6.1, "slightlyAcid"], [5.6, "moderatelyAcid"],
  [5.1, "stronglyAcid"], [4.5, "veryStronglyAcid"], [3.5, "extremelyAcid"], [-Infinity, "ultraAcid"],
];

export function phClass(ph: number): string {
  return (PH_CLASSES.find(([lo]) => ph >= lo) ?? PH_CLASSES[PH_CLASSES.length - 1])[1];
}

const TEXTURES = [
  "sand", "loamy sand", "sandy loam", "loam", "silt loam", "silt", "sandy clay loam",
  "clay loam", "silty clay loam", "sandy clay", "silty clay", "clay",
];

const DRAINAGE = [
  "Excessively drained", "Somewhat excessively drained", "Well drained", "Moderately well drained",
  "Somewhat poorly drained", "Poorly drained", "Very poorly drained",
];

const camel = (s: string) => s.toLowerCase().replace(/ (\w)/g, (_, c: string) => c.toUpperCase());

/// A USDA texture class in the reader's language. An unknown one is shown as sent.
export function textureWord(texture: string): string {
  return TEXTURES.includes(texture) ? tr(`lib.soilLine.texture.${camel(texture)}` as MessageKey) : texture;
}

/// A USDA drainage class in the reader's language, in the case it is written mid-sentence.
export function drainageWord(drainage: string): string {
  return DRAINAGE.includes(drainage) ? tr(`lib.soilLine.drainage.${camel(drainage)}` as MessageKey) : drainage.toLowerCase();
}

export function phWord(ph: number): string {
  return tr(`lib.soilLine.ph.${phClass(ph)}` as MessageKey);
}

/// The topsoil band a sentence is about: the first with a texture.
export function topsoil(r: SoilProfileResult): SoilBand | undefined {
  return r.bands.find((b) => b.texture_class.value != null) ?? r.bands[0];
}

const has = <T,>(v: SoilValue<T> | undefined): v is SoilValue<T> & { value: T } => v?.value != null;

const capital = (s: string) => s.charAt(0).toLocaleUpperCase() + s.slice(1);

export function soilLine(r: SoilProfileResult, unit: Unit): string {
  if (r.coverage === "none") return tr("lib.soilLine.none");
  const top = topsoil(r);
  const name = r.column.component?.name;
  if (r.coverage === "surveyed" && !has(top?.texture_class) && top?.texture_class.reason === "not_soil") {
    return tr("lib.soilLine.notSoil", { name: name ?? "" });
  }
  const parts: string[] = [];
  const texture = has(top?.texture_class) ? textureWord(top.texture_class.value) : "";
  const drainage = has(r.column.drainage_class) ? drainageWord(r.column.drainage_class.value) : "";
  if (texture && drainage) parts.push(tr("lib.soilLine.drainedTexture", { drainage, texture }));
  else if (texture) parts.push(texture);
  else if (drainage) parts.push(drainage);
  if (has(top?.ph_h2o)) parts.push(phWord(top.ph_h2o.value));
  if (has(r.column.awc_root_zone_mm)) {
    parts.push(tr("lib.soilLine.holds", { water: soilWater(r.column.awc_root_zone_mm.value, unit) }));
  }
  if (!parts.length) return tr("lib.soilLine.none");
  const line = `${capital(parts.join(tr("lib.soilLine.sep")))}${tr("lib.soilLine.stop")}`;
  return r.coverage === "modeled" ? tr("lib.soilLine.modeled", { line }) : line;
}

/// The small badge under one figure: where it came from.
export function soilBadge(v: SoilValue<unknown>, places = 1): string {
  if (v.source === "measured") return tr("lib.soilLine.badge.measured", { date: v.as_of ?? "" });
  if (v.source === "modeled") {
    return v.p05 != null && v.p95 != null
      ? tr("lib.soilLine.badge.modeledRange", { lo: v.p05.toFixed(places), hi: v.p95.toFixed(places) })
      : tr("lib.soilLine.badge.modeled");
  }
  if (v.source === "surveyed") return tr("lib.soilLine.badge.surveyed");
  return "";
}

/// The WaterStrip's one line about what the plot can hold.
export function holdsLine(mm: number, unit: Unit): string {
  return tr("lib.soilLine.plotHolds", { water: soilWater(mm, unit) });
}
