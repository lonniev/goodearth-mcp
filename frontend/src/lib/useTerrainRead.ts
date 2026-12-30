// The plot's lidar terrain view, as Elevation and Storm both use it.
//
// What was read is kept (terrainStore.ts) and shown again without a read.
// `run` reads it afresh; `turn` shows a low-spot table page, reading the
// tool's next page only when what is kept does not already hold it.

import { useEffect, useState } from "react";
import { useT } from "../i18n";
import { priceOf, terrainView } from "./mcp";
import type { SavedRegion } from "./regions";
import {
  fromRead, geometryFingerprint, hasTablePage, loadTerrain, LOW_SPOTS_PER_READ,
  readPageFor, saveTerrain, withMoreSpots, type SavedTerrain,
} from "./terrainStore";
import { plainFault } from "./terrainUi";

export interface TerrainRead {
  saved: SavedTerrain | null;
  busy: boolean;
  fault: { kind: string; text: string } | null;
  /// Read the view afresh, from its first low-spot page. Resolves true when it answered.
  run: () => Promise<boolean>;
  /// Make sure low-spot table page `next` is kept. Resolves true when it is.
  turn: (next: number) => Promise<boolean>;
}

export function useTerrainRead(region: SavedRegion, onCost?: (sats: number) => void): TerrainRead {
  const t = useT();
  const fingerprint = geometryFingerprint(region.region);
  const [saved, setSaved] = useState<SavedTerrain | null>(() => loadTerrain(region.id, fingerprint));
  const [busy, setBusy] = useState(false);
  const [fault, setFault] = useState<{ kind: string; text: string } | null>(null);

  // Another plot, or this plot with its boundary redrawn: show what was read
  // for THAT ground, or nothing.
  useEffect(() => {
    setSaved(loadTerrain(region.id, fingerprint));
    setFault(null);
  }, [region.id, fingerprint]);

  /// Count a read that answered toward the session's spend on Account. A view
  /// shown again from what was kept is not a read and is not counted.
  const reportCost = () => {
    if (!onCost) return;
    priceOf("goodearth_terrain_view")
      .then((p) => { if (p != null) onCost(p); })
      .catch(() => { /* the view stands even if its price is unreadable */ });
  };

  const read = async (page: number, keep: (r: Awaited<ReturnType<typeof terrainView>>) => SavedTerrain) => {
    setBusy(true); setFault(null);
    try {
      const r = await terrainView(region.id, page, LOW_SPOTS_PER_READ);
      if (!r.success) { setFault(plainFault(r.error || t("views.terrain.notAvailable"))); return false; }
      const next = keep(r);
      saveTerrain(region.id, next);
      reportCost();
      setSaved(next);
      return true;
    } catch (e) {
      setFault(plainFault(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const run = () => read(0, (r) => fromRead(fingerprint, r, 0));

  const turn = async (next: number) => {
    if (!saved) return false;
    if (hasTablePage(saved, next)) return true;
    const want = readPageFor(next);
    return read(want, (r) => withMoreSpots(saved, r, want));
  };

  return { saved, busy, fault, run, turn };
}
