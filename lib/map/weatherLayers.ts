/**
 * The map's backgrounds and NOAA weather layers, in one list that both the
 * map (browser) and the routes (server) read, so the two can never disagree
 * about what a layer is.
 *
 * CLIENT-SAFE: no server-only imports here. The map is a client component, and
 * anything this file pulled in would be bundled into the browser (the
 * 2026-08-26 `node:fs` build trap).
 *
 * Every NOAA layer number below was checked on 2026-12-01 against the title
 * NOAA gives it in its own WMS capabilities and REST service (WMS layer names
 * and REST layer ids are DIFFERENT numbering schemes in ArcGIS, which is why
 * both are listed). If NOAA reorganises a service these are what to re-check.
 */

export type BaseMapKey = "satellite" | "topo" | "streets";

export interface TileSpec {
  url: string;
  attribution: string;
  /** Deepest zoom the tile service actually has; Leaflet enlarges beyond it. */
  maxNativeZoom: number;
  /** Esri's static tiles are 512 px, one zoom level "behind" 256 px tiles. */
  tileSize?: number;
  zoomOffset?: number;
}

export interface BaseMap {
  key: BaseMapKey;
  label: string;
  /** The background itself. */
  base: TileSpec;
  /** Town names and roads drawn on top (the satellite photo has none). */
  labels?: TileSpec;
  /** True when this background needs the Esri key. */
  esri: boolean;
  /** Light backgrounds blend the weather colours in (see MapCanvas). */
  light: boolean;
}

/**
 * ESRI (chosen on 2026-12-01 for its satellite photo with names on top).
 * Esri's terms require an access key for a website like this one, from a
 * free ArcGIS Location Platform account. The key lives in the setting
 * NEXT_PUBLIC_ESRI_KEY (.env.local here, Vercel for the live site); it is a
 * browser key by design and EXPIRES (at most a year; the daily site check
 * warns a month ahead).
 *
 * NO ESRI, NO SATELLITE OR TOPOGRAPHIC (user, 2026-12-01): without a key, or
 * once Esri stops answering (an expired key), the map offers OpenStreetMap
 * streets only. The USGS stand-ins used for a few hours that day were
 * dropped at the user's request.
 *
 * Esri asks for "Powered by Esri" plus the data providers, unobstructed.
 */
const ESRI_CREDIT =
  'Powered by <a href="https://www.esri.com">Esri</a> · Esri, Maxar, Earthstar Geographics, USDA FSA, USGS, TomTom, Garmin';
const ESRI_STATIC = "https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1";

const OSM: TileSpec = {
  url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: "&copy; OpenStreetMap",
  maxNativeZoom: 18,
};

/** The backgrounds for a given Esri key: three with one, Streets alone without. */
export function baseMaps(esriKey: string | null): BaseMap[] {
  const streets: BaseMap = { key: "streets", label: "Streets", esri: false, light: true, base: OSM };
  if (!esriKey) return [streets];
  const token = `?token=${encodeURIComponent(esriKey)}`;
  return [
    {
      key: "satellite",
      label: "Satellite",
      esri: true,
      light: false,
      base: {
        url: `https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}${token}`,
        attribution: ESRI_CREDIT,
        maxNativeZoom: 19,
      },
      // Town and county names, roads and boundaries, drawn ABOVE the weather
      // layer so they stay readable through its colours.
      labels: {
        url: `${ESRI_STATIC}/arcgis/imagery/labels/static/tile/{z}/{y}/{x}${token}`,
        attribution: "",
        maxNativeZoom: 19,
        tileSize: 512,
        zoomOffset: -1,
      },
    },
    {
      key: "topo",
      label: "Topographic",
      esri: true,
      light: true,
      // Esri's static tiles have no plain "topographic" style; "outdoor" is
      // its terrain map (relief, rivers, trails), much calmer than the
      // highway-heavy USGS topo the user disliked.
      base: {
        url: `${ESRI_STATIC}/arcgis/outdoor/static/tile/{z}/{y}/{x}${token}`,
        attribution: ESRI_CREDIT,
        maxNativeZoom: 19,
        tileSize: 512,
        zoomOffset: -1,
      },
    },
    streets,
  ];
}

export type WeatherLayerKey =
  | "qpe24"
  | "qpe72"
  | "qpe7d"
  | "qpe30"
  | "qpeytd"
  | "qpf1"
  | "qpf3"
  | "qpf7"
  | "hiTomorrow"
  | "hiDayAfter"
  | "loTomorrow"
  | "loDayAfter";

export interface WeatherLayer {
  key: WeatherLayerKey;
  group: "Rain that fell" | "Rain forecast" | "Temperature forecast";
  /** Option text in the picker. */
  label: string;
  /** Legend heading. */
  title: string;
  /** "qpe" observed rain, "qpf" forecast rain, "temp" forecast temperature. */
  kind: "qpe" | "qpf" | "temp";
  /** WMS endpoint and layer name, drawn by the browser. Temperature layers are
   *  resolved to a name at run time (see NDFD_SLOTS). */
  wmsUrl: string;
  wmsLayer: string;
  /** REST service and layer id holding the same layer's colour classes. */
  restUrl: string;
  restLayer: number;
  /** How often NOAA updates it, so the map asks again while it is on. */
  refreshMinutes: number;
  /** Leaflet attribution for the layer. */
  credit: string;
  /** Temperature only: which day this option means. */
  slot?: { kind: "hi" | "lo"; daysAhead: 1 | 2 };
}

const NOAA = "https://mapservices.weather.noaa.gov";
export const NDFD_WMS = `${NOAA}/raster/services/NDFD/NDFD_temp/MapServer/WMSServer`;
export const NDFD_REST = `${NOAA}/raster/rest/services/NDFD/NDFD_temp/MapServer`;
const QPE_WMS = `${NOAA}/raster/services/obs/rfc_qpe/MapServer/WMSServer`;
const QPE_REST = `${NOAA}/raster/rest/services/obs/rfc_qpe/MapServer`;
const QPF_WMS = `${NOAA}/vector/services/precip/wpc_qpf/MapServer/WMSServer`;
const QPF_REST = `${NOAA}/vector/rest/services/precip/wpc_qpf/MapServer`;
const NWS_CREDIT = "NOAA / National Weather Service";

/**
 * NOAA's forecast-temperature layers are numbered by period, not by date:
 * "Day 1" is TODAY's high until the evening, then tomorrow's. The user asked
 * for "tomorrow" and "the day after", so /api/map-times reads each layer's
 * valid time from NOAA and the picker uses whichever layer is the right day.
 */
export const NDFD_SLOTS = [
  { kind: "hi", period: 1, wmsLayer: "19", restLayer: 127 },
  { kind: "hi", period: 2, wmsLayer: "15", restLayer: 131 },
  { kind: "hi", period: 3, wmsLayer: "11", restLayer: 135 },
  { kind: "lo", period: 1, wmsLayer: "6", restLayer: 140 },
  { kind: "lo", period: 2, wmsLayer: "2", restLayer: 144 },
] as const;

export const WEATHER_LAYERS: WeatherLayer[] = [
  { key: "qpe24", group: "Rain that fell", label: "Last 24 hours", title: "Rain, last 24 hours", kind: "qpe", wmsUrl: QPE_WMS, wmsLayer: "233", restUrl: QPE_REST, restLayer: 28, refreshMinutes: 30, credit: NWS_CREDIT },
  { key: "qpe72", group: "Rain that fell", label: "Last 3 days", title: "Rain, last 3 days", kind: "qpe", wmsUrl: QPE_WMS, wmsLayer: "221", restUrl: QPE_REST, restLayer: 40, refreshMinutes: 30, credit: NWS_CREDIT },
  { key: "qpe7d", group: "Rain that fell", label: "Last 7 days", title: "Rain, last 7 days", kind: "qpe", wmsUrl: QPE_WMS, wmsLayer: "205", restUrl: QPE_REST, restLayer: 56, refreshMinutes: 60, credit: NWS_CREDIT },
  { key: "qpe30", group: "Rain that fell", label: "Last 30 days", title: "Rain, last 30 days", kind: "qpe", wmsUrl: QPE_WMS, wmsLayer: "193", restUrl: QPE_REST, restLayer: 68, refreshMinutes: 60, credit: NWS_CREDIT },
  { key: "qpeytd", group: "Rain that fell", label: "Since January 1", title: "Rain since January 1", kind: "qpe", wmsUrl: QPE_WMS, wmsLayer: "165", restUrl: QPE_REST, restLayer: 96, refreshMinutes: 60, credit: NWS_CREDIT },
  { key: "qpf1", group: "Rain forecast", label: "Next 24 hours", title: "Rain forecast, next 24 hours", kind: "qpf", wmsUrl: QPF_WMS, wmsLayer: "25", restUrl: QPF_REST, restLayer: 1, refreshMinutes: 60, credit: NWS_CREDIT },
  { key: "qpf3", group: "Rain forecast", label: "Next 3 days", title: "Rain forecast, next 3 days", kind: "qpf", wmsUrl: QPF_WMS, wmsLayer: "17", restUrl: QPF_REST, restLayer: 9, refreshMinutes: 60, credit: NWS_CREDIT },
  { key: "qpf7", group: "Rain forecast", label: "Next 7 days", title: "Rain forecast, next 7 days", kind: "qpf", wmsUrl: QPF_WMS, wmsLayer: "15", restUrl: QPF_REST, restLayer: 11, refreshMinutes: 60, credit: NWS_CREDIT },
  // Temperature: the colour key is the same ramp for all, read from layer 127.
  { key: "hiTomorrow", group: "Temperature forecast", label: "High tomorrow", title: "High tomorrow", kind: "temp", wmsUrl: NDFD_WMS, wmsLayer: "", restUrl: NDFD_REST, restLayer: 127, refreshMinutes: 30, credit: NWS_CREDIT, slot: { kind: "hi", daysAhead: 1 } },
  { key: "hiDayAfter", group: "Temperature forecast", label: "High day after tomorrow", title: "High day after tomorrow", kind: "temp", wmsUrl: NDFD_WMS, wmsLayer: "", restUrl: NDFD_REST, restLayer: 127, refreshMinutes: 30, credit: NWS_CREDIT, slot: { kind: "hi", daysAhead: 2 } },
  { key: "loTomorrow", group: "Temperature forecast", label: "Low tomorrow morning", title: "Low tomorrow morning", kind: "temp", wmsUrl: NDFD_WMS, wmsLayer: "", restUrl: NDFD_REST, restLayer: 127, refreshMinutes: 30, credit: NWS_CREDIT, slot: { kind: "lo", daysAhead: 1 } },
  { key: "loDayAfter", group: "Temperature forecast", label: "Low day after tomorrow", title: "Low day after tomorrow (morning)", kind: "temp", wmsUrl: NDFD_WMS, wmsLayer: "", restUrl: NDFD_REST, restLayer: 127, refreshMinutes: 30, credit: NWS_CREDIT, slot: { kind: "lo", daysAhead: 2 } },
];

export const WEATHER_GROUPS = ["Rain that fell", "Rain forecast", "Temperature forecast"] as const;

/** One class of a colour key, as /api/map-legend returns it. */
export interface LegendEntry {
  /** Lower edge of the class (or the sampled degree, on a ramp), in `unit`. */
  from: number;
  /** Upper edge, or null for an open top class or a ramp sample. */
  to: number | null;
  /** The class colour, read from NOAA's own swatch, as #rrggbb. */
  color: string;
}

export interface LegendPayload {
  layer: WeatherLayerKey;
  unit: "in" | "F";
  /** "classes": separate bins. "ramp": a continuous scale sampled every 5 degF. */
  kind: "classes" | "ramp";
  entries: LegendEntry[];
}

/** What /api/map-times returns: the NOAA layer and date behind each temperature option. */
export interface MapTimes {
  /** Today in Texas (Central time), YYYY-MM-DD. */
  today: string;
  layers: Partial<Record<WeatherLayerKey, { wmsLayer: string; date: string }>>;
  /** True when NOAA's valid times could not be read and the hour of day was used. */
  estimated: boolean;
}
