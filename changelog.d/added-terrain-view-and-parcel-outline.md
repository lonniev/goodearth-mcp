- `goodearth_terrain_view` (category `heavy`): lidar terrain of a block —
  elevation, slope, hillshade, contours and low-spot capacity. The source is
  chosen by location: Vermont VCGI 2023 QL1 at 0.35 m, then USGS 3DEP 1 m,
  then 3DEP 1/3 arc-second, then Copernicus GLO-30. A source that is down
  fails the call. Answers keep the soil envelope and add resolution and a
  grade. Every result says Survey before digging. Vermont answers carry the
  VCGI attribution.
- `goodearth_parcel_outline` (category `read`): public parcel candidates from
  an address, a parcel id such as a Vermont SPAN, or an owner and town, paged
  with `page` and `page_size`. Covers VT, NH, MA, ME, CT, NY, NC, FL, WI and
  WA. A lookup that finds no match is charged. Where no free source covers
  the place, a drawn boundary is returned labelled user-drawn.
- The raster reader now decodes LZW and LERC and places pixels on Vermont,
  UTM and NAD83 grids.
