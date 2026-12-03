import { NextResponse } from "next/server";
import { tooMany } from "@/lib/api/guard";
import { shared } from "@/lib/api/shared";
import {
  CONUS_PICTURE,
  NDFD_REST,
  NDFD_SLOTS,
  PICTURE_HOURS,
  PICTURE_WIDTH,
  WEATHER_LAYERS,
} from "@/lib/map/weatherLayers";
import { slotDates } from "@/lib/map/ndfdTimes";

export const runtime = "nodejs";

/**
 * GET /api/map-image?layer=qpe24
 * GET /api/map-image?layer=ndfd131&valid=2026-12-03
 *
 * One NOAA weather layer as ONE picture of the lower 48, shared by every
 * visitor through Vercel's CDN until it is due for renewal (PICTURE_HOURS:
 * observed rain 2 h, forecasts 6 h). See CONUS_PICTURE in weatherLayers.ts for
 * why one picture of the whole country loses nothing.
 *
 * WHY. NOAA draws each picture on request, which took 1.3-10 s on 2026-12-02.
 * Asked once per renewal instead of once per visitor, that wait is paid by
 * nobody: `stale-while-revalidate` hands the previous picture to the visitor
 * who arrives after it expires while a new one is fetched behind the scenes.
 * It is also kinder to NOAA's servers.
 *
 * SAFETY. The layer comes from a fixed list and nothing the caller sends
 * reaches NOAA's address except a REST id from that list. A failed fetch is
 * never cached (no-store), so the map falls back to asking NOAA for a picture
 * of the view, as it always could.
 *
 * TEMPERATURE PERIODS ROLL OVER. NOAA's layer for "period 2" is tomorrow's high
 * until about 6 PM and the day after's from then on. So the date the picture is
 * for is part of the address (`valid`), and the route checks with NOAA that
 * the layer still covers that date before fetching. Without the check, a
 * request arriving just after the rollover would store the day after's
 * temperatures under tomorrow's address for 6 hours.
 */

interface Source {
  restUrl: string;
  restLayer: number;
  hours: number;
  width: number;
  ndfd: boolean;
}

const SOURCES = new Map<string, Source>();
for (const l of WEATHER_LAYERS) {
  if (l.slot) continue;
  SOURCES.set(l.key, {
    restUrl: l.restUrl,
    restLayer: l.restLayer,
    hours: PICTURE_HOURS[l.kind],
    width: PICTURE_WIDTH[l.kind],
    ndfd: false,
  });
}
for (const s of NDFD_SLOTS) {
  SOURCES.set(`ndfd${s.restLayer}`, {
    restUrl: NDFD_REST,
    restLayer: s.restLayer,
    hours: PICTURE_HOURS.temp,
    width: PICTURE_WIDTH.temp,
    ndfd: true,
  });
}

/** Web Mercator metres for a longitude/latitude. */
function mercator(lon: number, lat: number): [number, number] {
  const R = 6378137;
  const x = (R * lon * Math.PI) / 180;
  const y = R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  return [x, y];
}

const [X0, Y0] = mercator(CONUS_PICTURE.west, CONUS_PICTURE.south);
const [X1, Y1] = mercator(CONUS_PICTURE.east, CONUS_PICTURE.north);
/** Height for a width, keeping the picture's shape. */
const heightFor = (width: number) => Math.round((width * (Y1 - Y0)) / (X1 - X0));

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * One retry after a second. NOAA's map server answers the odd request with a
 * 502 or 504 that succeeds when repeated (seen on 2026-12-02 while testing
 * this); a single retry here saves every visitor from falling back to
 * close-ups until the next request comes along.
 */
async function fetchPicture(src: Source): Promise<ArrayBuffer> {
  try {
    return await fetchPictureOnce(src);
  } catch {
    await new Promise((r) => setTimeout(r, 1000));
    return fetchPictureOnce(src);
  }
}

async function fetchPictureOnce(src: Source): Promise<ArrayBuffer> {
  const params = new URLSearchParams({
    bbox: [X0, Y0, X1, Y1].map((v) => v.toFixed(0)).join(","),
    bboxSR: "3857",
    imageSR: "3857",
    size: `${src.width},${heightFor(src.width)}`,
    // 256 colours is plenty for these keys (they have tens of classes) and
    // roughly halves the file against 32-bit PNG: 77-955 KB a layer.
    format: "png8",
    transparent: "true",
    layers: `show:${src.restLayer}`,
    f: "image",
  });
  const res = await fetch(`${src.restUrl}/export?${params}`, {
    signal: AbortSignal.timeout(45_000),
    cache: "no-store",
  });
  const type = res.headers.get("content-type") ?? "";
  // ArcGIS reports some failures as a 200 carrying JSON or XML, not an image.
  if (!res.ok || !type.startsWith("image/png")) {
    throw new Error(`NOAA export returned ${res.status} ${type}`);
  }
  const body = await res.arrayBuffer();
  if (body.byteLength < 1000) throw new Error(`NOAA export returned only ${body.byteLength} bytes`);
  return body;
}

export async function GET(req: Request) {
  const limited = tooMany(req, "map-image");
  if (limited) return limited;

  const url = new URL(req.url);
  const key = url.searchParams.get("layer") ?? "";
  const src = SOURCES.get(key);
  if (!src) return NextResponse.json({ error: "Unknown layer." }, { status: 400, headers: NO_STORE });
  // The CDN keeps one copy per exact address, so any extra parameter would be
  // a way to skip the shared copy and make this route call NOAA every time.
  for (const name of url.searchParams.keys()) {
    if (name !== "layer" && !(src.ndfd && name === "valid")) {
      return NextResponse.json({ error: `Unexpected parameter "${name}".` }, { status: 400, headers: NO_STORE });
    }
  }

  let valid = "";
  if (src.ndfd) {
    valid = url.searchParams.get("valid") ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(valid)) {
      return NextResponse.json({ error: "A temperature layer needs its date." }, { status: 400, headers: NO_STORE });
    }
    let dates: Map<number, string> | null = null;
    try {
      dates = await shared("ndfd-times", slotDates);
    } catch (e) {
      console.warn("[map-image] could not check the forecast period:", e instanceof Error ? e.message : e);
    }
    if (dates?.get(src.restLayer) !== valid) {
      // Rolled over, mid-rollover, or NOAA unreachable: do not store anything.
      return NextResponse.json(
        { error: "That forecast period does not cover this date right now." },
        { status: 409, headers: NO_STORE }
      );
    }
  }

  try {
    const png = await shared(`map-image:${key}:${valid}`, () => fetchPicture(src));
    return new Response(png, {
      headers: {
        "Content-Type": "image/png",
        // Browsers re-check after 10 minutes; the CDN keeps the picture for
        // the layer's renewal time and then serves the old one for up to a day
        // while a new one is fetched (or while NOAA is down).
        "Cache-Control": `public, max-age=600, s-maxage=${src.hours * 3600}, stale-while-revalidate=86400`,
      },
    });
  } catch (e) {
    console.warn(`[map-image] ${key}:`, e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "NOAA did not return the picture." }, { status: 502, headers: NO_STORE });
  }
}
