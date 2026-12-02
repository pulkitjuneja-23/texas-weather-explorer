import { inflateSync } from "node:zlib";

/**
 * The colour at the centre of one of NOAA's legend swatches.
 *
 * SERVER-ONLY (node:zlib): imported by app/api/map-legend, never by the map.
 *
 * NOAA publishes each colour class as a 20 x 20 PNG. Drawn as images side by
 * side they read as a row of separate boxes, so the colour key used to look
 * like 15-18 little legends. Reading each swatch's colour lets the map draw
 * one continuous bar instead. All of NOAA's swatches checked on 2026-12-01
 * were 8-bit RGBA (colour type 6); RGB (type 2) is handled too, and anything
 * else returns null rather than a guessed colour.
 */
export function swatchColor(base64: string): string | null {
  let b: Buffer;
  try {
    b = Buffer.from(base64, "base64");
  } catch {
    return null;
  }
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) return null;

  let at = 8;
  let w = 0;
  let h = 0;
  let depth = 0;
  let type = 0;
  const idat: Buffer[] = [];
  while (at + 8 <= b.length) {
    const len = b.readUInt32BE(at);
    const t = b.toString("latin1", at + 4, at + 8);
    const data = b.subarray(at + 8, at + 8 + len);
    if (t === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
    } else if (t === "IDAT") {
      idat.push(data);
    } else if (t === "IEND") {
      break;
    }
    at += 12 + len;
  }
  if (depth !== 8 || (type !== 6 && type !== 2) || !w || !h || w > 64 || h > 64) return null;

  const bpp = type === 6 ? 4 : 3;
  const stride = w * bpp;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * h + 16 });
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * h) return null;

  // Undo the per-row PNG filters (none, sub, up, average, Paeth).
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const row = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const up = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let v = raw[row + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      px[y * stride + x] = v & 255;
    }
  }

  const i = Math.floor(h / 2) * stride + Math.floor(w / 2) * bpp;
  if (type === 6 && px[i + 3] === 0) return null; // a transparent class has no colour to show
  return `#${[px[i], px[i + 1], px[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}
