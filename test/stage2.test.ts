// 1.4: a registry of codecs, application profiles, column batches v2 that name their profile and shared table, async.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPS, decodeColumns, encodeColumns, FormatError, pack, packAsync, registerCodec, unpack, unpackAsync, type Profile } from "../src/index.js";

const recs = [{ url: "https://site.example/", title: "Home", n: 1 }, { url: "https://site.example/a", title: "A", n: 2 }];

test("columns v2 (codecs 5 and 6) read back, and every older codec still does", () => {
  for (const codec of [1, 2, 3, 4, 5, 6]) assert.deepEqual(unpack(pack(recs, { codec })), recs, "codec " + codec);
  assert.ok(CAPS.includes("rp5") && CAPS.includes("rp6"));
});

test("a v2 batch refuses another shared table of the same length (v1 would have swapped the addresses silently)", () => {
  const table = ["https://site.example/", "https://site.example/a"];
  const b = encodeColumns(recs, { table, version: 2 });
  assert.deepEqual(decodeColumns(b, { table }).records, recs);
  const other = ["https://site.example/a", "https://site.example/"];
  assert.throws(() => decodeColumns(b, { table: other }), /shared string table differs/);
  // version 1 cannot tell: the same bytes under the other table give other addresses
  const v1 = encodeColumns(recs, { table });
  assert.notDeepEqual(decodeColumns(v1, { table: other }).records, recs);
});

test("application profiles: ids from 64, passed to the decoder; a different profile under the same id is refused", () => {
  const mine: Profile = { id: 70, first: ["url"], derive: { titleCopy: (r) => r.title }, relDates: [] };
  const withCopy = recs.map((r) => ({ ...r, titleCopy: r.title }));
  const b = encodeColumns(withCopy, { profile: mine, version: 2 });
  assert.throws(() => decodeColumns(b), /unknown profile 70/);
  assert.deepEqual(decodeColumns(b, { profiles: [mine] }).records, withCopy);
  const changed: Profile = { ...mine, derive: { other: (r) => r.title } };
  assert.throws(() => decodeColumns(b, { profiles: [changed] }), (e: unknown) => e instanceof FormatError && /profile 70 differs/.test((e as Error).message));
  assert.throws(() => decodeColumns(b, { profiles: [{ ...mine, id: 5 }] }), RangeError);
});

test("an application codec: a row in the registry, said in CAPS, used by pack and unpack; ids below 64 are the library's", () => {
  registerCodec({ id: 99, available: true, encode: (r) => Buffer.from(JSON.stringify(r)), decode: (raw) => JSON.parse(raw.toString()), compress: (b) => Buffer.from(b).reverse(), decompress: (b) => Buffer.from(b).reverse() });
  assert.ok(CAPS.includes("rp99"));
  assert.deepEqual(unpack(pack(recs, { codec: 99 })), recs);
  assert.throws(() => registerCodec({ id: 7, available: true, encode: () => Buffer.alloc(0), decode: () => [], compress: (b) => b, decompress: (b) => b }), RangeError);
  assert.throws(() => registerCodec({ id: 99, available: true, encode: () => Buffer.alloc(0), decode: () => [], compress: (b) => b, decompress: (b) => b }), /taken/);
});

test("packAsync and unpackAsync give the same as the synchronous ones", async () => {
  for (const codec of [1, 3, 4, 5]) {
    const a = await packAsync(recs, { codec });
    assert.deepEqual(await unpackAsync(a), recs);
    assert.deepEqual(unpack(a), recs);
  }
  await assert.rejects(unpackAsync({ codec: 3, bytes: Buffer.from("not zstd") }), FormatError);
});
