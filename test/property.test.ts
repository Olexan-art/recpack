// Generated records: whatever JSON goes in comes back as the same JSON, through every codec; random bytes are only
// ever a FormatError. Seeded, so a failure names its case and repeats. RECPACK_CASES raises the count (nightly).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPS, FormatError, pack, unpack, unpackTable } from "../src/index.js";

function rng(seed: number) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const DICT = Buffer.from(JSON.stringify({ url: "https://x.test/", title: "a dictionary for the tests" }).repeat(40));
const CASES = Number(process.env.RECPACK_CASES || 2000);

function gen(r: () => number) {
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const chars = ["a", "z", "/", ":", " ", "\u0000", "\n", "é", "ї", "中", "😀", "\ud800", "\udc00", "\"", "\\", " "];
  const str = (): string => { const base = pick(["", "https://x.test/", "http://y.test/a/", "2026-01-01T00:00:00.000Z", "abcdef0123456789", "QUJDREVGR0hJSktMTU5PUA=="]); let s = base; const n = Math.floor(r() * 6); for (let i = 0; i < n; i++) s += pick(chars); return s; };
  const num = (): number => pick([0, -0, 1, -1, 2 ** 52, -(2 ** 52), 2 ** 52 + 1, -(2 ** 52 + 3), Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 2 ** 53 + 2, 0.1, -1e-300, 1e300, Math.floor(r() * 1000), r() * 1e6 - 5e5]);
  const key = (): string => pick(["a", "b", "url", "__proto__", "constructor", "k\ud800", "ключ", "", "title", "x.y"]);
  const val = (d: number): unknown => {
    const k = r();
    if (d > 3 && k < 0.5) return pick([null, true, false, num(), str()]);
    if (k < 0.1) return null; if (k < 0.2) return r() < 0.5; if (k < 0.4) return num(); if (k < 0.65) return str();
    if (k < 0.8) return Array.from({ length: Math.floor(r() * 4) }, () => val(d + 1));
    const o: Record<string, unknown> = {}; for (let i = Math.floor(r() * 4); i > 0; i--) Object.defineProperty(o, key(), { value: val(d + 1), enumerable: true, writable: true, configurable: true }); return o;
  };
  // records of one kind (same keys mostly), as a batch of pages would be
  const keys = Array.from({ length: 1 + Math.floor(r() * 5) }, key);
  return Array.from({ length: 1 + Math.floor(r() * 6) }, () => { const o: Record<string, unknown> = {}; for (const k of keys) if (r() < 0.85) Object.defineProperty(o, k, { value: val(0), enumerable: true, writable: true, configurable: true }); return o; });
}

test(`${CASES} generated batches come back as the same JSON through every codec`, () => {
  const codecs = CAPS.map((c) => Number(c.slice(2)));
  for (let i = 0; i < CASES; i++) {
    const recs = gen(rng(i)), want = JSON.stringify(recs);
    for (const codec of codecs) assert.equal(JSON.stringify(unpack(pack(recs, { codec, dictionary: DICT }), { dictionaries: [DICT] })), want, `case ${i}, codec ${codec}`);
  }
});

test("random and mutated bytes: only ever a FormatError", () => {
  const r = rng(99);
  const sample = pack(gen(rng(7)).concat(gen(rng(8))), { codec: 3 });
  for (let i = 0; i < CASES; i++) {
    const b = Buffer.from(sample.bytes);
    for (let k = 0; k < 1 + Math.floor(r() * 4); k++) b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
    const junk = Buffer.from(Array.from({ length: Math.floor(r() * 64) }, () => Math.floor(r() * 256)));
    for (const [codec, bytes] of [[3, b], [1, junk], [3, junk], [4, junk]] as const) {
      try { unpack({ codec, bytes }); } catch (e) { assert.ok(e instanceof FormatError, `case ${i} codec ${codec}: ${(e as Error).name}: ${(e as Error).message}`); }
    }
    try { unpackTable(Buffer.concat([Buffer.from("RPT1"), junk])); } catch (e) { assert.ok(e instanceof FormatError, `table case ${i}: ${(e as Error).name}: ${(e as Error).message}`); }
  }
});
