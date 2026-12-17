// Delta against an earlier version of the same record (the previous crawl of the same site). Most pages do not change
// between crawls; a research pass simulated it on 1000 real pages: an unchanged page costs about 29 bytes (x345), 10 %
// changed about 100 bytes a page (x96).
//
// Two ways, one format:
//  - patch(prev, cur): the full earlier record is at hand (the app's own store). Only the keys whose value changed go,
//    plus the keys that went away and, when it changed, the key order.
//  - digests(rec) / patchByDigests(digests, cur): the other side has only short digests of the earlier record (a helper
//    crawling for a laptop gets them with the crawl's copy): the keys whose digest differs go whole.
// A patch is a plain JSON object, so a batch of patches packs through columns like any records (unchanged keys are
// simply absent: a page with nothing new is an empty object and costs a few bits).
import { createHash } from "node:crypto";
import { FormatError } from "./bytes.js";
import { jsonExact } from "./columns.js";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

/**
 * A record's change: `s` the changed or new keys with their values, `d` the keys removed, `o` the key order if it changed.
 * 1.7, a deep patch (`patch(prev, cur, { deep: true })`): `n` an object key's own patch (its headers: one header changed),
 * `a` an array key as what it keeps at its start and end and its new middle (its links: one link added).
 */
export interface Patch { s?: Obj; d?: string[]; o?: string[]; n?: Record<string, Patch>; a?: Record<string, { p: number; s: number; m: Json[] }> }

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
/** The same JSON text, key order included, told value by value (1.13: it wrote both sides out to compare them). */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  const x = Object.keys(a), y = Object.keys(b);
  return x.length === y.length && x.every((k, i) => k === y[i] && sameJson((a as Obj)[k], (b as Obj)[k]));
}
/** JSON already: as it is; anything the copy would change (undefined, -0, Date, toJSON): the copy. */
const asJson = (v: object): Obj => (jsonExact(v, 0) ? v : JSON.parse(JSON.stringify(v))) as Obj;
/** 1.7.1: an own property, "__proto__" included, in any record of the patch (n and a too) */
const setOwn = <T>(o: Record<string, T>, k: string, v: T) => { Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); };
const put = (o: Obj, k: string, v: Json) => { if (k === "__proto__") Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); else o[k] = v; };

/**
 * What changed from `prev` to `cur` (both plain objects, compared in their JSON form). 1.13: the patch holds `cur`'s own
 * values where they are JSON already, not copies - pack it, or copy it, before changing `cur`.
 */
export function patch(prev: object, cur: object, opts: { deep?: boolean } = {}): Patch {
  return diff(asJson(prev), asJson(cur), opts.deep ? 2 : 0);
}
/** The patch of two JSON objects; `deep` levels of objects and arrays inside get patches of their own when that is smaller. */
function diff(p: Obj, c: Obj, deep: number): Patch {
  const out: Patch = {}, s: Obj = {}, n: Record<string, Patch> = {}, a: NonNullable<Patch["a"]> = {};
  for (const k of Object.keys(c)) {
    const was = p[k]!, now = c[k]!;
    if (Object.hasOwn(p, k) && sameJson(was, now)) continue;
    if (deep > 0 && Object.hasOwn(p, k) && isObj(was) && isObj(now)) {
      const inner = diff(was, now, deep - 1);
      if (JSON.stringify(inner).length < JSON.stringify(now).length) { setOwn(n, k, inner); continue; }
    }
    if (deep > 0 && Object.hasOwn(p, k) && Array.isArray(was) && Array.isArray(now)) {
      let pre = 0; const m = Math.min(was.length, now.length);
      while (pre < m && sameJson(was[pre], now[pre])) pre++;
      let suf = 0; while (suf < m - pre && sameJson(was[was.length - 1 - suf], now[now.length - 1 - suf])) suf++;
      const mid = now.slice(pre, now.length - suf);
      if (pre + suf > 0 && JSON.stringify(mid).length + 16 < JSON.stringify(now).length) { setOwn(a, k, { p: pre, s: suf, m: mid }); continue; }
    }
    put(s, k, now);
  }
  if (Object.keys(n).length) out.n = n;
  if (Object.keys(a).length) out.a = a;
  const d = Object.keys(p).filter((k) => !Object.hasOwn(c, k));
  if (Object.keys(s).length) out.s = s;
  if (d.length) out.d = d;
  const order = Object.keys(c), kept = Object.keys(p).filter((k) => Object.hasOwn(c, k)).concat(Object.keys(c).filter((k) => !Object.hasOwn(p, k)));
  // as JSON lists: joined with a separator, ["a\u0001b"] and ["a", "b"] were one order
  if (JSON.stringify(order) !== JSON.stringify(kept)) out.o = order;
  return out;
}

/**
 * `prev` with the patch applied: the same JSON as the `cur` the patch was made from. A new object, but the values kept
 * from `prev` are `prev`'s own (not copied: a crawl read whole spent half its time copying them); copy the result
 * before changing anything inside it.
 */
export function applyPatch(prev: object, pt: Patch): Obj { return applyAt(prev, pt, 0); }

/** 1.10.2: a patch from elsewhere is checked before it is used: its shape, its order without repeats, 64 levels at most. */
function checkPatch(pt: unknown, depth: number): asserts pt is Patch {
  const bad = (why: string): never => { throw new FormatError("bad patch: " + why); };
  if (depth > 64) bad("nested deeper than 64");
  if (!isObj(pt)) bad("not an object");
  const x = pt as Record<string, unknown>;
  if (x.s !== undefined && !isObj(x.s)) bad("s");
  if (x.n !== undefined && (!isObj(x.n) || !Object.values(x.n).every(isObj))) bad("n");
  if (x.a !== undefined && (!isObj(x.a) || !Object.values(x.a).every(isObj))) bad("a");
  for (const f of ["d", "o"] as const) if (x[f] !== undefined && (!Array.isArray(x[f]) || !(x[f] as unknown[]).every((k) => typeof k === "string"))) bad(f);
  if (Array.isArray(x.o) && new Set(x.o).size !== x.o.length) bad("o repeats a key");
}

function applyAt(prev: object, pt: Patch, depth: number): Obj {
  checkPatch(pt, depth);
  if (!isObj(prev)) throw new FormatError("patch does not fit its record");
  const p = prev as Obj, gone = new Set(pt.d ?? []), s = pt.s ?? {}, n = pt.n ?? {}, a = pt.a ?? {};
  const keys = pt.o ?? Object.keys(p).filter((k) => !gone.has(k)).concat(Object.keys(s).filter((k) => !Object.hasOwn(p, k)));
  const out: Obj = {};
  for (const k of keys) {
    if (Object.hasOwn(s, k)) put(out, k, s[k]!);
    else if (Object.hasOwn(n, k)) { const was = p[k]; if (!isObj(was)) throw new FormatError("patch does not fit its record: " + k); put(out, k, applyAt(was, n[k]!, depth + 1)); }
    else if (Object.hasOwn(a, k)) {
      const was = p[k], x = a[k]!;
      if (!Array.isArray(was) || !Number.isSafeInteger(x.p) || !Number.isSafeInteger(x.s) || x.p < 0 || x.s < 0 || !Array.isArray(x.m) || x.p + x.s > was.length) throw new FormatError("patch does not fit its record: " + k);
      put(out, k, [...was.slice(0, x.p), ...x.m, ...was.slice(was.length - x.s)]);
    }
    else if (Object.hasOwn(p, k) && !gone.has(k)) put(out, k, p[k]!);
    else throw new FormatError("patch does not fit its record: " + k);
  }
  return out;
}

const GROUPS = 8;
const groups = new Map<string, number>();
/** A key's group: the first byte of its SHA-256, cached (a hash a key of every record was most of the digests' time). */
const groupOf = (k: string): number => {
  let g = groups.get(k);
  if (g === undefined) { g = createHash("sha256").update(k).digest()[0]! % GROUPS; if (groups.size < 100_000) groups.set(k, g); }
  return g;
};

/**
 * A short digest of a record for the other side to say what changed: its keys fall in eight groups by name, each group
 * hashed to 4 bytes (44 characters a record). Keys in `volatile` (they change at every fetch: the time, the answer's
 * headers) are left out of the groups and always sent.
 */
export function digests(rec: object, volatile: readonly string[] = []): string {
  // 1.6: each value's JSON is what a copy through JSON would give, without the copy (a key whose value JSON leaves out -
  // undefined, a function - is left out here too)
  const r = rec as Record<string, unknown>, h = Array.from({ length: GROUPS }, () => createHash("sha256"));
  for (const k of Object.keys(r).sort()) {
    if (volatile.includes(k)) continue;
    const j = JSON.stringify(r[k]); if (j === undefined) continue;
    h[groupOf(k)]!.update(k + "\u0000" + j + "\u0000");
  }
  return Buffer.concat(h.map((x) => x.digest().subarray(0, 4))).toString("base64");
}

/**
 * The patch from what the other side holds (`digests` of its earlier record) to `cur`: the key order, the volatile keys,
 * and every key of a group whose digest differs. The other side applies it to its own earlier record with applyPatch.
 */
export function patchByDigests(prevDigest: string, cur: object, volatile: readonly string[] = []): Patch {
  const c = JSON.parse(JSON.stringify(cur)) as Obj, was = Buffer.from(prevDigest, "base64"), now = Buffer.from(digests(c, volatile), "base64");
  const changed = new Set<number>();
  for (let g = 0; g < GROUPS; g++) if (was.length !== now.length || !was.subarray(g * 4, g * 4 + 4).equals(now.subarray(g * 4, g * 4 + 4))) changed.add(g);
  const s: Obj = {};
  for (const k of Object.keys(c)) if (volatile.includes(k) || changed.has(groupOf(k))) put(s, k, c[k]!);
  return Object.keys(s).length ? { s, o: Object.keys(c) } : { o: Object.keys(c) };
}

export const isPatch = (v: unknown): v is Patch => isObj(v) && Object.keys(v).every((k) => k === "s" || k === "d" || k === "o" || k === "n" || k === "a");
