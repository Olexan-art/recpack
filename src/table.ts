// Tables of columns: millions of rows of numbers and strings, kept small and read back exactly.
//
// Layout ("RPT1"):  magic 4 | varint metaLen | meta JSON | per column: varint len | zstd(column bytes)
// meta: { rows, cols: [{ name, kind, n?, delta?, scale?, dict? }], extra }   (n: a column of its own length, `ragged`)
//
// Column kinds, chosen per column by what its values allow (each checked value by value, so nothing is rounded):
//  - "int":   safe integers as zigzag varints; with `delta`, each one as the difference from the row before;
//  - "dec":   numbers with at most `scale` decimals (1..6), as integers times 10^scale, then as "int";
//  - "f64":   anything else, as raw doubles;
//  - "str":   strings, length-prefixed; with `dict`, a list of distinct strings and an index per row; with `json`, each
//             string as its JSON text (a column holding a lone surrogate, which UTF-8 cannot carry).
// Integers go through zigzag, which doubles them: a value (or a difference, with `delta`) is written as an integer only
// when its magnitude is at most 2^52, so the doubled value is still exact; past that the column is "f64" (or loses delta).
// The caller chooses the row order; a table sorted by its key compresses best (a page's days next to each other).
import zlib from "node:zlib";
import { promisify } from "node:util";
import { FormatError, Reader, Writer } from "./bytes.js";

export type Column = ArrayLike<number> | string[];
export type Table = Record<string, Column>;
export type TableOptions = {
  /** Columns written as differences from the row before (sorted keys, slowly changing values). */
  delta?: readonly string[];
  /** zstd level, 1..19 (default 9). */
  level?: number;
  /** Columns may differ in length (a table of rows beside its list of names and its daily totals, in one file). */
  ragged?: boolean;
  /** Anything small the caller keeps beside the columns (JSON). */
  extra?: unknown;
};
type ColMeta = { name: string; kind: "int" | "dec" | "f64" | "str"; n?: number; delta?: 1; scale?: number; dict?: 1; json?: 1 };
type Meta = { rows: number; cols: ColMeta[]; extra?: unknown };

const MAGIC = Buffer.from("RPT1");
const zstd = (b: Buffer, level: number) => zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });

const ZZ = 2 ** 52;
/** A lone surrogate (String.prototype.isWellFormed, which older TypeScript targets do not declare). */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function scaleOf(v: ArrayLike<number>): number | null {
  for (let s = 0; s <= 6; s++) {
    const f = 10 ** s;
    let ok = true;
    for (let k = 0; k < v.length; k++) { const x = v[k]!, n = Math.round(x * f); if (!(Math.abs(n) <= ZZ) || n / f !== x || Object.is(x, -0)) { ok = false; break; } }
    if (ok) return s;
  }
  return null;
}

/** The header and each column's uncompressed bytes (1.6: compression is the caller's, sync or async). */
function layoutTable(cols: Table, opts: TableOptions): { header: Buffer; raws: Buffer[] } {
  const names = Object.keys(cols), delta = new Set(opts.delta || []);
  const top = names.length ? cols[names[0]!]!.length : 0;
  if (!opts.ragged) for (const n of names) if (cols[n]!.length !== top) throw new RangeError(`column ${n}: ${cols[n]!.length} rows, expected ${top}`);
  const metas: ColMeta[] = [], raws: Buffer[] = [];
  for (const name of names) {
    const v = cols[name]!, w = new Writer(), rows = v.length, own = rows !== top ? { n: rows } : {};
    if (rows > 0 && typeof v[0] === "string") {
      const s = v as string[];
      for (const x of s) if (typeof x !== "string") throw new TypeError(`column ${name}: mixed strings and numbers`);
      const ix = new Map<string, number>(); for (const x of s) if (!ix.has(x)) ix.set(x, ix.size);
      const json = s.some((x) => LONE.test(x)), put = json ? (x: string) => w.str(JSON.stringify(x)) : (x: string) => w.str(x);
      const tag = json ? { json: 1 as const } : {};
      if (ix.size * 2 < rows) {
        w.vu(ix.size); for (const x of ix.keys()) put(x);
        let last = 0; for (const x of s) { const k = ix.get(x)!; w.vs(k - last); last = k; }
        metas.push({ name, kind: "str", ...own, ...tag, dict: 1 });
      } else { for (const x of s) put(x); metas.push({ name, kind: "str", ...own, ...tag }); }
    } else {
      const n = v as ArrayLike<number>;
      for (let k = 0; k < rows; k++) if (typeof n[k] !== "number") throw new TypeError(`column ${name}: row ${k} is not a number`);
      const scale = scaleOf(n);
      if (scale == null) { const b = Buffer.alloc(rows * 8); for (let k = 0; k < rows; k++) b.writeDoubleLE(n[k]!, k * 8); w.raw(b); metas.push({ name, kind: "f64", ...own }); }
      else {
        const f = 10 ** scale;
        let d = delta.has(name), last = 0;
        if (d) for (let k = 0; k < rows; k++) { const x = Math.round(n[k]! * f); if (!(Math.abs(x - last) <= ZZ)) { d = false; break; } last = x; }
        last = 0;
        for (let k = 0; k < rows; k++) { const x = Math.round(n[k]! * f); w.vs(d ? x - last : x); last = x; }
        metas.push({ name, kind: scale ? "dec" : "int", ...own, ...(scale ? { scale } : {}), ...(d ? { delta: 1 as const } : {}) });
      }
    }
    raws.push(w.out());
  }
  return { header: Buffer.from(JSON.stringify({ rows: top, cols: metas, ...(opts.extra !== undefined ? { extra: opts.extra } : {}) } satisfies Meta)), raws };
}
function assemble(header: Buffer, bodies: Buffer[]): Buffer {
  const head = new Writer();
  head.raw(MAGIC); head.bytes(header);
  for (const b of bodies) head.bytes(b);
  return head.out();
}
/** Packs columns of equal length (or of any lengths, with `ragged`). */
export function packTable(cols: Table, opts: TableOptions = {}): Buffer {
  const { header, raws } = layoutTable(cols, opts), level = opts.level ?? 9;
  return assemble(header, raws.map((b) => zstd(b, level)));
}
/** 1.6: packTable with the columns compressed in parallel on zlib's thread pool (the same columns; an async zstd frame omits the content size, so the bytes may differ). */
export async function packTableAsync(cols: Table, opts: TableOptions = {}): Promise<Buffer> {
  const { header, raws } = layoutTable(cols, opts), level = opts.level ?? 9;
  return assemble(header, await Promise.all(raws.map((b) => zstdAsync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } }) as Promise<Buffer>)));
}

export type UnpackedTable = { rows: number; cols: Record<string, number[] | string[]>; extra: unknown };

/**
 * Reads a table back. `maxRows` caps what one file may make (default 100 million rows): a broken file stops there
 * rather than taking the memory. Unknown kinds, short columns and trailing bytes are a FormatError.
 */
/** 1.5: what one table may make: rows a column (100 million), bytes a column once inflated (512 MiB), columns (10 000). */
export interface UnpackTableOptions { maxRows?: number; maxBytes?: number; maxColumns?: number; /** 1.6: all columns together, once inflated (2 GiB) */ maxTotalBytes?: number; /** 1.6: only these columns are inflated and decoded (the rest are skipped by their lengths) */ columns?: readonly string[] }
type Limits = { maxRows: number; maxBytes: number; total: number; only: Set<string> | null };
/** The header, each column's packed bytes and the limits: nothing inflated yet. */
function readTable(buf: Buffer, opts: number | UnpackTableOptions): { meta: Meta; packed: Buffer[]; L: Limits } {
  const o = typeof opts === "number" ? { maxRows: opts } : opts;
  const L: Limits = { maxRows: o.maxRows ?? 100_000_000, maxBytes: o.maxBytes ?? 512 * 1024 * 1024, total: o.maxTotalBytes ?? 2 * 1024 * 1024 * 1024, only: o.columns ? new Set(o.columns) : null };
  const maxColumns = o.maxColumns ?? 10_000;
  if (buf.length < 4 || !buf.subarray(0, 4).equals(MAGIC)) throw new FormatError("not a table");
  const r = new Reader(buf.subarray(4));
  let meta: Meta;
  try { meta = JSON.parse(r.bytes().toString("utf8")) as Meta; } catch (e) { if (e instanceof FormatError) throw e; throw new FormatError("bad table header"); }
  if (!meta || !Number.isSafeInteger(meta.rows) || meta.rows < 0 || meta.rows > L.maxRows || !Array.isArray(meta.cols) || meta.cols.length > maxColumns) throw new FormatError("bad table header");
  const packed: Buffer[] = [];
  for (let i = 0; i < meta.cols.length; i++) packed.push(r.bytes());
  if (r.left) throw new FormatError("trailing bytes");
  return { meta, packed, L };
}
const wanted = (L: Limits, c: ColMeta) => !L.only || L.only.has(c?.name);
export function unpackTable(buf: Buffer, opts: number | UnpackTableOptions = {}): UnpackedTable {
  const { meta, packed, L } = readTable(buf, opts);
  return decodeTable(meta, L, (i, c) => {
    try { return zlib.zstdDecompressSync(packed[i]!, { maxOutputLength: Math.min(L.maxBytes, Math.max(L.total, 1)) }); }
    catch { throw new FormatError(`column ${c.name}: cannot decompress (or larger than maxBytes)`); }
  });
}
/** 1.6: unpackTable with the columns inflated in parallel on zlib's thread pool (the same limits and checks). */
export async function unpackTableAsync(buf: Buffer, opts: UnpackTableOptions = {}): Promise<UnpackedTable> {
  const { meta, packed, L } = readTable(buf, opts);
  const max = Math.min(L.maxBytes, Math.max(L.total, 1));
  const bodies = await Promise.all(meta.cols.map((c, i) => (wanted(L, c) ? (unzstdAsync(packed[i]!, { maxOutputLength: max }) as Promise<Buffer>).catch(() => null) : Promise.resolve(null))));
  return decodeTable(meta, L, (i, c) => { const b = bodies[i]; if (!b) throw new FormatError(`column ${c.name}: cannot decompress (or larger than maxBytes)`); return b; });
}
function decodeTable(meta: Meta, L: Limits, inflate: (i: number, c: ColMeta) => Buffer): UnpackedTable {
  const maxRows = L.maxRows;
  const out: Record<string, number[] | string[]> = {};
  // own properties, "__proto__" included
  const set = (k: string, v: number[] | string[]) => Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  for (const [i, c] of meta.cols.entries()) {
    if (!c || typeof c.name !== "string") throw new FormatError("bad column");
    const rows = c.n === undefined ? meta.rows : c.n;
    if (!Number.isSafeInteger(rows) || rows < 0 || rows > maxRows) throw new FormatError(`column ${c.name}: bad length`);
    if (!wanted(L, c)) continue; // 1.6: a column not asked for is skipped, not inflated
    const body = inflate(i, c);
    // every value takes at least one byte (a double eight): a header claiming more rows than the bytes can hold is refused
    // before anything is allocated for them
    if (rows > body.length) throw new FormatError(`column ${c.name}: more rows than bytes`);
    L.total -= body.length; if (L.total < 0) throw new FormatError("the table inflates past maxTotalBytes");
    const cr = new Reader(body);
    const str = c.json ? () => { const t = cr.str(); let v: unknown; try { v = JSON.parse(t); } catch { throw new FormatError(`column ${c.name}: bad string`); } if (typeof v !== "string") throw new FormatError(`column ${c.name}: bad string`); return v; } : () => cr.str();
    if (c.kind === "str") {
      const s: string[] = new Array(rows);
      if (c.dict) {
        const n = cr.vu(); if (n > rows) throw new FormatError(`column ${c.name}: dictionary larger than the table`);
        const d: string[] = new Array(n); for (let k = 0; k < n; k++) d[k] = str();
        let last = 0; for (let k = 0; k < rows; k++) { last += cr.vs(); const x = d[last]; if (x === undefined) throw new FormatError(`column ${c.name}: index out of range`); s[k] = x; }
      } else for (let k = 0; k < rows; k++) s[k] = str();
      set(c.name, s);
    } else if (c.kind === "f64") {
      if (cr.left !== rows * 8) throw new FormatError(`column ${c.name}: wrong length`);
      const a: number[] = new Array(rows); for (let k = 0; k < rows; k++) a[k] = body.readDoubleLE(k * 8);
      set(c.name, a); continue;
    } else if (c.kind === "int" || c.kind === "dec") {
      const f = c.kind === "dec" ? 10 ** Number(c.scale) : 1;
      if (c.kind === "dec" && !(Number(c.scale) >= 1 && Number(c.scale) <= 6)) throw new FormatError(`column ${c.name}: bad scale`);
      const a: number[] = new Array(rows); let last = 0;
      for (let k = 0; k < rows; k++) { const x = c.delta ? last + cr.vs() : cr.vs(); last = x; a[k] = f === 1 ? x : x / f; }
      set(c.name, a);
    } else throw new FormatError(`column ${c.name}: unknown kind ${String(c.kind)}`);
    if (cr.left) throw new FormatError(`column ${c.name}: trailing bytes`);
  }
  return { rows: meta.rows, cols: out, extra: meta.extra };
}

/** True when the bytes start like a table (to tell a packed file from an older JSON one). */
export const isTable = (buf: Buffer) => buf.length >= 4 && buf.subarray(0, 4).equals(MAGIC);

/**
 * The row order that sorts a table by its key columns (numbers ascending, strings by code unit); stable. Keys of small
 * non-negative integers (a page id and a day) are sorted as one packed number, natively: 2.3 million rows in a fraction
 * of the time a comparator takes.
 */
export function orderBy(cols: Table, keys: string[]): number[] {
  const rows = keys.length ? cols[keys[0]!]!.length : 0, ks = keys.map((k) => cols[k]!);
  const span: number[] = [];
  let room = rows;
  for (const c of ks) {
    let max = 0, ok = true;
    for (let k = 0; k < rows; k++) { const x = c[k] as number; if (typeof x !== "number" || !Number.isInteger(x) || x < 0) { ok = false; break; } if (x > max) max = x; }
    if (!ok) { room = Infinity; break; }
    span.push(max + 1); room *= max + 1;
  }
  if (rows && room < 2 ** 52) {
    const packed = new Float64Array(rows);
    for (let r = 0; r < rows; r++) { let v = 0; for (let j = 0; j < ks.length; j++) v = v * span[j]! + (ks[j]![r] as number); packed[r] = v * rows + r; }
    packed.sort();
    const ord = new Array<number>(rows);
    for (let r = 0; r < rows; r++) ord[r] = packed[r]! % rows;
    return ord;
  }
  const ord = Array.from({ length: rows }, (_, k) => k);
  return ord.sort((a, b) => { for (const c of ks) { const x = c[a]!, y = c[b]!; if (x !== y) return x < y ? -1 : 1; } return a - b; });
}
/** The same columns in the given row order. */
export function reorder<T extends Table>(cols: T, ord: number[]): T {
  const o: Table = {};
  for (const [n, c] of Object.entries(cols)) { const a = new Array(ord.length); for (let k = 0; k < ord.length; k++) a[k] = c[ord[k]!]; o[n] = a; }
  return o as T;
}

const zstdAsync = promisify(zlib.zstdCompress), unzstdAsync = promisify(zlib.zstdDecompress);
