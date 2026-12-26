// 1.14: dictionaries where Node ignores them (22.15-22.18, 23.8-23.11, 24.0-24.5), and default limits that follow the
// size of the block or table: a few bytes cannot ask for gigabytes, real data reads with a wide margin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, zstdCompressSync } from "node:zlib";
import * as R from "../src/index.js";
import { Writer } from "../src/bytes.js";

const { decodeColumns, FormatError, pack, packTable, unpack, unpackAsync, unpackTable, unpackTableAsync } = R;
const here = import.meta.dirname, fixture = (n: string) => join(here, "fixtures", n);
const is = (code: string, re: RegExp) => (e: unknown) => e instanceof FormatError && (e as { code?: string }).code === code && re.test((e as Error).message);

// ---------- dictionaries ----------
const C7 = JSON.parse(readFileSync(fixture("codec7.json"), "utf8")) as { dictionary: string; records: unknown[]; used: string; ignored: string };
const dictionary = Buffer.from(C7.dictionary, "base64");

test("codec 7 where Node ignores dictionaries: packs as codec 5, says so in CAPS, reads what it can and names the reason when it cannot", async () => {
  const args = ["--import", "tsx", "--import", pathToFileURL(fixture("no-dictionary.mjs")).href, fixture("no-dictionary-run.ts")];
  const out = JSON.parse(await new Promise<string>((ok, no) => execFile(process.execPath, args, { cwd: join(here, ".."), timeout: 60_000 }, (e, so, se) => (e ? no(new Error(e.message + se)) : ok(so)))));
  assert.equal(out.has, false);
  assert.equal(out.says7, false, "a peer is not told to send blocks this Node cannot read");
  assert.equal(out.best, 5);
  assert.deepEqual(out.codecs, [5, 5]);
  assert.deepEqual(out.readMine, ["same", "same"]);
  assert.deepEqual(out.ignored, ["same", "same"], "a block an older recpack wrote on such a Node");
  for (const u of out.used) { assert.equal(u[0], "FormatError"); assert.equal(u[1], "dictionary_unsupported"); assert.match(u[2], /22\.19, 24\.6 or later/); }
  assert.match(out.noDictionary[2], /needs a dictionary/);
  // and this Node reads what that one wrote, without any dictionary
  for (const [i, b] of out.blocks.entries()) assert.deepEqual(unpack({ codec: out.codecs[i], bytes: Buffer.from(b, "base64") }), C7.records);
});

test("codec 7 on this Node: what CAPS says is what happens, and blocks written on either kind of Node are read or refused by name", async () => {
  const p = pack(C7.records, { codec: 7, dictionary }), o = { dictionaries: [dictionary] };
  assert.equal(R.CAPS.includes("rp7"), R.HAS_ZSTD_DICTIONARY);
  assert.equal(p.codec, R.HAS_ZSTD_DICTIONARY ? 7 : 5);
  assert.deepEqual(unpack(p, o), C7.records);
  const used = { codec: 7, bytes: Buffer.from(C7.used, "base64") }, ignored = { codec: 7, bytes: Buffer.from(C7.ignored, "base64") };
  assert.deepEqual(unpack(ignored, o), C7.records);
  if (R.HAS_ZSTD_DICTIONARY) { assert.deepEqual(unpack(used, o), C7.records); assert.deepEqual(await unpackAsync(used, o), C7.records); }
  else assert.throws(() => unpack(used, o), is("dictionary_unsupported", /22\.19/));
  assert.throws(() => unpack(used), is("unknown_dictionary", /unknown dictionary/));
});

// ---------- limits ----------
/** A column batch of n records without a key: about ten bytes, whatever n is. */
function empties(n: number): Buffer {
  const w = new Writer(); w.u8(0x52); w.u8(0x50); w.u8(1);
  for (const v of [0, n, 0, 0, 1, 0]) w.vu(v); // profile, records, shared table, new strings, one shape, no keys
  return w.out();
}
/** Refused, and before the records are made: they would take hundreds of MB. */
async function refused(run: () => unknown, code: string, re: RegExp) {
  const before = process.memoryUsage().heapUsed;
  await assert.rejects(async () => { await run(); }, is(code, re));
  assert.ok(process.memoryUsage().heapUsed - before < 50e6, "nothing of the size asked for was made");
}

test("a small block cannot make millions of values by default: refused before they are made, maxValues lifts it", async () => {
  const lines = { codec: 1, bytes: zstdCompressSync(Buffer.from("{}\n".repeat(9_900_000) + "{}")) };
  const columns = { codec: 3, bytes: zstdCompressSync(empties(19_900_000)) };
  assert.ok(lines.bytes.length < 3000 && columns.bytes.length < 50);
  for (const b of [lines, columns]) for (const f of [unpack, unpackAsync]) await refused(() => f(b), "too_many_values", /maxValues \(2\d{6}\)/);
  await refused(() => decodeColumns(empties(19_900_000)), "too_many_values", /maxValues/);
  assert.equal(unpack({ codec: 3, bytes: zstdCompressSync(empties(2_500_000)) }, { maxValues: 3_000_000 }).length, 2_500_000);
  assert.equal(unpack({ codec: 3, bytes: zstdCompressSync(empties(1_900_000)) }).length, 1_900_000, "2 million are free");
});

test("a small table cannot make hundreds of millions of cells by default; maxCells or maxRows lifts it", async () => {
  const bools = (rows: number) => {
    const w = new Writer(), col = zstdCompressSync(Buffer.alloc((rows + 7) >> 3));
    w.raw(Buffer.from("RPT1")); w.bytes(Buffer.from(JSON.stringify({ rows, cols: [{ name: "a", kind: "bool" }, { name: "b", kind: "bool" }] }))); w.bytes(col); w.bytes(col);
    return w.out();
  };
  const big = bools(90_000_000); assert.ok(big.length < 1500);
  for (const f of [unpackTable, unpackTableAsync]) await refused(() => f(big), "too_many_cells", /180000000 cells, more than maxCells \(200\d{5}\)/);
  const some = bools(11_000_000);
  assert.throws(() => unpackTable(some), is("too_many_cells", /maxCells/));
  assert.equal(unpackTable(some, { maxCells: 22_000_000, typed: true }).rows, 11_000_000);
  assert.equal(unpackTable(some, { maxRows: 11_000_000, columns: ["a"] }).rows, 11_000_000);
  assert.equal(unpackTable(bools(9_000_000), { typed: true }).rows, 9_000_000);
});

test("past maxBytes the error says so (async too), apart from a broken block", async () => {
  const p = pack([{ a: "x".repeat(200_000) }]), t = packTable({ s: ["x".repeat(200_000)] });
  for (const f of [unpack, unpackAsync]) {
    await assert.rejects(async () => f(p, { maxBytes: 1000 }), is("too_large", /maxBytes \(1000\)/));
    await assert.rejects(async () => f({ codec: 3, bytes: Buffer.from("not zstd") }), (e) => e instanceof FormatError && e.code === undefined);
  }
  for (const f of [unpackTable, unpackTableAsync]) for (const o of [{ maxBytes: 1000 }, { maxTotalBytes: 1000 }]) await assert.rejects(async () => f(t, o), is("too_large", /maxBytes|maxTotalBytes/));
});

test("real data stays far inside the default limits: crawled pages, long regular logs, a large table", () => {
  const pages = gunzipSync(readFileSync(fixture("pages-200.jsonl.gz"))).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { url: string });
  for (const codec of [1, 3, 5]) {
    const b = pack(pages.slice(0, 50), { codec }); // a crawl store's block: 50 pages
    assert.equal(unpack(b, { maxValues: Math.floor(R.defaultMaxValues(b.bytes.length) / 80) }).length, 50, "80 times over");
  }
  const many = Array.from({ length: 5000 }, (_, i) => ({ ...pages[i % 200]!, url: `${pages[i % 200]!.url}?p=${i}` }));
  assert.equal(unpack(pack(many, { normalized: true })).length, 5000);
  // the hardest honest case: every row follows from the one before, so 200 000 of them pack to a few hundred bytes
  const beat = Array.from({ length: 200_000 }, (_, i) => ({ t: new Date(1.7e12 + i * 60_000).toISOString(), ok: true, code: 200, host: "a", err: null }));
  for (const codec of [1, 3]) assert.equal(unpack(pack(beat, { codec })).length, 200_000);
  const n = 2_300_000, col = (f: (i: number) => number) => Float64Array.from({ length: n }, (_, i) => f(i));
  const t = packTable({ p: col((i) => Math.floor(i / 16)), d: col((i) => i % 16), c: col((i) => (i * 7919) % 5), i: col((i) => (i * 104729) % 997), q: col((i) => ((i * 31) % 1000) / 10) }, { delta: ["p", "d"], level: 3 });
  assert.equal(unpackTable(t, { typed: true }).rows, n);
});
