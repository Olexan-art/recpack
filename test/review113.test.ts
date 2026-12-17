// 1.13: an ISO-looking string that is no date, a cut JSON-lines block, batches where every record has its own keys, very
// long hex and base64 strings, the frame checksum, a plain Uint8Array, a missing destination folder, patch and orderBy
// against the way they were counted before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch, archiveFile, archiveFileAsync, CODEC, extractFile, extractFileAsync, FormatError, isTable, makeDictionary, orderBy, pack, packAsync, packTable, packTableAsync, patch, unpack, unpackAsync, unpackTable, unpackTableAsync } from "../src/index.js";

const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), "rp-113-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const pages = gunzipSync(readFileSync(join(import.meta.dirname, "fixtures", "pages-200.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

test("a string in the form of an ISO time that is no date packs as a string", () => {
  for (const s of ["0000-00-00T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "2026-02-30T00:00:00.000Z", "2026-01-01T24:00:00.000Z"]) {
    const recs = [{ at: "2026-01-01T00:00:00.000Z" }, { at: s }];
    for (const codec of [3, 4, 5, 6]) { assert.deepEqual(unpack(pack(recs, { codec })), recs); assert.deepEqual(unpack(pack([{ at: s }], { codec })), [{ at: s }]); }
  }
});

test("a block cut anywhere is a FormatError in every zstd codec, sync and async, and so is one with bytes after it", async () => {
  const recs = Array.from({ length: 60 }, (_, i) => ({ id: i, t: "row " + i * 7 })), dictionary = makeDictionary(recs);
  for (const codec of [CODEC.JSON_ZSTD, CODEC.COLUMNS_ZSTD, CODEC.COLUMNS2_ZSTD, CODEC.COLUMNS2_ZSTD_DICT]) for (const p of [pack(recs, { codec, dictionary }), await packAsync(recs, { codec, dictionary })]) {
    const o = { dictionaries: [dictionary] };
    assert.deepEqual(unpack(p, o), recs);
    for (let n = 0; n < p.bytes.length; n++) assert.throws(() => unpack({ codec, bytes: p.bytes.subarray(0, n) }, o), FormatError, `codec ${codec} cut at ${n}`);
    for (const n of [0, 5, p.bytes.length >> 1, p.bytes.length - 1]) await assert.rejects(unpackAsync({ codec, bytes: p.bytes.subarray(0, n) }, o), FormatError);
    assert.throws(() => unpack({ codec, bytes: Buffer.concat([p.bytes, Buffer.from([0])]) }, o), FormatError);
  }
  for (const codec of [1, 3]) assert.deepEqual(unpack(pack([], { codec })), []); // no records is a whole frame too
});

test("one flipped bit in a block or a table is a FormatError, never other data", async () => {
  const recs = pages.slice(0, 20), cols = { d: Array.from({ length: 3000 }, (_, i) => i % 91), q: Array.from({ length: 3000 }, (_, i) => (i * 37) % 1009) };
  for (const b of [pack(recs), await packAsync(recs)]) for (let i = 0; i < 400; i++) {
    const x = Buffer.from(b.bytes), at = 4 + ((i * 7919) % (x.length - 4)); x[at]! ^= 1 << (i % 8);
    let got: unknown; try { got = unpack({ codec: b.codec, bytes: x }); } catch (e) { assert.ok(e instanceof FormatError); continue; }
    assert.deepEqual(got, recs); // a bit of the header that changes nothing
  }
  for (const b of [packTable(cols), await packTableAsync(cols)]) for (let i = 0; i < 400; i++) {
    const x = Buffer.from(b), at = 120 + ((i * 7919) % (x.length - 120)); x[at]! ^= 1 << (i % 8);
    let got: unknown; try { got = unpackTable(x).cols; } catch (e) { assert.ok(e instanceof FormatError); continue; }
    assert.deepEqual(got, cols);
  }
});

test("records that each have keys of their own pack and unpack in time with their number, not its square", () => {
  const recs = Array.from({ length: 20_000 }, (_, i) => ({ id: i, ["k" + i]: i, ...(i % 3 ? { third: "x" } : {}) }));
  const t = performance.now(), p = pack(recs), back = unpack(p), ms = performance.now() - t;
  assert.deepEqual(back, recs);
  assert.deepEqual(back.map((r) => Object.keys(r as object)), recs.map((r) => Object.keys(r)));
  assert.ok(ms < 6000, `${Math.round(ms)} ms (it took over 20 s)`);
});

test("hex and base64 strings of millions of characters pack; the short forms keep the kind they had", () => {
  const b64 = Buffer.alloc(9_000_000, 7).toString("base64"), hex = Buffer.alloc(6_500_000, 9).toString("hex");
  assert.equal((unpack(pack([{ b64 }]))[0] as { b64: string }).b64, b64);
  assert.equal((unpack(pack([{ hex }]))[0] as { hex: string }).hex, hex);
  for (const s of ["AAAAAAAAAAAAAA==", "AAAAAAAAAAAAAAA=", "AAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAA==", "AAAA=AAAAAAAAAAAAAAA", "abcdef12", "abcdef1", "ABCDEF12"]) assert.deepEqual(unpack(pack([{ s }])), [{ s }]);
});

test("a plain Uint8Array is read in place: unpack, unpackTable, isTable", async () => {
  const recs = [{ a: 1 }, { a: 2 }], p = pack(recs), t = packTable({ a: [1, 2, 3] });
  const plain = (b: Buffer) => { const u = new Uint8Array(b.length + 3); u.set(b, 3); return u.subarray(3); };
  assert.deepEqual(unpack({ codec: p.codec, bytes: plain(p.bytes) }), recs);
  assert.deepEqual(await unpackAsync({ codec: p.codec, bytes: plain(p.bytes) }), recs);
  assert.equal(isTable(plain(t)), true); assert.equal(isTable(plain(p.bytes)), false);
  assert.deepEqual(unpackTable(plain(t)).cols, { a: [1, 2, 3] });
  assert.deepEqual((await unpackTableAsync(plain(t))).cols, { a: [1, 2, 3] });
});

test("a destination folder that is not there leaves no file open", async (t) => {
  const d = tmp(t), src = join(d, "a.txt"), rpa = join(d, "a.rpa"), no = join(d, "none", "x");
  writeFileSync(src, "hello"); archiveFile(src, rpa);
  const next = () => { const fd = openSync(src, "r"); closeSync(fd); return fd; }, before = next();
  for (let i = 0; i < 20; i++) {
    assert.throws(() => archiveFile(src, no)); assert.throws(() => extractFile(rpa, no));
    await assert.rejects(archiveFileAsync(src, no)); await assert.rejects(extractFileAsync(rpa, no));
  }
  assert.ok(next() <= before + 4, "descriptors left open");
});

test("patch: the same patches as on the JSON copies, for pages and for values the copy changes", () => {
  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));
  const edit = (p: Record<string, unknown>, i: number) => { const c = copy(p); c.title = "new " + i; if (i % 2) delete c.h1; if (Array.isArray(c.links)) c.links = (c.links as unknown[]).slice(1); c.added = { i }; return c; };
  for (const deep of [false, true]) for (const [i, p] of pages.entries()) {
    const c = edit(p, i), d = patch(p, c, { deep });
    assert.equal(JSON.stringify(d), JSON.stringify(patch(copy(p), copy(c), { deep })));
    assert.equal(JSON.stringify(applyPatch(p as never, d)), JSON.stringify(c));
  }
  assert.deepEqual(patch({ a: 1, z: 0, n: null }, { a: undefined, z: -0, n: Number.NaN, w: new Date(0) } as object), { s: { w: "1970-01-01T00:00:00.000Z" }, d: ["a"] });
  assert.deepEqual(patch({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }), { s: { a: { y: 2, x: 1 } } }); // key order counts
});

test("orderBy: whole numbers come in the order a stable comparison gives, whatever their range", () => {
  let seed = 7; const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (const [a, b] of [[40, 90], [1, 1], [70_000, 5], [3_000_000, 400]] as const) {
    const n = 4000, cols = { a: Array.from({ length: n }, () => rnd(a)), b: Uint32Array.from({ length: n }, () => rnd(b)) };
    const want = Array.from({ length: n }, (_, i) => i).sort((x, y) => cols.a[x]! - cols.a[y]! || cols.b[x]! - cols.b[y]! || x - y);
    assert.deepEqual(orderBy(cols, ["a", "b"]), want);
  }
  assert.deepEqual(orderBy({ a: [] as number[] }, ["a"]), []);
});
