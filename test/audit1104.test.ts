// 1.10.4: the JSON-lines codecs (1, 2) keep maxValues and the 64-level limit, as the column codecs do - checked on the
// bytes before anything is parsed, so a hostile block cannot make the values before it is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { FormatError, pack, unpack, unpackAsync } from "../src/index.js";
const require = createRequire(import.meta.url);

for (const codec of [1, 2]) {
  test(`codec ${codec}: maxValues counts records and the values inside them`, async () => {
    assert.throws(() => unpack(pack([{ a: 1 }, { a: 2 }], { codec }), { maxValues: 1 }), (e) => e instanceof FormatError);
    assert.throws(() => unpack(pack([{ list: [1, 2, 3, 4, 5, 6, 7, 8] }], { codec }), { maxValues: 5 }), (e) => e instanceof FormatError);
    await assert.rejects(unpackAsync(pack([{ a: 1 }, { a: 2 }], { codec }), { maxValues: 1 }), (e) => e instanceof FormatError);
    const ok = [{ a: 1, s: "x,y,[z]{" }, { b: [1, 2] }];
    assert.deepEqual(unpack(pack(ok, { codec }), { maxValues: 100 }), ok, "within the limit, exact (brackets inside strings do not count)");
  });
  test(`codec ${codec}: nesting deeper than 64 is a FormatError`, () => {
    let deep: unknown = 1; for (let i = 0; i < 65; i++) deep = { k: deep };
    // 1.10.5: pack refuses such a record, so the block is made by hand (a hostile writer's)
    const zlib = require("node:zlib") as typeof import("node:zlib");
    const text = Buffer.from(JSON.stringify(deep));
    const bytes = codec === 1 ? zlib.zstdCompressSync(text) : zlib.brotliCompressSync(text);
    assert.throws(() => unpack({ codec, bytes }), (e) => e instanceof FormatError && /deep/.test(e.message));
    assert.throws(() => pack([deep as object], { codec }), RangeError);
    let ok: unknown = 1; for (let i = 0; i < 63; i++) ok = [ok];
    assert.deepEqual(unpack(pack([{ ok }], { codec })), [{ ok }]);
  });
}

test("a block of 64 MB of tiny values, a few KB packed, is refused before it is parsed", () => {
  const raw = "0\n".repeat(30_000_000).slice(0, -1);
  const block = { codec: 1, bytes: (require("node:zlib") as typeof import("node:zlib")).zstdCompressSync(Buffer.from(raw)) };
  assert.ok(block.bytes.length < 100_000, `${block.bytes.length} bytes`);
  const t0 = Date.now();
  assert.throws(() => unpack(block), (e) => e instanceof FormatError);
  assert.ok(Date.now() - t0 < 5000);
});
