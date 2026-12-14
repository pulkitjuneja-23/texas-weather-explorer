/**
 * NOAA / National Weather Service — api.weather.gov.
 *
 * The authoritative near-term forecast for a US point, and the tier a grower
 * should weight most heavily. Free, no key, but it does require a real
 * User-Agent with contact info or it will start refusing requests.
 *
 * Two hops: /points/{lat},{lon} resolves the forecast office + grid cell, then
 * /gridpoints/{office}/{x},{y}/forecast returns 14 day/night periods = 7 days
 * in words, and /gridpoints/{office}/{x},{y} the numbers behind them (high,
 * low, rain amount, chance of rain) for about 7.5 days. The second hop's two
 * requests run together.
 */

// NWS asks for a way to reach whoever runs the client; the repository's issues
// are that route. The repository was renamed to match the site on 19 October
// 2026; the old address still forwards.
const UA =
  "TexasWeatherExplorer/0.1 (github.com/pulkitjuneja-23/texas-weather-explorer; contact via repo issues)";

export interface NWSPeriod {
  number: number;
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  /** Value in `temperatureUnit`, as issued (NWS gives F for US offices). */
  temperature: number;
  temperatureUnit: string;
  precipProb: number | null;
  windSpeed: string;
  windDirection: string;
  shortForecast: string;
  detailedForecast: string;
  icon: string;
}

/**
 * One local calendar day of the NWS forecast grid, in metric.
 *
 * The grid is the NUMBERS behind the word forecast: the high, the low, the
 * forecast rain amount (QPF) and the chance of rain, each issued for its own
 * time interval. `gridToDaily` turns those intervals into days.
 */
export interface NWSDay {
  /** Local calendar date in the forecast cell's own time zone, YYYY-MM-DD. */
  date: string;
  /** Daytime high, degC. */
  tmaxC: number | null;
  /** The low of the night ENDING on this morning, degC. */
  tminC: number | null;
  /** Forecast rain amount for the hours of this day the grid covers, mm. */
  qpfMm: number | null;
  /** Highest chance of rain at any hour of the day, percent. */
  pop: number | null;
  /**
   * How many hours of this day the rain amount covers. Today starts at the
   * hour the forecast was issued, so it is "the rest of today", not a whole day.
   */
  hoursCovered: number;
}

export interface NWSForecast {
  office: string;
  gridX: number;
  gridY: number;
  timeZone: string;
  updated: string | null;
  periods: NWSPeriod[];
  /** Day-by-day numbers from the forecast grid; empty when the grid failed. */
  daily: NWSDay[];
  /** Why `daily` is empty, when the grid could not be read. */
  dailyError: string | null;
  /** When the grid was issued (it is updated separately from the words). */
  gridUpdated: string | null;
}

interface PointsResponse {
  properties?: {
    gridId?: string;
    gridX?: number;
    gridY?: number;
    forecast?: string;
    forecastGridData?: string;
    timeZone?: string;
    relativeLocation?: { properties?: { city?: string; state?: string } };
  };
}

/** One element of the forecast grid: values over "start/ISO-8601-duration". */
export interface GridSeries {
  uom?: string;
  values?: Array<{ validTime: string; value: number | null }>;
}

export interface GridProperties {
  updateTime?: string;
  maxTemperature?: GridSeries;
  minTemperature?: GridSeries;
  quantitativePrecipitation?: GridSeries;
  probabilityOfPrecipitation?: GridSeries;
}

interface ForecastResponse {
  properties?: {
    updated?: string;
    periods?: Array<{
      number: number;
      name: string;
      startTime: string;
      endTime: string;
      isDaytime: boolean;
      temperature: number;
      temperatureUnit: string;
      probabilityOfPrecipitation?: { value: number | null };
      windSpeed: string;
      windDirection: string;
      shortForecast: string;
      detailedForecast: string;
      icon: string;
    }>;
  };
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    signal,
    headers: { "User-Agent": UA, Accept: "application/geo+json" },
    // Asked fresh, not from Next's saved-copy cache: the same cache froze the
    // days 9-16 forecast at the default field for two weeks (see getJson in
    // forecastBlend.ts). /api/forecast is shared at the CDN for an hour.
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`NWS ${url} returned ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

/**
 * The second hop's URLs come from the first response, so they are pinned to
 * the NWS host: a spoofed or altered reply must not be able to point this
 * server's fetch anywhere else.
 */
function pinned(url: string | undefined, what: string): string {
  if (!url) throw new Error(`NWS did not return a ${what} address for this point (outside US coverage?)`);
  if (!url.startsWith("https://api.weather.gov/")) {
    throw new Error(`NWS returned an unexpected ${what} address`);
  }
  return url;
}

/** Hours in an ISO 8601 duration such as PT6H, P1DT12H or P7DT15H. */
export function durationHours(dur: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(dur);
  if (!m) return 1;
  const h = (Number(m[1] ?? 0) * 24) + Number(m[2] ?? 0) + Math.round(Number(m[3] ?? 0) / 60);
  return Math.max(1, h);
}

const HOUR = 3_600_000;

/**
 * The forecast grid's intervals as local calendar days.
 *
 * Adapted from an hour-splitting routine in another of the authors' apps, with one
 * deliberate change for the low:
 *
 *  - RAIN AMOUNT: each interval's amount is spread evenly over its hours and
 *    every hour is put on the local day it starts in, then summed. A 6-hour
 *    amount from 9 PM to 3 AM therefore splits half and half across midnight.
 *  - HIGH: the daytime high goes on the day its interval STARTS.
 *  - LOW: the overnight low goes on the day its interval ENDS, i.e. the
 *    morning. Split by hours instead, as that routine did, one night's low
 *    touches two days, and each day's "low" becomes the colder of two nights.
 *  - CHANCE OF RAIN: the highest chance at any hour of the day.
 *
 * Days are in the forecast cell's own time zone (`Intl` handles daylight
 * saving), so "Thursday" means Thursday in Texas, not in UTC.
 */
export function gridToDaily(g: GridProperties, timeZone: string): NWSDay[] {
  const dayOf = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const key = (ms: number) => dayOf.format(new Date(ms));

  const parse = (validTime: string) => {
    const [s, dur] = validTime.split("/");
    const t0 = Date.parse(s);
    return { t0, h: durationHours(dur ?? "PT1H") };
  };

  // The grid has always been metric; converted defensively in case an office
  // ever serves its own units.
  const toC = (v: number, uom?: string) => (uom && /degF/i.test(uom) ? ((v - 32) * 5) / 9 : v);
  const toMm = (v: number, uom?: string) => (uom && /in(ch)?$/i.test(uom) ? v * 25.4 : v);

  const days = new Map<string, NWSDay>();
  const day = (date: string): NWSDay => {
    let d = days.get(date);
    if (!d) {
      d = { date, tmaxC: null, tminC: null, qpfMm: null, pop: null, hoursCovered: 0 };
      days.set(date, d);
    }
    return d;
  };

  for (const { validTime, value } of g.maxTemperature?.values ?? []) {
    if (value === null || !Number.isFinite(value)) continue;
    const { t0 } = parse(validTime);
    const d = day(key(t0));
    const c = toC(value, g.maxTemperature?.uom);
    d.tmaxC = d.tmaxC === null ? c : Math.max(d.tmaxC, c);
  }

  for (const { validTime, value } of g.minTemperature?.values ?? []) {
    if (value === null || !Number.isFinite(value)) continue;
    const { t0, h } = parse(validTime);
    // The last hour of the interval, so a night ending at 9 AM is that morning.
    const d = day(key(t0 + (h - 1) * HOUR));
    const c = toC(value, g.minTemperature?.uom);
    d.tminC = d.tminC === null ? c : Math.min(d.tminC, c);
  }

  for (const { validTime, value } of g.quantitativePrecipitation?.values ?? []) {
    if (value === null || !Number.isFinite(value)) continue;
    const { t0, h } = parse(validTime);
    const perHour = toMm(value, g.quantitativePrecipitation?.uom) / h;
    for (let k = 0; k < h; k++) {
      const d = day(key(t0 + k * HOUR));
      d.qpfMm = (d.qpfMm ?? 0) + perHour;
      d.hoursCovered += 1;
    }
  }

  for (const { validTime, value } of g.probabilityOfPrecipitation?.values ?? []) {
    if (value === null || !Number.isFinite(value)) continue;
    const { t0, h } = parse(validTime);
    for (let k = 0; k < h; k++) {
      const d = day(key(t0 + k * HOUR));
      d.pop = d.pop === null ? value : Math.max(d.pop, value);
    }
  }

  const out = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1));

  /*
   * Drop trailing days the rain amount does not fully cover. The grid ends
   * part-way through its last day, and a rain total for half a day drawn
   * beside whole days reads as a drier day than it is. Those days are covered
   * by the days 8-16 forecast anyway. 23 hours counts as whole, because the
   * day the clocks go forward has only 23. The FIRST day is kept even though
   * it is partial: it is "the rest of today", and is labelled so.
   */
  while (out.length > 1 && out[out.length - 1].hoursCovered < 23) out.pop();

  // A day the grid gives no rain amount for at all is not a dry day.
  for (const d of out) if (d.hoursCovered === 0) d.qpfMm = null;
  return out;
}

export async function fetchNWSForecast(
  lat: number,
  lon: number,
  signal?: AbortSignal
): Promise<NWSForecast> {
  // NWS rejects excessive precision on the points endpoint.
  const la = Number(lat.toFixed(4));
  const lo = Number(lon.toFixed(4));

  const pts = await getJson<PointsResponse>(
    `https://api.weather.gov/points/${la},${lo}`,
    signal
  );
  const p = pts.properties;
  const forecastUrl = pinned(p?.forecast, "forecast");
  const timeZone = p?.timeZone ?? "America/Chicago";

  /*
   * The words and the grid are fetched together but fail separately. The
   * words drive the day tiles, which predate the grid and must not disappear
   * because the grid had a bad moment; a grid failure only empties `daily`.
   */
  const [words, grid] = await Promise.allSettled([
    getJson<ForecastResponse>(forecastUrl, signal),
    (async () => {
      const gridUrl = pinned(p?.forecastGridData, "forecast grid");
      return (await getJson<{ properties?: GridProperties }>(gridUrl, signal)).properties ?? {};
    })(),
  ]);
  if (words.status === "rejected") throw words.reason;
  const fc = words.value;
  const periods = fc.properties?.periods ?? [];

  let daily: NWSDay[] = [];
  let dailyError: string | null = null;
  let gridUpdated: string | null = null;
  if (grid.status === "fulfilled") {
    /*
     * Days before today are dropped. The grid can open with intervals that
     * began yesterday in the point's own time zone (seen west of Central,
     * including El Paso): a first "day" holding a few hours of yesterday and
     * no high, labelled "rest of today".
     */
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    daily = gridToDaily(grid.value, timeZone).filter((d) => d.date >= today);
    gridUpdated = grid.value.updateTime ?? null;
    if (!daily.length) dailyError = "The forecast grid held no days for this point.";
  } else {
    const r = grid.reason;
    dailyError = r instanceof Error ? r.message : String(r);
  }

  return {
    office: p?.gridId ?? "",
    gridX: p?.gridX ?? 0,
    gridY: p?.gridY ?? 0,
    timeZone,
    updated: fc.properties?.updated ?? null,
    daily,
    dailyError,
    gridUpdated,
    periods: periods.map((x) => ({
      number: x.number,
      name: x.name,
      startTime: x.startTime,
      endTime: x.endTime,
      isDaytime: x.isDaytime,
      temperature: x.temperature,
      temperatureUnit: x.temperatureUnit,
      precipProb: x.probabilityOfPrecipitation?.value ?? null,
      windSpeed: x.windSpeed,
      windDirection: x.windDirection,
      shortForecast: x.shortForecast,
      detailedForecast: x.detailedForecast,
      icon: x.icon,
    })),
  };
}
