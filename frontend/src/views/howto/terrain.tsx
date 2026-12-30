// How Terrain works.

import type { Translate } from "../../i18n";
import type { Guide } from "./types";

export const terrain = (t: Translate): Guide => ({
  claim: t("howto.terrain.claim"),
  phenomenon: (
    <>
      <p>{t("howto.terrain.p1")}</p>
      <p>{t("howto.terrain.p2")}</p>
    </>
  ),
  facts: [
    [t("howto.terrain.fact1"), t("howto.terrain.fact1Body")],
    [t("howto.terrain.fact2"), t("howto.terrain.fact2Body")],
    [t("howto.terrain.fact3"), t("howto.terrain.fact3Body")],
  ],
  using: [
    { emoji: "👀", heading: t("howto.terrain.read"), steps: [
      [t("howto.terrain.read1"), t("howto.terrain.read1Does")],
      [t("howto.terrain.read4"), t("howto.terrain.read4Does")],
      [t("howto.terrain.read5"), t("howto.terrain.read5Does")],
      [t("howto.terrain.read2"), t("howto.terrain.read2Does")],
      [t("howto.terrain.read3"), t("howto.terrain.read3Does")],
      [t("howto.terrain.read7"), t("howto.terrain.read7Does")],
      [t("howto.terrain.read8"), t("howto.terrain.read8Does")],
      [t("howto.terrain.read6"), t("howto.terrain.read6Does")],
    ]},
  ],
  agent: {
    lead: t("howto.terrain.agentLead"),
    say: t("howto.terrain.agentSay"),
    does: t("howto.terrain.agentDoes"),
    tools: [
      "goodearth_soil_profile", "goodearth_soil_temp_projection", "goodearth_record_soil_test",
      "goodearth_sunlight", "goodearth_terrain_view", "goodearth_water_balance",
      "goodearth_parcel_outline",
    ],
  },
});
