import { NextResponse } from "next/server";
import { tooMany, DEGRADED_CACHE } from "@/lib/api/guard";
import { shared } from "@/lib/api/shared";
import { WEATHER_LAYERS, type LegendEntry, type LegendPayload } from "@/lib/map/weatherLayers";
import { swatchColor } from "@/lib/map/swatchColor";

export const runtime = "nodejs";

/**
 * GET /api/map-legend?layer=<key>
 *
 * A compact colour key for one of the NOAA weather layers on the map.
 *
 * WHY A ROUTE. NOAA's own legend images are drawn for a big screen: the rain
 * keys are 324-342 px tall (taller than the whole map here) and the
 * temperature key is one row per degree, 2,538 px. The same colours are
 * published as data in each service's REST legend, one tiny 20 x 20 swatch per
 * class, but that file is 155 KB to 1.9 MB because it covers every layer in
 * the service. The server reads it once a day, reads the colour out of each
 * swatch (lib/map/swatchColor.ts), and hands the phone a few hundred bytes:
 * the class edges and their colours, which the map draws as one bar.
 *
 * The caller names a layer from a fixed list; nothing it sends reaches the
 * upstream address, which is built entirely from that list.
 */

interface RestLegend {
  layers?: Array<{
    layerId: number;
    legend?: Array<{ label?: string; imageData?: string; contentType?: string }>;
  }>;
  /** ArcGIS reports some failures as HTTP 200 with this instead of `layers`. */
  error?: { message?: string };
}

const BASE64 = /^[A-Za-z0-9+/=]+$/;
const DAY = 24 * 3600 * 1000;
const kept = new Map<string, { at: number; json: RestLegend }>();

/** The whole service legend, kept for a day per server instance. */
async function serviceLegend(restUrl: string): Promise<RestLegend> {
  const hit = kept.get(restUrl);
  if (hit && Date.now() - hit.at < DAY) return hit.json;
  return shared(`legend:${restUrl}`, async () => {
    const res = await fetch(`${restUrl}/legend?f=json`, {
      signal: AbortSignal.timeout(30_000),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`NOAA legend returned ${res.status}`);
    const json = (await res.json()) as RestLegend;
    /*
     * KEEP ONLY A REAL LEGEND. ArcGIS can answer 200 with an error body, or
     * with a legend missing layers while the service is mid-update. Kept for
     * a day, one bad reply would blank a colour key for a day; found in
     * testing on 2026-12-01, when the observed-rain keys all failed together.
     */
    if (!Array.isArray(json.layers) || json.layers.length === 0) {
      throw new Error(json.error?.message ?? "NOAA's legend came back empty");
    }
    kept.set(restUrl, { at: Date.now(), json });
    return json;
  });
}

const num = (s: string) => Number(s.replace(/[^0-9.\-]/g, ""));

/** "0.5 to 0.75", "Greater than or equal to 10", or QPF's single "1.25". */
function rainClasses(legend: Array<{ label?: string; imageData?: string }>, singleValues: boolean): LegendEntry[] {
  const out: LegendEntry[] = [];
  for (const e of legend) {
    const label = (e.label ?? "").trim();
    const png = e.imageData ?? "";
    if (!png || !BASE64.test(png)) continue;
    const color = swatchColor(png);
    if (!color) continue;
    // "Less than 0.01" and "Missing data" are not rain amounts; the map draws
    // nothing (or grey) there, and the key only names amounts.
    if (/less than|missing/i.test(label) || label === "") continue;
    if (singleValues) {
      const v = num(label);
      if (!Number.isFinite(v) || v <= 0) continue;
      out.push({ from: v, to: null, color });
    } else {
      const ge = /greater than or equal to\s*([\d.]+)/i.exec(label);
      if (ge) {
        out.push({ from: Number(ge[1]), to: null, color });
        continue;
      }
      const m = /([\d.]+)\s*to\s*([\d.]+)/i.exec(label);
      if (m) out.push({ from: Number(m[1]), to: Number(m[2]), color });
    }
  }
  out.sort((a, b) => a.from - b.from);
  // QPF lists each class by its lower edge only; the next class closes it.
  if (singleValues) for (let i = 0; i < out.length - 1; i++) out[i].to = out[i + 1].from;
  return out;
}

/**
 * NDFD's 140 one-degree classes, sampled every 5 degF from -10 to 110: the
 * range a Texas forecast can reach, and enough steps to read as a smooth ramp.
 * Labels look like "71.99999999 - 72"; the upper edge is the degree.
 */
function tempRamp(legend: Array<{ label?: string; imageData?: string }>): LegendEntry[] {
  const out: LegendEntry[] = [];
  for (const e of legend) {
    const png = e.imageData ?? "";
    if (!png || !BASE64.test(png)) continue;
    const color = swatchColor(png);
    if (!color) continue;
    const parts = (e.label ?? "").split(" - ");
    const upper = Math.round(num(parts[parts.length - 1] ?? ""));
    if (!Number.isFinite(upper) || upper % 5 !== 0 || upper < -10 || upper > 110) continue;
    if (out.some((x) => x.from === upper)) continue;
    out.push({ from: upper, to: null, color });
  }
  return out.sort((a, b) => a.from - b.from);
}

export async function GET(req: Request) {
  const limited = tooMany(req, "map-legend");
  if (limited) return limited;

  const key = new URL(req.url).searchParams.get("layer") ?? "";
  const def = WEATHER_LAYERS.find((l) => l.key === key);
  if (!def) {
    return NextResponse.json({ error: "Unknown map layer." }, { status: 400 });
  }

  try {
    const json = await serviceLegend(def.restUrl);
    const layer = json.layers?.find((l) => l.layerId === def.restLayer);
    const legend = layer?.legend ?? [];
    const entries =
      def.kind === "temp"
        ? tempRamp(legend)
        : rainClasses(legend, def.kind === "qpf");
    if (!entries.length) {
      // The kept copy is no good for this layer: drop it so the next request
      // asks NOAA afresh instead of repeating the failure for a day.
      kept.delete(def.restUrl);
      console.warn(
        `[map-legend] ${def.key}: layer ${def.restLayer} ${layer ? `had ${legend.length} entries, first "${legend[0]?.label ?? ""}"` : "missing"} in a legend of ${json.layers?.length ?? 0} layers`
      );
      throw new Error("NOAA's legend held no colours for this layer.");
    }

    const body: LegendPayload = {
      layer: def.key,
      unit: def.kind === "temp" ? "F" : "in",
      kind: def.kind === "temp" ? "ramp" : "classes",
      entries,
    };
    return NextResponse.json(body, {
      headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400" },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json(
      { error: `The colour key could not be read from NOAA (${msg}).` },
      { status: 502, headers: { "Cache-Control": DEGRADED_CACHE } }
    );
  }
}
