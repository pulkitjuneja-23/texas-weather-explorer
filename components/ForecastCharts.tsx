"use client";

import { useMemo, useRef, useState } from "react";
import {
  ComposedChart,
  Bar,
  Cell,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import type { DailyRecord } from "@/lib/types";
import type { NWSForecast } from "@/lib/sources/nws";
import type { BlendDay } from "@/lib/sources/forecastBlend";
import {
  alignByYear,
  dailyClimatology,
  KEY_INDEX,
  type DayStat,
} from "@/lib/agro/climatology";
import { convert, unitLabel, decimals, type UnitSystem } from "@/lib/agro/units";
import { formatForecastDay } from "@/lib/format/date";
import { formatCentral } from "@/lib/format/central";
import ChartExport from "./ChartExport";
import { buildCsv, slug } from "@/lib/export/csv";
import { csvHeader, figureFooter, today, type ExportContext } from "@/lib/export/context";

/**
 * The coming days as two charts: highs and lows, then rain amount.
 *
 * Modelled on the forecast tab of another of the authors' apps, with two things
 * of this site's own:
 *
 * 1. EVERY DAY DRAWN THE SAME (user, 2026-12-01). Fading the later days
 *    (full colour for days 1-3, half for the rest of the NWS week, a quarter
 *    after) was tried the same day on the lines and bars, and removed from
 *    both at the user's request.
 *
 *    Where the numbers come from changes along the way (NWS, then NOAA's
 *    National Blend of Models, then the US + Canadian + European average) and
 *    is named in the subtitle, the tooltip, the table and every download.
 *
 * 2. WHAT IS NORMAL FOR THESE DATES, from the source chosen at the top of the
 *    page, as thin grey lines. "Highs of 60" means little on its own; "highs of
 *    60 when 70 is normal" is the thing a grower acts on. Rain gets no daily
 *    normal line on purpose: a daily rainfall normal is the mean of mostly-zero
 *    days and describes no real day. The normal for the whole coming week is
 *    given as one number instead, which a mean can honestly do.
 */

interface Props {
  nws: NWSForecast | null;
  nwsError: string | null;
  extended: BlendDay[] | null;
  units: UnitSystem;
  /** The selected source's daily record, for the normal. Null while loading. */
  records: DailyRecord[] | null;
  /** Display name of the selected source, e.g. "gridMET (4 km)". */
  normalSourceName: string | null;
  currentYear: number;
  /** Place and point for the downloads; its source is replaced with the forecast's. */
  exportContext?: ExportContext;
}

type Source = "nws" | "nbm" | "ensemble";


interface Row {
  date: string;
  label: string;
  source: Source;
  /** For ensemble days, which countries' models reached the day. */
  models?: string[];
  /** In display units. */
  hi: number | null;
  lo: number | null;
  rain: number | null;
  pop: number | null;
  normHi: number | null;
  normLo: number | null;
  /** Normal rain for this date in mm, for the week total only (never drawn). */
  normRainMm: number | null;
  /** Hours of the day the rain amount covers; under 23 means part of a day. */
  hours: number | null;
}

const DAYS = 16;

/** The normal for one calendar date, or null outside the record. */
/**
 * How sure the forecast is that it will rain, as a bar's strength and in words.
 *
 * User, 2026-12-14: days with under a 20% chance looked like a lot of rain was
 * coming. So each rain bar is shaded by its chance of rain, in steps that
 * follow the National Weather Service's own wording (chance rounded to the
 * nearest 10%): 20% "slight chance", 30-50% "chance", 60-70% "likely", and 80%
 * and up the plain forecast of rain. Steps rather than a smooth fade, because
 * five strengths can be told apart by eye and a continuous one cannot. A bar
 * never fades out entirely: a low chance is still a forecast amount.
 */
export function chanceStep(pop: number | null): { opacity: number; words: string | null } {
  if (pop === null || !Number.isFinite(pop)) return { opacity: 1, words: null };
  const p = Math.round(pop / 10) * 10;
  if (p <= 10) return { opacity: 0.2, words: "Unlikely" };
  if (p === 20) return { opacity: 0.35, words: "Slight chance" };
  if (p <= 50) return { opacity: 0.55, words: "Chance" };
  if (p <= 70) return { opacity: 0.8, words: "Likely" };
  return { opacity: 1, words: "Very likely" };
}

/** The rain axis never tops out below this, so a light day looks light. */
const RAIN_AXIS_MIN = { imperial: 0.5, metric: 10 } as const;

/**
 * Even rain-axis ticks from 0 up past the wettest day (and RAIN_AXIS_MIN): at
 * most 5 steps, each a round number. Left to Recharts with a fixed top of 0.5,
 * the ticks fell at 0.125 and 0.375 and were printed as "0.1" and "0.3",
 * labelling a line with a value it was not at.
 */
function rainTicks(wettest: number, units: UnitSystem): { top: number; ticks: number[]; dp: number } {
  const steps = units === "imperial" ? [0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10] : [2, 2.5, 5, 10, 20, 25, 50, 100, 250];
  const need = Math.max(wettest, RAIN_AXIS_MIN[units]);
  const step = steps.find((s) => need / s <= 5) ?? steps[steps.length - 1];
  const top = Math.ceil(need / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(Math.round(v * 1000) / 1000);
  const dp = Number.isInteger(step) ? 0 : Number.isInteger(step * 10) ? 1 : 2;
  return { top, ticks, dp };
}

function statAt(stats: DayStat[] | null, date: string): number | null {
  if (!stats) return null;
  const i = KEY_INDEX.get(date.slice(5));
  return i === undefined ? null : stats[i]?.mean ?? null;
}

function sourceName(r: Pick<Row, "source" | "models">): string {
  if (r.source === "nws") return "National Weather Service";
  if (r.source === "nbm") return "NOAA National Blend of Models";
  const m = r.models?.length ? r.models : ["US", "Canadian", "European"];
  return `Average of the ${m.join(", ").replace(/, ([^,]*)$/, " and $1")} models`;
}

export default function ForecastCharts({
  nws,
  nwsError,
  extended,
  units,
  records,
  normalSourceName,
  currentYear,
  exportContext,
}: Props) {
  const tempRef = useRef<HTMLDivElement>(null);
  const rainRef = useRef<HTMLDivElement>(null);
  const [showTable, setShowTable] = useState(false);

  const tUnit = unitLabel("temp", units);
  const pUnit = unitLabel("precip", units);
  const pDp = decimals("precip", units);

  /**
   * Normals from the in-memory record: MM-DD keyed, never day-of-year, and
   * never including the year in progress (a partial year would pull the
   * normal toward whatever this year happens to be doing).
   */
  const normals = useMemo(() => {
    if (!records?.length) return null;
    const past = (field: "tmax" | "tmin" | "precip") =>
      alignByYear(records, field).filter((s) => s.year < currentYear);
    const hi = past("tmax");
    const years = hi.filter((s) => s.values.some((v) => v !== null)).map((s) => s.year);
    if (!years.length) return null;
    return {
      hi: dailyClimatology(hi),
      lo: dailyClimatology(past("tmin")),
      rain: dailyClimatology(past("precip")),
      from: Math.min(...years),
      to: Math.max(...years),
    };
  }, [records, currentYear]);

  const rows: Row[] = useMemo(() => {
    const t = (c: number | null | undefined) =>
      c === null || c === undefined ? null : convert(c, "temp", units);
    const p = (mm: number | null | undefined) =>
      mm === null || mm === undefined ? null : convert(mm, "precip", units);
    const blank = { normHi: null, normLo: null, normRainMm: null };

    const out: Row[] = [];
    for (const d of nws?.daily ?? []) {
      out.push({
        date: d.date, label: "", source: "nws",
        hi: t(d.tmaxC), lo: t(d.tminC), rain: p(d.qpfMm), pop: d.pop, hours: d.hoursCovered,
        ...blank,
      });
    }
    const lastNws = out.length ? out[out.length - 1].date : "";
    for (const d of extended ?? []) {
      if (out.length >= DAYS) break;
      if (d.date <= lastNws) continue;
      out.push({
        date: d.date, label: "", source: d.by, models: d.models,
        hi: t(d.tmax), lo: t(d.tmin), rain: p(d.precip), pop: d.precipProb, hours: null,
        ...blank,
      });
    }

    out.forEach((r, i) => {
      r.label = i === 0 && r.source === "nws" ? "Today" : formatForecastDay(r.date);
      r.normHi = t(statAt(normals?.hi ?? null, r.date));
      r.normLo = t(statAt(normals?.lo ?? null, r.date));
      r.normRainMm = statAt(normals?.rain ?? null, r.date);
    });
    return out;
  }, [nws, extended, normals, units]);

  const nwsRows = rows.filter((r) => r.source === "nws");
  const nbmRows = rows.filter((r) => r.source === "nbm");
  const ensRows = rows.filter((r) => r.source === "ensemble");
  /**
   * The last day the National Weather Service covers, named rather than
   * numbered: its grid runs today plus about seven days, ending part-way
   * through a day, so "days 1-7" would be wrong by a day as often as right.
   */
  const nwsThrough = nwsRows.length ? nwsRows[nwsRows.length - 1].label : "";
  const nbmThrough = nbmRows.length ? nbmRows[nbmRows.length - 1].label : "";
  const rainAxis = useMemo(
    () => rainTicks(Math.max(0, ...rows.map((r) => r.rain ?? 0)), units),
    [rows, units]
  );

  /**
   * The rain headline: what the National Weather Service expects over its
   * days, beside what is normal for those same calendar days. The normal is
   * the sum of each day's mean, which is a true mean total for the span (a
   * mean adds up; a median or a percentile would not).
   */
  const week = useMemo(() => {
    const fromNws = rows.filter((r) => r.source === "nws");
    const span = fromNws.length ? fromNws : rows.slice(0, 7);
    if (!span.length) return null;
    const vals = span.map((r) => r.rain);
    if (vals.some((v) => v === null)) return null;
    const expected = (vals as number[]).reduce((a, b) => a + b, 0);
    const norms = span.map((r) => r.normRainMm);
    const normal = norms.every((v) => v !== null)
      ? convert((norms as number[]).reduce((a, b) => a + b, 0), "precip", units)
      : null;
    return { expected, normal, through: span[span.length - 1].label, partialToday: (span[0].hours ?? 24) < 23 };
  }, [rows, units]);

  if (!rows.length) {
    return (
      <div className="card">
        <div className="card-head">
          <h2>Forecast by day</h2>
        </div>
        <div className="small muted">
          No day-by-day forecast could be read for this spot right now
          {nwsError ? ` (National Weather Service: ${nwsError})` : ""}.
        </div>
      </div>
    );
  }

  const normalLabel = normals
    ? `Normal, ${normalSourceName ?? "this source"} ${normals.from}–${normals.to}`
    : null;

  const issued = nws?.gridUpdated ?? nws?.updated ?? null;
  const cell = nws ? `${nws.office} ${nws.gridX},${nws.gridY}` : null;

  /** One sentence naming every source used, in order, for the page and the downloads. */
  const sourcesSentence = [
    nwsRows.length ? `Today through ${nwsThrough}: National Weather Service` : null,
    nbmRows.length ? `then NOAA's National Blend of Models through ${nbmThrough}` : null,
    ensRows.length ? "then the average of the US, Canadian and European forecast models" : null,
  ]
    .filter(Boolean)
    .join("; ");

  // The downloads describe the forecast, not the historical source, so the
  // provenance names the forecast's own services and where the normal came from.
  const fcContext: ExportContext | undefined = exportContext
    ? {
        ...exportContext,
        readAt: null,
        sourceName:
          `${sourcesSentence}${cell ? ` (NWS cell ${cell})` : ""}` +
          (normalLabel ? `; ${normalLabel.toLowerCase()}` : ""),
        sourceId: "forecast",
      }
    : undefined;

  const fmtT = (v: number | null) => (v === null ? "" : v.toFixed(0));
  const fmtP = (v: number | null) => (v === null ? "" : v.toFixed(pDp));

  function csvTemp() {
    const csv = buildCsv(
      rows,
      [
        { header: "date", value: (r) => r.date },
        { header: "forecast_by", value: (r) => sourceName(r) },
        { header: `high_${tUnit}`, value: (r) => fmtT(r.hi) },
        { header: `low_${tUnit}`, value: (r) => fmtT(r.lo) },
        { header: `normal_high_${tUnit}`, value: (r) => (r.normHi === null ? "" : r.normHi.toFixed(1)) },
        { header: `normal_low_${tUnit}`, value: (r) => (r.normLo === null ? "" : r.normLo.toFixed(1)) },
      ],
      csvHeader(fcContext, [
        "Chart: Forecast highs and lows by day",
        `Units: ${tUnit}`,
        issued ? `National Weather Service forecast issued: ${formatCentral(issued)}` : "",
        "The low is the night ending on that morning.",
        ensRows.length
          ? "Model average: each country's ensemble (US GEFS, Canadian GEPS, European ECMWF) weighted equally."
          : "",
      ].filter(Boolean))
    );
    return {
      csv,
      filename: `${slug(exportContext?.placeName ?? "texas", "forecast temperature", today())}.csv`,
    };
  }

  function csvRain() {
    const csv = buildCsv(
      rows,
      [
        { header: "date", value: (r) => r.date },
        { header: "forecast_by", value: (r) => sourceName(r) },
        { header: `rain_${pUnit}`, value: (r) => fmtP(r.rain) },
        { header: "chance_of_rain_pct", value: (r) => (r.pop === null ? "" : r.pop) },
        { header: "hours_covered", value: (r) => (r.hours === null ? "" : r.hours) },
      ],
      csvHeader(fcContext, [
        "Chart: Forecast rain by day",
        `Units: ${pUnit}`,
        issued ? `National Weather Service forecast issued: ${formatCentral(issued)}` : "",
        "National Weather Service days: forecast amount (QPF), each 6-hour amount spread over its hours and summed by local day; the first day covers only the hours left in it (hours_covered).",
        ensRows.length
          ? "Model average days: chance of rain is the share of each ensemble's runs with 0.01 in or more, averaged across the three countries' models."
          : "",
      ].filter(Boolean))
    );
    return {
      csv,
      filename: `${slug(exportContext?.placeName ?? "texas", "forecast rain", today())}.csv`,
    };
  }

  const footer = () => figureFooter(fcContext);
  const sub = `${exportContext?.placeName ? `${exportContext.placeName} · ` : ""}`;

  function figTemp() {
    return {
      meta: {
        title: "Forecast highs and lows by day",
        subtitle: `${sub}${rows.length} days · ${tUnit}${issued ? ` · issued ${formatCentral(issued)}` : ""}`,
        footer: footer(),
        legend: [
          { label: "High", varName: "--div-warm", kind: "line" as const },
          { label: "Low", varName: "--div-cool", kind: "line" as const },
          ...(normalLabel ? [{ label: normalLabel, varName: "--normal-line", kind: "line" as const }] : []),
        ],
      },
      filename: `${slug(exportContext?.placeName ?? "texas", "forecast temperature", today())}.png`,
    };
  }

  function figRain() {
    return {
      meta: {
        title: "Forecast rain by day",
        subtitle:
          `${sub}${pUnit} a day` +
          (week ? ` · ${week.expected.toFixed(pDp)} ${pUnit} expected through ${week.through}` : "") +
          (week?.normal !== null && week?.normal !== undefined
            ? `, normal ${week.normal.toFixed(pDp)} ${pUnit}`
            : ""),
        footer: footer(),
        legend: [{ label: "Rain (lighter bars: lower chance of rain)", varName: "--div-cool", kind: "band" as const }],
      },
      filename: `${slug(exportContext?.placeName ?? "texas", "forecast rain", today())}.png`,
    };
  }

  /** The value a series ends on, for keeping two end labels apart. */
  function lastOf(key: keyof Row): number | null {
    for (let i = rows.length - 1; i >= 0; i--) {
      const v = rows[i][key];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return null;
  }

  /**
   * When a forecast line and its grey normal end within a few degrees of each
   * other their labels print on top of one another ("Low" over "Normal"), so
   * the upper one moves up and the lower one down.
   */
  const temps = rows.flatMap((r) => [r.hi, r.lo, r.normHi, r.normLo]).filter((v): v is number => v !== null);
  const span = temps.length ? Math.max(...temps) - Math.min(...temps) || 1 : 1;
  function apart(a: number | null, b: number | null): [number, number] {
    if (a === null || b === null || Math.abs(a - b) > span * 0.08) return [0, 0];
    return a >= b ? [-6, 7] : [7, -6];
  }
  const [dyHi, dyNormHi] = apart(lastOf("hi"), lastOf("normHi"));
  const [dyLo, dyNormLo] = apart(lastOf("lo"), lastOf("normLo"));

  /** The series name at its last drawn point, the contrast relief the palette needs. */
  function endLabel(key: keyof Row, text: string, color: string, nudge = 0) {
    let last = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const v = rows[i][key];
      if (typeof v === "number" && Number.isFinite(v)) {
        last = i;
        break;
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (p: any) => {
      if (p.index !== last) return <g key={`${String(key)}-${p.index}`} />;
      return (
        <g key={`${String(key)}-lbl`}>
          <text
            x={p.x + 7}
            y={p.y}
            dy={4 + nudge}
            textAnchor="start"
            fontSize={11}
            fontWeight={700}
            fill={color}
            style={{ paintOrder: "stroke", stroke: "var(--surface)", strokeWidth: 3 }}
          >
            {text}
          </text>
        </g>
      );
    };
  }

  const axisTick = { fill: "var(--text-muted)", fontSize: 11 };

  /** One solid line per quantity, across every day (user, 2026-12-01). */
  const tempLine = (kind: "hi" | "lo") => {
    const color = kind === "hi" ? "var(--div-warm)" : "var(--div-cool)";
    return (
      <Line
        key={kind}
        dataKey={kind}
        stroke={color}
        strokeWidth={2.5}
        dot={{ r: 2.5, fill: color, strokeWidth: 0 }}
        activeDot={{ r: 4 }}
        isAnimationActive={false}
        connectNulls={false}
        label={endLabel(kind, kind === "hi" ? "High" : "Low", color, kind === "hi" ? dyHi : dyLo)}
      />
    );
  };

  const dayTitle = (r: Row) => (r.label === "Today" ? `Today, ${formatForecastDay(r.date)}` : r.label);

  return (
    <div className="card">
      <div className="card-head">
        <h2>Forecast by day</h2>
        {week && (
          <div className="head-stats">
            <div className="head-stat">
              <span className="hk">
                Rain expected{week.partialToday ? ", rest of today" : ""} to {week.through}
              </span>
              <span className="hv">
                {week.expected.toFixed(pDp)} {pUnit}
              </span>
            </div>
            {week.normal !== null && (
              <div className="head-stat">
                <span className="hk">Normal for those days</span>
                <span className="hv">
                  {week.normal.toFixed(pDp)} {pUnit}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
      <p className="card-sub">
        {sourcesSentence}.{" "}
        {normalLabel ? (
          <>The thin grey lines show what is normal for these dates here ({normalLabel.replace("Normal, ", "")}).</>
        ) : (
          <>The normal for these dates appears once the history has loaded.</>
        )}
      </p>
      {nwsError && !nwsRows.length && (
        <div className="small" style={{ marginBottom: 8, color: "var(--text-secondary)" }}>
          The National Weather Service&apos;s day-by-day numbers could not be read right now, so every
          day below comes from the computer models.
        </div>
      )}

      {/*
        Side by side on a wide screen (user, 2026-12-01: one chart across the
        whole card read as too wide), stacked on a phone.
      */}
      <div className="fc-pair">
      <div className="fc-col">
      {/* ---------- highs and lows ---------- */}
      <div className="controls fc-chart-head">
        <h3 className="fc-chart-title">Highs and lows</h3>
        <span className="badge">{tUnit}</span>
        <div className="field" style={{ marginLeft: "auto" }}>
          <button onClick={() => setShowTable((s) => !s)} aria-pressed={showTable}>
            {showTable ? "Hide table" : "Show table"}
          </button>
        </div>
        <ChartExport chartRef={tempRef} buildCsv={csvTemp} buildFigure={figTemp} chartId="forecast-temp" />
      </div>
      <div className="chart-fc-temp" ref={tempRef}>
        <ResponsiveContainer>
          <ComposedChart data={rows} margin={{ top: 10, right: 56, bottom: 4, left: 4 }}>
            <CartesianGrid stroke="var(--gridline)" vertical={false} />
            <XAxis
              dataKey="label"
              tick={axisTick}
              axisLine={{ stroke: "var(--baseline)" }}
              tickLine={false}
              interval="preserveStartEnd"
              minTickGap={14}
            />
            <YAxis
              tick={axisTick}
              axisLine={false}
              tickLine={false}
              width={40}
              domain={["auto", "auto"]}
              tickFormatter={(v: number) => v.toFixed(0)}
            />
            {normals && (
              <>
                <Line
                  dataKey="normHi"
                  stroke="var(--normal-line)"
                  strokeWidth={1.5}
                  dot={false}
                  activeDot={false}
                  isAnimationActive={false}
                  label={endLabel("normHi", "Normal", "var(--normal-line)", dyNormHi)}
                />
                <Line
                  dataKey="normLo"
                  stroke="var(--normal-line)"
                  strokeWidth={1.5}
                  dot={false}
                  activeDot={false}
                  isAnimationActive={false}
                  label={endLabel("normLo", "Normal", "var(--normal-line)", dyNormLo)}
                />
              </>
            )}
            {tempLine("hi")}
            {tempLine("lo")}
            <Tooltip
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              content={({ active, payload }: any) => {
                if (!active || !payload?.length) return null;
                const r: Row = payload[0].payload;
                return (
                  <div className="tt">
                    <div className="tt-h">{dayTitle(r)}</div>
                    <div className="tt-row">
                      <span className="lbl">
                        <span className="swatch" style={{ background: "var(--div-warm)" }} />
                        High
                      </span>
                      <span className="val">{r.hi === null ? "—" : `${r.hi.toFixed(0)} ${tUnit}`}</span>
                    </div>
                    <div className="tt-row">
                      <span className="lbl">
                        <span className="swatch" style={{ background: "var(--div-cool)" }} />
                        Low (that morning)
                      </span>
                      <span className="val">{r.lo === null ? "—" : `${r.lo.toFixed(0)} ${tUnit}`}</span>
                    </div>
                    {r.normHi !== null && r.normLo !== null && (
                      <div className="tt-row">
                        <span className="lbl">
                          <span className="swatch" style={{ background: "var(--normal-line)" }} />
                          Normal
                        </span>
                        <span className="val">
                          {r.normHi.toFixed(0)} / {r.normLo.toFixed(0)} {tUnit}
                        </span>
                      </div>
                    )}
                    <div className="tt-row">
                      <span className="lbl muted">{sourceName(r)}</span>
                    </div>
                  </div>
                );
              }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      </div>
      <div className="fc-col">
      {/* ---------- rain ---------- */}
      <div className="controls fc-chart-head">
        <h3 className="fc-chart-title">Rain</h3>
        <span className="badge">{pUnit} a day</span>
        <div className="field" style={{ marginLeft: "auto" }} />
        <ChartExport chartRef={rainRef} buildCsv={csvRain} buildFigure={figRain} chartId="forecast-rain" />
      </div>
      <div className="chart-fc-rain" ref={rainRef}>
        <ResponsiveContainer>
          <ComposedChart data={rows} margin={{ top: 10, right: 56, bottom: 4, left: 4 }}>
            <CartesianGrid stroke="var(--gridline)" vertical={false} />
            <XAxis
              dataKey="label"
              tick={axisTick}
              axisLine={{ stroke: "var(--baseline)" }}
              tickLine={false}
              interval="preserveStartEnd"
              minTickGap={14}
            />
            <YAxis
              tick={axisTick}
              axisLine={false}
              tickLine={false}
              width={40}
              // Never shorter than half an inch (10 mm): stretched to the
              // wettest day, a dry fortnight made 0.1 in fill the chart.
              domain={[0, rainAxis.top]}
              ticks={rainAxis.ticks}
              allowDecimals
              tickFormatter={(v: number) => v.toFixed(rainAxis.dp)}
            />
            <Bar dataKey="rain" fill="var(--div-cool)" radius={[3, 3, 0, 0]} isAnimationActive={false}>
              {rows.map((r) => (
                <Cell key={r.date} fillOpacity={chanceStep(r.pop).opacity} />
              ))}
            </Bar>
            <Tooltip
              cursor={{ fill: "color-mix(in srgb, var(--text-muted) 12%, transparent)" }}
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              content={({ active, payload }: any) => {
                if (!active || !payload?.length) return null;
                const r: Row = payload[0].payload;
                const partial = r.hours !== null && r.hours < 23;
                return (
                  <div className="tt">
                    <div className="tt-h">{dayTitle(r)}</div>
                    <div className="tt-row">
                      <span className="lbl">
                        <span className="swatch" style={{ background: "var(--div-cool)" }} />
                        {partial ? "Rain, rest of today" : "Rain"}
                      </span>
                      <span className="val">{r.rain === null ? "—" : `${r.rain.toFixed(pDp)} ${pUnit}`}</span>
                    </div>
                    {r.pop !== null && (
                      <div className="tt-row">
                        <span className="lbl">Chance of rain</span>
                        <span className="val">
                          {chanceStep(r.pop).words} ({r.source === "nws" ? "up to " : ""}
                          {r.pop.toFixed(0)}%)
                        </span>
                      </div>
                    )}
                    <div className="tt-row">
                      <span className="lbl muted">{sourceName(r)}</span>
                    </div>
                  </div>
                );
              }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      </div>
      </div>

      <div className="chip-row" style={{ marginTop: 10 }}>
        <span className="small muted">
          <i className="lg-line" style={{ borderTop: "2px solid var(--div-warm)" }} aria-hidden="true" />
          High
        </span>
        <span className="small muted">
          <i className="lg-line" style={{ borderTop: "2px solid var(--div-cool)" }} aria-hidden="true" />
          Low (the night ending that morning)
        </span>
        {normalLabel && (
          <span className="small muted">
            <i className="lg-line lg-mean" aria-hidden="true" />
            {normalLabel}
          </span>
        )}
        <span className="small muted">
          <i className="lg-chance" aria-hidden="true">
            <b style={{ opacity: 0.2 }} />
            <b style={{ opacity: 0.55 }} />
            <b style={{ opacity: 1 }} />
          </i>
          Lighter rain bars: lower chance of rain
        </span>
      </div>

      <p className="small muted" style={{ marginTop: 8 }}>
        Rain is the forecast amount: the National Weather Service&apos;s 6-hour amounts spread over
        their hours and added up by day{week?.partialToday ? ", so Today counts only the hours left in it" : ""}.
        {issued && cell ? (
          <>
            {" "}
            Forecast for its 2.5 km cell {cell}, issued {formatCentral(issued)}.
          </>
        ) : null}
      </p>

      {showTable && (
        <div className="table-wrap" style={{ maxHeight: 340, overflowY: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Day</th>
                <th>High ({tUnit})</th>
                <th>Low ({tUnit})</th>
                <th>Normal ({tUnit})</th>
                <th>Rain ({pUnit})</th>
                <th>Chance</th>
                <th>Forecast by</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.date}>
                  <td>{r.label === "Today" ? `Today (${formatForecastDay(r.date)})` : r.label}</td>
                  <td>{r.hi === null ? "—" : r.hi.toFixed(0)}</td>
                  <td>{r.lo === null ? "—" : r.lo.toFixed(0)}</td>
                  <td>
                    {r.normHi === null || r.normLo === null
                      ? "—"
                      : `${r.normHi.toFixed(0)} / ${r.normLo.toFixed(0)}`}
                  </td>
                  <td>{r.rain === null ? "—" : r.rain.toFixed(pDp)}</td>
                  <td>{r.pop === null ? "—" : `${r.pop.toFixed(0)}%`}</td>
                  <td>{r.source === "nws" ? "NWS" : r.source === "nbm" ? "NOAA blend" : "Model average"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
