---
name: parcel-orienteering
description: Look up a property parcel in GoodEarth and present a TLDR KISS surveyor's orienteering description of the boundary.
---

# Parcel Orienteering Summary

Look up the parcel for `<address>` (or parcel ID / owner + town) in GoodEarth and present a TLDR KISS surveyor's orienteering description of the boundary.

## Workflow

1. Call `goodearth_parcel_outline` for the requested address, parcel ID, or owner + town. Pass the grower's words in `description` when the separate fields are empty, and pass `address`, `parcel_id`, `owner`, `town`, and `state` when they are already known.
2. If the answer is `ambiguous`, name every candidate with its parcel id, owner, town, and acreage, and wait for the grower to pick one. If the answer is `not_found` or `no_source`, say so and stop. Do not invent a boundary.
3. Take the chosen row's GeoJSON polygon (`geometry`). Use the exterior ring (`coordinates[0]`). Coordinates are `[longitude, latitude]`.
4. From that ring:
   - Ensure exterior ring vertices are traversed **clockwise**. If the ring is counter-clockwise, reverse it before walking. Drop the repeated closing vertex so the walk starts and ends on the same corner.
   - Compute **true-north geodesic bearings** for each edge: quadrant bearing (e.g. `S 74° W`), azimuth in degrees (`254°`), and 16-point compass direction (`WSW`).
   - Compute segment lengths in **feet**, total perimeter in **feet and miles**, polygon-computed **acreage**, and approximate **E-W and N-S extents** in feet.
   - Merge near-collinear consecutive segments (bends `< ~8°`) into clean main boundary courses so gentle road curves or digitizing jogs read cleanly instead of producing dozens of tiny segments. Summarize a merged curve or jog on that side rather than listing every vertex.
5. Present a concise, KISS output with four parts:
   - **Match line:** data source, parcel ID / SPAN, owner, listed vs. polygon-computed acreage, town/county/state, and assessed value if present.
   - **TLDR shape:** one plain sentence describing overall shape, approximate E-W and N-S dimensions, and total perimeter (ft and mi).
   - **Clockwise orienteering walk:** starting from a named corner with `lat, lon`, one bullet per main side with direction, quadrant bearing + azimuth, length in feet, and ending corner coordinates (summarizing any gentle curve/jog cleanly).
   - **Caveat:** one short note that public GIS parcel lines are not a stamped survey ("survey before digging").

## Computation notes

- True-north geodesic bearing is the initial azimuth of the geodesic from one vertex to the next. Convert azimuth `A` (0° = north, clockwise) to a quadrant bearing: the acute angle from the nearer meridian, written `N|S dd° E|W`. Map azimuth to the 16-point compass (`N`, `NNE`, `NE`, `ENE`, `E`, `ESE`, `SE`, `SSE`, `S`, `SSW`, `SW`, `WSW`, `W`, `WNW`, `NW`, `NNW`).
- Lengths and extents are geodesic, reported in feet. Perimeter in miles is feet / 5280. Acreage is the polygon area in square feet / 43560.
- E-W extent is the geodesic width of the bounding longitudes at the parcel's mid-latitude. N-S extent is the geodesic height of the bounding latitudes.
- Name the starting corner in plain language from its place on the parcel (northwest corner, road frontage corner, and so on) and give its `lat, lon`.
- Listed acreage is the public record's `acreage`. Polygon-computed acreage is what the ring itself encloses. Report both when the record has a figure.

## Output shape

Keep the answer short enough to read aloud.

**Match:** `<source>` · parcel `<id>` · owner `<name>` · listed `<n>` ac / computed `<n>` ac · `<town>`, `<county>`, `<state>` · assessed `<value>` if present.

**Shape:** `<one sentence: overall shape, about X ft E-W by Y ft N-S, perimeter Z ft (W mi)>`.

**Walk (clockwise from `<corner>` at `<lat>, <lon>`):**
- `<compass>` · `<quadrant bearing>` (`<azimuth>°`) · `<length>` ft · to `<lat>, <lon>` (`<optional curve/jog note>`)

**Caveat:** Public GIS parcel lines are not a stamped survey. Survey before digging.
