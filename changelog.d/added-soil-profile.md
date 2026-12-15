- `goodearth_soil_profile` (category `read`): the soil under a block on the six
  GlobalSoilMap depth bands — sand, silt and clay, USDA texture class, pH,
  organic carbon, bulk density, CEC, coarse fragments, available water — plus
  drainage class, hydrologic group, restrictive depth and the water the first
  metre holds. From the USDA NRCS soil survey (SSURGO, via Soil Data Access)
  where it maps the block's centre; from ISRIC SoilGrids, marked modelled with
  its 5–95% range, only where the survey has no map unit. Every value says
  where it came from and every null says why. Kept as one `soil_profile` item
  per block and asked again only when the centre moves, or on `refresh` once
  30 days have passed. A survey outage refunds the call rather than falling
  back to the model.
- Block items gain the kinds `soil_profile` (kept by the server, refused from
  `block_item_save`) and `soil_test`.
