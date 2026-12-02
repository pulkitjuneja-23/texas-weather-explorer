/**
 * Turning a live Recharts SVG into a high-resolution PNG.
 *
 * ---------------------------------------------------------------------------
 * THE TRAP THIS EXISTS TO AVOID
 * ---------------------------------------------------------------------------
 * Serialising the chart's SVG and rasterising it looks like three lines of
 * code, and produces a black or blank rectangle. Two reasons, both silent:
 *
 * 1. EVERY COLOUR IN THIS APP IS A CSS CUSTOM PROPERTY - `var(--series-1)`,
 *    `var(--gridline)`, and so on. Those are resolved by the document's
 *    stylesheet. The moment the SVG is serialised and handed to an <img> it is
 *    a separate document with no stylesheet, so every var() resolves to
 *    nothing. Recharts' own class-based styling disappears the same way.
 *
 * 2. Fonts and stroke widths come from inherited CSS, which likewise does not
 *    survive.
 *
 * So the clone is walked node by node against the live element and the COMPUTED
 * value of every presentational property is written onto it inline. That is the
 * whole trick, and it is why this file is longer than it looks like it should
 * be.
 *
 * ---------------------------------------------------------------------------
 * WHY PNG RATHER THAN SVG
 * ---------------------------------------------------------------------------
 * SVG is the better format on paper, but it lands in Word and PowerPoint badly
 * and often not at all. A 3x PNG pastes anywhere and prints cleanly, which is
 * what a figure in a report actually needs.
 *
 * The exported image carries its own title, location, source and date. A chart
 * that leaves this app anonymous would undercut the point the app is making -
 * that which dataset you chose changes the answer.
 */

import { downloadBlob } from "./csv";

/** Written inline onto the clone. Anything omitted here is lost on export. */
const INLINED_PROPERTIES = [
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-anchor",
  "dominant-baseline",
  "paint-order",
  "visibility",
  "display",
  "shape-rendering",
] as const;

function inlineStyles(source: Element, clone: Element): void {
  const computed = window.getComputedStyle(source);
  let css = "";
  for (const prop of INLINED_PROPERTIES) {
    const v = computed.getPropertyValue(prop);
    // "none" on fill/stroke is meaningful and must be kept; empty is not.
    if (v) css += `${prop}:${v};`;
  }
  (clone as SVGElement).setAttribute("style", css);

  const sKids = source.children;
  const cKids = clone.children;
  for (let i = 0; i < sKids.length && i < cKids.length; i++) {
    inlineStyles(sKids[i], cKids[i]);
  }
}

/**
 * One legend entry. `varName` is a CSS custom property NAME, not a colour —
 * it is resolved against the live chart so the figure matches the theme on
 * screen.
 */
export interface LegendItem {
  label: string;
  varName: string;
  kind: "line" | "dash" | "band";
}

export interface FigureMeta {
  /** Bold headline, e.g. "Season tracker — Rainfall". */
  title: string;
  /** Location and settings, e.g. "31.30, -97.40 · accumulated · in". */
  subtitle: string;
  /** Provenance, e.g. "gridMET (4 km) · Texas Weather Explorer · August 28, 2026". */
  footer: string;
  /**
   * Drawn under the plot.
   *
   * Necessary rather than decorative: the on-screen legend is HTML sitting
   * OUTSIDE the SVG, so it does not survive serialisation. Without redrawing
   * it, an exported figure shows two grey bands with nothing to say what they
   * are — and those bands are the context that makes a single year mean
   * anything. A figure has to stand alone once it is in someone's report.
   */
  legend?: LegendItem[];
}

export interface FigureOptions {
  /**
   * Pixel multiplier. 4 puts a screen-width chart comfortably past 300 dpi at
   * report width, and the SVG is rasterised at that size rather than upscaled,
   * so the cost is file size only — not softness.
   */
  scale?: number;
  /**
   * Size of the title, legend and source line against the sizes they were
   * designed at. Left out, it follows the chart's width (`screenTextScale`),
   * which is what an as-on-screen export wants. A sized export passes it,
   * because there the reader's chosen text size has already set the scale.
   */
  textScale?: number;
  /**
   * The finished image in pixels. Left out, it is whatever the chart and its
   * caption measure. Given, the canvas is exactly this size, so a figure asked
   * for at 3.5 x 3.5 inches is 3.5 x 3.5 inches, not a pixel or two either way.
   */
  size?: { width: number; height: number };
  /** Painted behind the chart — an SVG is transparent, and a dark-mode chart on
   *  transparency is unreadable in a white document. */
  background?: string;
  /** Text colour for the title block. */
  foreground?: string;
  muted?: string;
}

const FONT = `system-ui, -apple-system, "Segoe UI", sans-serif`;

/**
 * Type sizes and spacing for everything drawn around the plot.
 *
 * At a scale of 1 these are the sizes chosen against a browser-width chart: a
 * 19 px title, a 13 px subtitle, and a 12 px legend and source line, beside
 * the chart's own 11 px axis labels.
 */
function frameMetrics(ts: number) {
  const px = (n: number) => Math.round(n * ts * 10) / 10;
  return {
    px,
    padX: px(24),
    titleFont: `600 ${px(19)}px ${FONT}`,
    subFont: `${px(13)}px ${FONT}`,
    smallFont: `${px(12)}px ${FONT}`,
    titleLH: px(24),
    subLH: px(17),
    footLH: px(16),
    legendLH: px(20),
    swatch: Math.round(16 * ts),
  };
}

/**
 * TYPE SCALES WITH THE FIGURE, or a narrow one is mostly caption.
 *
 * The sizes above were chosen against a browser-width chart. Held fixed, they
 * do not merely look large on a narrow chart — the title, subtitle and
 * provenance line each wrap to two or three rows, and the block of text around
 * the plot grew TALLER than the plot itself. The first single-column export
 * measured 1200 x 1318: a portrait figure, for a request that was about
 * fitting a column width.
 *
 * Shrinking with the width keeps the proportions a reader expects. The floor
 * matters as much as the ratio: at 300 dpi a 12 px face prints at about 9 pt
 * and an 8.2 px face at about 6 pt, which is the smallest most journals
 * accept, so the scale is not allowed below 0.68.
 *
 * This applies to the as-on-screen export only. A sized export takes its type
 * size from the reader instead.
 */
export function screenTextScale(plotWidth: number): number {
  return Math.max(0.68, Math.min(1, plotWidth / 700));
}

/** The margin either side of the plot, which depends only on the text scale. */
export function framePadX(textScale: number): number {
  return frameMetrics(textScale).padX;
}

interface Frame {
  m: ReturnType<typeof frameMetrics>;
  titleLines: string[];
  subLines: string[];
  footerLines: string[];
  legendRows: LegendItem[][];
  padTop: number;
  padBottom: number;
}

/**
 * EVERYTHING AROUND THE PLOT IS MEASURED AND WRAPPED, NOT PLACED AT FIXED
 * HEIGHTS.
 *
 * This used to assume a chart roughly as wide as a browser window, so the
 * title, the provenance line and the legend were each drawn as one unwrapped
 * row at a fixed y. Once a reader can ask for a 3.5-inch single-column figure
 * — which is the whole point of the size control — every one of those runs
 * off the edge, and `fillText` clips silently rather than failing. A figure
 * that loses its own source line is exactly the outcome this provenance block
 * exists to prevent.
 *
 * So the text is wrapped to the plot width first and the heights are derived
 * from how many lines that produced. The same function serves the drawing and
 * `measureFrame`, so a size worked out in advance cannot disagree with the
 * figure that is then drawn.
 */
function layoutFrame(
  ctx: CanvasRenderingContext2D,
  meta: FigureMeta,
  w: number,
  ts: number
): Frame {
  const m = frameMetrics(ts);

  /** Greedy word wrap. Returns at least one line for a non-empty string. */
  const wrap = (text: string, maxWidth: number): string[] => {
    if (!text) return [];
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let line = "";
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(next).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) lines.push(line);
    return lines;
  };

  ctx.font = m.titleFont;
  const titleLines = meta.title ? wrap(meta.title, w) : [];
  ctx.font = m.subFont;
  const subLines = meta.subtitle ? wrap(meta.subtitle, w) : [];
  ctx.font = m.smallFont;
  const footerLines = meta.footer ? wrap(meta.footer, w) : [];

  const legendRows: LegendItem[][] = [];
  if (meta.legend?.length) {
    let row: LegendItem[] = [];
    let x = 0;
    for (const item of meta.legend) {
      const itemW = m.swatch + 6 * ts + ctx.measureText(item.label).width + 18 * ts;
      if (row.length && x + itemW > w) {
        legendRows.push(row);
        row = [];
        x = 0;
      }
      row.push(item);
      x += itemW;
    }
    if (row.length) legendRows.push(row);
  }

  const padTop = titleLines.length
    ? m.px(10) + titleLines.length * m.titleLH + subLines.length * m.subLH + m.px(8)
    : m.px(16);
  const legendH = legendRows.length ? legendRows.length * m.legendLH + m.px(6) : 0;
  const padBottom =
    legendH + (footerLines.length ? footerLines.length * m.footLH + m.px(14) : m.px(16));

  return { m, titleLines, subLines, footerLines, legendRows, padTop, padBottom };
}

/**
 * How much room the title, legend and source line need around a plot of this
 * width.
 *
 * This is what lets a sized export come out at exactly the height asked for:
 * the caption is measured first and the chart is given whatever height is
 * LEFT. Before this existed the requested height set the plot, and the
 * finished image came out taller than asked by however much the caption
 * happened to wrap to.
 */
export function measureFrame(
  meta: FigureMeta,
  plotWidth: number,
  textScale: number
): { padX: number; padTop: number; padBottom: number } {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) throw new Error("This browser would not provide a drawing canvas.");
  const f = layoutFrame(ctx, meta, plotWidth, textScale);
  return { padX: f.m.padX, padTop: f.padTop, padBottom: f.padBottom };
}

/**
 * Render an on-screen SVG to a PNG Blob.
 *
 * Throws rather than returning null, so the caller can tell the user something
 * went wrong instead of silently handing them nothing.
 */
export async function svgToPngBlob(
  svg: SVGSVGElement,
  meta: FigureMeta,
  opts: FigureOptions = {}
): Promise<Blob> {
  const scale = opts.scale ?? 4;
  const background = opts.background ?? "#ffffff";
  const foreground = opts.foreground ?? "#111111";
  const muted = opts.muted ?? "#666666";

  const rect = svg.getBoundingClientRect();
  const w = Math.ceil(rect.width);
  const h = Math.ceil(rect.height);
  if (!w || !h) throw new Error("The chart has no size on screen yet.");

  const clone = svg.cloneNode(true) as SVGSVGElement;
  inlineStyles(svg, clone);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");

  /**
   * THE SVG IS GIVEN ITS FULL OUTPUT SIZE, NOT THE ON-SCREEN SIZE.
   *
   * This is what makes the export sharp, and getting it wrong is subtle: an
   * <img> rasterises an SVG once, at the size the SVG declares. Declaring the
   * on-screen 700x420 and then drawing it into a 3x canvas rasterises at
   * 700x420 and BITMAP-SCALES that up — so the figure came out soft, exactly as
   * a screenshot would. Nothing errors; it just looks mediocre.
   *
   * Declaring width/height at the output size while keeping the viewBox at the
   * original coordinates makes the browser rasterise the vector at full
   * resolution instead. Text and lines are then genuinely crisp rather than
   * enlarged pixels.
   */
  clone.setAttribute("width", String(w * scale));
  clone.setAttribute("height", String(h * scale));
  clone.setAttribute("viewBox", `0 0 ${w} ${h}`);

  const svgText = new XMLSerializer().serializeToString(clone);
  const svgUrl = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml;charset=utf-8" }));

  try {
    const img = new Image();
    // Not strictly required for a same-origin blob, but harmless and it makes
    // the intent explicit if this ever loads from elsewhere.
    img.crossOrigin = "anonymous";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("The chart image could not be rendered."));
      img.src = svgUrl;
    });

    const ts = opts.textScale ?? screenTextScale(w);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser would not provide a drawing canvas.");

    // Measured before the canvas is sized: sizing it resets the context.
    const f = layoutFrame(ctx, meta, w, ts);
    const { m } = f;
    const padX = m.padX;
    const { padTop } = f;

    canvas.width = opts.size?.width ?? Math.round((w + padX * 2) * scale);
    canvas.height = opts.size?.height ?? Math.round((h + padTop + f.padBottom) * scale);

    // --- draw ---
    ctx.scale(scale, scale);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width / scale, canvas.height / scale);

    ctx.textBaseline = "alphabetic";
    let y = m.px(10);
    if (f.titleLines.length) {
      ctx.fillStyle = foreground;
      ctx.font = m.titleFont;
      for (const line of f.titleLines) {
        y += m.titleLH;
        ctx.fillText(line, padX, y);
      }
      ctx.fillStyle = muted;
      ctx.font = m.subFont;
      for (const line of f.subLines) {
        y += m.subLH;
        ctx.fillText(line, padX, y);
      }
    }

    ctx.drawImage(img, padX, padTop, w, h);

    let below = h + padTop;
    if (f.legendRows.length) {
      ctx.font = m.smallFont;
      ctx.textBaseline = "middle";
      for (const row of f.legendRows) {
        const rowY = below + m.legendLH / 2 + 3 * ts;
        let x = padX;
        for (const item of row) {
          if (item.kind === "band") {
            ctx.fillStyle = item.varName;
            ctx.fillRect(x, rowY - 5 * ts, m.swatch, 10 * ts);
          } else {
            ctx.strokeStyle = item.varName;
            ctx.lineWidth = 2.5 * ts;
            ctx.setLineDash(item.kind === "dash" ? [4 * ts, 3 * ts] : []);
            ctx.beginPath();
            ctx.moveTo(x, rowY);
            ctx.lineTo(x + m.swatch, rowY);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          x += m.swatch + 6 * ts;
          ctx.fillStyle = muted;
          ctx.fillText(item.label, x, rowY);
          x += ctx.measureText(item.label).width + 18 * ts;
        }
        below += m.legendLH;
      }
      below += m.px(6);
      ctx.textBaseline = "alphabetic";
    }

    if (f.footerLines.length) {
      ctx.fillStyle = muted;
      ctx.font = m.smallFont;
      let fy = below + 4 * ts;
      for (const line of f.footerLines) {
        fy += m.footLH;
        ctx.fillText(line, padX, fy);
      }
    }

    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) =>
          b
            ? resolve(b)
            : // What a browser does when the canvas is past its limit: no
              // exception, just no image.
              reject(
                new Error(
                  "This browser could not make an image that large. Try a lower resolution or a smaller size."
                )
              ),
        "image/png"
      )
    );
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

/**
 * Find the chart SVG inside a wrapper and save it.
 *
 * Reads the palette off the live element so the exported figure matches the
 * theme on screen — exporting a dark chart onto white would leave pale series
 * lines invisible.
 */
export async function downloadChartPng(
  container: HTMLElement,
  filename: string,
  meta: FigureMeta,
  opts: { dpi: number } & Pick<FigureOptions, "scale" | "textScale" | "size">
): Promise<void> {
  const svg = container.querySelector("svg");
  if (!svg) throw new Error("No chart was found to export.");

  const styles = window.getComputedStyle(container);
  const read = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;

  /**
   * Resolve the legend's CSS custom properties against the live chart.
   *
   * Canvas has no idea what `var(--series-1)` means — unlike the SVG, which at
   * least fails visibly. Here it would silently draw nothing. Resolving against
   * the container also means the exported legend matches whichever theme is on
   * screen.
   */
  const resolved: FigureMeta = {
    ...meta,
    legend: meta.legend?.map((item) => ({
      ...item,
      varName: item.varName.startsWith("--")
        ? read(item.varName, "#888888")
        : item.varName,
    })),
  };

  const blob = await svgToPngBlob(svg as SVGSVGElement, resolved, {
    scale: opts.scale,
    textScale: opts.textScale,
    size: opts.size,
    background: read("--surface", "#ffffff"),
    foreground: read("--text-primary", "#111111"),
    muted: read("--text-muted", "#666666"),
  });

  downloadBlob(await withResolution(blob, opts.dpi), filename);
}

let crcTable: Uint32Array | null = null;

/** CRC-32 as PNG defines it, over a chunk's type and data. */
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Write the resolution into the PNG, so the figure arrives at its size.
 *
 * A browser's PNG carries pixels and nothing else, and Word and PowerPoint
 * then assume 96 dpi: a 3.5-inch figure made at 600 dpi is 2,100 pixels wide
 * and lands on the page as a 22-inch picture squeezed to the margins. The
 * reader shrinks it by hand and never knows whether they got back to 3.5
 * inches — or to 8 pt type. A pHYs chunk records the dots per inch, and with
 * it the physical size, so the figure is placed at exactly what was asked for.
 *
 * Inserted straight after IHDR, which the format requires to come first, and
 * any pHYs the browser did write is dropped so the file never carries two.
 * Anything that does not look like a PNG is handed back untouched.
 */
export async function withResolution(png: Blob, dpi: number): Promise<Blob> {
  const src = new Uint8Array(await png.arrayBuffer());
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const typeAt = (at: number) =>
    String.fromCharCode(src[at + 4], src[at + 5], src[at + 6], src[at + 7]);
  // 8-byte signature, then IHDR: 4 length + 4 type + 13 data + 4 CRC.
  const IHDR_END = 33;
  if (src.length < IHDR_END || typeAt(8) !== "IHDR") return png;

  const perMetre = Math.round(dpi / 0.0254);
  const phys = new Uint8Array(21);
  const pv = new DataView(phys.buffer);
  pv.setUint32(0, 9);
  phys.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  pv.setUint32(8, perMetre);
  pv.setUint32(12, perMetre);
  phys[16] = 1; // unit: the metre
  pv.setUint32(17, crc32(phys.subarray(4, 17)));

  const parts: Uint8Array[] = [src.subarray(0, IHDR_END), phys];
  for (let at = IHDR_END; at + 12 <= src.length; ) {
    const end = at + 12 + view.getUint32(at);
    if (typeAt(at) !== "pHYs") parts.push(src.subarray(at, end));
    at = end;
  }
  return new Blob(parts, { type: "image/png" });
}
