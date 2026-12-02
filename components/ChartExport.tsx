"use client";

import { useEffect, useRef, useState } from "react";
import {
  downloadChartPng,
  framePadX,
  measureFrame,
  screenTextScale,
  type FigureMeta,
} from "@/lib/export/figure";
import { downloadCsv } from "@/lib/export/csv";
import { trackOnce } from "@/lib/analytics/client";

/**
 * Download buttons for a chart: the data behind it, and the figure itself.
 *
 * Both export WHAT IS CURRENTLY ON SCREEN — the chosen variable, units, years
 * and view. The callbacks are passed in rather than the data, so a chart cannot
 * accidentally export a stale snapshot: they are evaluated at click time.
 *
 * Errors surface in the button instead of a console nobody reads. A download
 * that silently does nothing is the most confusing possible failure, because
 * the browser gives no feedback either way.
 */

interface Props {
  /** The element wrapping the chart's <svg>. */
  chartRef: React.RefObject<HTMLDivElement | null>;
  /** Built at click time so it always reflects current state. */
  buildCsv: () => { csv: string; filename: string };
  buildFigure: () => { meta: FigureMeta; filename: string };
  /**
   * Which chart these buttons belong to, for the feature log — "season" or
   * "trend". A download is the strongest signal on the site that somebody is
   * doing real work with it rather than glancing, so it is worth knowing which
   * chart earns them.
   */
  chartId: string;
}

/**
 * Figure size, resolution and text size.
 *
 * WHY THIS EXISTS: readers said the figures were too wide to drop into a
 * manuscript. The chart is as wide as a browser window, and a journal column
 * is 3.5 inches — so the figure had to be shrunk in Word, which shrinks the
 * type with it until the axis labels are unreadable.
 *
 * Scaling the exported image cannot fix that: it changes the pixel count, not
 * the SHAPE. A 3.5-inch-wide version of a window-wide chart is the same wide
 * chart, just smaller. The fix has to re-lay-out the chart at the target
 * shape, so the plot area, the ticks and the labels are arranged for it —
 * which is what `renderAt` below does.
 *
 * Every number is the reader's to set. Width and height are independent, in
 * inches, centimetres, millimetres or pixels, and they are the size of the
 * FINISHED image — title, legend and source line included — because that is
 * the number a journal or a slide template gives.
 */

/** CSS pixels per inch, fixed by the CSS specification. */
const CSS_PPI = 96;
/** Points per inch: the unit type is measured in. */
const PT_PER_IN = 72;
/**
 * The size both charts draw their axis labels and end labels at, in CSS px.
 * The text-size setting is a size for THESE, so it has to know what they are.
 * Change it here if the charts' `fontSize={11}` ever changes.
 */
const CHART_TEXT_PX = 11;
/**
 * The title, legend and source line are drawn at 12 px when the text scale is
 * 1. Scaling by 11/12 puts the legend and source line at the axis labels'
 * size, so "8 pt" is true of nearly every word on the figure; the subtitle
 * comes out a shade larger and the title clearly larger, as headings should.
 */
const SIZED_TEXT_SCALE = CHART_TEXT_PX / 12;

const DPI_CHOICES = [150, 300, 600, 1200];
/**
 * 600 dpi by default, not 300.
 *
 * 300 is the figure minimum most journals state; 600 is what they ask for when
 * a figure contains fine line work and small type, which this one does — thin
 * series lines, a dashed average and small axis labels. It doubles the pixel
 * count for the same physical size, which is a trade worth making once rather
 * than discovering at proof stage. 1200 is there for journals that ask for it
 * on line art.
 */
const DEFAULT_DPI = 600;

/** 11 px on screen is 8.25 pt, so 8 pt keeps a sized figure looking like the chart. */
const DEFAULT_TEXT_PT = 8;
const TEXT_PT_MIN = 5;
const TEXT_PT_MAX = 24;

/**
 * The smallest plot worth drawing, in chart pixels: about twenty labels wide
 * and ten tall. Below that the axes crowd out the data, and saying so beats
 * handing over a figure that is all frame.
 */
const MIN_PLOT_W = 220;
const MIN_PLOT_H = 110;

/**
 * Past these a browser may fail to draw the canvas at all, with no error —
 * Chrome and Firefox stop at 16,384 pixels on a side or a few hundred million
 * in all, Safari on a phone at about 16 million, and a modest laptop runs out
 * of memory well before the desktop limits. 50 million still covers a
 * two-column figure at 1200 dpi.
 */
const MAX_SIDE = 16384;
const MAX_PIXELS = 50e6;

type Unit = "in" | "cm" | "mm" | "px";
const UNITS: Array<{ id: Unit; label: string }> = [
  { id: "in", label: "inches" },
  { id: "cm", label: "cm" },
  { id: "mm", label: "mm" },
  { id: "px", label: "pixels" },
];
const PER_INCH = { in: 1, cm: 2.54, mm: 25.4 } as const;

/**
 * Starting points only; typing in either box makes the size Custom.
 *
 * Sizes are named by their MEASUREMENTS, not by what they are for. They used
 * to read "Journal single column (3.5\")" and so on, which puts the reader's
 * own judgement second: they know the width they need, and a label that leads
 * with a category makes them translate it.
 *
 * The heights are the whole figure. At 3.5 inches wide and 8 pt, the title,
 * legend and two-line source line take about 1.4 inches, so the 2.6-inch
 * height these presets used to have — when it set the plot alone — would now
 * leave the chart barely an inch tall.
 */
const PRESETS: Array<{ id: string; label: string; w: number | null; h: number | null }> = [
  { id: "screen", label: "As on screen", w: null, h: null },
  { id: "s35", label: "3.5 × 3.5 in", w: 3.5, h: 3.5 },
  { id: "s50", label: "5 × 4 in", w: 5, h: 4 },
  { id: "s70", label: "7 × 4.5 in", w: 7, h: 4.5 },
  { id: "s100", label: "10 × 6 in", w: 10, h: 6 },
  { id: "custom", label: "Custom", w: null, h: null },
];

function toInches(v: number, unit: Unit, dpi: number): number {
  return unit === "px" ? v / dpi : v / PER_INCH[unit];
}

/** A length for an input box: whole pixels, millimetres to 0.1, else to 0.01. */
function fromInches(inches: number, unit: Unit, dpi: number): string {
  if (unit === "px") return String(Math.round(inches * dpi));
  const v = inches * PER_INCH[unit];
  const step = unit === "mm" ? 10 : 100;
  return String(Math.round(v * step) / step);
}

/** "3.5 × 3.5 in", in the reader's unit; pixels are already shown, so inches then. */
function sizeText(wIn: number, hIn: number, unit: Unit): string {
  const u = unit === "px" ? "in" : unit;
  return `${fromInches(wIn, u, 0)} × ${fromInches(hIn, u, 0)} ${u}`;
}

interface Settings {
  presetId: string;
  wIn: number;
  hIn: number;
  unit: Unit;
  dpi: number;
  textPt: number;
}

type Plan =
  | {
      ok: true;
      /** False for as-on-screen: the chart is captured where it stands. */
      resize: boolean;
      /** The chart's own size, in CSS pixels, while it is captured. */
      plotW: number;
      plotH: number;
      /** Output pixels per CSS pixel. */
      scale: number;
      textScale: number;
      /** The finished image. */
      outW: number;
      outH: number;
      wIn: number;
      hIn: number;
      plotWIn: number;
      plotHIn: number;
    }
  | { ok: false; reason: string };

function pixelProblem(w: number, h: number): string | null {
  if (w > MAX_SIDE || h > MAX_SIDE) {
    return (
      `That is ${w.toLocaleString()} × ${h.toLocaleString()} pixels, longer on one side ` +
      `than browsers can draw (${MAX_SIDE.toLocaleString()}). Lower the resolution or the size.`
    );
  }
  if (w * h > MAX_PIXELS) {
    return (
      `That is ${Math.round((w * h) / 1e6)} million pixels, more than a browser can ` +
      `reliably draw. Lower the resolution or the size.`
    );
  }
  return null;
}

/**
 * Work out every size before anything is drawn, so a size that cannot work is
 * refused with a reason instead of producing a broken file.
 *
 * THE TEXT SIZE IS WHAT SETS THE LAYOUT. The chart is laid out at whatever
 * width puts its 11 px labels at the chosen point size once printed, and the
 * result is then magnified to the resolution. So 8 pt at 3.5 inches lays the
 * chart out about 350 px wide — the shape a 350 px screen would draw — and
 * 16 pt at the same width lays it out at half that, with fewer month labels.
 * Recharts arranges itself for that width, so nothing overlaps or clips, and
 * lines keep their proportion to the type as they do on screen.
 *
 * Enlarging only the type, without the layout, was the alternative and it
 * fails quietly: the axes keep the room they reserved for 11 px labels, so
 * larger ones run off the left edge and into each other.
 */
function planFigure(el: HTMLElement, meta: FigureMeta, s: Settings): Plan {
  const refuse = (reason: string): Plan => ({ ok: false, reason });

  if (s.presetId === "screen") {
    const r = el.querySelector("svg")?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return refuse("The chart is not ready yet.");
    const w = Math.ceil(r.width);
    const h = Math.ceil(r.height);
    const textScale = screenTextScale(w);
    const f = measureFrame(meta, w, textScale);
    const fullW = w + 2 * f.padX;
    const fullH = h + f.padTop + f.padBottom;
    const scale = s.dpi / CSS_PPI;
    const outW = Math.round(fullW * scale);
    const outH = Math.round(fullH * scale);
    const problem = pixelProblem(outW, outH);
    if (problem) return refuse(problem);
    return {
      ok: true,
      resize: false,
      plotW: w,
      plotH: h,
      scale,
      textScale,
      outW,
      outH,
      wIn: fullW / CSS_PPI,
      hIn: fullH / CSS_PPI,
      plotWIn: w / CSS_PPI,
      plotHIn: h / CSS_PPI,
    };
  }

  if (!(s.wIn > 0) || !(s.hIn > 0)) return refuse("Enter a width and a height.");
  if (!(s.textPt >= TEXT_PT_MIN && s.textPt <= TEXT_PT_MAX)) {
    return refuse(`Text size has to be between ${TEXT_PT_MIN} and ${TEXT_PT_MAX} pt.`);
  }

  // Chart pixels per printed inch, at this text size.
  const perIn = (PT_PER_IN * CHART_TEXT_PX) / s.textPt;
  const textScale = SIZED_TEXT_SCALE;
  const plotW = Math.floor(s.wIn * perIn - 2 * framePadX(textScale));
  const f = measureFrame(meta, Math.max(plotW, 1), textScale);
  const plotH = Math.floor(s.hIn * perIn - f.padTop - f.padBottom);

  if (plotW < MIN_PLOT_W || plotH < MIN_PLOT_H) {
    const left = sizeText(Math.max(plotW, 0) / perIn, Math.max(plotH, 0) / perIn, s.unit);
    return refuse(
      `At ${s.textPt} pt, the title, legend and source line leave the chart only ${left}. ` +
        `Make the figure larger or the text smaller.`
    );
  }

  const outW = Math.round(s.wIn * s.dpi);
  const outH = Math.round(s.hIn * s.dpi);
  const problem = pixelProblem(outW, outH);
  if (problem) return refuse(problem);

  return {
    ok: true,
    resize: true,
    plotW,
    plotH,
    scale: s.dpi / perIn,
    textScale,
    outW,
    outH,
    wIn: s.wIn,
    hIn: s.hIn,
    plotWIn: plotW / perIn,
    plotHIn: plotH / perIn,
  };
}

/**
 * Give the chart a different shape, let it re-lay-out, and hand it back.
 *
 * Recharts sizes itself from its container through a ResizeObserver, so the
 * container is resized and then we WAIT FOR THE SVG TO ACTUALLY FOLLOW rather
 * than guessing at a delay — capturing one frame early produces a figure at
 * the old shape with no error anywhere, which is precisely the class of silent
 * wrongness this file already exists to prevent.
 *
 * It is done off-screen (`position: fixed`, far left) so the page does not
 * visibly jump while a download is being prepared. The sizes are the PLOT's,
 * in CSS pixels; `planFigure` has already taken the caption's room off them,
 * which is what makes the finished image the size that was asked for.
 */
async function renderAt<T>(
  el: HTMLElement,
  targetW: number,
  targetH: number,
  capture: () => Promise<T>
): Promise<T> {
  const previous = el.getAttribute("style");

  el.style.position = "fixed";
  el.style.left = "-20000px";
  el.style.top = "0";
  el.style.zIndex = "-1";
  el.style.width = `${targetW}px`;
  el.style.height = `${targetH}px`;

  try {
    const deadline = Date.now() + 2000;
    for (;;) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const svg = el.querySelector("svg");
      const got = svg?.getBoundingClientRect().width ?? 0;
      // Within a pixel or two is a match; Recharts rounds.
      if (Math.abs(got - targetW) <= 2) break;
      if (Date.now() > deadline) {
        throw new Error(
          "The chart did not resize in time. Try again, or use “As on screen”."
        );
      }
    }

    /*
      THE BOX BEING THE RIGHT SIZE DOES NOT MEAN THE CHART IS DRAWN.

      Resizing makes Recharts re-run its entry animation, so for about a second
      and a half the lines are only partly drawn. Capturing as soon as the
      container matched produced a figure with correct axes, a correct title,
      a correct legend — and almost no data: one short fragment of one line in
      the corner. Nothing errored. It is precisely the kind of confident,
      plausible, wrong output this file exists to prevent, and it would have
      shipped as "the export is broken sometimes".

      So wait for the geometry to STOP CHANGING rather than for a fixed delay.
      Polling the path data is what actually answers "has it finished", and it
      costs nothing extra once the animation has settled.
    */
    const geometry = () =>
      [...el.querySelectorAll(".recharts-line-curve, .recharts-area-area")]
        .map((n) => n.getAttribute("d") ?? "")
        .join("|");

    let previousGeometry = "";
    let stableFrames = 0;
    const settleBy = Date.now() + 4000;
    while (Date.now() < settleBy) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const now = geometry();
      // An empty chart legitimately has no paths; only require stability then.
      stableFrames = now === previousGeometry ? stableFrames + 1 : 0;
      previousGeometry = now;
      if (stableFrames >= 8) break;
    }

    return await capture();
  } finally {
    // Restore whatever inline style was there, including none.
    if (previous === null) el.removeAttribute("style");
    else el.setAttribute("style", previous);
  }
}

export default function ChartExport({ chartRef, buildCsv, buildFigure, chartId }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [presetId, setPresetId] = useState("screen");
  const [unit, setUnit] = useState<Unit>("in");
  const [dpi, setDpi] = useState(DEFAULT_DPI);
  const [textPt, setTextPt] = useState(String(DEFAULT_TEXT_PT));
  // Only read while the size is Custom; a preset's numbers come from the preset.
  const [customW, setCustomW] = useState("");
  const [customH, setCustomH] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  // Same closing rules as the source menu: a click elsewhere, or Escape.
  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function handleCsv() {
    setError(null);
    try {
      const { csv, filename } = buildCsv();
      downloadCsv(csv, filename);
      // Only after the download is actually handed over — recording the intent
      // would count failures as successes.
      trackOnce("export", `csv:${chartId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const isScreen = presetId === "screen";

  /** What the width and height boxes show, in the chosen unit. */
  function shownSize(screenPlan: Plan | null): { w: string; h: string } {
    if (presetId === "custom") return { w: customW, h: customH };
    if (preset.w !== null && preset.h !== null) {
      return { w: fromInches(preset.w, unit, dpi), h: fromInches(preset.h, unit, dpi) };
    }
    if (screenPlan?.ok) {
      return { w: fromInches(screenPlan.wIn, unit, dpi), h: fromInches(screenPlan.hIn, unit, dpi) };
    }
    return { w: "", h: "" };
  }

  function settingsFrom(w: string, h: string): Settings {
    return {
      presetId,
      wIn: toInches(Number(w), unit, dpi),
      hIn: toInches(Number(h), unit, dpi),
      unit,
      dpi,
      textPt: Number(textPt),
    };
  }

  /**
   * Planned on every render while the panel is open, so the pixel count and
   * any reason a size will not work update as the reader types, before they
   * press anything. Cheap: it measures a few lines of text and reads one box.
   */
  let plan: Plan | null = null;
  let shown = { w: "", h: "" };
  if (open && chartRef.current) {
    const { meta } = buildFigure();
    if (isScreen) {
      plan = planFigure(chartRef.current, meta, settingsFrom("", ""));
      shown = shownSize(plan);
    } else {
      shown = shownSize(null);
      plan = planFigure(chartRef.current, meta, settingsFrom(shown.w, shown.h));
    }
  }

  function choosePreset(id: string) {
    // Custom starts from whatever size was showing, so it is an adjustment of
    // that rather than two empty boxes.
    if (id === "custom") {
      setCustomW(shown.w);
      setCustomH(shown.h);
    }
    setPresetId(id);
  }

  function editSize(which: "w" | "h", value: string) {
    setCustomW(which === "w" ? value : shown.w);
    setCustomH(which === "h" ? value : shown.h);
    setPresetId("custom");
  }

  function chooseUnit(next: Unit) {
    // A preset converts itself; custom numbers are converted here so the
    // figure stays the same size and only the way it is written changes.
    if (presetId === "custom") {
      const conv = (v: string) =>
        Number(v) > 0 ? fromInches(toInches(Number(v), unit, dpi), next, dpi) : v;
      setCustomW(conv(customW));
      setCustomH(conv(customH));
    }
    setUnit(next);
  }

  async function handleFigure() {
    setError(null);
    const el = chartRef.current;
    if (!el) {
      setError("The chart is not ready yet.");
      return;
    }
    // Built again here rather than reusing the render's copy, so the figure is
    // the chart at the moment of the click.
    const { meta, filename } = buildFigure();
    const p = planFigure(el, meta, settingsFrom(shown.w, shown.h));
    if (!p.ok) {
      setError(p.reason);
      return;
    }
    setBusy(true);
    try {
      const opts = {
        dpi,
        scale: p.scale,
        textScale: p.textScale,
        size: { width: p.outW, height: p.outH },
      };
      if (p.resize) {
        await renderAt(el, p.plotW, p.plotH, () => downloadChartPng(el, filename, meta, opts));
      } else {
        await downloadChartPng(el, filename, meta, opts);
      }
      trackOnce("export", `figure:${chartId}:${presetId}`);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field export-field" ref={boxRef}>
      <label>Download</label>
      <div className="seg">
        <button onClick={handleCsv} disabled={busy} title="The data behind this chart, as shown">
          CSV
        </button>
        {/*
          Figure OPENS the settings rather than downloading straight away, and
          the settings carry their own Download button. A size control beside
          the button used to read as an unrelated setting, so somebody could
          choose a size and never realise Figure was what applied it; in one
          panel, the settings and the button that uses them cannot be read
          apart.
        */}
        <button
          onClick={() => {
            setError(null);
            setOpen((o) => !o);
          }}
          disabled={busy}
          aria-haspopup="dialog"
          aria-expanded={open}
          title="Choose the size, resolution and text size, then download"
        >
          {busy ? "…" : "Figure ▾"}
        </button>
      </div>
      {error && !open && (
        <span className="small" style={{ color: "var(--div-warm)", marginTop: 4 }}>
          {error}
        </span>
      )}

      {open && (
        <div className="fig-panel" role="dialog" aria-label="Download figure">
          <div className="fig-grid">
            <label className="fig-wide">
              Size
              <select
                value={presetId}
                onChange={(e) => choosePreset(e.target.value)}
                disabled={busy}
              >
                {PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Width
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                value={shown.w}
                onChange={(e) => editSize("w", e.target.value)}
                disabled={busy || isScreen}
              />
            </label>
            <label>
              Height
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                value={shown.h}
                onChange={(e) => editSize("h", e.target.value)}
                disabled={busy || isScreen}
              />
            </label>
            <label>
              Unit
              <select
                value={unit}
                onChange={(e) => chooseUnit(e.target.value as Unit)}
                disabled={busy}
              >
                {UNITS.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Resolution
              <select
                value={dpi}
                onChange={(e) => setDpi(Number(e.target.value))}
                disabled={busy}
              >
                {DPI_CHOICES.map((d) => (
                  <option key={d} value={d}>
                    {d} dpi
                  </option>
                ))}
              </select>
            </label>
            <label title="Axis labels, legend and source line; the title is drawn a little larger">
              Text size (pt)
              <input
                type="number"
                inputMode="decimal"
                min={TEXT_PT_MIN}
                max={TEXT_PT_MAX}
                step={0.5}
                value={isScreen ? "" : textPt}
                placeholder={isScreen ? "as shown" : undefined}
                onChange={(e) => setTextPt(e.target.value)}
                disabled={busy || isScreen}
              />
            </label>
          </div>

          {plan && plan.ok && (
            <p className="fig-info">
              {plan.outW.toLocaleString()} × {plan.outH.toLocaleString()} pixels,{" "}
              {sizeText(plan.wIn, plan.hIn, unit)} at {dpi} dpi.{" "}
              {isScreen
                ? "The chart as it is on screen."
                : `The chart itself gets ${sizeText(plan.plotWIn, plan.plotHIn, unit)}; the title, legend and source line take the rest.`}
            </p>
          )}
          {plan && !plan.ok && <p className="fig-info warn">{plan.reason}</p>}
          {error && <p className="fig-info warn">{error}</p>}

          <div className="fig-actions">
            <button type="button" onClick={() => setOpen(false)} disabled={busy}>
              Close
            </button>
            <button
              type="button"
              className="fig-go"
              onClick={handleFigure}
              disabled={busy || !plan?.ok}
            >
              {busy ? "Preparing…" : "Download figure"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
