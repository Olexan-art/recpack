// 1.10.2: a block cannot make more values than maxValues allows (a column of one repeated string cost a few bytes for
// any number of rows), a hostile patch is a FormatError, a number column holds numbers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, FormatError, pack, patch, unpack } from "../src/index.js";

test("every value a column makes counts against maxValues: 2000 records x 50 equal strings is 100,000 values", () => {
  const rec: Record<string, string> = {}; for (let k = 0; k < 50; k++) rec["f" + k] = "x";
  const records = Array.from({ length: 2000 }, () => ({ ...rec }));
  const block = pack(records);
  assert.ok(block.bytes.length < 2000, `a small block: ${block.bytes.length} bytes`);
  assert.throws(() => unpack(block, { maxValues: 50_000 }), (e) => e instanceof FormatError);
  assert.equal(JSON.stringify(unpack(block, { maxValues: 200_000 })), JSON.stringify(records), "within the budget it comes back exact");
});

test("a hostile patch is a FormatError: wrong shapes, repeated order, 65 levels", () => {
  const prev = { a: { b: 1 }, list: [1, 2, 3] };
  const bad: unknown[] = [null, 5, { s: 3 }, { n: { a: 7 } }, { d: "a" }, { o: ["a", "a"] }, { o: [1] }, { a: { list: 9 } }];
  for (const b of bad) assert.throws(() => applyPatch(prev, b as never), (e) => e instanceof FormatError, JSON.stringify(b));
  let deep: Record<string, unknown> = {}; const root = deep;
  for (let i = 0; i < 65; i++) { const nx = {}; deep.n = { k: nx }; deep = nx; }
  let rec: Record<string, unknown> = {}; const rroot = rec; for (let i = 0; i < 66; i++) { const nx = {}; rec.k = nx; rec = nx; }
  assert.throws(() => applyPatch(rroot, root as never), (e) => e instanceof FormatError && /deeper than 64/.test(e.message));
  const cur = { a: { b: 2 }, list: [1, 2, 3, 4] };
  assert.deepEqual(applyPatch(prev, patch(prev, cur, { deep: true })), cur, "a real patch still applies");
});
