// 1.12: the speed-ups give the same bytes - records already JSON are not copied (and anything the copy would change still
// is), a frozen table's map is made once, archiveFileAsync reads each byte once with the same cuts, pack's level.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { archiveFile, archiveFileAsync, archiveInfo, encodeColumns, extractFileAsync, makeDictionary, pack, packAsync, unpack } from "../src/index.js";

const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), "rp-112-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const pages = gunzipSync(readFileSync(join(import.meta.dirname, "fixtures", "pages-200.jsonl.gz"))).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
/** What encodeColumns wrote before 1.12: always on the JSON copy. */
const viaCopy = (r: unknown[], o: { version?: 1 | 2; table?: string[] } = {}) => encodeColumns(JSON.parse(JSON.stringify(r)), { ...o, normalized: true });

class Point { constructor(public x: number, public y: number) {} }
const inherited = Object.create({ hidden: 1 }); inherited.own = 2;
const nullProto = Object.assign(Object.create(null), { a: 1, b: [1, 2] });
const sparse: unknown[] = [1]; sparse[2] = 3; // a hole at 1

test("records already JSON are packed as they are, and give the bytes the copy gave; anything the copy changes still goes through it", () => {
  for (let i = 0; i < pages.length; i += 50) for (const version of [1, 2] as const) assert.deepEqual(encodeColumns(pages.slice(i, i + 50), { version }), viaCopy(pages.slice(i, i + 50), { version }));
  const tricky: unknown[][] = [
    [{ z: -0, n: Number.NaN, i: Number.POSITIVE_INFINITY, m: Number.NEGATIVE_INFINITY }],
    [{ u: undefined, f: () => 1, s: Symbol("x"), keep: 1 }],
    [{ list: [undefined, () => 1, Symbol("y"), 2] }],
    [{ sparse }],
    [{ when: new Date(0), p: new Point(1, 2), m: new Map([[1, 2]]), set: new Set([1]) }],
    [{ t: { toJSON: () => ({ flat: true }) } }, { arr: Object.assign([1, 2], { toJSON: () => "arr" }) }],
    [{ hidden: Object.defineProperty({ a: 1 }, "toJSON", { value: () => "hidden toJSON", enumerable: false }) }],
    [inherited, { n: nullProto }],
    [{ lone: "\ud800x", key: { "a\udc00": 1 } }],
    [{ deep: { a: { b: { c: [[[{ d: -0 }]]] } } } }],
    [{ big: 2 ** 60, neg: -1e-300, s: "", e: [], o: {} }],
  ];
  for (const r of tricky) assert.deepEqual(encodeColumns(r), viaCopy(r), JSON.stringify(r, (_k, v) => (typeof v === "symbol" ? String(v) : v)));
  assert.throws(() => encodeColumns([{ b: 1n }]), TypeError, "a BigInt still throws as before");
  const cyc: Record<string, unknown> = { a: 1 }; cyc.self = cyc;
  assert.throws(() => encodeColumns([cyc]), TypeError, "a cycle still throws as before");
});

test("a frozen table's map is made once and gives the bytes a fresh one gives; a table that can change is mapped every time", () => {
  const urls = pages.map((p) => String(p.url ?? p.u ?? JSON.stringify(p).slice(0, 40)));
  const frozen = Object.freeze([...urls, "x", "x"]) as string[], live = [...urls, "x", "x"];
  const batch = pages.slice(0, 30);
  const a = encodeColumns(batch, { version: 2, table: frozen }), b = encodeColumns(batch, { version: 2, table: frozen });
  assert.deepEqual(a, b); assert.deepEqual(a, encodeColumns(batch, { version: 2, table: live }));
  const fresh = "https://example.com/added/later/page", r = [{ url: fresh, links: [fresh, live[1]] }];
  encodeColumns(r, { version: 2, table: live });
  live.push(fresh); live[1] = "https://example.com/changed/in/place";
  assert.deepEqual(encodeColumns(r, { version: 2, table: live }), encodeColumns(r, { version: 2, table: [...live] }), "the strings as they are now");
});

test("archiveFileAsync with content-defined chunks reads each byte once and cuts where archiveFile cuts", async (t) => {
  const d = tmp(t);
  const probe = await open(join(import.meta.dirname, "fixtures", "pages-200.jsonl.gz"), "r"), proto = Object.getPrototypeOf(probe) as { read: (...a: unknown[]) => Promise<{ bytesRead: number }> }; await probe.close();
  const realRead = proto.read; let read = 0;
  proto.read = async function (this: unknown, ...a: unknown[]) { const x = await realRead.apply(this, a); read += x.bytesRead; return x; };
  t.after(() => { proto.read = realRead; });
  for (const [size, cdc] of [[3 * 1024 * 1024 + 11, 1 << 14], [5 * 1024 * 1024, 1 << 16], [700_000, 1 << 18], [10, 1 << 14], [0, 1 << 14]] as const) {
    const src = join(d, `f${size}.bin`); writeFileSync(src, randomBytes(size));
    archiveFile(src, join(d, "s.rpa"), { cdc });
    read = 0; await archiveFileAsync(src, join(d, "a.rpa"), { cdc });
    assert.equal(read, size, `read ${read} bytes of a ${size}-byte file`);
    const cuts = (f: string) => archiveInfo(f).chunks.map((c) => [c.raw, c.sha256]);
    assert.deepEqual(cuts(join(d, "a.rpa")), cuts(join(d, "s.rpa")), `${size} bytes, cdc ${cdc}`);
    assert.equal(archiveInfo(join(d, "a.rpa")).sha256, archiveInfo(join(d, "s.rpa")).sha256);
    await extractFileAsync(join(d, "a.rpa"), join(d, "back.bin"), { overwrite: true });
    assert.deepEqual(readFileSync(join(d, "back.bin")), readFileSync(src));
  }
});

test("pack's level: faster levels unpack the same; a level out of range is a RangeError", async () => {
  const batch = pages.slice(0, 50);
  for (const codec of [1, 3, 5] as const) for (const level of [1, 3, 19]) assert.deepEqual(unpack(pack(batch, { codec, level })), batch);
  for (const codec of [2, 4, 6] as const) for (const level of [0, 11]) assert.deepEqual(unpack(pack(batch, { codec, level })), batch);
  assert.deepEqual(unpack(await packAsync(batch, { codec: 5, level: 1 })), batch);
  assert.ok(pack(batch, { codec: 5, level: 1 }).bytes.length > pack(batch, { codec: 5, level: 19 }).bytes.length, "the level is used");
  assert.deepEqual(pack(batch, { codec: 5 }).bytes, pack(batch, { codec: 5, level: 9 }).bytes, "9 is the default");
  const dict = makeDictionary(pages.slice(50, 150));
  assert.deepEqual(unpack(pack(batch, { codec: 7, dictionary: dict, level: 3 }), { dictionaries: [dict] }), batch);
  for (const [codec, level] of [[5, 0], [5, 20], [5, 1.5], [2, 12], [2, -1], [5, Number.NaN]] as const) assert.throws(() => pack(batch, { codec, level }), RangeError, `codec ${codec} level ${level}`);
});
