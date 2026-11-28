// Tables of columns (1.2): exact round trips for every kind, sorted keys as deltas, and broken files refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FormatError, isTable, orderBy, packTable, reorder, unpackTable } from "../src/index.js";

test("every kind comes back exactly: integers, decimals, doubles, strings with and without a dictionary", () => {
  const n = 5000;
  const cols = {
    p: Array.from({ length: n }, (_, k) => Math.floor(k / 7)),
    d: Array.from({ length: n }, (_, k) => k % 7),
    neg: Array.from({ length: n }, (_, k) => (k % 3) - 1),
    pos: Array.from({ length: n }, (_, k) => Math.round((1 + (k % 90) / 3) * 10) / 10),
    ctr: Array.from({ length: n }, (_, k) => k / 7),
    big: Array.from({ length: n }, (_, k) => Number.MAX_SAFE_INTEGER - k),
    page: Array.from({ length: n }, (_, k) => "/p/" + (k % 40)),
    query: Array.from({ length: n }, (_, k) => "запит " + k + (k % 2 ? "\n\u0000" : "")),
  };
  const buf = packTable(cols, { delta: ["p", "d"], extra: { v: 1, property: "sc-domain:example.test" } });
  assert.ok(isTable(buf));
  const back = unpackTable(buf);
  assert.equal(back.rows, n);
  assert.deepEqual(back.extra, { v: 1, property: "sc-domain:example.test" });
  for (const [k, v] of Object.entries(cols)) assert.deepEqual(back.cols[k], v, k);
});

test("an empty table and a table of one row", () => {
  assert.equal(unpackTable(packTable({ a: [], b: [] })).rows, 0);
  assert.deepEqual(unpackTable(packTable({ a: [-0.5], s: ["x"] })).cols, { a: [-0.5], s: ["x"] });
});

test("columns of different lengths and mixed types are refused when packing", () => {
  assert.throws(() => packTable({ a: [1, 2], b: [1] }), RangeError);
  assert.throws(() => packTable({ a: ["x", 1 as unknown as string] }), TypeError);
});

test("sorting by a key: rows of a key together, and the order kept for equal keys", () => {
  const t = { p: [2, 1, 2, 1], d: [5, 3, 1, 3], c: [10, 20, 30, 40] };
  const s = reorder(t, orderBy(t, ["p", "d"]));
  assert.deepEqual(s, { p: [1, 1, 2, 2], d: [3, 3, 1, 5], c: [20, 40, 30, 10] });
});

test("broken files: not a table, truncated, a flipped byte, trailing bytes", () => {
  const buf = packTable({ a: Array.from({ length: 1000 }, (_, k) => k), s: Array.from({ length: 1000 }, (_, k) => "s" + (k % 9)) }, { delta: ["a"] });
  assert.throws(() => unpackTable(Buffer.from("{}")), FormatError);
  assert.throws(() => unpackTable(buf.subarray(0, buf.length - 3)), FormatError);
  assert.throws(() => unpackTable(Buffer.concat([buf, Buffer.from([0])])), FormatError);
  let refused = 0;
  for (let k = 4; k < buf.length; k += 7) { const b = Buffer.from(buf); b[k] ^= 0x5a; try { unpackTable(b); } catch (e) { if (e instanceof FormatError) refused++; else throw e; } }
  assert.ok(refused > 0);
  assert.throws(() => unpackTable(buf, 10), FormatError, "over the row cap");
});

test("ragged: columns of their own lengths in one table (rows, a list of names, daily totals)", () => {
  const t = { p: [0, 1, 1, 0], c: [3, 4, 5, 6], pages: ["/a", "/b"], siteC: [1, 2, 3, 4, 5, 6, 7], empty: [] as number[] };
  const back = unpackTable(packTable(t, { ragged: true, delta: ["p"] }));
  assert.deepEqual(back.cols, t);
  assert.equal(back.rows, 4);
});

test("the edges of exactness: ±2^52, ±(2^52+1), the safe-integer limits, big differences, lone surrogates", () => {
  const big = [0, -0, 1, -1, 2 ** 52, -(2 ** 52), 2 ** 52 + 1, -(2 ** 52 + 1), -(2 ** 52 + 3), Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0.5, -0.25];
  const steps = [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0, Number.MIN_SAFE_INTEGER];
  const s = ["\ud800", "a\udc00b", "ok", "\ud83d\ude00", "\ud800"];
  const back = unpackTable(packTable({ big, steps, s, d: ["\ud800", "\ud800", "\ud800", "x", "\ud800"] }, { ragged: true, delta: ["steps"] })).cols;
  assert.ok((back.big as Array<number | null>).every((x, k) => Object.is(x, big[k])), "every value, -0 included");
  assert.deepEqual(back.steps, steps);
  assert.deepEqual(back.s, s);
  assert.deepEqual(back.d, ["\ud800", "\ud800", "\ud800", "x", "\ud800"]);
});

test("1.8: booleans, and nulls among numbers, strings, decimals, doubles and booleans, come back exactly", () => {
  const t = {
    ok: [true, false, true, true, false],
    n: [1, null, 3, null, 5],
    s: ["a", null, "b", "a", null],
    d: [1.5, 2.25, null, 0.5, null],
    f: [Math.PI, null, -0, null, 1e300],
    b: [null, true, null, false, true],
    none: [null, null, null, null, null],
  };
  const back = unpackTable(packTable(t)).cols as Record<string, unknown[]>;
  for (const [k, v] of Object.entries(t)) assert.ok(v.every((x, i) => Object.is(x, back[k]![i])), k + ": " + JSON.stringify(back[k]));
});

test("1.9: typed - number columns without nulls come back as Float64Array with the same values", () => {
  const t = { i: [1, 2, 3, -4], d: [0.5, 1.25, 2, 3], f: [Math.PI, 1e300, -0, 2], n: [1, null, 3, 4], s: ["a", "b", "c", "d"] };
  const back = unpackTable(packTable(t), { typed: true }).cols as Record<string, ArrayLike<unknown>>;
  for (const k of ["i", "d", "f"]) { assert.ok(back[k] instanceof Float64Array, k); assert.ok(Array.from(back[k]!).every((x, j) => Object.is(x, (t as any)[k][j])), k); }
  assert.ok(Array.isArray(back.n) && Array.isArray(back.s), "nulls and strings stay arrays");
});
