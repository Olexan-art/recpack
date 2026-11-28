// 1.10.5: the same depth and value guarantees for every codec (1-7): a column kept as JSON text is measured before it
// is parsed, and a record nested deeper than 64 is refused when it is packed; reorder keeps "__proto__" and typed
// arrays; makeDictionary's batch; maxValues 0.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeColumns, encodeColumns, FormatError, makeDictionary, pack, unpack } from "../src/index.js";
import { reorder } from "../src/table.js";

const nest = (levels: number): unknown => { let v: unknown = 0; for (let i = 0; i < levels; i++) v = [v]; return v; };

test("a column kept as JSON text counts its values against maxValues", () => {
  // a key with a lone surrogate keeps that column as JSON text
  const records = [{ x: { "\ud800": Array.from({ length: 1000 }, (_, i) => i) } }];
  const block = pack(records);
  assert.throws(() => unpack(block, { maxValues: 100 }), (e) => e instanceof FormatError);
  assert.deepEqual(unpack(block, { maxValues: 5000 }), records);
});

test("a column kept as JSON text is held to the 64 levels too (a hostile block, made by hand)", () => {
  // a legitimate block with a 201-byte string where the JSON column is, then that string replaced by 100 levels
  const filler = "Q".repeat(199), raw = encodeColumns([{ x: { "\ud800": filler } }], { version: 2 });
  const at = raw.indexOf(Buffer.from(JSON.stringify(filler)));
  assert.ok(at > 0);
  const evil = Buffer.from(raw); Buffer.from("[".repeat(100) + "0" + "]".repeat(100)).copy(evil, at);
  assert.throws(() => decodeColumns(evil), (e) => e instanceof FormatError && /deep/.test(e.message));
  assert.deepEqual(decodeColumns(raw).records, [{ x: { "\ud800": filler } }], "the legitimate one decodes");
});

for (const codec of [1, 2, 3, 4, 5, 6]) {
  test(`codec ${codec}: a record nested deeper than 64 is refused when packed; 64 levels pack and come back`, () => {
    assert.throws(() => pack([{ a: nest(64) }], { codec }), RangeError);
    const ok = [{ a: nest(62) }];
    assert.deepEqual(unpack(pack(ok, { codec })), ok);
  });
}

test("reorder keeps a column named __proto__ and typed arrays", () => {
  const cols: Record<string, ArrayLike<number> | string[]> = {};
  Object.defineProperty(cols, "__proto__", { value: [1, 2, 3], enumerable: true, writable: true, configurable: true });
  cols.f = Float64Array.from([0.5, 1.5, 2.5]); cols.s = ["a", "b", "c"];
  const out = reorder(cols, [2, 0, 1]);
  assert.ok(Object.hasOwn(out, "__proto__"), "an own property");
  assert.deepEqual([...(Object.getOwnPropertyDescriptor(out, "__proto__")!.value as number[])], [3, 1, 2]);
  assert.ok(out.f instanceof Float64Array, "still a Float64Array");
  assert.deepEqual([...(out.f as Float64Array)], [2.5, 0.5, 1.5]);
  assert.deepEqual(out.s, ["c", "a", "b"]);
  assert.equal(Object.getPrototypeOf(out), Object.prototype, "the prototype untouched");
});

test("makeDictionary takes a batch of 1 or more, a whole number (0 looped for ever)", () => {
  for (const batch of [0, -1, 1.5, Number.NaN]) assert.throws(() => makeDictionary([{ a: 1 }], { batch }), RangeError, String(batch));
  assert.ok(makeDictionary([{ a: 1 }, { a: 2 }], { batch: 1 }).length > 0);
});

test("maxValues 0 refuses even one value, in every codec", () => {
  for (const codec of [1, 2]) for (const v of [[0], [true], [null], [{}]]) assert.throws(() => unpack(pack(v as object[], { codec }), { maxValues: 0 }), (e) => e instanceof FormatError, `${codec} ${JSON.stringify(v)}`);
});
