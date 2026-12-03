/**
 * Which calendar day each of NOAA's forecast-temperature layers covers, right
 * now. SERVER-ONLY (it calls NOAA).
 *
 * NOAA numbers those layers by forecast PERIOD, not by date: "Day 1" is today's
 * high until the evening and tomorrow's after. Checked on 2026-12-01 at 4 PM:
 * Day 1 was valid until 6 PM that same day (today's high), Day 2 was tomorrow.
 * So NOAA is asked: an `identify` at one point returns each layer's source
 * file, whose name carries its valid end time, e.g.
 * `maxt_conus_20261201T220000Z_20261202T000000Z`.
 *
 * Used by /api/map-times (which layer is "tomorrow") and by /api/map-image
 * (which refuses to store a picture under a date its layer no longer covers).
 */

import { NDFD_REST, NDFD_SLOTS } from "./weatherLayers";

export const CENTRAL = "America/Chicago";

export const centralDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: CENTRAL,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** "20261202T000000Z" -> epoch ms. */
function parseStamp(s: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

interface Identify {
  results?: Array<{ layerId?: number; attributes?: Record<string, string> }>;
}

/** The Central-time date each NDFD layer (by REST id) is valid for, from NOAA's file names. */
export async function slotDates(): Promise<Map<number, string>> {
  const params = new URLSearchParams({
    // Central Texas; every layer covers the whole country, so one point answers.
    geometry: "-97.35,31.06",
    geometryType: "esriGeometryPoint",
    sr: "4326",
    layers: `all:${NDFD_SLOTS.map((s) => s.restLayer).join(",")}`,
    tolerance: "1",
    mapExtent: "-98,30,-96,32",
    imageDisplay: "400,400,96",
    returnGeometry: "false",
    f: "json",
  });
  const res = await fetch(`${NDFD_REST}/identify?${params}`, {
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`NOAA identify returned ${res.status}`);
  const json = (await res.json()) as Identify;
  const out = new Map<number, string>();
  for (const r of json.results ?? []) {
    const name = r.attributes?.name ?? "";
    const end = parseStamp(name.split("_").pop() ?? "");
    if (r.layerId === undefined || end === null) continue;
    // The last minute of the period: a high ending 6 PM is that day's, a low
    // ending 6 AM is that morning's.
    out.set(r.layerId, centralDay.format(new Date(end - 60_000)));
  }
  return out;
}
