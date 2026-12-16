- `soil_profile` has a third source. The USDA survey is asked first, then
  SoilGrids' REST service, and when that does not answer (ISRIC paused it on
  2026-12-15) the same SoilGrids maps from ISRIC's WCS map server, so plots
  outside the US get a modelled profile again. Each value is read with a
  small WCS 2.0.1 GetCoverage in SoilGrids' own Goode Homolosine grid around
  the block's centre (projected here, checked against PROJ), `sources` names
  the WCS feed,
  and a REST answer with no soil layers in it counts as no answer. A survey
  outage still fails rather than putting a model in the survey's place, and
  open water in the survey is still the survey's answer.
