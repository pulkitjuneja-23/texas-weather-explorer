import { NextResponse } from "next/server";
import { tooMany } from "@/lib/api/guard";
import { shared } from "@/lib/api/shared";
import { NDFD_REST, NDFD_SLOTS, WEATHER_LAYERS, type MapTimes } from "@/lib/map/weatherLayers";

export const runtime = "nodejs";

/**
 * GET /api/map-times
 *
 * Which of NOAA's forecast-temperature layers is "tomorrow" and which is "the
 * day after", right now.
 *
 * NOAA numbers those layers by forecast period, not by date: "Day 1" is
 * today's high until the evening and tomorrow's after. Checked on 2026-12-01
 * at 4 PM: Day 1 was valid until 6 PM that same day (today's high), Day 2 was
 * tomorrow. A fixed "Day 1 = tomorrow" would show the wrong day for most of
 * every day. So this asks NOAA itself: an `identify` at one Texas point
 * returns each layer's source file, whose name carries its valid end time
 * (e.g. `maxt_conus_20261201T220000Z_20261202T000000Z`).
 *
 * If NOAA cannot be asked, the hour of day decides instead, and the answer
 * says it was estimated.
 */

const CENTRAL = "America/Chicago";
const dayOf = new Intl.DateTimeFormat("en-CA", {
  timeZone: CENTRAL,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const hourOf = new Intl.DateTimeFormat("en-US", { timeZone: CENTRAL, hour: "numeric", hourCycle: "h23" });

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "20261202T000000Z" -> epoch ms. */
function parseStamp(s: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

interface Identify {
  results?: Array<{ layerId?: number; attributes?: Record<string, string> }>;
}

/** The Central-time date each NDFD slot is valid for, from NOAA's file names. */
async function slotDates(): Promise<Map<number, string>> {
  const params = new URLSearchParams({
    // Central Texas; every slot covers the whole state, so one point answers.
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
    out.set(r.layerId, dayOf.format(new Date(end - 60_000)));
  }
  return out;
}

export async function GET(req: Request) {
  const limited = tooMany(req, "map-times");
  if (limited) return limited;

  const now = Date.now();
  const today = dayOf.format(new Date(now));
  const body: MapTimes = { today, layers: {}, estimated: false };

  let dates: Map<number, string> | null = null;
  try {
    dates = await shared("ndfd-times", slotDates);
    if (dates.size < 3) dates = null;
  } catch (e) {
    console.warn("[map-times]", e instanceof Error ? e.message : e);
  }

  for (const layer of WEATHER_LAYERS) {
    if (!layer.slot) continue;
    const want = addDays(today, layer.slot.daysAhead);
    const candidates = NDFD_SLOTS.filter((s) => s.kind === layer.slot!.kind);
    let pick: (typeof NDFD_SLOTS)[number] | undefined;
    if (dates) {
      pick = candidates.find((s) => dates!.get(s.restLayer) === want);
    }
    if (!pick) {
      /*
       * Estimated: NOAA's highs roll to the next day at 6 PM, its lows in the
       * early morning. Also used when NOAA answered but no layer matched the
       * day, which happens WHILE NOAA ROLLS OVER: seen at 6 PM on 2026-12-01,
       * when for a few minutes its layers were a mix of the old and new run
       * and every temperature option went grey.
       */
      const hour = Number(hourOf.format(new Date(now)));
      const offset = layer.slot.kind === "hi" ? (hour >= 18 ? 0 : 1) : hour < 7 ? 1 : 0;
      pick = candidates.find((s) => s.period === layer.slot!.daysAhead + offset);
      body.estimated = true;
    }
    if (pick) body.layers[layer.key] = { wmsLayer: pick.wmsLayer, date: want };
  }

  return NextResponse.json(body, {
    headers: {
      // An estimate is kept only a minute, so NOAA's real dates replace it soon.
      "Cache-Control": body.estimated
        ? "public, max-age=0, s-maxage=60"
        : "public, max-age=300, s-maxage=900, stale-while-revalidate=900",
    },
  });
}
