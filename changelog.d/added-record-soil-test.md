- `goodearth_record_soil_test` (category `write`): record, correct or retire a
  lab soil test for a block — pH, organic matter, P, K, CEC, nitrate, with the
  day sampled and the depth. Each figure is checked against an honest range
  (pH 3–11, CEC 0–400 …) and a refusal charges nothing.
- `goodearth_soil_profile` lays the latest result of each metric over the depth
  bands the sample covers, marked `measured`, and lists them in
  `tests_applied`. P, K and nitrate ride beside the bands under `column.lab`,
  flagged stale after 3 years (P, K) or 30 days (nitrate).
