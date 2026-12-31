// The columnar layout: a batch of records turned inside out, one typed column per key, so the same key's values sit
// together (the same status codes, the same menu links, the same header values) where a compressor finds them.
// Designed and measured by a research pass over a real crawl (1000 pages of one site): with zstd it takes 0.55-0.62 KB
// a page where the same records as JSON lines with zstd take 0.70.
//
// Lossless: JSON.stringify(decode(encode(recs))) === JSON.stringify(recs) for any JSON values, key order included.
//
// Batch:  "R" "P" version | count | table length used | new strings (front-coded) | the records as one object column
// Column: u8 type, then the type's data (below). Objects keep their key orders as shapes and recurse per key.
import { createHash } from "node:crypto";
import { decDec, decInts, decTemplates, decTexts, encDec, encInts, encTemplates, encTexts } from "./columns3.js";
import { defaultMaxValues, FormatError, Reader, Writer, ZIGZAG_MAX, scanJson } from "./bytes.js";

/** Nesting limit: pack refuses records deeper than this (1.11), and a decoder refuses anything deeper, in a JSON column too. */
export const MAX_DEPTH = 64;
/**
 * 1.11: records nested deeper than MAX_DEPTH (containers, the record itself included) are refused when they are packed,
 * by every codec: what packs, unpacks. (Before, the column codecs kept such values as JSON text and the JSON-lines ones
 * packed them, and decoders that hold to 64 levels refused them.)
 */
export function checkDepth(records: readonly unknown[]) {
  for (const r of records) deep(r, 1);
}
function deep(v: unknown, d: number): void {
  if (v === null || typeof v !== "object") return;
  if (d > MAX_DEPTH) throw new RangeError(`a record nested deeper than ${MAX_DEPTH} levels`);
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const x = v[i]; if (typeof x === "object" && x !== null) deep(x, d + 1); } return; }
  for (const k of Object.keys(v)) { const x = (v as Record<string, unknown>)[k]; if (typeof x === "object" && x !== null) deep(x, d + 1); }
}

const T = { JSON: 0, BOOL: 1, INT: 2, NUM: 3, STR: 4, SDICT: 5, URL: 6, ARR: 7, URLLIST: 8, OBJ: 9, NULLABLE: 10, DERIVE: 11, ISO: 12, RELDATE: 13, HEX: 14, B64: 15, INTS: 16, TEXTS: 17, HEXS: 18, B64S: 19, TEMPLATE: 20, DEC: 21, IDS: 22, TIMES: 23 } as const;
/** Column batch versions: 1 (recpack 1.0), 2 (1.4: the batch names its profile's and its shared table's hashes) and 3 (1.15: also column types 16-23). */
const VERSIONS = [1, 2, 3];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

/**
 * What a kind of record lets the layout leave out: fields that usually equal a function of fields decoded before them
 * (stored as "equal" bits plus the exceptions), the keys to decode first, and a date header kept as seconds from a
 * time field. A profile changes size only, never what comes back. Its id is written in each batch.
 */
export interface Profile {
  id: number;
  first: string[];
  derive: Record<string, (root: Obj) => Json | undefined>;
  /** "headers.date" style paths whose HTTP dates are kept as seconds from the root's `timeBase` ISO time. */
  relDates: string[];
  timeBase?: string;
}

export const GENERIC: Profile = { id: 0, first: [], derive: {}, relDates: [] };

/** Crawled web pages (a crawler's page record): which fields repeat others, measured on all 1000 records of the sample. */
export const PAGE: Profile = {
  id: 1,
  first: ["crawledAt", "url", "title", "metaDescription", "wordCount"],
  derive: {
    finalUrl: (r) => r.url, canonical: (r) => r.url,
    titleLength: (r) => (typeof r.title === "string" ? r.title.length : undefined),
    metaDescriptionLength: (r) => (typeof r.metaDescription === "string" ? r.metaDescription.length : undefined),
    rawWordCount: (r) => r.wordCount,
    "social.ogTitle": (r) => r.title, "social.ogDescription": (r) => r.metaDescription, "social.ogUrl": (r) => r.url,
  },
  relDates: ["headers.date"], timeBase: "crawledAt",
};

export const PROFILES: Record<number, Profile> = { 0: GENERIC, 1: PAGE };

/**
 * 1.4: a profile's fingerprint - its id, first keys, derived field names, relative dates and time base - as 4 bytes. A
 * version 2 batch carries it, so a decoder holding another profile under the same id refuses the batch instead of
 * deriving wrong values. (The derive functions themselves cannot be hashed: change a function, change its id.)
 */
export function profileHash(p: Profile): Buffer {
  return createHash("sha256").update(JSON.stringify({ id: p.id, first: p.first, derive: Object.keys(p.derive).sort(), relDates: p.relDates, timeBase: p.timeBase ?? null })).digest().subarray(0, 4);
}
/**
 * 1.4: the first `len` strings of a shared table as 8 bytes. 1.5: not cached - a cache keyed by the array and its length
 * answered with the old hash after a string inside the array changed. 1.11: cached for a frozen table only
 * (`Object.freeze(table)`), which cannot change: a large table shared by many batches is hashed once per length.
 */
export function tableHash(table: readonly string[], len = table.length): Buffer {
  const frozen = Object.isFrozen(table);
  const hit = frozen ? TABLE_HASHES.get(table)?.get(len) : undefined;
  if (hit) return Buffer.from(hit);
  const h = createHash("sha256").update(JSON.stringify(len === table.length ? table : table.slice(0, len))).digest().subarray(0, 8);
  if (frozen) {
    const m = TABLE_HASHES.get(table) ?? new Map<number, Buffer>();
    TABLE_HASHES.set(table, m);
    if (m.size < 64) m.set(len, Buffer.from(h));
  }
  return h;
}
const TABLE_HASHES = new WeakMap<readonly string[], Map<number, Buffer>>();
/** 1.12: a frozen table's string -> index map, made once (it was made for every batch: 100k strings, some 18 ms each). */
const TABLE_MAPS = new WeakMap<readonly string[], Map<string, number>>();
function tableMapOf(table: readonly string[]): Map<string, number> {
  const hit = TABLE_MAPS.get(table);
  if (hit) return hit;
  const m = new Map(table.map((s, i) => [s, i]));
  if (Object.isFrozen(table)) TABLE_MAPS.set(table, m); // read only by the encoder; a table that can change is mapped every time
  return m;
}
const OBJECT_PROTO = Object.prototype;
/**
 * 1.12: true when JSON.parse(JSON.stringify(v)) would give back the same values: plain objects and arrays, finite numbers
 * (not -0), strings, booleans, null; no undefined, function or symbol value, no hole, no toJSON, no Date, Map or class
 * instance. Past the nesting limit it says false and the copy decides (a cycle throws there, deep values are refused).
 */
export function jsonExact(v: unknown, d: number): boolean {
  switch (typeof v) {
    case "string": case "boolean": return true;
    case "number": return Number.isFinite(v) && !Object.is(v, -0);
    case "object": {
      if (v === null) return true;
      if (d > MAX_DEPTH) return false;
      if (Array.isArray(v)) {
        if (Object.getPrototypeOf(v) !== Array.prototype || typeof (v as { toJSON?: unknown }).toJSON === "function") return false;
        for (let i = 0; i < v.length; i++) { if (!(i in v) || !jsonExact(v[i], d + 1)) return false; }
        return true;
      }
      const p = Object.getPrototypeOf(v);
      if ((p !== OBJECT_PROTO && p !== null) || typeof (v as { toJSON?: unknown }).toJSON === "function") return false;
      for (const k in v) {
        if (!Object.hasOwn(v, k)) return false; // an enumerable inherited key: JSON.stringify would skip it, the encoder may not
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined || typeof x === "function" || typeof x === "symbol" || !jsonExact(x, d + 1)) return false;
      }
      return true;
    }
    default: return false; // undefined, function, symbol, bigint (the copy throws for a bigint, as before)
  }
}
/** 1.4: profiles a decoder knows: the library's (0-63) and an application's own (64 and up). */
export function profilesWith(extra: readonly Profile[] = []): Record<number, Profile> {
  const all: Record<number, Profile> = { ...PROFILES };
  for (const p of extra) { if (!Number.isInteger(p.id) || p.id < 64) throw new RangeError(`profile id ${p.id}: application profiles take 64 and up`); all[p.id] = p; }
  return all;
}

/** encodeColumns cannot keep this record set as columns (pack() falls back to JSON lines, which can). */
export class LoneKeyError extends TypeError {}

/** ISO times are kept as differences in milliseconds; each difference must stay inside the zigzag range. */
function isoSteps(ss: string[]): boolean { let p = 0; for (const s of ss) { const m = Date.parse(s); if (Math.abs(m - p) > ZIGZAG_MAX) return false; p = m; } return true; }

interface Ctx { wants: Map<string, boolean>; table: string[]; tableMap: Map<string, number>; local: Map<string, number>; localList: string[]; profile: Profile; depth: number; /** 1.15: column types 16-23 may be used */ v3: boolean }

const isPlain = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const URL_RE = /^https?:\/\//;
// 1.13: by length and one class (the repeated groups ran out of the regex engine's stack on strings of millions of characters)
const isHex = (s: string) => s.length >= 8 && s.length % 2 === 0 && !/[^0-9a-f]/.test(s);
const isB64 = (s: string) => s.length >= 16 && s.length % 4 === 0 && s[15] !== "=" && !/[^A-Za-z0-9+/=]/.test(s);
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
/** Sets a key as an own property, "__proto__" included (a plain assignment would change the object's prototype). */
const put = (o: Obj, k: string, v: Json) => { if (k === "__proto__") Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); else o[k] = v; };

function urlId(ctx: Ctx, s: string): number {
  let id = ctx.tableMap.get(s); if (id !== undefined) return id;
  id = ctx.local.get(s); if (id !== undefined) return id;
  id = ctx.table.length + ctx.localList.length; ctx.local.set(s, id); ctx.localList.push(s); return id;
}

function unionKeys(shapes: string[][], top: boolean, ctx: Ctx): string[] {
  const seen = new Set<string>(), out: string[] = [];
  if (top) for (const k of ctx.profile.first) if (shapes.some((s) => s.includes(k))) { seen.add(k); out.push(k); }
  for (const s of shapes) for (const k of s) if (!seen.has(k)) { seen.add(k); out.push(k); }
  return out;
}

/**
 * 1.13: the rows that hold a key, in order, found through the shapes that have it. A pass over every row for every key
 * made a batch of N records with N different keys cost N x N - and a small hostile block held the process for half a minute.
 */
function keyRows(shapes: string[][], ids: number[], n: number): (k: string) => number[] {
  const all = Array.from({ length: n }, (_, i) => i);
  if (shapes.length < 2) return () => all;
  const rows: number[][] = shapes.map(() => []);
  for (let i = 0; i < n; i++) rows[ids[i]!]!.push(i);
  const having = new Map<string, number[]>();
  shapes.forEach((s, id) => { if (rows[id]!.length) for (const k of new Set(s)) { const l = having.get(k); if (l) l.push(id); else having.set(k, [id]); } });
  return (k) => {
    const l = having.get(k) ?? [];
    if (l.length === 1) return rows[l[0]!]!;
    if (l.length === shapes.length) return all;
    let total = 0; for (const id of l) total += rows[id]!.length;
    // many rows: one pass over all of them; few: their lists put together and sorted
    if (total * 8 > n) { const on = new Uint8Array(shapes.length); for (const id of l) on[id] = 1; return all.filter((i) => on[ids[i]!]); }
    return l.flatMap((id) => rows[id]!).sort((a, b) => a - b);
  };
}

/** Whether the profile derives, or dates, this path or one inside it. */
function wantsRoot(ctx: Ctx, path: string): boolean {
  let hit = ctx.wants.get(path);
  if (hit === undefined) { const p = ctx.profile, on = (x: string) => x === path || x.startsWith(path + "."); hit = Object.keys(p.derive).some(on) || p.relDates.some(on); ctx.wants.set(path, hit); }
  return hit;
}

function encObj(w: Writer, objs: Obj[], path: string, roots: (Obj | null)[] | null, ctx: Ctx) {
  const top = path === "";
  const shapeId = new Map<string, number>(), shapes: string[][] = [], ids = new Array<number>(objs.length);
  let last: string[] | null = null, lastId = 0;
  for (let i = 0; i < objs.length; i++) {
    const own = Object.keys(objs[i]!);
    if (last && own.length === last.length) { let j = 0; while (j < own.length && own[j] === last[j]) j++; if (j === own.length) { ids[i] = lastId; continue; } }
    // 1.15.2: only for keys unlike the previous record's. The list itself, as JSON: joined with a separator, [] and [""] (or a key holding the separator) were one shape
    const ks = own, key = JSON.stringify(ks);
    let id = shapeId.get(key); if (id === undefined) { id = shapes.length; shapeId.set(key, id); shapes.push(ks); }
    ids[i] = id; last = ks; lastId = id;
  }
  w.vu(shapes.length);
  for (const s of shapes) { w.vu(s.length); for (const k of s) w.str(k); }
  if (shapes.length > 1) for (const id of ids) w.vu(id);
  const rowsOf = keyRows(shapes, ids, objs.length);
  for (const k of unionKeys(shapes, top, ctx)) {
    const at = top ? k : path + "." + k, idx = rowsOf(k), m = idx.length, vals = new Array<Json>(m), need = (top || !!roots) && wantsRoot(ctx, at);
    for (let j = 0; j < m; j++) vals[j] = objs[idx[j]!]![k]!;
    encCol(w, vals, at, need ? (top ? (m === objs.length ? objs : idx.map((i) => objs[i]!)) : m === roots!.length ? roots : idx.map((i) => roots![i]!)) : null, ctx, false);
  }
}

function decObj(r: Reader, n: number, path: string, roots: (Obj | null)[] | null, ctx: Ctx): Obj[] {
  const top = path === "";
  const ns = r.count(), shapes: string[][] = [];
  for (let i = 0; i < ns; i++) { const l = r.count(), s: string[] = []; for (let j = 0; j < l; j++) s.push(r.str()); shapes.push(s); }
  if (!ns && n) throw new FormatError("no shape");
  const ids = new Array<number>(n).fill(0);
  if (ns > 1) for (let i = 0; i < n; i++) { ids[i] = r.vu(); if (ids[i]! >= ns) throw new FormatError("bad shape"); }
  const rowsOf = keyRows(shapes, ids, n);
  const tmp: Obj[] = new Array(n); for (let i = 0; i < n; i++) tmp[i] = {};
  for (const k of unionKeys(shapes, top, ctx)) {
    const at = top ? k : path + "." + k, idx = rowsOf(k), need = (top || !!roots) && wantsRoot(ctx, at);
    const vals = decCol(r, idx.length, at, need ? idx.map((i) => (top ? tmp[i]! : roots![i]!)) : null, ctx, false);
    for (let j = 0; j < idx.length; j++) put(tmp[idx[j]!]!, k, vals[j]!);
  }
  const place = new Map(unionKeys(shapes, top, ctx).map((k, i) => [k, i]));
  // 1.15.2: when every shape's keys come in the order they were read, the records are whole already; otherwise a second pass
  const same = shapes.map((sh) => { let p = -1; for (const k of sh) { const q = place.get(k)!; if (q <= p) return false; p = q; } return true; });
  if (same.every(Boolean)) return tmp;
  const out: Obj[] = new Array(n);
  for (let i = 0; i < n; i++) { const o: Obj = {}, t = tmp[i]!; for (const k of shapes[ids[i]!]!) put(o, k, t[k]!); out[i] = o; }
  return out;
}

function encCol(w: Writer, vals: Json[], path: string, roots: (Obj | null)[] | null, ctx: Ctx, noDerive: boolean): void {
  const n = vals.length; if (!n) return;
  const fn = Object.hasOwn(ctx.profile.derive, path) ? ctx.profile.derive[path] : undefined;
  if (fn && !noDerive && roots) {
    const eq = new Array<boolean>(n), ex: Json[] = [];
    for (let i = 0; i < n; i++) { const r = roots[i], e = r ? fn(r) : undefined; eq[i] = e !== undefined && e === vals[i]; if (!eq[i]) ex.push(vals[i]!); }
    w.u8(T.DERIVE); w.bits(eq); encCol(w, ex, path, null, ctx, true); return;
  }
  let allStr = true, allBool = true, allInt = true, allNum = true, allArr = true, allObj = true, anyNull = false;
  for (const v of vals) {
    const t = typeof v;
    if (v === null) { anyNull = true; continue; }
    if (t !== "string") allStr = false;
    if (t !== "boolean") allBool = false;
    if (t !== "number") { allNum = false; allInt = false; } else if (!Number.isSafeInteger(v) || Object.is(v, -0) || Math.abs(v as number) > ZIGZAG_MAX) allInt = false;
    if (!Array.isArray(v)) allArr = false;
    if (!isPlain(v)) allObj = false;
  }
  if (anyNull) {
    const pres = vals.map((v) => v !== null);
    w.u8(T.NULLABLE); w.bits(pres);
    encCol(w, vals.filter((v) => v !== null), path, roots ? roots.filter((_, i) => pres[i]) : null, ctx, noDerive); return;
  }
  if (allBool) { w.u8(T.BOOL); w.bits(vals as boolean[]); return; }
  if (ctx.v3 && allInt) { w.u8(T.INTS); encInts(w, vals as number[]); return; }
  if (ctx.v3 && allNum) { const at = w.n; w.u8(T.DEC); if (encDec(w, vals as number[])) return; w.n = at; }
  if (allInt) { w.u8(T.INT); for (const v of vals as number[]) w.vs(v); return; }
  if (allNum) { w.u8(T.NUM); for (const v of vals as number[]) w.str(String(v)); return; }
  if (allStr) {
    const ss = vals as string[];
    if (ss.some((s) => !s.isWellFormed())) { w.u8(T.JSON); w.str(JSON.stringify(vals)); return; }
    if (ss.every((s) => ISO_RE.test(s) && !Number.isNaN(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s) && isoSteps(ss)) {
      if (ctx.v3) { w.u8(T.TIMES); encInts(w, ss.map((s) => Date.parse(s))); return; }
      w.u8(T.ISO); let p = 0; for (const s of ss) { const m = Date.parse(s); w.vs(m - p); p = m; } return;
    }
    const base = ctx.profile.timeBase;
    if (base && roots && ctx.profile.relDates.includes(path)) {
      const d = ss.map((s, i) => {
        const m = Date.parse(s), b = roots[i]?.[base], c = typeof b === "string" ? Date.parse(b) : NaN;
        return Number.isFinite(m) && Number.isFinite(c) && new Date(m).toUTCString() === s ? m / 1000 - Math.floor(c / 1000) : null;
      });
      if (d.every((x) => x !== null && Number.isSafeInteger(x) && Math.abs(x) <= ZIGZAG_MAX)) { w.u8(T.RELDATE); for (const x of d) w.vs(x as number); return; }
    }
    if (ctx.v3 && ss.every((s) => URL_RE.test(s))) { w.u8(T.IDS); encInts(w, ss.map((s) => urlId(ctx, s))); return; }
    if (ss.every((s) => URL_RE.test(s))) { w.u8(T.URL); for (const s of ss) w.vu(urlId(ctx, s)); return; }
    if (ctx.v3 && ss.every((s) => isHex(s))) { w.u8(T.HEXS); encTexts(w, ss, "hex"); return; }
    if (ss.every((s) => isHex(s))) { w.u8(T.HEX); for (const s of ss) w.bytes(Buffer.from(s, "hex")); return; }
    if (ss.every((s) => isB64(s) && Buffer.from(s, "base64").toString("base64") === s)) { if (ctx.v3) { w.u8(T.B64S); encTexts(w, ss, "base64"); return; } w.u8(T.B64); for (const s of ss) w.bytes(Buffer.from(s, "base64")); return; }
    const uniq = new Map<string, number>(); for (const s of ss) if (!uniq.has(s)) uniq.set(s, uniq.size);
    if (ctx.v3 && uniq.size > 8) { const at = w.n; w.u8(T.TEMPLATE); if (encTemplates(w, ss)) return; w.n = at; }
    if (n >= 4 && uniq.size * 2 <= n) { w.u8(T.SDICT); w.vu(uniq.size); for (const s of uniq.keys()) w.str(s); if (uniq.size > 1) for (const s of ss) w.vu(uniq.get(s)!); return; }
    if (ctx.v3) { w.u8(T.TEXTS); encTexts(w, ss, "utf8"); return; }
    w.u8(T.STR); for (const s of ss) w.str(s); return;
  }
  if ((allArr || allObj) && (ctx.depth >= MAX_DEPTH || (allObj && (vals as Obj[]).some((o) => Object.keys(o).some((k) => !k.isWellFormed()))))) { w.u8(T.JSON); w.str(JSON.stringify(vals)); return; }
  if (allArr) {
    const as = vals as Json[][];
    if (as.some((a) => a.length) && as.every((a) => a.every((s) => typeof s === "string" && URL_RE.test(s) && !!s.isWellFormed()))) {
      // lists of links: each kept as what it shares with the previous one at its start and end, plus its middle
      w.u8(T.URLLIST); let prev: number[] = [];
      for (const a of as) {
        const cur = (a as string[]).map((s) => urlId(ctx, s));
        let p = 0; const m = Math.min(prev.length, cur.length);
        while (p < m && prev[p] === cur[p]) p++;
        let s = 0; while (s < m - p && prev[prev.length - 1 - s] === cur[cur.length - 1 - s]) s++;
        w.vu(p); w.vu(s); w.vu(cur.length - p - s);
        for (let i = p; i < cur.length - s; i++) w.vu(cur[i]!);
        prev = cur;
      }
      return;
    }
    w.u8(T.ARR); let tot = 0; for (const a of as) { w.vu(a.length); tot += a.length; }
    const flat: Json[] = new Array(tot); let k = 0; for (const a of as) for (const x of a) flat[k++] = x;
    ctx.depth++; encCol(w, flat, path + "[]", null, ctx, true); ctx.depth--; return;
  }
  if (allObj) { w.u8(T.OBJ); ctx.depth++; encObj(w, vals as Obj[], path, roots, ctx); ctx.depth--; return; }
  w.u8(T.JSON); w.str(JSON.stringify(vals));
}

function decCol(r: Reader, n: number, path: string, roots: (Obj | null)[] | null, ctx: Ctx, noDerive: boolean): Json[] {
  if (!n) return [];
  // 1.10.2: every value a column makes counts against the block's budget (maxValues). A column of one repeated
  // dictionary string costs a few bytes whatever its length: 500 such columns of 100,000 rows made 50 million values
  // from a block of about 500 bytes, past the budget that was meant to stop exactly that
  r.spend(n);
  const t = r.u8(), out: Json[] = new Array(n);
  const urlOf = (id: number): string => {
    const s = id < ctx.table.length ? ctx.table[id] : ctx.localList[id - ctx.table.length];
    if (s === undefined) throw new FormatError("bad string id"); return s;
  };
  const rootOf = (i: number): Obj => { const x = roots?.[i]; if (!x) throw new FormatError("no root"); return x; };
  switch (t) {
    case T.DERIVE: {
      const fn = Object.hasOwn(ctx.profile.derive, path) ? ctx.profile.derive[path] : undefined; if (!fn || noDerive) throw new FormatError("bad derive");
      const eq = r.bits(n); let c = 0; for (const b of eq) if (!b) c++;
      const ex = decCol(r, c, path, null, ctx, true); let j = 0;
      for (let i = 0; i < n; i++) { if (eq[i]) { const v = fn(rootOf(i)); if (v === undefined) throw new FormatError("bad derive"); out[i] = v; } else out[i] = ex[j++]!; }
      return out;
    }
    case T.NULLABLE: {
      const pres = r.bits(n); let c = 0; for (const b of pres) if (b) c++;
      const inner = decCol(r, c, path, roots ? roots.filter((_, i) => pres[i]) : null, ctx, noDerive); let j = 0;
      for (let i = 0; i < n; i++) out[i] = pres[i] ? inner[j++]! : null;
      return out;
    }
    case T.JSON: {
      // 1.11: measured before it is parsed - its values against what is left of the block's budget, its nesting against
      // what is left of the 64 levels at this column (one more for the list the column's values are kept in)
      const b = r.bytes();
      r.spend(scanJson(b, r.remaining, MAX_DEPTH - ctx.depth, r.max));
      let v: unknown; try { v = JSON.parse(b.toString("utf8")); } catch { throw new FormatError("bad json column"); }
      if (!Array.isArray(v) || v.length !== n) throw new FormatError("bad json column"); return v;
    }
    case T.BOOL: { const b = r.bits(n); for (let i = 0; i < n; i++) out[i] = !!b[i]; return out; }
    case T.INTS: if (!ctx.v3) break; return decInts(r, n);
    case T.DEC: if (!ctx.v3) break; return decDec(r, n);
    case T.TEXTS: if (!ctx.v3) break; return decTexts(r, n, "utf8");
    case T.HEXS: if (!ctx.v3) break; return decTexts(r, n, "hex");
    case T.B64S: if (!ctx.v3) break; return decTexts(r, n, "base64");
    case T.TEMPLATE: if (!ctx.v3) break; return decTemplates(r, n);
    case T.IDS: if (!ctx.v3) break; return decInts(r, n).map(urlOf);
    case T.TIMES: if (!ctx.v3) break; return decInts(r, n).map((ms) => new Date(ms).toISOString());
    case T.INT: for (let i = 0; i < n; i++) out[i] = r.vs(); return out;
    case T.NUM: for (let i = 0; i < n; i++) { const v = Number(r.str()); if (!Number.isFinite(v)) throw new FormatError("bad number"); out[i] = v; } return out;
    case T.ISO: { let p = 0; for (let i = 0; i < n; i++) { p += r.vs(); out[i] = new Date(p).toISOString(); } return out; }
    case T.RELDATE: {
      const base = ctx.profile.timeBase; if (!base) throw new FormatError("no time base");
      for (let i = 0; i < n; i++) { const b = rootOf(i)[base]; out[i] = new Date((Math.floor(Date.parse(String(b)) / 1000) + r.vs()) * 1000).toUTCString(); }
      return out;
    }
    case T.URL: for (let i = 0; i < n; i++) out[i] = urlOf(r.vu()); return out;
    case T.HEX: for (let i = 0; i < n; i++) out[i] = r.bytes().toString("hex"); return out;
    case T.B64: for (let i = 0; i < n; i++) out[i] = r.bytes().toString("base64"); return out;
    case T.SDICT: {
      const u = r.count(), d: string[] = []; for (let i = 0; i < u; i++) d.push(r.str());
      if (!u) throw new FormatError("empty dictionary");
      for (let i = 0; i < n; i++) { const v = u > 1 ? d[r.vu()] : d[0]; if (v === undefined) throw new FormatError("bad dictionary id"); out[i] = v; }
      return out;
    }
    case T.STR: for (let i = 0; i < n; i++) out[i] = r.str(); return out;
    case T.URLLIST: {
      let prev: number[] = [];
      for (let i = 0; i < n; i++) {
        const p = r.vu(), s = r.vu(), m = r.count();
        if (p + s > prev.length) throw new FormatError("bad list");
        r.spend(p + s);
        const cur = new Array<number>(p + m + s);
        for (let k = 0; k < p; k++) cur[k] = prev[k]!;
        for (let k = 0; k < m; k++) cur[p + k] = r.vu();
        for (let k = 0; k < s; k++) cur[p + m + k] = prev[prev.length - s + k]!;
        out[i] = cur.map(urlOf); prev = cur;
      }
      return out;
    }
    case T.ARR: {
      const lens = new Array<number>(n); let tot = 0; for (let i = 0; i < n; i++) { lens[i] = r.count(); tot += lens[i]!; }
      if (++ctx.depth > MAX_DEPTH) throw new FormatError("too deep");
      const flat = decCol(r, tot, path + "[]", null, ctx, true); let k = 0; ctx.depth--;
      for (let i = 0; i < n; i++) { out[i] = flat.slice(k, k + lens[i]!); k += lens[i]!; }
      return out;
    }
    case T.OBJ: { if (++ctx.depth > MAX_DEPTH) throw new FormatError("too deep"); const o = decObj(r, n, path, roots, ctx); ctx.depth--; return o; }
  }
  throw new FormatError("bad column type " + t);
}

/**
 * Records to the columnar batch. `table` is a string table both sides already hold (a crawl's addresses, say); a batch
 * refers into it and carries only the strings it adds. Empty: the batch stands alone.
 */
export function encodeColumns(records: unknown[], opts: { profile?: Profile; table?: string[]; version?: 1 | 2 | 3; /** 1.6: the records are already plain JSON (parsed from JSON, no undefined, NaN, Date or class): the copy that makes them so is skipped */ normalized?: boolean } = {}): Buffer {
  // the JSON form is what comes back: undefined, NaN, Dates (unless the caller says the records are JSON already)
  // 1.12: no copy when the records are JSON already (most are: parsed from JSON, or built of plain values) - the copy was
  // most of encodeColumns' time; one pass without allocating tells (see jsonExact)
  const recs = (opts.normalized || jsonExact(records, 0) ? records : JSON.parse(JSON.stringify(records))) as Json[];
  // 1.11: the depth of what is packed - after toJSON, which could return 65 levels from an object of one
  checkDepth(recs);
  if (!recs.every(isPlain)) throw new TypeError("records must be objects");
  if ((recs as Obj[]).some((o) => Object.keys(o).some((k) => !k.isWellFormed()))) throw new LoneKeyError("a record key holds a lone surrogate");
  const table = opts.table ?? [], profile = opts.profile ?? GENERIC;
  const ctx: Ctx = { wants: new Map(), table, tableMap: tableMapOf(table), local: new Map(), localList: [], profile, depth: 0, v3: opts.version === 3 };
  const body = new Writer(); encObj(body, recs as Obj[], "", null, ctx);
  const w = new Writer();
  const version = opts.version ?? 1;
  w.u8(0x52); w.u8(0x50); w.u8(version); w.vu(profile.id); w.vu(recs.length); w.vu(table.length);
  if (version >= 2) { w.raw(profileHash(profile)); w.raw(tableHash(table)); }
  w.vu(ctx.localList.length);
  let prev = "";
  for (const s of ctx.localList) { let p = 0; const m = Math.min(prev.length, s.length, 255); while (p < m && prev.charCodeAt(p) === s.charCodeAt(p)) p++; if (p > 0 && (s.charCodeAt(p - 1) & 0xfc00) === 0xd800) p--; w.vu(p); w.str(s.slice(p)); prev = s; }
  return Buffer.concat([w.view(), body.view()]); // 1.6: one copy (it was three)
}

/** The strings a batch added to the table (to extend a shared table once the other side has the batch). */
export interface DecodeColumnsOptions { table?: string[]; /** the values the batch may make (default: defaultMaxValues of its bytes) */ maxValues?: number; /** 1.4: an application's own profiles (ids 64 and up) */ profiles?: readonly Profile[] }
export function decodeColumns(buf: Buffer, opts: DecodeColumnsOptions = {}): { records: unknown[]; added: string[] } {
  if (opts.profiles?.length) profilesWith(opts.profiles); // a misuse (an id under 64) is the caller's RangeError, not a broken batch
  try { return decode(buf, opts); } catch (e) {
    if (e instanceof FormatError) throw e;
    throw new FormatError("bad column batch: " + (e instanceof Error ? e.message : String(e)), { cause: e });
  }
}
function decode(buf: Buffer, opts: DecodeColumnsOptions): { records: unknown[]; added: string[] } {
  const r = new Reader(buf, opts.maxValues ?? defaultMaxValues(buf.length));
  if (r.u8() !== 0x52 || r.u8() !== 0x50) throw new FormatError("not a recpack column batch");
  const ver = r.u8(); if (!VERSIONS.includes(ver)) throw new FormatError("column version " + ver);
  const pid = r.vu(), known = opts.profiles?.length ? profilesWith(opts.profiles) : PROFILES;
  const profile = Object.hasOwn(known, pid) ? known[pid] : undefined; if (!profile) throw new FormatError("unknown profile " + pid);
  const n = r.count(), tableLen = r.vu();
  const full = opts.table ?? [];
  if (tableLen > full.length) throw new FormatError("string table too short");
  if (ver >= 2) {
    const ph = Buffer.from(r.raw(4)), th = Buffer.from(r.raw(8));
    if (!ph.equals(profileHash(profile))) throw new FormatError(`profile ${pid} differs from the one the batch was written with`);
    if (!th.equals(tableHash(full, tableLen))) throw new FormatError("the shared string table differs from the one the batch was written with");
  }
  const nl = r.count();
  const table = tableLen < full.length ? full.slice(0, tableLen) : full;
  const localList: string[] = []; let prev = "";
  // a prefix is at most 255 (every encoder since 1.0 writes so): a batch cannot grow a string by more than that a step
  for (let i = 0; i < nl; i++) { const p = r.vu(); if (p > prev.length || p > 255) throw new FormatError("bad prefix"); r.spend(p); /* 1.6: shared prefixes count against the batch's budget too */ prev = prev.slice(0, p) + r.str(); localList.push(prev); }
  const ctx: Ctx = { wants: new Map(), table, tableMap: new Map(), local: new Map(), localList, profile, depth: 0, v3: ver === 3 };
  const records = decObj(r, n, "", null, ctx);
  if (r.left) throw new FormatError("trailing bytes");
  return { records, added: localList };
}
