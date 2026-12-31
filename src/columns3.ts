// The column bodies of batch version 3 (1.15): the parts of a value kept apart, so a compressor sees like beside like.
// Integers choose their own layout (whole, as differences, byte by byte); texts keep their lengths away from their bytes;
// strings that end in a number ("/items/2041", "u77") become a few templates and a column of integers.
import { constants, zstdCompressSync } from "node:zlib";
import { FormatError, type Reader, Writer, ZIGZAG_MAX } from "./bytes.js";

/** How a column of integers is written: 0 varints, 1 the first and varints of the differences, 2 bytes by place, 3 the first and the differences' bytes by place. */
const RAW = 0, DELTA = 1, PLANES = 2, DELTA_PLANES = 3;
const SMALL = 32;

function varints(vals: readonly number[]): Writer { const w = new Writer(256); for (const v of vals) w.vs(v); return w; }
/** The smallest value, a width of 1-7 bytes, then every value's lowest byte, every value's next byte... */
function planes(vals: readonly number[]): Writer | null {
  let min = vals[0]!, max = vals[0]!;
  for (const v of vals) { if (v < min) min = v; if (v > max) max = v; }
  if (max - min > ZIGZAG_MAX) return null;
  let width = 0; for (let x = max - min; x > 0; x = Math.floor(x / 256)) width++;
  const w = new Writer(256), b = Buffer.allocUnsafe(vals.length * width), n = vals.length;
  w.vs(min); w.u8(width);
  for (let i = 0; i < n; i++) { let x = vals[i]! - min; for (let k = 0; k < width; k++) { b[k * n + i] = x % 256; x = Math.floor(x / 256); } }
  w.raw(b); return w;
}
const differences = (vals: readonly number[]): number[] | null => {
  const d = new Array<number>(vals.length - 1);
  for (let i = 1; i < vals.length; i++) { d[i - 1] = vals[i]! - vals[i - 1]!; if (Math.abs(d[i - 1]!) > ZIGZAG_MAX) return null; }
  return d;
};
/**
 * What a layout costs once compressed. A long column's is tried, with zstd's fastest level, on what it would write. A short
 * one's (1.15.2) is estimated: the entropy of its bytes, or its runs of one byte, whichever is less. Starting a compressor
 * for each of them took a third of the time of `small` in blocks of some dozens of records. The choice is written with the
 * column, so every reader of version 3 reads either.
 */
const FAST = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };
const TRIED = 512;
const cost = (w: Writer, n: number) => (n > TRIED && typeof zstdCompressSync === "function" ? zstdCompressSync(w.view(), FAST).length : estimate(w));
const SEEN = new Uint32Array(256);
function estimate(w: Writer): number {
  const b = w.view(), n = b.length;
  SEEN.fill(0);
  let last = -1, runs = 0, bits = 0, kinds = 0;
  for (let i = 0; i < n; i++) { const x = b[i]!; SEEN[x]!++; if (x === last) runs++; last = x; }
  for (let i = 0; i < 256; i++) { const k = SEEN[i]!; if (k) { bits += k * Math.log2(n / k); kinds++; } }
  return Math.min(bits / 8 + kinds / 2, 4 + (n - runs) * 1.5);
}

export function encInts(w: Writer, vals: readonly number[]) {
  if (!vals.length) return;
  const raw = varints(vals);
  let mode = RAW, best = raw;
  if (vals.length >= SMALL) {
    const d = differences(vals); let least = cost(raw, vals.length);
    for (const [m, x] of [[PLANES, planes(vals)], [DELTA, d && varints(d)], [DELTA_PLANES, d && planes(d)]] as Array<[number, Writer | null]>) {
      const c = x ? cost(x, vals.length) : Number.POSITIVE_INFINITY; if (x && c < least) { least = c; mode = m; best = x; }
    }
  }
  w.u8(mode); if (mode === DELTA || mode === DELTA_PLANES) w.vs(vals[0]!);
  w.raw(best.view());
}
export function decInts(r: Reader, n: number): number[] {
  if (!n) return [];
  const mode = r.u8(), out = new Array<number>(n);
  if (mode === DELTA || mode === DELTA_PLANES) {
    const start = r.vs(), d = n > 1 ? layout(r, n - 1, mode === DELTA ? RAW : PLANES) : [];
    let p = start; out[0] = p; for (let i = 1; i < n; i++) { p += d[i - 1]!; out[i] = p; }
  } else return whole(layout(r, n, mode));
  return whole(out);
}
const whole = (vals: number[]) => { for (const v of vals) if (!Number.isSafeInteger(v)) throw new FormatError("bad integer"); return vals; };
function layout(r: Reader, n: number, mode: number): number[] {
  const out = new Array<number>(n);
  if (mode === RAW) for (let i = 0; i < n; i++) out[i] = r.vs();
  else if (mode === PLANES) {
    const min = r.vs(), width = r.u8(); if (width > 7) throw new FormatError("bad integer width");
    const b = r.raw(width * n);
    for (let i = 0; i < n; i++) { let x = 0; for (let k = width - 1; k >= 0; k--) x = x * 256 + b[k * n + i]!; out[i] = min + x; }
  } else throw new FormatError("bad integer layout " + mode);
  return out;
}

export function encTexts(w: Writer, ss: readonly string[], as: "utf8" | "hex" | "base64") {
  const bs = ss.map((s) => Buffer.from(s, as));
  encInts(w, bs.map((b) => b.length)); for (const b of bs) w.raw(b);
}
export function decTexts(r: Reader, n: number, as: "utf8" | "hex" | "base64"): string[] {
  return decInts(r, n).map((l) => { if (l < 0) throw new FormatError("bad length"); return r.raw(l).toString(as); });
}

/** Decimals as integers and a power of ten, when every value reads back the same. */
export function encDec(w: Writer, vals: readonly number[]): boolean {
  let scale = 1;
  for (const v of vals) {
    if (Object.is(v, -0)) return false;
    for (;;) { const x = Math.round(v * 10 ** scale); if (Math.abs(x) <= ZIGZAG_MAX && x / 10 ** scale === v && !Object.is(x, -0)) break; if (++scale > 9) return false; }
  }
  const ints = vals.map((v) => Math.round(v * 10 ** scale));
  // a higher power found late may not suit an earlier value
  if (ints.some((x, i) => Math.abs(x) > ZIGZAG_MAX || x / 10 ** scale !== vals[i] || Object.is(x, -0))) return false;
  w.u8(scale); encInts(w, ints); return true;
}
export function decDec(r: Reader, n: number): number[] {
  const scale = r.u8(); if (scale < 1 || scale > 9) throw new FormatError("bad scale");
  return decInts(r, n).map((x) => x / 10 ** scale);
}

/** A string with one number in it: its text before and after the last number, which has no leading zero and 15 digits at most. */
const LAST_NUMBER = /^(.*?)(0|[1-9][0-9]{0,14})([^0-9]*)$/s;
export function encTemplates(w: Writer, ss: readonly string[]): boolean {
  if (ss.length < SMALL) return false;
  const t = new Map<string, number>(), parts: string[] = [], ids: number[] = [], nums: number[] = [], most = ss.length >> 3;
  for (const s of ss) {
    if (s.length > 200) return false;
    const m = LAST_NUMBER.exec(s); if (!m || /[0-9]$/.test(m[1]!)) return false;
    const key = JSON.stringify([m[1], m[3]]); let id = t.get(key);
    if (id === undefined) { if (t.size >= most) return false; id = t.size; t.set(key, id); parts.push(m[1]!, m[3]!); }
    ids.push(id); nums.push(Number(m[2]));
  }
  w.vu(t.size); for (const p of parts) w.str(p);
  if (t.size > 1) encInts(w, ids);
  encInts(w, nums); return true;
}
export function decTemplates(r: Reader, n: number): string[] {
  const size = r.count(), a: string[] = [], b: string[] = [];
  if (!size) throw new FormatError("no template");
  for (let i = 0; i < size; i++) { a.push(r.str()); b.push(r.str()); }
  const ids = size > 1 ? decInts(r, n) : null, nums = decInts(r, n), out = new Array<string>(n);
  for (let i = 0; i < n; i++) { const id = ids ? ids[i]! : 0; if (a[id] === undefined || nums[i]! < 0) throw new FormatError("bad template"); out[i] = a[id] + nums[i] + b[id]; }
  return out;
}
