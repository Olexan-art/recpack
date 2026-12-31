import { test } from "node:test";
import assert from "node:assert/strict";
import { CODEC, pack, unpack } from "../src/index.js";

// 1.15.2: the shortcuts of the column layout, each where it could go wrong
const back = (recs: unknown[]) => {
  for (const o of [{}, { small: true }, { codec: CODEC.COLUMNS2_ZSTD }]) assert.equal(JSON.stringify(unpack(pack(recs, o))), JSON.stringify(recs));
};

test("records whose keys repeat, differ and change their order", () => {
  back([{ a: 1, b: 2 }, { a: 3, b: 4 }, { b: 5, a: 6 }, { a: 7 }, {}, { a: 8, b: 9 }, { a: 1, b: 2, c: 3 }]);
  back([{ x: { p: 1, q: 2 } }, { x: { q: 1, p: 2 } }, { x: { p: 3 } }, { x: { 2: "b", 1: "a", z: 0 } }]);
  back([JSON.parse('{"__proto__": 1, "a": 2}'), JSON.parse('{"a": 2, "__proto__": 1}')]);
});

test("derived fields and relative dates inside objects, present in some records only", () => {
  const rec = (i: number) => ({
    url: `https://a.example/${i}`, title: `T${i}`, crawledAt: "2026-01-02T03:04:05.000Z",
    ...(i % 3 ? { headers: { server: "x", date: "Fri, 02 Jan 2026 03:04:06 GMT" } } : {}),
    ...(i % 2 ? { social: { ogTitle: `T${i}`, ogUrl: i % 4 === 1 ? null : `https://a.example/${i}` } } : { social: null }),
    finalUrl: `https://a.example/${i % 5 ? i : 0}`,
  });
  back(Array.from({ length: 60 }, (_, i) => rec(i)));
});

test("lone surrogates in values and keys", () => {
  back([{ a: "\ud800" }, { a: "ok" }]);
  back([{ "\udc00": 1 }]);
  back([{ a: { "\ud800x": 1 } }]);
  back([{ a: "\ud83d\ude00" }]);
});

test("integer columns around the size where layouts are tried", () => {
  for (const n of [31, 32, 33, 512, 513]) for (const f of [(i: number) => i, (i: number) => 1.7e12 + i * 1000, (i: number) => (i * 7919) % 1000, () => 5, (i: number) => (i % 2 ? -(2 ** 52) : 2 ** 52)])
    back(Array.from({ length: n }, (_, i) => ({ v: f(i) })));
});

test("nesting: 64 levels pack, 65 are refused", () => {
  const nest = (d: number) => { let v: unknown = 1; for (let i = 0; i < d; i++) v = i % 2 ? [v] : { k: v }; return { r: v }; };
  back([nest(63)]);
  assert.throws(() => pack([nest(64)]), RangeError);
  assert.throws(() => pack([nest(64)], { normalized: true }), RangeError);
});
