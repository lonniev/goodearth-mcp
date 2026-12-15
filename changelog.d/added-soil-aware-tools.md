- Weather tools read the block's KEPT soil profile (never a new soil fetch)
  and say what it adds under `soil`; `soil_adjusted` is true only where it
  changes the answer. With no kept profile the answer is unchanged but for
  `soil: {used: false, reason}`.
  - `water_balance`: the first metre's available water as a bucket — about
    how full, and roughly how many days it lasts at the past week's ET0
    (assuming it was full when the fortnight began). It still never says to
    water.
  - `crop_suitability` / `tree_suitability`: optional `ph_min`, `ph_max`,
    `drainage_min` (and `root_depth_cm` for trees) give `soil_flags` per row;
    heat, chill and hardiness verdicts are unchanged.
  - `disease_risk`: a note on slow-draining ground; the published models are
    untouched.
  - `planting_window` / `soil_temp_projection`: a wet-soil caution for early
    direct sowing on slow-draining ground.
  - `plot_conditions`: the plot's root-zone water beside its station's probe.
- The Dashboard and Crops page show these as one line, marked "adjusted for
  your soil" where the soil changed the answer.
