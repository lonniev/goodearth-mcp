// Terrain page helpers that do not need a browser: tabs, error wording,
// elevation display, and the parcel query a lookup sends.

/// Elevation first: the lidar view serves more than water (the owner, 2026-12-30).
export const TERRAIN_TABS = ["elevation", "soil", "sun", "water", "parcel"] as const;
export type TerrainTab = (typeof TERRAIN_TABS)[number];

export const WATER_VIEWS = ["balance", "storm"] as const;
export type WaterView = (typeof WATER_VIEWS)[number];

export type TerrainFault = "funding" | "unavailable" | "plain";

/// A tool error, said in one plain sentence. Raw JSON never reaches the page.
export function plainFault(raw: unknown): { kind: TerrainFault; text: string } {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  const clean = text.replace(/^\s*[\{\[][\s\S]*$/, "").trim() || "That did not work.";
  const lower = clean.toLowerCase();
  if (/balance|insufficient|fund|credit|sats/.test(lower) && /empty|low|insufficient|need|below|not enough/.test(lower)) {
    return { kind: "funding", text: clean };
  }
  if (/not answer|unavailable|try later|try again|did not answer|503|502|timed out|timeout/.test(lower)) {
    return { kind: "unavailable", text: clean };
  }
  return { kind: "plain", text: clean };
}

/// Metres on the wire. Feet when the reader uses Fahrenheit, metres otherwise.
export function showElevation(metres: number, unit: "F" | "C"): string {
  if (unit === "C") return `${metres.toFixed(1)} m`;
  return `${(metres * 3.28084).toFixed(0)} ft`;
}

export function gradeWord(grade: string): "Detailed" | "Standard" | "Screening" {
  const g = grade.toLowerCase();
  if (g === "detailed") return "Detailed";
  if (g === "screening") return "Screening";
  return "Standard";
}

/// One lookup string from the parcel fields the tab offers.
export function parcelQuery(fields: {
  address?: string; parcelId?: string; owner?: string; town?: string; state?: string;
}): string {
  return [fields.address, fields.parcelId, fields.owner, fields.town, fields.state]
    .map((s) => (s ?? "").trim())
    .filter(Boolean)
    .join(", ");
}

export function pageLabel(page: number, pageSize: number, total: number): string {
  if (total <= 0) return "0 of 0";
  const start = page * pageSize + 1;
  const end = Math.min(total, (page + 1) * pageSize);
  return `${start}–${end} of ${total}`;
}

/// The two ways to show the elevation: the 2D pictures and the 3D cutaway.
export const FIGURES = ["2d", "3d"] as const;
export type Figure = (typeof FIGURES)[number];

/// What the figure area shows. Unchosen, it opens on the cutaway when the view
/// carries one. A view kept before the cutaway existed shows its 2D pictures,
/// and asking for 3D offers to read it again rather than reading on its own.
export function figureShown(choice: Figure | null, hasMesh: boolean): "2d" | "3d" | "load3d" {
  const want = choice ?? (hasMesh ? "3d" : "2d");
  if (want === "2d") return "2d";
  return hasMesh ? "3d" : "load3d";
}

/// Choosing the marked low spot again clears the mark.
export function toggleSpot(chosen: number | null, index: number): number | null {
  return chosen === index ? null : index;
}
