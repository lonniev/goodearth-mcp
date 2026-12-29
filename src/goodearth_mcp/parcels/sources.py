"""Statewide public parcel sources. Adding a jurisdiction is one Source entry."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


def _first(props: dict[str, Any], *keys: str) -> Any:
    lower = {str(k).lower(): v for k, v in props.items()}
    for key in keys:
        if key in props and props[key] not in (None, ""):
            return props[key]
        value = lower.get(key.lower())
        if value not in (None, ""):
            return value
    return None


def _text(value: Any) -> str:
    if value in (None, ""):
        return ""
    return str(value).strip()


def _number(value: Any) -> float | None:
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _year(value: Any) -> int | None:
    number = _number(value)
    if number is None:
        return None
    year = int(number)
    return year if 1800 <= year <= 2100 else None


@dataclass(frozen=True)
class JoinTable:
    url: str
    local_keys: tuple[str, ...]
    foreign_keys: tuple[str, ...]
    normalize: str = ""  # "digits" strips punctuation before matching


@dataclass(frozen=True)
class Source:
    id: str
    name: str
    state: str
    url: str
    homepage: str
    parcel_id_fields: tuple[str, ...]
    address_fields: tuple[str, ...]
    town_fields: tuple[str, ...]
    owner_fields: tuple[str, ...]
    acreage_fields: tuple[str, ...] = ()
    land_use_fields: tuple[str, ...] = ()
    land_value_fields: tuple[str, ...] = ()
    improvement_value_fields: tuple[str, ...] = ()
    total_value_fields: tuple[str, ...] = ()
    year_fields: tuple[str, ...] = ()
    deed_book_fields: tuple[str, ...] = ()
    deed_page_fields: tuple[str, ...] = ()
    record_id_fields: tuple[str, ...] = ("OBJECTID", "objectid")
    parcel_where: str = ""
    town_upper: bool = False
    coverage_note: str = ""
    joins: tuple[JoinTable, ...] = ()
    extra: dict[str, Any] = field(default_factory=dict)

    def map_feature(self, props: dict[str, Any], geometry: dict[str, Any] | None) -> dict[str, Any]:
        parcel_id = _text(_first(props, *self.parcel_id_fields))
        record_id = _text(_first(props, *self.record_id_fields) or parcel_id)
        address = _text(_first(props, *self.address_fields))
        town = _text(_first(props, *self.town_fields))
        owner = _text(_first(props, *self.owner_fields))
        return {
            "candidate_id": f"{self.id}:{record_id}",
            "source_id": self.id,
            "source_name": self.name,
            "source_url": self.homepage,
            "query_url": self.url,
            "record_id": record_id,
            "parcel_id": parcel_id,
            "address": address,
            "town": town,
            "county": _text(_first(props, "COUNTY", "County", "COUNTY_NAME", "countyname", "CountyName")),
            "state": self.state,
            "acreage": _number(_first(props, *self.acreage_fields)),
            "land_use": _text(_first(props, *self.land_use_fields)),
            "assessed_land": _number(_first(props, *self.land_value_fields)),
            "assessed_improvements": _number(_first(props, *self.improvement_value_fields)),
            "assessed_total": _number(_first(props, *self.total_value_fields)),
            "assessed_year": _year(_first(props, *self.year_fields)),
            "deed_book": _text(_first(props, *self.deed_book_fields)),
            "deed_page": _text(_first(props, *self.deed_page_fields)),
            "owner": owner,
            "geometry": geometry,
        }


VT_PARCELS = (
    "https://services1.arcgis.com/BkFxaEFNwHqX3tAw/arcgis/rest/services/"
    "FS_VCGI_VTPARCELS_WM_NOCACHE_v2/FeatureServer/1/query"
)
VT_TRANSFERS = (
    "https://services1.arcgis.com/BkFxaEFNwHqX3tAw/arcgis/rest/services/"
    "FS_VCGI_OPENDATA_Cadastral_PTTR_point_WM_v1_view/FeatureServer/0/query"
)

SOURCES: tuple[Source, ...] = (
    Source(
        id="vt-vcgi",
        name="Vermont VCGI statewide parcels",
        state="VT",
        url=VT_PARCELS,
        homepage="https://geodata.vermont.gov/pages/parcels",
        parcel_id_fields=("SPAN", "GLIST_SPAN", "PARCID"),
        address_fields=("E911ADDR", "LOCAPROP", "ADDRGL1"),
        town_fields=("TOWN", "TNAME"),
        owner_fields=("OWNER1",),
        acreage_fields=("ACRESGL",),
        land_use_fields=("CAT", "DESCPROP"),
        land_value_fields=("LAND_LV",),
        improvement_value_fields=("IMPRV_LV",),
        total_value_fields=("REAL_FLV",),
        year_fields=("GLYEAR", "YEAR"),
        parcel_where="PROPTYPE='PARCEL'",
        town_upper=True,
        coverage_note="Statewide, joined to the annual Grand List. Deed book and page come from VT Property Transfers.",
        joins=(
            JoinTable(
                url=VT_TRANSFERS,
                local_keys=("SPAN", "GLIST_SPAN"),
                foreign_keys=("span", "TownSpan"),
                normalize="digits",
            ),
        ),
    ),
    Source(
        id="nh-granit",
        name="New Hampshire GRANIT parcel mosaic",
        state="NH",
        url="https://nhgeodata.unh.edu/hosting/rest/services/Hosted/CAD_ParcelMosaic/FeatureServer/1/query",
        homepage="https://granit.unh.edu/",
        parcel_id_fields=("nh_gis_id", "pid", "NH_GIS_ID", "PID"),
        address_fields=("streetaddress", "StreetAddress"),
        town_fields=("town", "Town"),
        owner_fields=("name", "Name"),
        land_use_fields=("slu", "sluc", "SLU"),
        record_id_fields=("objectid", "parceloid", "OBJECTID"),
        town_upper=True,
        coverage_note="Towns are stored in uppercase. CAMA attributes join on parceloid.",
        joins=(
            JoinTable(
                url="https://nhgeodata.unh.edu/hosting/rest/services/Hosted/CAD_ParcelMosaic/FeatureServer/3/query",
                local_keys=("parceloid",),
                foreign_keys=("parceloid",),
            ),
        ),
    ),
    Source(
        id="ma-massgis",
        name="Massachusetts MassGIS property tax parcels",
        state="MA",
        url=(
            "https://arcgisserver.digital.mass.gov/arcgisserver/rest/services/"
            "AGOL/MassachusettsPropertyTaxParcels/FeatureServer/1/query"
        ),
        homepage="https://www.mass.gov/info-details/massgis-data-property-tax-parcels",
        parcel_id_fields=("MAP_PAR_ID", "LOC_ID", "PROP_ID"),
        address_fields=("SITE_ADDR", "SITE"),
        town_fields=("CITY",),
        owner_fields=("OWNER1",),
        acreage_fields=("LOT_SIZE",),
        land_use_fields=("USE_CODE",),
        land_value_fields=("LAND_VAL",),
        improvement_value_fields=("BLDG_VAL",),
        total_value_fields=("TOTAL_VAL",),
        year_fields=("FY",),
        deed_book_fields=("LS_BOOK",),
        deed_page_fields=("LS_PAGE",),
        coverage_note="Polygons join the L3 assessor table on LOC_ID.",
        joins=(
            JoinTable(
                url=(
                    "https://arcgisserver.digital.mass.gov/arcgisserver/rest/services/"
                    "AGOL/MassachusettsPropertyTaxParcels/FeatureServer/4/query"
                ),
                local_keys=("LOC_ID",),
                foreign_keys=("LOC_ID",),
            ),
        ),
    ),
    Source(
        id="me-geolibrary",
        name="Maine GeoLibrary organized-town parcels",
        state="ME",
        url=(
            "https://services1.arcgis.com/RbMX0mRVOFNTdLzd/arcgis/rest/services/"
            "Maine_Parcels_Organized_Towns/FeatureServer/10/query"
        ),
        homepage="https://mainegeolibrary-maine.hub.arcgis.com/",
        parcel_id_fields=("STATE_ID", "MAP_BK_LOT"),
        address_fields=("PROP_LOC",),
        town_fields=("TOWN",),
        owner_fields=("OWNER1",),
        acreage_fields=("LOT_SIZE",),
        land_use_fields=("LAND_USE_D", "LAND_USE", "TYPE"),
        land_value_fields=("LAND_VAL",),
        improvement_value_fields=("BLDG_VAL",),
        year_fields=("YEAR_CREAT",),
        deed_book_fields=("LS_BOOK",),
        deed_page_fields=("LS_PAGE",),
        coverage_note="Organized towns only. Ownership joins the ADB table on STATE_ID. Unorganized Territory is a separate Maine Revenue layer.",
        joins=(
            JoinTable(
                url=(
                    "https://services1.arcgis.com/RbMX0mRVOFNTdLzd/arcgis/rest/services/"
                    "Maine_Parcels_Organized_Towns/FeatureServer/9/query"
                ),
                local_keys=("STATE_ID",),
                foreign_keys=("STATE_ID",),
            ),
        ),
    ),
    Source(
        id="ct-cama",
        name="Connecticut CAMA and parcel layer",
        state="CT",
        url=(
            "https://services3.arcgis.com/3FL1kr7L4LvwA2Kb/arcgis/rest/services/"
            "Connecticut_CAMA_and_Parcel_Layer/FeatureServer/0/query"
        ),
        homepage="https://data.ct.gov/Local-Government/Connecticut-CAMA-and-Parcel-Layer/5ygf-diwu",
        parcel_id_fields=("Parcel_ID", "Link"),
        address_fields=("Location_1", "Location"),
        town_fields=("Town_Name", "Property_City"),
        owner_fields=("Owner",),
        acreage_fields=("Land_Acres",),
        land_use_fields=("State_Use_Description", "State_Use"),
        land_value_fields=("Assessed_Land", "Appraised_Land"),
        improvement_value_fields=("Assessed_Building", "Appraised_Building"),
        total_value_fields=("Assessed_Total",),
        year_fields=("Valuation_Year", "CAMA_Collection_Year"),
        deed_book_fields=("Prior_Book_Page",),
        coverage_note="Statewide CAMA join. Some towns suppress owner names as Current Owner.",
    ),
    Source(
        id="ny-orpts",
        name="New York public tax parcels",
        state="NY",
        url="https://nysgeohub.ny.gov/arcgis/rest/services/Parcels/NYS_Tax_Parcels_Public/FeatureServer/1/query",
        homepage="https://gis.ny.gov/parcels",
        parcel_id_fields=("PRINT_KEY", "SBL", "SWIS_SBL_ID", "MUNI_PARCEL_ID"),
        address_fields=("PARCEL_ADDR",),
        town_fields=("MUNI_NAME", "CITYTOWN_NAME"),
        owner_fields=("PRIMARY_OWNER", "ADD_OWNER"),
        acreage_fields=("ACRES", "CALC_ACRES"),
        land_use_fields=("PROP_CLASS", "USED_AS_DESC"),
        land_value_fields=("LAND_AV",),
        total_value_fields=("TOTAL_AV", "FULL_MARKET_VAL"),
        year_fields=("ROLL_YR",),
        deed_book_fields=("BOOK",),
        deed_page_fields=("PAGE",),
        coverage_note="Only counties that allow public redistribution. Other NY counties must be added as their own source.",
    ),
    Source(
        id="nc-onemap",
        name="North Carolina OneMap parcels",
        state="NC",
        url="https://services.nconemap.gov/secure/rest/services/NC1Map_Parcels/FeatureServer/1/query",
        homepage="https://www.nconemap.gov/pages/parcels",
        parcel_id_fields=("parno", "altparno", "PARNO"),
        address_fields=("siteadd",),
        town_fields=("scity",),
        owner_fields=("ownname",),
        acreage_fields=("gisacres",),
        land_value_fields=("landval",),
        improvement_value_fields=("improvval",),
        total_value_fields=("parval",),
    ),
    Source(
        id="fl-dor",
        name="Florida statewide cadastral",
        state="FL",
        url="https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0/query",
        homepage="https://fgio.maps.arcgis.com/",
        parcel_id_fields=("PARCEL_ID", "PARCELNO"),
        address_fields=("PHY_ADDR1",),
        town_fields=("PHY_CITY",),
        owner_fields=("OWN_NAME",),
        acreage_fields=("LND_SQFOOT",),
        land_use_fields=("DOR_UC", "PA_UC"),
        land_value_fields=("LND_VAL",),
        total_value_fields=("JV",),
        year_fields=("ASMNT_YR",),
        deed_book_fields=("OR_BOOK1",),
        deed_page_fields=("OR_PAGE1",),
    ),
    Source(
        id="wi-sco",
        name="Wisconsin statewide parcels",
        state="WI",
        url="https://services3.arcgis.com/n6uYoouQZW75n5WI/arcgis/rest/services/Wisconsin_Statewide_Parcels_DB/FeatureServer/0/query",
        homepage="https://www.sco.wisc.edu/data/parcels/",
        parcel_id_fields=("PARCELID", "STATEID", "TAXPARCELID"),
        address_fields=("SITEADRESS",),
        town_fields=("PLACENAME",),
        owner_fields=("OWNERNME1",),
        year_fields=("TAXROLLYEAR",),
        coverage_note="A few small areas of Wisconsin are not digitally parcel-mapped.",
    ),
    Source(
        id="wa-watech",
        name="Washington statewide parcels",
        state="WA",
        url="https://services.arcgis.com/jsIt88o09Q0r1j8h/arcgis/rest/services/Current_Parcels/FeatureServer/0/query",
        homepage="https://geo.wa.gov/",
        parcel_id_fields=("PARCEL_ID_NR", "ORIG_PARCEL_ID"),
        address_fields=("SITUS_ADDRESS",),
        town_fields=("SITUS_CITY_NM",),
        owner_fields=(),
        land_use_fields=("LANDUSE_CD",),
        land_value_fields=("VALUE_LAND",),
        improvement_value_fields=("VALUE_BLDG",),
        coverage_note="Current-year WaTech compilation of county parcels.",
    ),
)

UNCOVERED = {
    "RI": (
        "Rhode Island publishes tax parcels town by town. There is no free statewide "
        "assessor layer with owner and values. Add a town ArcGIS source when one is public."
    ),
}


def source_by_id(source_id: str) -> Source | None:
    wanted = (source_id or "").strip()
    for source in SOURCES:
        if source.id == wanted:
            return source
    return None


def sources_for_state(state: str) -> list[Source]:
    code = (state or "").strip().upper()
    return [source for source in SOURCES if source.state == code]


def public_source_row(source: Source) -> dict[str, Any]:
    return {
        "id": source.id,
        "name": source.name,
        "state": source.state,
        "url": source.homepage,
        "coverage": source.coverage_note,
    }
