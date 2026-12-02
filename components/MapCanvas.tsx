"use client";

import {
  MapContainer,
  TileLayer,
  WMSTileLayer,
  Pane,
  CircleMarker,
  Rectangle,
  AttributionControl,
  ZoomControl,
  ScaleControl,
  useMapEvents,
  useMap,
} from "react-leaflet";
import type { WMSParams } from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LatLon } from "@/lib/types";
import type { UnitSystem } from "@/lib/agro/units";
import { formatForecastDay } from "@/lib/format/date";
import {
  baseMaps,
  WEATHER_LAYERS,
  WEATHER_GROUPS,
  type BaseMapKey,
  type TileSpec,
  type WeatherLayerKey,
  type LegendPayload,
  type MapTimes,
} from "@/lib/map/weatherLayers";

/**
 * Client-only map.
 *
 * Uses CircleMarker rather than Marker on purpose — Leaflet's default marker
 * pulls PNG assets by relative URL, which breaks under bundlers.
 *
 * The default attribution control is replaced with `prefix={false}`. Leaflet
 * 1.9 ships a "Leaflet" credit with a flag glyph in its default prefix; the
 * map credits are required by the tile terms, that prefix is not.
 *
 * BACKGROUNDS AND WEATHER LAYERS (2026-12-01, modelled on another of the authors' maps, then
 * reworked the same day from the user's review):
 *
 *  - Satellite (default) and Topographic come from Esri when a key is set
 *    (NEXT_PUBLIC_ESRI_KEY): the satellite photo with town and county names
 *    and roads on top, and Esri's calmer terrain map. Streets is
 *    OpenStreetMap. Without a key, or once Esri stops answering (an expired
 *    key), only Streets is offered and the map switches to it by itself, so
 *    it is never blank (user's choice, 2026-12-01).
 *  - One NOAA weather layer at a time on top: rain that fell, rain forecast,
 *    or forecast highs and lows for tomorrow and the day after. It is
 *    see-through, and names stay readable through it: on the satellite photo
 *    Esri's label layer sits ABOVE the weather; on the light maps, whose
 *    names are printed into the map itself, the weather colours are blended
 *    in (multiply), which tints the map and leaves its dark lettering dark.
 *  - A Texas-only mask was tried on 2026-12-01 and removed the same day at the
 *    user's request (it "looked weird").
 */

interface Props {
  lat: number;
  lon: number;
  center: LatLon;
  onPick: (lat: number, lon: number) => void;
  /**
   * Grid cell size in degrees for the active source, drawn so the grower can
   * see the real resolution. Pass null for point/station sources.
   */
  cellSize?: { lat: number; lon: number } | null;
  /** For the colour key: inches or mm, degF or degC. */
  units?: UnitSystem;
  /** Kept for callers; the key no longer prints a note (user, 2026-12-01). */
  sourceName?: string | null;
}

/** Inlined at build time. A browser key by design, locked to the site's addresses in Esri's dashboard. */
const ESRI_KEY = process.env.NEXT_PUBLIC_ESRI_KEY || null;

function ClickHandler({ onPick }: { onPick: (lat: number, lon: number) => void }) {
  useMapEvents({
    click(e) {
      onPick(Number(e.latlng.lat.toFixed(4)), Number(e.latlng.lng.toFixed(4)));
    },
  });
  return null;
}

function Recenter({ lat, lon }: { lat: number; lon: number }) {
  const map = useMap();
  useEffect(() => {
    map.panTo([lat, lon], { animate: true });
  }, [lat, lon, map]);
  return null;
}

/**
 * A time bucket for the weather layer's request, so NOAA's image is asked for
 * again once per update cycle while the layer is on, and the browser can reuse
 * tiles within one cycle.
 */
function useRefreshBucket(minutes: number | null): number {
  const step = (minutes ?? 60) * 60_000;
  const [bucket, setBucket] = useState(() => Math.floor(Date.now() / step));
  useEffect(() => {
    if (minutes === null) return;
    setBucket(Math.floor(Date.now() / step));
    const id = setInterval(() => setBucket(Math.floor(Date.now() / step)), 60_000);
    return () => clearInterval(id);
  }, [minutes, step]);
  return bucket;
}

/** Rain edges in the chosen unit: inches as NOAA prints them, or mm. */
function rainEdge(inches: number, units: UnitSystem): string {
  if (units !== "metric") return String(+inches.toFixed(2));
  const mm = inches * 25.4;
  return mm < 1 ? mm.toFixed(1) : String(Math.round(mm));
}

function tempEdge(f: number, units: UnitSystem): string {
  return units === "metric" ? String(Math.round(((f - 32) * 5) / 9)) : String(f);
}

/** Temperature ramp labels: seven, every 15 degF across the Texas range. */
const TEMP_TICKS = [10, 25, 40, 55, 70, 85, 100];

/**
 * The colour key: a title, one bar, 7-9 numbers. Nothing else (user,
 * 2026-12-01: the notes under it covered the map). Sits bottom-left (user,
 * same day), just above the map's credit line, whose height it measures so
 * the two never overlap however the credit wraps.
 */
function Legend({
  layerKey,
  title,
  units,
  bottom,
}: {
  layerKey: WeatherLayerKey;
  title: string;
  units: UnitSystem;
  bottom: number;
}) {
  const def = WEATHER_LAYERS.find((l) => l.key === layerKey)!;
  const [data, setData] = useState<LegendPayload | null>(null);
  const [error, setError] = useState(false);
  // Open on a desktop; on a phone the map is under 300 px wide, so the key
  // starts as just its title and opens on a tap.
  const [open, setOpen] = useState(
    () => typeof window === "undefined" || !window.matchMedia("(max-width: 700px)").matches
  );

  useEffect(() => {
    let live = true;
    setData(null);
    setError(false);
    const read = async (): Promise<LegendPayload> => {
      const r = await fetch(`/api/map-legend?layer=${layerKey}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      return j as LegendPayload;
    };
    // One retry after two seconds: NOAA's service refuses the odd request
    // (seen in testing on 2026-12-01), and a brief hiccup should not leave
    // the key blank for as long as the layer is on.
    read()
      .catch(() => new Promise<LegendPayload>((ok, no) => setTimeout(() => read().then(ok, no), 2000)))
      .then((j) => live && setData(j))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [layerKey]);

  const unit =
    def.kind === "temp" ? (units === "metric" ? "°C" : "°F") : units === "metric" ? "mm" : "in";

  let bar = "";
  let ticks: Array<{ at: number; text: string }> = [];
  if (data && data.entries.length) {
    const n = data.entries.length;
    if (data.kind === "ramp") {
      const lo = data.entries[0].from;
      const hi = data.entries[n - 1].from;
      const pos = (v: number) => (v - lo) / (hi - lo);
      bar = `linear-gradient(to right, ${data.entries
        .map((e) => `${e.color} ${(pos(e.from) * 100).toFixed(1)}%`)
        .join(", ")})`;
      ticks = TEMP_TICKS.filter((v) => v > lo && v < hi).map((v) => ({ at: pos(v), text: tempEdge(v, units) }));
    } else {
      // Classes as hard-edged bands in one bar, so it reads as one key.
      bar = `linear-gradient(to right, ${data.entries
        .map((e, i) => `${e.color} ${((i / n) * 100).toFixed(2)}% ${(((i + 1) / n) * 100).toFixed(2)}%`)
        .join(", ")})`;
      // Every other class edge, skipping the first (the lightest rain is
      // obvious): 7-9 numbers, which is what fits a 200 px bar.
      const step = n > 18 ? 3 : 2;
      for (let i = 2; i < n; i += step) ticks.push({ at: i / n, text: rainEdge(data.entries[i].from, units) });
    }
  }

  return (
    <div className={`map-legend${open ? "" : " min"}`} style={{ bottom }}>
      <div className="ml-head">
        <span>
          {title} <span className="muted">({unit})</span>
        </span>
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? "hide" : "show"}
        </button>
      </div>
      {open &&
        (data ? (
          <>
            <div className="ml-bar" style={{ background: bar }} aria-hidden="true" />
            <div className="ml-ticks" aria-hidden="true">
              {ticks.map((t, i) => (
                <span key={i} style={{ left: `${t.at * 100}%` }}>
                  {t.text}
                </span>
              ))}
            </div>
          </>
        ) : (
          <div className="ml-note">{error ? "Colour key unavailable right now." : "Loading…"}</div>
        ))}
    </div>
  );
}

/** Tile layer that reports when Esri stops answering, so the map can fall back. */
function SpecLayer({
  spec,
  pane,
  onDead,
}: {
  spec: TileSpec;
  pane?: string;
  onDead?: () => void;
}) {
  const loaded = useRef(0);
  const failed = useRef(0);
  return (
    <TileLayer
      url={spec.url}
      attribution={spec.attribution}
      maxNativeZoom={spec.maxNativeZoom}
      maxZoom={18}
      tileSize={spec.tileSize ?? 256}
      zoomOffset={spec.zoomOffset ?? 0}
      noWrap
      // ONLY when given. An explicit `pane={undefined}` overrides Leaflet's
      // default "tilePane" with undefined, the layer finds no pane to attach
      // to, and the crash takes the whole page down (found in testing).
      {...(pane ? { pane } : {})}
      eventHandlers={
        onDead
          ? {
              tileload: () => {
                loaded.current += 1;
              },
              // An expired or refused key fails every tile; a flaky
              // connection fails a few among many that load.
              tileerror: () => {
                failed.current += 1;
                if (failed.current >= 4 && loaded.current === 0) onDead();
              },
            }
          : undefined
      }
    />
  );
}

export default function MapCanvas({
  lat,
  lon,
  center,
  onPick,
  cellSize = null,
  units = "imperial",
}: Props) {
  const [esriDead, setEsriDead] = useState(false);
  const bases = useMemo(() => baseMaps(esriDead ? null : ESRI_KEY), [esriDead]);
  const [base, setBase] = useState<BaseMapKey>(ESRI_KEY ? "satellite" : "streets");
  const [weather, setWeather] = useState<WeatherLayerKey | "">("");
  const [panelOpen, setPanelOpen] = useState(false);
  const [times, setTimes] = useState<MapTimes | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const [attrHeight, setAttrHeight] = useState(18);

  // Keep the picker's highlight honest when Esri drops out under it.
  useEffect(() => {
    if (!bases.some((b) => b.key === base)) setBase("streets");
  }, [bases, base]);

  // Which NOAA layer is "tomorrow" right now. Asked when the picker opens, and
  // asked again on a later opening once 15 minutes have passed: NOAA's layers
  // change day at 6 PM, and a page left open would otherwise keep old labels.
  const timesAt = useRef(0);
  useEffect(() => {
    if (!panelOpen || (times && Date.now() - timesAt.current < 15 * 60_000)) return;
    fetch("/api/map-times")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: MapTimes | null) => {
        if (!j) return;
        timesAt.current = Date.now();
        setTimes(j);
      })
      .catch(() => undefined);
  }, [panelOpen, times]);

  // Keep the colour key just above the credit line, however that wraps.
  useEffect(() => {
    const el = shellRef.current?.querySelector(".leaflet-control-attribution");
    if (!el) return;
    const ro = new ResizeObserver(() => setAttrHeight((el as HTMLElement).offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  });

  // When Esri drops out, Satellite and Topographic leave the list and the map
  // is on Streets; the fallback below is what makes that switch.
  const baseDef = bases.find((b) => b.key === base) ?? bases[bases.length - 1];
  const wx = weather ? WEATHER_LAYERS.find((l) => l.key === weather) ?? null : null;
  const wxLayerName = wx ? (wx.slot ? times?.layers[wx.key]?.wmsLayer ?? "" : wx.wmsLayer) : "";
  const wxDate = wx?.slot ? times?.layers[wx.key]?.date : undefined;
  const wxTitle = wx ? (wxDate ? `${wx.title}, ${formatForecastDay(wxDate)}` : wx.title) : "";
  const bucket = useRefreshBucket(wx ? wx.refreshMinutes : null);

  // A new object only when the layer or the update cycle changes: react-leaflet
  // calls setParams (a full reload of the tiles) whenever this identity changes.
  const wmsParams = useMemo(
    () =>
      wx && wxLayerName
        ? ({ layers: wxLayerName, format: "image/png", transparent: true, _t: bucket } as WMSParams)
        : null,
    [wx, wxLayerName, bucket]
  );

  const bounds: [[number, number], [number, number]] | null =
    cellSize && cellSize.lat > 0
      ? (() => {
          const y = Math.floor(lat / cellSize.lat) * cellSize.lat;
          const x = Math.floor(lon / cellSize.lon) * cellSize.lon;
          return [
            [y, x],
            [y + cellSize.lat, x + cellSize.lon],
          ];
        })()
      : null;

  const onDead = baseDef.esri ? () => setEsriDead(true) : undefined;

  return (
    <div className={`map-shell${baseDef.light ? " wx-blend" : ""}`} ref={shellRef}>
      <MapContainer
        center={[center.lat, center.lon]}
        /*
          Zoom 6 over Texas, never zoomed in: on a satellite photo, opening on
          the default pin would show the buildings there (privacy).

          NO REPEATING WORLDS. Left to its defaults Leaflet lets you zoom out to
          level 0, where the whole world is 256 px wide, and fills the rest of
          the box with copies of it side by side. At zoom 4 the world is 4,096
          px wide, wider than this map ever renders, so no copy can appear. The
          bounds stop the view being dragged off into an ocean; they are wider
          than Texas so a pin near the state line keeps its context.
        */
        zoom={6}
        minZoom={4}
        maxBounds={[
          [14, -125],
          [50, -70],
        ]}
        maxBoundsViscosity={1.0}
        worldCopyJump={false}
        scrollWheelZoom
        attributionControl={false}
        zoomControl={false}
        style={{ height: "100%", width: "100%" }}
      >
        {/*
          Zoom buttons top-left: the bottom-right corner now holds the colour
          key. (They were moved off the top on 2026-08-22 because they bled
          through the sticky header; `.map-shell` has isolated the map's
          stacking since then, so that can no longer happen.)
        */}
        <ZoomControl position="topleft" />
        <AttributionControl position="bottomleft" prefix={false} />
        {/*
          Under the zoom buttons: the bottom-left holds the credit line and
          the colour key, and at the bottom-right the scale sat on top of the
          end of Esri's long credit line.
        */}
        <ScaleControl position="topleft" imperial metric />

        <SpecLayer key={`${baseDef.key}-${baseDef.esri}`} spec={baseDef.base} onDead={onDead} />

        {/* Weather between the background and the labels, so town names stay readable over it. */}
        <Pane name="weather" style={{ zIndex: 350 }}>
          {wx && wmsParams && (
            <WMSTileLayer
              key={`${wx.key}-${wxLayerName}`}
              url={wx.wmsUrl}
              params={wmsParams}
              // See-through so the map shows under it: more so on the dark
              // satellite photo, where the colours are simply laid on top;
              // the light maps blend them in (multiply, see globals.css).
              opacity={baseDef.light ? 0.75 : 0.55}
              attribution={wx.credit}
              maxZoom={18}
              noWrap
            />
          )}
        </Pane>
        <Pane name="labels" style={{ zIndex: 370, pointerEvents: "none" }}>
          {baseDef.labels && (
            <SpecLayer key={`labels-${baseDef.key}`} spec={baseDef.labels} pane="labels" onDead={onDead} />
          )}
        </Pane>

        {bounds && (
          <Rectangle
            bounds={bounds}
            pathOptions={{
              color: "#eb6834",
              weight: 1.5,
              dashArray: "5 4",
              fillOpacity: 0.06,
              fillColor: "#eb6834",
            }}
          />
        )}
        <CircleMarker
          center={[lat, lon]}
          radius={7}
          pathOptions={{
            color: "#ffffff",
            weight: 2,
            fillColor: "#2a78d6",
            fillOpacity: 1,
          }}
        />
        <ClickHandler onPick={onPick} />
        <Recenter lat={lat} lon={lon} />
      </MapContainer>

      {/*
        Outside <MapContainer>, so a click on these controls can never reach
        Leaflet's click handler and move the pin.
      */}
      <div className="map-layers">
        <button
          type="button"
          className="ml-toggle"
          aria-expanded={panelOpen}
          aria-controls="map-layers-panel"
          onClick={() => setPanelOpen((o) => !o)}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M12 3 2 8l10 5 10-5-10-5Zm-7.6 8.8L2 13l10 5 10-5-2.4-1.2L12 15.6l-7.6-3.8Z"
              fill="currentColor"
            />
          </svg>
          Layers
        </button>
        {panelOpen && (
          <div className="ml-panel" id="map-layers-panel" role="group" aria-label="Map layers">
            <div className="ml-label">Background</div>
            <div className="ml-bases" role="radiogroup" aria-label="Background">
              {bases.map((b) => (
                <button
                  key={b.key}
                  type="button"
                  role="radio"
                  aria-checked={base === b.key}
                  className={base === b.key ? "on" : undefined}
                  onClick={() => setBase(b.key)}
                >
                  {b.label}
                </button>
              ))}
            </div>
            <label className="ml-label" htmlFor="map-weather">
              Weather
            </label>
            <select
              id="map-weather"
              value={weather}
              onChange={(e) => setWeather(e.target.value as WeatherLayerKey | "")}
            >
              <option value="">None</option>
              {WEATHER_GROUPS.map((g) => (
                <optgroup key={g} label={g}>
                  {WEATHER_LAYERS.filter((l) => l.group === g).map((l) => {
                    const t = l.slot ? times?.layers[l.key] : undefined;
                    // A temperature option is offered only once NOAA's dates
                    // are known, and only if NOAA has that day.
                    const missing = Boolean(l.slot) && !t;
                    return (
                      <option key={l.key} value={l.key} disabled={missing}>
                        {l.label}
                        {t ? ` (${formatForecastDay(t.date)})` : ""}
                      </option>
                    );
                  })}
                </optgroup>
              ))}
            </select>
          </div>
        )}
      </div>

      {wx && <Legend layerKey={wx.key} title={wxTitle} units={units} bottom={attrHeight + 8} />}
    </div>
  );
}
