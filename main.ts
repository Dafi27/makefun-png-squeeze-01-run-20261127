// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (all original code, standard PNG/zlib techniques):
//   1. Decode the input PNG to RGBA (any bit-depth-8 colour type).
//   2. Reduce the colour form when it is exact: palette (<=256 colours),
//      grey, grey+alpha, RGB, or RGB with a tRNS key for one transparent
//      colour. Fully transparent pixels keep their exact colour.
//   3. Choose filters per row: fixed filters, minimum-sum, fewest-pairs,
//      and brute force (each filter compressed by zlib at level 4 after
//      the previous 32 KiB, smallest kept). Screen every (form, filter)
//      candidate with a fast zlib pass, then re-deflate the best at level 9.
//   4. Write a minimal PNG: IHDR, PLTE/tRNS only when needed, one IDAT, IEND.
//
// Deterministic: no clock, no randomness, no environment-dependent choices.
// Runs as: node main.ts  (reads $MAKEFUN_INPUT_DIR or /input, writes
// $MAKEFUN_OUTPUT_DIR or /output, one /output/<id>/image.png per instance).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zconst } from 'node:zlib';

// ---------------------------------------------------------------- PNG I/O

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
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

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * ch;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= ch ? samples[o + i - ch] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= ch ? samples[o + i - ch] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? samples[o + i - ch] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`bad filter ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns ? trns[1] : -1;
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The single fully-transparent value usable as a tRNS key, or null:
// every non-opaque pixel is that value at alpha 0, and no opaque pixel
// shares the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// All exact forms for an image: palette orders first (when <=256 colours),
// then the channel form (grey / grey+alpha / RGB / RGBA, with tRNS key).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filters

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

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;

// Filter `samples` (height rows of width*bpp) by `choice`:
// a fixed filter 0-4, 'minsum' (least signed sum), 'pairs' (fewest
// distinct neighbouring byte pairs), or 'brute' (each filter compressed
// by zlib level 4 after the 32 KiB written before it, smallest kept).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') {
        cost = 0;
        stamp++;
        for (let i = 1; i < stride; i++) {
          const pair = (trial[t][i - 1] << 8) | trial[t][i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      } else {
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        cost = deflateSync(row, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen one (form, choice): filter, deflate at level 6 for ranking
// (level 1 mis-ranks filter choices on these images).
function screenCandidate(form, choice, width, height) {
  const data = filtered(form.samples, width, height, form.bpp, choice);
  const z = deflateSync(data, { level: 6, memLevel: 9 });
  return { form, choice, data, bytes: z.length + chunkBytes(form) };
}

const FILTER_CHOICES = {
  paletteCount: [0],
  paletteLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
};

// zdeflate: a from-scratch DEFLATE encoder in the manner of zopfli:
// hash-chain longest-match search (one forward scan), backward
// dynamic-programming optimal parse with an iterated Huffman cost model,
// fixed-size block splitting with a per-block dynamic-vs-fixed choice, and
// length-limited Huffman codes. Deterministic, no clock, no randomness.
// Pure Node built-ins. API: deflateOptimal(data: Uint8Array, opts?) ->
// Uint8Array (a zlib stream).

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_MATCH = 258;
const WINDOW = 32768;

// Precomputed symbol lookups: LEN_SYM[len] = length symbol minus 257 (0..28)
// for each length 3..258; DIST_SYM[dist] = distance symbol (0..29) for each
// distance 1..32768.
const LEN_SYM = new Uint8Array(259);
for (let L = 3; L <= 258; L++) {
  let s = 0;
  while (s < 28 && LEN_BASE[s + 1] <= L) s++;
  LEN_SYM[L] = s;
}
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  DIST_SYM[d] = s;
}
function lenSymbol(len) { return 257 + LEN_SYM[len]; }
function distSymbol(dist) { return DIST_SYM[dist]; }

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// --- Huffman lengths from frequencies (plain Huffman tree, unlimited) ---
// If the tree would be deeper than maxLen, the length multiset is repaired
// by the counts method (clamp deep codes to maxLen, then repeatedly split
// a leaf at the deepest depth below maxLen and remove one code at maxLen,
// which lowers the Kraft sum by exactly 2^-maxLen per step until it is 1
// again), and lengths are then reassigned to symbols by frequency.
// The result is a valid length-limited prefix code, at most a hair above
// the unlimited optimum.
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = buildTree(freqs);
  let max = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
  if (max <= maxLen) return lengths;
  // Counts per length, clamped to maxLen.
  const blen = new Int32Array(maxLen + 2);
  for (let i = 0; i < n; i++) {
    if (lengths[i] === 0) continue;
    if (lengths[i] > maxLen) blen[maxLen]++;
    else blen[lengths[i]]++;
  }
  // Kraft excess in units of 2^-maxLen (an exact integer): the clamped code
  // is over-full, and each repair step lowers Kraft by exactly one unit.
  let excess = 0;
  for (let k = 1; k <= maxLen; k++) excess += blen[k] * (1 << (maxLen - k));
  excess -= 1 << maxLen;
  // Repair: split a leaf at the deepest depth below maxLen and remove one
  // code at maxLen (Kraft -1 unit, leaf count unchanged). If no maxLen code
  // is left to remove, lengthen a maxLen-1 code instead (same -1 unit).
  let guard = 0;
  while (excess > 0 && guard++ < 10000) {
    if (blen[maxLen] > 0) {
      let bits = maxLen - 1;
      while (bits > 0 && blen[bits] === 0) bits--;
      if (bits === 0) break;
      blen[bits]--;
      blen[bits + 1] += 2;
      blen[maxLen]--;
      excess--;
    } else if (blen[maxLen - 1] > 0) {
      blen[maxLen - 1]--;
      blen[maxLen]++;
      excess--;
    } else break;
  }
  if (excess > 0) {
    // Flat fallback (always valid): equal lengths for all live symbols.
    const flat = new Uint8Array(n);
    let live = 0;
    for (let i = 0; i < n; i++) if (freqs[i] > 0) live++;
    const depth = Math.max(1, Math.ceil(Math.log2(Math.max(2, live))));
    for (let i = 0; i < n; i++) if (freqs[i] > 0) flat[i] = depth;
    return flat;
  }
  // Reassign lengths to symbols by frequency (most frequent = shortest).
  const order = [...Array(n).keys()]
    .filter((i) => freqs[i] > 0)
    .sort((a, b) => freqs[b] - freqs[a] || a - b);
  const out = new Uint8Array(n);
  let at = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blen[len]; k++) out[order[at++]] = len;
  }
  return out;
}

// Plain Huffman tree: repeatedly combine the two smallest nodes (simple
// array-based; n <= 288 so this is cheap). lengths[] is 0 for zero-frequency
// symbols; a single live symbol gets length 1.
function buildTree(freqs) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let nodes = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) nodes.push({ w: freqs[i], sym: i, children: null });
  if (nodes.length === 0) return lengths;
  if (nodes.length === 1) { lengths[nodes[0].sym] = 1; return lengths; }
  nodes.sort((a, b) => a.w - b.w);
  while (nodes.length > 1) {
    const a = nodes.shift();
    const b = nodes.shift();
    const node = { w: a.w + b.w, sym: -1, children: [a, b] };
    let lo = 0, hi = nodes.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (nodes[mid].w <= node.w) lo = mid + 1; else hi = mid; }
    nodes.splice(lo, 0, node);
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) { lengths[node.sym] = depth; return; }
    walk(node.children[0], depth + 1);
    walk(node.children[1], depth + 1);
  };
  walk(nodes[0], 0);
  return lengths;
}

// Canonical Huffman codes from lengths: {codes: Uint32Array, maxLen}.
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, maxLen };
}

// Reverse the low `len` bits of `code` (DEFLATE writes Huffman codes MSB-first
// into an LSB-first bit stream, i.e. bit-reversed).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// --- Bit writer (LSB-first) ---
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.acc = 0;
    this.accBits = 0;
  }
  write(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.accBits;
    this.accBits += len;
    while (this.accBits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.accBits -= 8;
    }
  }
  writeCode(code, len) { this.write(reverseBits(code, len), len); }
  finish() {
    if (this.accBits > 0) { this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.accBits = 0; }
    return this.buf.subarray(0, this.pos);
  }
}

// --- Match finder: hash chains over 3-byte hashes ---
// Chains are built incrementally in a forward scan: before find(i) is called,
// exactly the positions < i have been inserted, so every chain candidate is
// a valid (earlier) match position.
class Matcher {
  constructor(data) {
    this.d = data;
    this.n = data.length;
    this.head = new Int32Array(65536).fill(-1);
    this.prev = new Int32Array(data.length);
  }
  hash(i) {
    const d = this.d;
    return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0xffff;
  }
  insert(i) {
    if (i + 2 >= this.n) return;
    const h = this.hash(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Longest match at i (<= maxLen), distance <= 32768.
  // Returns len * 65536 + dist (0 when no match of length >= 1).
  find(i, maxLen, maxChain = 1024) {
    const d = this.d, n = this.n;
    if (i + 2 >= n) return 0;
    const h = this.hash(i);
    let cand = this.head[h];
    let bestLen = 0, bestDist = 0;
    let chain = maxChain;
    const limit = Math.min(maxLen, n - i);
    while (cand >= 0 && chain-- > 0) {
      const dist = i - cand;
      if (dist > WINDOW) break;
      if (bestLen > 0 && (cand + bestLen >= n || d[cand + bestLen] !== d[i + bestLen])) {
        cand = this.prev[cand];
        continue;
      }
      let len = 0;
      while (len < limit && d[cand + len] === d[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= limit) break;
        if (len >= 64) chain = Math.min(chain, 24);
        else if (len >= 32) chain = Math.min(chain, 96);
      }
      cand = this.prev[cand];
    }
    return bestLen * 65536 + bestDist;
  }
}

// Forward scan: longest match at every position (packed len*65536+dist).
// Computed once; reused by every cost-refinement iteration.
function findAllMatches(data, maxChain = 1024) {
  const n = data.length;
  const out = new Int32Array(n);
  const m = new Matcher(data);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) out[i] = m.find(i, Math.min(MAX_MATCH, n - i), maxChain);
    m.insert(i);
  }
  return out;
}

// Fixed Huffman lengths (RFC 1951 section 3.2.6).
function fixedLengths() {
  const lit = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  const dist = new Uint8Array(30).fill(5);
  return { lit, dist };
}

// Cost tables from lit/dist lengths: litCost[256], lenCost[29] (by symbol-257),
// distCost[30] (extra bits counted as 1 bit each).
function costTables(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litLen[257 + s] + LEN_EXTRA[s];
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLen[s] + DIST_EXTRA[s];
  return { litCost, lenCost, distCost };
}

// Lengths tried by the DP in 'buckets' mode: the largest length of each
// DEFLATE length-symbol bucket (3,4,5,6,7,8,9,10,12,14,16,18,22,26,30,34,
// 42,50,58,66,82,98,114,130,162,194,226,257,258), plus the full match
// length. Within a bucket the symbol cost is fixed, so the bucket maximum
// is the representative length; this keeps the DP near-optimal at ~29
// trials instead of up to 258.
const BUCKET_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

// Backward optimal parse using the precomputed matches. Returns
// {choiceLen, choiceDist} (Int32Arrays, len 0 = literal) and totalCost.
// opts.dpMode: 'cap' (lengths 3..dpCap plus full length; matches >=
// greedyLen taken at full length only) or 'buckets' (bucket maxima).
function optimalParse(data, matches, costs, opts = {}) {
  const dpCap = opts.dpCap ?? 24;
  const greedyLen = opts.greedyLen ?? 64;
  const dpMode = opts.dpMode ?? 'cap';
  const n = data.length;
  const total = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n);
  const choiceDist = new Int32Array(n);
  const { litCost, lenCost, distCost } = costs;
  // Cost of a match of length L (length-symbol cost only), by length.
  const lenCostByLen = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCostByLen[L] = lenCost[LEN_SYM[L]];
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + total[i + 1];
    let bl = 0, bd = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    if (maxLen >= 3) {
      const packed = matches[i];
      const len = (packed / 65536) | 0;
      const dist = packed % 65536;
      if (len >= 3) {
        const dc = distCost[DIST_SYM[dist]];
        if (dpMode === 'buckets') {
          let triedLen = false;
          for (let b = 0; b < BUCKET_MAX.length; b++) {
            const L = BUCKET_MAX[b];
            if (L > len) break;
            if (L === len) triedLen = true;
            const c = lenCostByLen[L] + dc + total[i + L];
            if (c < best) { best = c; bl = L; bd = dist; }
          }
          if (!triedLen) {
            const c = lenCostByLen[len] + dc + total[i + len];
            if (c < best) { best = c; bl = len; bd = dist; }
          }
        } else if (len >= greedyLen) {
          const c = lenCostByLen[len] + dc + total[i + len];
          if (c < best) { best = c; bl = len; bd = dist; }
        } else {
          const cap = Math.min(len, dpCap);
          for (let L = 3; L <= cap; L++) {
            const c = lenCostByLen[L] + dc + total[i + L];
            if (c < best) { best = c; bl = L; bd = dist; }
          }
          if (len > cap) {
            const c = lenCostByLen[len] + dc + total[i + len];
            if (c < best) { best = c; bl = len; bd = dist; }
          }
        }
      }
    }
    total[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  return { choiceLen, choiceDist, totalCost: total[0] };
}

// Tokenize from parse choices. Tokens are numbers (literals) or
// {len, dist}; pos[t] is the input position of token t.
function tokenize(data, choiceLen, choiceDist) {
  const toks = [];
  const pos = [];
  let i = 0;
  while (i < data.length) {
    const L = choiceLen[i];
    pos.push(i);
    if (L === 0) { toks.push(data[i]); i++; }
    else { toks.push({ len: L, dist: choiceDist[i] }); i += L; }
  }
  return { toks, pos };
}

// Dynamic Huffman lengths for a token range.
function blockLengths(toks, from, to) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let t = from; t < to; t++) {
    const tok = toks[t];
    if (typeof tok === 'number') litFreq[tok]++;
    else { litFreq[lenSymbol(tok.len)]++; distFreq[distSymbol(tok.dist)]++; }
  }
  litFreq[256]++; // end of block
  const litLen = huffmanLengths(litFreq, 15);
  let hasDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { hasDist = true; break; }
  let distLen;
  if (!hasDist) { distLen = new Uint8Array(30); distLen[0] = 1; }
  else distLen = huffmanLengths(distFreq, 15);
  return { litLen, distLen };
}

// Exact bit cost of the dynamic header for litLen/distLen, plus the RLE
// description needed to write it.
function dynamicHeaderBits(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lens = [];
  for (let i = 0; i < hlit; i++) lens.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lens.push(distLen[i]);
  const clFreq = new Float64Array(19);
  const rle = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); rle.push([18, take]); clFreq[18]++; left -= take; }
      if (left >= 3) { rle.push([17, left]); clFreq[17]++; left = 0; }
      else while (left-- > 0) { rle.push([0, 1]); clFreq[0]++; }
    } else {
      rle.push([v, 1]); clFreq[v]++;
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); rle.push([16, take]); clFreq[16]++; left -= take; }
      while (left-- > 0) { rle.push([v, 1]); clFreq[v]++; }
    }
    i += run;
  }
  let live = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) live++;
  if (live === 1) { for (let s = 0; s < 19; s++) if (clFreq[s] === 0) { clFreq[s] = 1; break; } }
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (const [sym] of rle) bits += clLen[sym];
  for (const [sym, rep] of rle) {
    if (sym === 16) bits += 2;
    else if (sym === 17) bits += 3;
    else if (sym === 18) bits += 7;
  }
  return { bits, hlit, hdist, hclen, clLen, rle };
}

function writeDynamicBlock(w, toks, from, to, litLen, distLen, isFinal) {
  const { hlit, hdist, hclen, clLen, rle } = dynamicHeaderBits(litLen, distLen);
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  const { codes: clCodes } = canonicalCodes(clLen);
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2); // BTYPE 10 = dynamic
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [sym, rep] of rle) {
    w.writeCode(clCodes[sym], clLen[sym]);
    if (sym === 16) w.write(rep - 3, 2);
    else if (sym === 17) w.write(rep - 3, 3);
    else if (sym === 18) w.write(rep - 11, 7);
  }
  for (let t = from; t < to; t++) {
    const tok = toks[t];
    if (typeof tok === 'number') {
      w.writeCode(litCodes[tok], litLen[tok]);
    } else {
      const ls = lenSymbol(tok.len);
      w.writeCode(litCodes[ls], litLen[ls]);
      const extra = LEN_EXTRA[ls - 257];
      if (extra > 0) w.write(tok.len - LEN_BASE[ls - 257], extra);
      const ds = distSymbol(tok.dist);
      w.writeCode(distCodes[ds], distLen[ds]);
      const dextra = DIST_EXTRA[ds];
      if (dextra > 0) w.write(tok.dist - DIST_BASE[ds], dextra);
    }
  }
  w.writeCode(litCodes[256], litLen[256]);
}

function writeFixedBlock(w, toks, from, to, isFinal) {
  const { lit, dist } = fixedLengths();
  const { codes: litCodes } = canonicalCodes(lit);
  const { codes: distCodes } = canonicalCodes(dist);
  w.write(isFinal ? 1 : 0, 1);
  w.write(1, 2); // BTYPE 01 = fixed
  for (let t = from; t < to; t++) {
    const tok = toks[t];
    if (typeof tok === 'number') {
      w.writeCode(litCodes[tok], lit[tok]);
    } else {
      const ls = lenSymbol(tok.len);
      w.writeCode(litCodes[ls], lit[ls]);
      const extra = LEN_EXTRA[ls - 257];
      if (extra > 0) w.write(tok.len - LEN_BASE[ls - 257], extra);
      const ds = distSymbol(tok.dist);
      w.writeCode(distCodes[ds], dist[ds]);
      const dextra = DIST_EXTRA[ds];
      if (dextra > 0) w.write(tok.dist - DIST_BASE[ds], dextra);
    }
  }
  w.writeCode(litCodes[256], lit[256]);
}

// Bit cost of a token range's body under given lit/dist lengths (no header).
function bodyBits(toks, from, to, litLen, distLen) {
  let bits = 0;
  for (let t = from; t < to; t++) {
    const tok = toks[t];
    if (typeof tok === 'number') bits += litLen[tok];
    else {
      const ls = lenSymbol(tok.len);
      bits += litLen[ls] + LEN_EXTRA[ls - 257];
      const ds = distSymbol(tok.dist);
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256];
  return bits;
}

// Greedy tokenize from precomputed matches: longest match if >= 3, else literal.
function greedyTokenize(data, matches) {
  const toks = [];
  let i = 0;
  while (i < data.length) {
    const packed = matches[i];
    const len = (packed / 65536) | 0;
    const dist = packed % 65536;
    if (len >= 3) { toks.push({ len, dist }); i += len; }
    else { toks.push(data[i]); i++; }
  }
  return toks;
}
// Lazy tokenize: if the match at i+1 is longer than the one at i, emit a
// literal and take the match at i+1 instead.
function lazyTokenize(data, matches) {
  const toks = [];
  let i = 0;
  while (i < data.length) {
    const p1 = matches[i];
    const len1 = (p1 / 65536) | 0;
    const dist1 = p1 % 65536;
    let len2 = 0;
    if (i + 1 < data.length) len2 = (matches[i + 1] / 65536) | 0;
    if (len1 >= 3 && len2 > len1) { toks.push(data[i]); i++; }
    else if (len1 >= 3) { toks.push({ len: len1, dist: dist1 }); i += len1; }
    else { toks.push(data[i]); i++; }
  }
  return toks;
}

// Estimated true encoded size (bits) of a tokenization under the final
// block splitting: per block, the smaller of dynamic (header + body) and
// fixed (body only). Used to pick the best cost-refinement iteration,
// because the DP's totalCost is measured under a cost model that changes
// between iterations and so cannot be compared across them.
function estimateCost(toks, pos, blockSize, fixed) {
  const bounds = [0];
  let target = blockSize;
  for (let t = 0; t < toks.length; t++) {
    if (pos[t] >= target && t > bounds[bounds.length - 1]) {
      bounds.push(t);
      target += blockSize;
    }
  }
  bounds.push(toks.length);
  let bits = 0;
  for (let b = 0; b < bounds.length - 1; b++) {
    const from = bounds[b], to = bounds[b + 1];
    const { litLen, distLen } = blockLengths(toks, from, to);
    const dyn = dynamicHeaderBits(litLen, distLen).bits + bodyBits(toks, from, to, litLen, distLen);
    const fix = bodyBits(toks, from, to, fixed.lit, fixed.dist);
    bits += Math.min(dyn, fix);
  }
  return bits;
}
function deflateOptimal(data, opts = {}) {
  const iterations = opts.iterations ?? 2;
  const blockSize = opts.blockSize ?? 131072;
  const n = data.length;
  if (n === 0) {
    const w = new BitWriter(16);
    w.write(1, 1); w.write(1, 2);
    w.writeCode(0, 7); // fixed end-of-block (symbol 256) is 7 zero bits
    const body = w.finish();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78; out[1] = 0x9c;
    out.set(body, 2);
    new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
    return out;
  }
  const matches = findAllMatches(data, opts.maxChain ?? 1024);
  let best = null;
  const fixed = fixedLengths();
  let { lit, dist } = fixed;
  if (opts.seed === 'greedy' || opts.seed === 'lazy') {
    const seedToks = opts.seed === 'greedy' ? greedyTokenize(data, matches) : lazyTokenize(data, matches);
    const seeded = blockLengths(seedToks, 0, seedToks.length);
    lit = seeded.litLen; dist = seeded.distLen;
  }
  for (let it = 0; it < iterations; it++) {
    const costs = costTables(lit, dist);
    const { choiceLen, choiceDist } = optimalParse(data, matches, costs, opts);
    const { toks, pos } = tokenize(data, choiceLen, choiceDist);
    const est = estimateCost(toks, pos, blockSize, fixed);
    if (best === null || est < best.est) best = { toks, pos, est };
    const { litLen, distLen } = blockLengths(toks, 0, toks.length);
    lit = litLen; dist = distLen;
  }
  const { toks, pos } = best;
  const bounds = [0];
  let target = blockSize;
  for (let t = 0; t < toks.length; t++) {
    if (pos[t] >= target && t > bounds[bounds.length - 1]) {
      bounds.push(t);
      target += blockSize;
    }
  }
  bounds.push(toks.length);
  const w = new BitWriter(n + 65536);
  for (let b = 0; b < bounds.length - 1; b++) {
    const from = bounds[b], to = bounds[b + 1];
    const isFinal = b === bounds.length - 2;
    const { litLen, distLen } = blockLengths(toks, from, to);
    const dynBits = dynamicHeaderBits(litLen, distLen).bits + bodyBits(toks, from, to, litLen, distLen);
    const fixBits = bodyBits(toks, from, to, fixed.lit, fixed.dist);
    if (dynBits < fixBits) writeDynamicBlock(w, toks, from, to, litLen, distLen, isFinal);
    else writeFixedBlock(w, toks, from, to, isFinal);
  }
  const body = w.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// Final deflate of filtered data: the custom optimal-parse deflate and
// zlib level 9 under several strategies; the smaller stream is kept.
function bestDeflate(data) {
  let best = null;
  try {
    const custom = deflateOptimal(data, { iterations: 2, blockSize: 262144, seed: 'lazy', maxChain: 1024, dpMode: 'buckets' });
    best = custom;
  } catch (err) {
    best = null;
  }
  for (const strategy of [zconst.Z_DEFAULT_STRATEGY, zconst.Z_FILTERED, zconst.Z_RLE]) {
    const z = deflateSync(data, { level: 9, memLevel: 9, strategy });
    if (best === null || z.length < best.length) best = z;
  }
  return new Uint8Array(best.buffer, best.byteOffset, best.length);
}

function encodePng(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  forms.forEach((form, fi) => {
    const choices = form.colourType === 3
      ? (fi === 0 ? FILTER_CHOICES.paletteCount : FILTER_CHOICES.paletteLuminance)
      : FILTER_CHOICES.channels;
    for (const choice of choices) {
      const cand = screenCandidate(form, choice, width, height);
      if (best === null || cand.bytes < best.bytes) best = cand;
    }
  });
  const idat = bestDeflate(best.data);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
