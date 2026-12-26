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
import { asBuffer, FormatError, Reader, tooLarge, wholeFrame, Writer } from "./bytes.js";

/** 1.8: a column may also hold booleans, and nulls among numbers, strings or booleans. */
export type Column = ArrayLike<number> | string[] | ReadonlyArray<number | string | boolean | null>;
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
type ColMeta = { name: string; kind: "int" | "dec" | "f64" | "str" | "bool"; n?: number; delta?: 1; scale?: number; dict?: 1; json?: 1; nulls?: 1 };
type Meta = { rows: number; cols: ColMeta[]; extra?: unknown };

const MAGIC = Buffer.from("RPT1");
// 1.13: each frame with its checksum, as in pack.ts
const zstdP = (level: number) => ({ params: { [zlib.constants.ZSTD_c_compressionLevel]: level, [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
const zstd = (b: Buffer, level: number) => zlib.zstdCompressSync(b, zstdP(level));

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
    const all = cols[name]! as ArrayLike<unknown>, w = new Writer(), own = all.length !== top ? { n: all.length } : {};
    // 1.8: nulls - a bit a row says which rows have a value, and the column below holds only those
    let v = all, nul = {};
    let hasNull = false; for (let k = 0; k < all.length; k++) if (all[k] === null) { hasNull = true; break; }
    if (hasNull) { const pres = new Array<boolean>(all.length); const kept: unknown[] = []; for (let k = 0; k < all.length; k++) { pres[k] = all[k] !== null; if (pres[k]) kept.push(all[k]); } w.bits(pres); v = kept; nul = { nulls: 1 as const }; }
    const rows = v.length;
    let allBool = rows > 0; for (let k = 0; k < rows && allBool; k++) if (typeof v[k] !== "boolean") allBool = false;
    if (allBool) { w.bits(Array.from(v as ArrayLike<boolean>)); metas.push({ name, kind: "bool", ...own, ...nul }); raws.push(w.out()); continue; }
    if (rows > 0 && typeof v[0] === "string") {
      const s = v as string[];
      for (const x of s) if (typeof x !== "string") throw new TypeError(`column ${name}: mixed strings and numbers`);
      const ix = new Map<string, number>(); for (const x of s) if (!ix.has(x)) ix.set(x, ix.size);
      const json = s.some((x) => LONE.test(x)), put = json ? (x: string) => w.str(JSON.stringify(x)) : (x: string) => w.str(x);
      const tag = json ? { json: 1 as const } : {};
      if (ix.size * 2 < rows) {
        w.vu(ix.size); for (const x of ix.keys()) put(x);
        let last = 0; for (const x of s) { const k = ix.get(x)!; w.vs(k - last); last = k; }
        metas.push({ name, kind: "str", ...own, ...nul, ...tag, dict: 1 });
      } else { for (const x of s) put(x); metas.push({ name, kind: "str", ...own, ...nul, ...tag }); }
    } else {
      const n = v as ArrayLike<number>;
      for (let k = 0; k < rows; k++) if (typeof n[k] !== "number") throw new TypeError(`column ${name}: row ${k} is not a number`);
      const scale = scaleOf(n);
      if (scale == null) { const b = Buffer.alloc(rows * 8); for (let k = 0; k < rows; k++) b.writeDoubleLE(n[k]!, k * 8); w.raw(b); metas.push({ name, kind: "f64", ...own, ...nul }); }
      else {
        const f = 10 ** scale;
        let d = delta.has(name), last = 0;
        if (d) for (let k = 0; k < rows; k++) { const x = Math.round(n[k]! * f); if (!(Math.abs(x - last) <= ZZ)) { d = false; break; } last = x; }
        last = 0;
        for (let k = 0; k < rows; k++) { const x = Math.round(n[k]! * f); w.vs(d ? x - last : x); last = x; }
        metas.push({ name, kind: scale ? "dec" : "int", ...own, ...nul, ...(scale ? { scale } : {}), ...(d ? { delta: 1 as const } : {}) });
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
  return assemble(header, await Promise.all(raws.map((b) => zstdAsync(b, zstdP(level)) as Promise<Buffer>)));
}

/** 1.11: what a column comes back as - a Float64Array with `typed` (numbers without nulls), else a list that may hold nulls. */
export type UnpackedTable = { rows: number; cols: Record<string, Float64Array | Array<number | null> | Array<string | null> | Array<boolean | null>>; extra: unknown };

/**
 * Reads a table back. `maxRows` caps what one file may make (default 100 million rows): a broken file stops there
 * rather than taking the memory. Unknown kinds, short columns and trailing bytes are a FormatError.
 */
/** The most cells one table may make by default, however large it is. */
export const MAX_TABLE_CELLS = 200_000_000;
/**
 * 1.14: the cells a table of this many bytes may make by default: 20 million and 64 more a byte, 200 million at most.
 * (A table of 900 bytes could say "two columns of 100 million false" and take 3 GB.)
 */
export const defaultMaxCells = (bytes: number) => Math.min(MAX_TABLE_CELLS, 20_000_000 + 64 * bytes);
/** 1.5: what one table may make: rows a column (100 million), bytes a column once inflated (512 MiB), columns (10 000). */
export interface UnpackTableOptions { maxRows?: number; maxBytes?: number; maxColumns?: number; /** 1.6: all columns together, once inflated (2 GiB) */ maxTotalBytes?: number; /** 1.6: only these columns are inflated and decoded (the rest are skipped by their lengths) */ columns?: readonly string[]; /** 1.9: number columns without nulls come back as Float64Array (for code that wants one; a list of plain numbers takes about as much memory) */ typed?: boolean; /** 1.11: cells all decoded columns together may make (1.14: defaultMaxCells of the table's bytes; 200 million when `maxRows` is given): a bool column or a column of nulls takes a bit a row, so maxTotalBytes alone let 2 GiB make 16 billion of them */ maxCells?: number }
type Limits = { maxRows: number; maxBytes: number; total: number; cells: number; only: Set<string> | null; typed?: boolean };
/** The header, each column's packed bytes and the limits: nothing inflated yet. */
function readTable(bytes: Uint8Array, opts: number | UnpackTableOptions): { meta: Meta; packed: Buffer[]; L: Limits } {
  const buf = asBuffer(bytes);
  const o = typeof opts === "number" ? { maxRows: opts } : opts;
  const L: Limits = { maxRows: o.maxRows ?? 100_000_000, typed: !!o.typed, maxBytes: o.maxBytes ?? 512 * 1024 * 1024, total: o.maxTotalBytes ?? 2 * 1024 * 1024 * 1024, cells: o.maxCells ?? (o.maxRows === undefined ? defaultMaxCells(buf.length) : MAX_TABLE_CELLS), only: o.columns ? new Set(o.columns) : null };
  const maxColumns = o.maxColumns ?? 10_000;
  if (buf.length < 4 || !buf.subarray(0, 4).equals(MAGIC)) throw new FormatError("not a table");
  const r = new Reader(buf.subarray(4));
  let meta: Meta;
  try { meta = JSON.parse(r.bytes().toString("utf8")) as Meta; } catch (e) { if (e instanceof FormatError) throw e; throw new FormatError("bad table header"); }
  if (!meta || !Number.isSafeInteger(meta.rows) || meta.rows < 0 || meta.rows > L.maxRows || !Array.isArray(meta.cols) || meta.cols.length > maxColumns) throw new FormatError("bad table header");
  // 1.11: the cells the decoded columns will make, counted from the header before anything is inflated
  let cells = 0;
  for (const c of meta.cols) if (c && typeof c.name === "string" && wanted(L, c)) { const n = c.n === undefined ? meta.rows : c.n; if (Number.isSafeInteger(n) && n > 0) cells += n; }
  if (cells > L.cells) throw new FormatError(`the table makes ${cells} cells, more than maxCells (${L.cells}); raise maxCells if you trust it`, { code: "too_many_cells" });
  const packed: Buffer[] = [];
  for (let i = 0; i < meta.cols.length; i++) packed.push(r.bytes());
  if (r.left) throw new FormatError("trailing bytes");
  return { meta, packed, L };
}
const notInflated = (c: ColMeta, e: unknown) => (e instanceof FormatError && e.code ? e : new FormatError(`column ${c.name}: cannot decompress (or larger than maxBytes)`, { cause: e, ...(tooLarge(e) ? { code: "too_large" as const } : {}) }));
const wanted = (L: Limits, c: ColMeta) => !L.only || L.only.has(c?.name);
export function unpackTable(buf: Uint8Array, opts: number | UnpackTableOptions = {}): UnpackedTable {
  const { meta, packed, L } = readTable(buf, opts);
  return decodeTable(meta, L, (i, c) => {
    try { return zlib.zstdDecompressSync(wholeFrame(packed[i]!), { maxOutputLength: Math.min(L.maxBytes, Math.max(L.total, 1)) }); }
    catch (e) { throw notInflated(c, e); }
  });
}
/** 1.6: unpackTable with the columns inflated in parallel on zlib's thread pool (the same limits and checks). */
export async function unpackTableAsync(buf: Uint8Array, opts: UnpackTableOptions = {}): Promise<UnpackedTable> {
  const { meta, packed, L } = readTable(buf, opts);
  const max = Math.min(L.maxBytes, Math.max(L.total, 1));
  // 1.7.1: four columns at a time, the total budget checked as each one lands (all at once could hold columns x maxBytes)
  const bodies: Array<Buffer | null> = new Array(meta.cols.length).fill(null), errs = new Map<number, unknown>();
  let next = 0, budget = L.total;
  const work = async () => {
    while (next < meta.cols.length) {
      const i = next++, c = meta.cols[i]!;
      if (!wanted(L, c)) continue;
      const b = await ((async () => unzstdAsync(wholeFrame(packed[i]!), { maxOutputLength: Math.min(max, Math.max(budget, 1)) }))() as Promise<Buffer>).catch((e: unknown) => { errs.set(i, e); return null; });
      if (b) { budget -= b.length; if (budget < 0) throw new FormatError("the table inflates past maxTotalBytes", { code: "too_large" }); }
      bodies[i] = b;
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  return decodeTable(meta, L, (i, c) => { const b = bodies[i]; if (!b) throw notInflated(c, errs.get(i)); return b; });
}
function decodeTable(meta: Meta, L: Limits, inflate: (i: number, c: ColMeta) => Buffer): UnpackedTable {
  const maxRows = L.maxRows;
  const out: Record<string, number[] | string[]> = {};
  // own properties, "__proto__" included
  const set = (k: string, v: number[] | string[]) => Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  for (const [i, c] of meta.cols.entries()) {
    if (!c || typeof c.name !== "string") throw new FormatError("bad column");
    let rows = c.n === undefined ? meta.rows : c.n;
    if (!Number.isSafeInteger(rows) || rows < 0 || rows > maxRows) throw new FormatError(`column ${c.name}: bad length`);
    if (!wanted(L, c)) continue; // 1.6: a column not asked for is skipped, not inflated
    const body = inflate(i, c);
    // every value takes at least one byte (a double eight): a header claiming more rows than the bytes can hold is refused
    // before anything is allocated for them
    if ((c.kind === "bool" || c.nulls ? Math.ceil(rows / 8) : rows) > body.length) throw new FormatError(`column ${c.name}: more rows than bytes`);
    L.total -= body.length; if (L.total < 0) throw new FormatError("the table inflates past maxTotalBytes", { code: "too_large" });
    const cr = new Reader(body);
    // 1.8: nulls first (a bit a row), then the values of the rows that have one
    const outerRows = rows, pres = c.nulls ? cr.bits(outerRows) : null;
    if (pres) { let k = 0; for (const b of pres) if (b) k++; rows = k; }
    const expand = <T>(vals: T[]): Array<T | null> => { if (!pres) return vals; const o = new Array<T | null>(outerRows); let j = 0; for (let k = 0; k < outerRows; k++) o[k] = pres[k] ? vals[j++]! : null; return o; };
    const str = c.json ? () => { const t = cr.str(); let v: unknown; try { v = JSON.parse(t); } catch { throw new FormatError(`column ${c.name}: bad string`); } if (typeof v !== "string") throw new FormatError(`column ${c.name}: bad string`); return v; } : () => cr.str();
    if (c.kind === "str") {
      const s: string[] = new Array(rows);
      if (c.dict) {
        const n = cr.vu(); if (n > rows) throw new FormatError(`column ${c.name}: dictionary larger than the table`);
        const d: string[] = new Array(n); for (let k = 0; k < n; k++) d[k] = str();
        let last = 0; for (let k = 0; k < rows; k++) { last += cr.vs(); const x = d[last]; if (x === undefined) throw new FormatError(`column ${c.name}: index out of range`); s[k] = x; }
      } else for (let k = 0; k < rows; k++) s[k] = str();
      set(c.name, expand(s) as number[] | string[]);
    } else if (c.kind === "f64") {
      if (cr.left !== rows * 8) throw new FormatError(`column ${c.name}: wrong length`);
      const off = cr.p, a = (L.typed && !pres ? new Float64Array(rows) : new Array<number>(rows)) as number[]; for (let k = 0; k < rows; k++) a[k] = body.readDoubleLE(off + k * 8);
      set(c.name, expand(a) as number[] | string[]); continue;
    } else if (c.kind === "bool") {
      const b = cr.bits(rows); set(c.name, expand(Array.from(b, (x) => x === 1)) as unknown as number[]);
    } else if (c.kind === "int" || c.kind === "dec") {
      const f = c.kind === "dec" ? 10 ** Number(c.scale) : 1;
      if (c.kind === "dec" && !(Number(c.scale) >= 1 && Number(c.scale) <= 6)) throw new FormatError(`column ${c.name}: bad scale`);
      const a = (L.typed && !pres ? new Float64Array(rows) : new Array<number>(rows)) as number[]; let last = 0;
      for (let k = 0; k < rows; k++) { const x = c.delta ? last + cr.vs() : cr.vs(); last = x; a[k] = f === 1 ? x : x / f; }
      set(c.name, expand(a) as number[] | string[]);
    } else throw new FormatError(`column ${c.name}: unknown kind ${String(c.kind)}`);
    if (cr.left) throw new FormatError(`column ${c.name}: trailing bytes`);
  }
  return { rows: meta.rows, cols: out, extra: meta.extra };
}

/** True when the bytes start like a table (to tell a packed file from an older JSON one). */
export const isTable = (buf: Uint8Array) => buf.length >= 4 && asBuffer(buf).subarray(0, 4).equals(MAGIC);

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
  // 1.13: small whole numbers (ids, days): a counting sort a key, last key first - each pass keeps the order before it
  if (rows && room < 2 ** 52 && rows < 2 ** 32 && span.every((x) => x <= Math.max(65_536, rows))) {
    let from = new Uint32Array(rows), to = new Uint32Array(rows);
    for (let r = 0; r < rows; r++) from[r] = r;
    for (let j = ks.length - 1; j >= 0; j--) {
      const c = ks[j] as ArrayLike<number>, at = new Uint32Array(span[j]! + 1);
      for (let r = 0; r < rows; r++) at[c[r]! + 1]!++;
      for (let k = 1; k < at.length; k++) at[k]! += at[k - 1]!;
      for (let k = 0; k < rows; k++) { const r = from[k]!; to[at[c[r]!]!++] = r; }
      [from, to] = [to, from];
    }
    return Array.from(from);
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
  for (const [n, c] of Object.entries(cols)) {
    // 1.11: a typed array stays one (a Float64Array came back as an Array), and a column named "__proto__" stays a
    // column (an assignment set the prototype instead)
    const a = (ArrayBuffer.isView(c) ? new (c.constructor as new (n: number) => Float64Array)(ord.length) : new Array(ord.length)) as unknown as Array<unknown>;
    // 1.11.1: every index within this column (a ragged table's shorter column put NaN in a Float64Array, undefined in a list)
    for (const i of ord) if (!Number.isSafeInteger(i) || i < 0 || i >= c.length) throw new RangeError(`reorder: row ${i} is not in column ${JSON.stringify(n)} (${c.length} rows)`);
    for (let k = 0; k < ord.length; k++) a[k] = c[ord[k]!];
    Object.defineProperty(o, n, { value: a, enumerable: true, writable: true, configurable: true });
  }
  return o as T;
}

// 1.7.1: a build without zstd still imports this module (the async functions then say so when called)
const noZstd = () => Promise.reject(new Error("zstd is not in this build of Node"));
const zstdAsync = typeof zlib.zstdCompress === "function" ? promisify(zlib.zstdCompress) : (noZstd as unknown as ReturnType<typeof promisify>), unzstdAsync = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : (noZstd as unknown as ReturnType<typeof promisify>);
