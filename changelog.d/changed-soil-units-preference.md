- Soil figures come back in the grower's units. `soil_profile`,
  `record_soil_test` and the `soil` block that `water_balance`,
  `crop_suitability`, `tree_suitability`, `disease_risk`, `planting_window`,
  `soil_temp_projection` and `plot_conditions` add follow the `units`
  preference: in US units depths are inches, the root zone's water is inches
  of water and bulk density is lb/ft³, and each converted key is renamed to
  match (`awc_root_zone_in`, `top_in`). `unit_system` says which.
- `soil_profile` takes `units` ("US" or "metric") to ask for one outright;
  the site asks for metric and converts for its own toggle. The kept soil
  record stays metric.
