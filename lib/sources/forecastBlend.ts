import type { ExtendedForecastDay } from "@/lib/sources/openmeteo";

/**
 * The forecast AFTER the National Weather Service's days, chosen by the user
 * on 2026-12-01:
 *
 *   1. NOAA's National Blend of Models (NBM), out to day 11. A US-made
 *      multi-model ensemble: NOAA combines US, Canadian and European models
 *      and calibrates the mix against US weather stations. It is what the
 *      National Weather Service's own forecast is built from, so it continues
 *      on from the NWS days without a jump.
 *   2. After the blend ends: the average of three ensembles (US GEFS, 31 runs;
 *      Canadian GEPS, 21; European ECMWF, 51), EACH COUNTRY WEIGHTED EQUALLY.
 *      Pooling the runs instead would hand the European model half the vote
 *      purely because it runs more members.
 *
 * This replaced a single run of the American GFS (Open-Meteo's default for
 * Texas). Measured at the default point on 2026-12-01, that one run put
 * 1.17 in of rain on day 9 where the NBM said 0.21 and the European ensemble
 * 0.29: a single run that far out is one possible future, not a forecast.
 *
 * Both come from Open-Meteo (free, non-commercial terms, as before). Each
 * source fails on its own: if one is down the other fills what it can.
 */

const FORECAST = "https://api.open-meteo.com/v1/forecast";
const ENSEMBLE = "https://ensemble-api.open-meteo.com/v1/ensemble";

/** The three ensembles, with the suffix Open-Meteo gives their columns. */
const ENSEMBLES = [
  { model: "gfs05", suffix: "ncep_gefs05", name: "US" },
  { model: "gem_global", suffix: "gem_global_ensemble", name: "Canadian" },
  { model: "ecmwf_ifs025", suffix: "ecmwf_ifs025_ensemble", name: "European" },
] as const;

/** 0.01 in: the threshold the NWS uses for a "chance of rain". */
const WET_MM = 0.254;

export type ExtendedBy = "nbm" | "ensemble";

export interface BlendDay extends ExtendedForecastDay {
  /** Which forecast this day came from. */
  by: ExtendedBy;
  /** For ensemble days, the countries whose models reached this day. */
  models?: string[];
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * A sky symbol from cloud cover and chance of rain, as a WMO code so the day
 * tiles can draw it like any other. Used for ensemble days (which publish no
 * weather code) and for blend days whose code says drizzle on a day with
 * little chance of rain.
 */
export function codeFromCloud(cloudPct: number | null, pop: number | null): number | null {
  if (pop !== null && pop >= 50) return 80; // showers
  if (cloudPct === null) return null;
  if (cloudPct < 20) return 0;
  if (cloudPct < 45) return 1;
  if (cloudPct < 75) return 2;
  return 3;
}

/**
 * Asked fresh every time, never from Next's saved-copy cache.
 *
 * This used `next: { revalidate: 3600 }`, meaning "keep a copy, refresh it
 * hourly". On 2026-12-14 the live site was found serving the copy saved on
 * 1 December for its default field (its most-visited address), while every
 * other place refreshed normally: two weeks of days 9-16 silently missing,
 * because the page rightly drops days that have passed. The cause inside the
 * cache was never pinned down, so the cache is not used. Nothing is lost: the
 * whole /api/forecast answer is already shared at the CDN for an hour per
 * place, so Open-Meteo is still asked at most about once an hour per place.
 */
async function getJson(url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal, cache: "no-store" });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Open-Meteo returned ${res.status}: ${body.slice(0, 160) || res.statusText}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

/**
 * Today's date in the time zone Open-Meteo answered in, since its days are
 * that zone's days. A forecast never shows a day that has already passed:
 * with a stale answer, days before today are what give it away.
 */
function todayIn(json: Record<string, unknown>): string {
  const tz = typeof json.timezone === "string" && json.timezone ? json.timezone : "America/Chicago";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/** NOAA's National Blend of Models, one row per day it covers. */
async function fetchNbm(lat: number, lon: number, signal?: AbortSignal): Promise<BlendDay[]> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    daily: [
      "temperature_2m_max",
      "temperature_2m_min",
      "precipitation_sum",
      "precipitation_probability_max",
      "weather_code",
      "cloud_cover_mean",
    ].join(","),
    models: "ncep_nbm_conus",
    forecast_days: "16",
    timezone: "America/Chicago",
  });
  const json = await getJson(`${FORECAST}?${params}`, signal);
  const d = (json.daily ?? {}) as Record<string, unknown[]>;
  const time = (d.time ?? []) as string[];
  const today = todayIn(json);
  const out: BlendDay[] = [];
  time.forEach((date, i) => {
    if (date < today) return;
    const tmax = num(d.temperature_2m_max?.[i]);
    const tmin = num(d.temperature_2m_min?.[i]);
    if (tmax === null && tmin === null) return; // past the blend's last day
    const pop = num(d.precipitation_probability_max?.[i]);
    let code = num(d.weather_code?.[i]);
    // The blend marks drizzle on days with a few hundredths of an inch and a
    // 1% chance; a drizzle symbol on such a day reads as a wet day.
    if (code !== null && code >= 51 && code <= 82 && (pop ?? 0) < 30) {
      code = codeFromCloud(num(d.cloud_cover_mean?.[i]), pop);
    }
    out.push({
      date,
      tmax,
      tmin,
      tmean: tmax !== null && tmin !== null ? (tmax + tmin) / 2 : null,
      precip: num(d.precipitation_sum?.[i]),
      precipProb: pop,
      weatherCode: code,
      by: "nbm",
    });
  });
  return out;
}

/**
 * The three ensembles averaged with equal weight per country. Each model's
 * figure for a day is the mean of its own runs; the day's value is the mean
 * of those model figures. Chance of rain is the share of a model's runs with
 * at least 0.01 in, averaged across models the same way.
 */
async function fetchEnsemble(lat: number, lon: number, signal?: AbortSignal): Promise<BlendDay[]> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    daily: ["temperature_2m_max", "temperature_2m_min", "precipitation_sum", "cloud_cover_mean"].join(","),
    models: ENSEMBLES.map((e) => e.model).join(","),
    forecast_days: "16",
    timezone: "America/Chicago",
  });
  const json = await getJson(`${ENSEMBLE}?${params}`, signal);
  const d = (json.daily ?? {}) as Record<string, unknown[]>;
  const time = (d.time ?? []) as string[];
  const keys = Object.keys(d);

  /** Every run's column for one variable of one model (control + members). */
  const columns = (variable: string, suffix: string) =>
    keys.filter(
      (k) => k === `${variable}_${suffix}` || (k.startsWith(`${variable}_member`) && k.endsWith(`_${suffix}`))
    );

  const today = todayIn(json);
  const out: BlendDay[] = [];
  time.forEach((date, i) => {
    if (date < today) return;
    const perModel: Array<{ name: string; tmax: number; tmin: number; precip: number; wet: number; cloud: number | null }> = [];
    for (const e of ENSEMBLES) {
      const vals = (v: string) =>
        columns(v, e.suffix)
          .map((k) => num(d[k]?.[i]))
          .filter((x): x is number => x !== null);
      const hi = vals("temperature_2m_max");
      const lo = vals("temperature_2m_min");
      const pr = vals("precipitation_sum");
      const cl = vals("cloud_cover_mean");
      // A model counts for a day only when most of its runs reach it.
      if (hi.length < 5 || lo.length < 5 || pr.length < 5) continue;
      perModel.push({
        name: e.name,
        tmax: mean(hi),
        tmin: mean(lo),
        precip: mean(pr),
        wet: pr.filter((x) => x >= WET_MM).length / pr.length,
        cloud: cl.length ? mean(cl) : null,
      });
    }
    if (!perModel.length) return;
    const pop = Math.round(mean(perModel.map((m) => m.wet)) * 100);
    const clouds = perModel.map((m) => m.cloud).filter((x): x is number => x !== null);
    const tmax = mean(perModel.map((m) => m.tmax));
    const tmin = mean(perModel.map((m) => m.tmin));
    out.push({
      date,
      tmax,
      tmin,
      tmean: (tmax + tmin) / 2,
      precip: mean(perModel.map((m) => m.precip)),
      precipProb: pop,
      weatherCode: codeFromCloud(clouds.length ? mean(clouds) : null, pop),
      by: "ensemble",
      models: perModel.map((m) => m.name),
    });
  });
  return out;
}

/**
 * Days 1-16: the blend where it reaches, then the three-model ensemble. The
 * caller keeps only the days after the National Weather Service's own.
 */
export async function fetchExtendedBlend(lat: number, lon: number, signal?: AbortSignal): Promise<BlendDay[]> {
  const [nbm, ens] = await Promise.allSettled([fetchNbm(lat, lon, signal), fetchEnsemble(lat, lon, signal)]);
  const a = nbm.status === "fulfilled" ? nbm.value : [];
  const b = ens.status === "fulfilled" ? ens.value : [];
  if (!a.length && !b.length) {
    const why = [nbm, ens]
      .map((r) => (r.status === "rejected" ? String(r.reason?.message ?? r.reason) : null))
      .filter(Boolean)
      .join("; ");
    // Also reached when every day returned had already passed: better an
    // honest "unavailable" than a quietly shorter forecast.
    throw new Error(why || "No current extended forecast for this point.");
  }
  const lastNbm = a.length ? a[a.length - 1].date : "";
  return [...a, ...b.filter((x) => x.date > lastNbm)];
}
