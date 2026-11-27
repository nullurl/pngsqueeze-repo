// Squeeze screenshots into the smallest PNG, losslessly: per-instance colour
// reduction (palette / grey / RGB / RGBA, whichever holds every pixel exactly),
// per-scanline filter choice by the minimum signed-sum heuristic, and zlib
// level 9. Deterministic: the same input always writes the same bytes.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** CRC-32 (ISO 3309, PNG's) table. */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** CRC-32 of bytes[start, end). */
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** A PNG file of `chunks`, each [type, data]: the signature, then each chunk with its length and CRC. */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR's data: width, height, bit depth 8, the colour type, compression 0, filter 0, no interlace. */
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The Paeth predictor of PNG's filter 4. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * The image a PNG holds, as RGBA (4 bytes a pixel, rows top to bottom).
 * Reads colour types 0, 2, 3, 4 and 6 at bit depth 8, non-interlaced.
 */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const w = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      const h = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      header = { width: w >>> 0, height: h >>> 0, colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, colourType } = header;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

/** Row `cur` (stride samples, bpp a pixel, `prev` the row above or null) filtered by `type` into out. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The filtered raw data of `samples` (height rows of width x bpp samples):
 * each row behind its filter byte. `choose` is a filter type (0 to 4) for
 * every row, or 'minsum': each row the type whose filtered bytes have the
 * least signed sum, the lower type on a tie.
 */
function filterImage(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = choose;
    if (choose === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) { best = s; type = t; }
      }
      raw.set(trial[type], y * (stride + 1) + 1);
    } else {
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

/** The smallest PNG of an RGBA image, losslessly: colour reduction, then min-sum filters, then zlib level 9. */
function encode(rgba, width, height) {
  const n = width * height;
  // Distinct colours, and whether the image is grey / fully opaque / one transparent colour.
  const colours = new Map();
  let grey = true;
  let opaque = true;
  let transparentRgb = -1;
  let transparentRgbCount = 0;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      const rgb = (r << 16) | (g << 8) | b;
      if (transparentRgb === -1) transparentRgb = rgb;
      else if (transparentRgb !== rgb) transparentRgbCount++;
    }
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    if (colours.size <= 256 && !colours.has(key)) colours.set(key, colours.size);
  }
  const paletteSize = colours.size;
  let samples;
  let bpp;
  let colourType;
  let plte = null;
  let trns = null;
  if (grey && opaque) {
    // Grey first: it keeps smooth gradients smooth, where palette indices
    // would scramble them.
    colourType = 0;
    bpp = 1;
    samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
  } else if (grey) {
    colourType = 4;
    bpp = 2;
    samples = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 3];
    }
  } else if (paletteSize <= 256) {
    // Palette: one entry per distinct RGBA, first-appearance order.
    colourType = 3;
    bpp = 1;
    plte = new Uint8Array(paletteSize * 3);
    const alphas = new Uint8Array(paletteSize);
    for (const [key, idx] of colours) {
      plte[idx * 3] = (key >>> 24) & 0xff;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      alphas[idx] = key & 0xff;
    }
    let lastAlpha = paletteSize - 1;
    while (lastAlpha > 0 && alphas[lastAlpha] === 255) lastAlpha--;
    if (alphas[lastAlpha] !== 255 || lastAlpha > 0) trns = alphas.subarray(0, lastAlpha + 1);
    else if (alphas[0] !== 255) trns = alphas.subarray(0, 1);
    samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      samples[i] = colours.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
    }
  } else if (opaque) {
    colourType = 2;
    bpp = 3;
    samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2];
    }
  } else if (transparentRgbCount === 0 && transparentRgb !== -1) {
    // Exactly one RGB value is transparent: RGB plus a tRNS key.
    colourType = 2;
    bpp = 3;
    samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2];
    }
    trns = new Uint8Array(6);
    trns[1] = (transparentRgb >>> 16) & 0xff;
    trns[3] = (transparentRgb >>> 8) & 0xff;
    trns[5] = transparentRgb & 0xff;
  } else {
    colourType = 6;
    bpp = 4;
    samples = rgba;
  }
  // Try every filter strategy and keep the smallest deflate: the best choice
  // varies by image, and the minimum signed-sum row choice is not always it.
  let deflated = null;
  for (const strategy of [0, 1, 2, 3, 4, 'minsum']) {
    const raw = filterImage(samples, width, height, bpp, strategy);
    const comp = deflateSync(raw, { level: 9 });
    if (deflated === null || comp.length < deflated.length) deflated = comp;
  }
  const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', new Uint8Array(deflated)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
