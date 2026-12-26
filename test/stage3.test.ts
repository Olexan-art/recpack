// 1.6: async tables and archives (the same bytes), reading only some columns, a total budget, normalized records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { HAS_ZSTD_DICTIONARY, applyPatch, archiveFile, archiveFileAsync, extractFile, extractFileAsync, FormatError, makeDictionary, patch, pack, registerDictionary, packTable, packTableAsync, unpack, unpackTable, unpackTableAsync } from "../src/index.js";

const cols = { p: Array.from({ length: 50_000 }, (_, k) => k >> 3), c: Array.from({ length: 50_000 }, (_, k) => k % 97), u: Array.from({ length: 50_000 }, (_, k) => "/page/" + (k % 3000)) };

test("packTableAsync and packTable hold the same columns (an async zstd frame omits the content size, so bytes may differ)", async () => {
  const a = packTable(cols, { delta: ["p"] }), b = await packTableAsync(cols, { delta: ["p"] });
  assert.deepEqual(unpackTable(b).cols, unpackTable(a).cols);
  assert.deepEqual((await unpackTableAsync(a)).cols, unpackTable(a).cols);
});

test("only the columns asked for are read; a total budget over all columns", async () => {
  const buf = packTable(cols);
  const one = unpackTable(buf, { columns: ["c"] });
  assert.deepEqual(Object.keys(one.cols), ["c"]);
  assert.deepEqual(one.cols.c, cols.c);
  assert.deepEqual(Object.keys((await unpackTableAsync(buf, { columns: ["u", "p"] })).cols).sort(), ["p", "u"]);
  assert.throws(() => unpackTable(buf, { maxTotalBytes: 120_000 }), FormatError);
});

test("archiveFileAsync and archiveFile archive the same file; each extracts back, either way", async (t) => {
  const d = mkdtempSync(join(tmpdir(), "rp-s3-")); t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, "f.bin"), Buffer.concat([randomBytes(300_000), Buffer.from("line\n".repeat(100_000))]));
  archiveFile(join(d, "f.bin"), join(d, "a.rpa"), { chunk: 64 * 1024 });
  await archiveFileAsync(join(d, "f.bin"), join(d, "b.rpa"), { chunk: 64 * 1024 });
  await extractFileAsync(join(d, "b.rpa"), join(d, "back.bin"));
  assert.ok(readFileSync(join(d, "back.bin")).equals(readFileSync(join(d, "f.bin"))));
  await extractFileAsync(join(d, "a.rpa"), join(d, "back2.bin"));
  assert.ok(readFileSync(join(d, "back2.bin")).equals(readFileSync(join(d, "f.bin"))));
});

test("normalized records skip the copy through JSON and give the same block", () => {
  const recs = gunzipSync(readFileSync(fileURLToPath(new URL("./fixtures/pages-200.jsonl.gz", import.meta.url)))).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const a = pack(recs, { codec: 3 }), b = pack(recs, { codec: 3, normalized: true });
  assert.ok(a.bytes.equals(b.bytes));
  assert.equal(JSON.stringify(unpack(b)), JSON.stringify(recs));
});

test("codec 7: a dictionary made from a site's pages shrinks small blocks of its other pages; without it, a clear error", { skip: HAS_ZSTD_DICTIONARY ? false : "this Node ignores zstd dictionaries (review114.test.ts covers it)" }, () => {
  const recs = gunzipSync(readFileSync(fileURLToPath(new URL("./fixtures/pages-200.jsonl.gz", import.meta.url)))).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const dictionary = makeDictionary(recs.slice(0, 100));
  let plain = 0, dict = 0;
  for (let i = 100; i < 200; i += 10) {
    const b = recs.slice(i, i + 10);
    plain += pack(b, { codec: 5 }).bytes.length;
    const d = pack(b, { codec: 7, dictionary }); dict += d.bytes.length;
    assert.equal(JSON.stringify(unpack(d, { dictionaries: [dictionary] })), JSON.stringify(b));
  }
  console.log(`blocks of 10 pages: ${plain} bytes without a dictionary, ${dict} with one (${Math.round((1 - dict / plain) * 100)}% smaller)`);
  assert.ok(dict < plain * 0.8, "at least a fifth smaller");
  assert.throws(() => unpack(pack(recs.slice(0, 10), { codec: 7, dictionary })), /unknown dictionary/);
  registerDictionary(dictionary);
  assert.equal(unpack(pack(recs.slice(0, 10), { codec: 7, dictionary })).length, 10);
});

test("deep delta: one header changed and one link added cost what changed, not the whole headers and links", () => {
  const recs = gunzipSync(readFileSync(fileURLToPath(new URL("./fixtures/pages-200.jsonl.gz", import.meta.url)))).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  let flat = 0, deep = 0;
  for (const prev of recs.slice(0, 100)) {
    const cur = { ...prev, headers: { ...prev.headers, age: "12345" }, links: Array.isArray(prev.links) ? [...prev.links, { url: "https://site.example/new" }] : prev.links };
    const a = patch(prev, cur), b = patch(prev, cur, { deep: true });
    flat += JSON.stringify(a).length; deep += JSON.stringify(b).length;
    assert.equal(JSON.stringify(applyPatch(prev, b)), JSON.stringify(cur));
  }
  console.log(`100 pages, one header and one link changed: ${flat} bytes of patches flat, ${deep} deep`);
  assert.ok(deep < flat / 3);
});

test("1.7.1: an unknown dictionary is named (not wrapped twice); codec 7 works async; a deep patch keeps __proto__ and refuses bad bounds", async () => {
  const dict = Buffer.from("a test dictionary ".repeat(200)), recs = [{ url: "https://x.test/", n: 1 }];
  if (HAS_ZSTD_DICTIONARY) assert.throws(() => unpack(pack(recs, { codec: 7, dictionary: dict })), (e: unknown) => e instanceof FormatError && /^codec 7: unknown dictionary/.test((e as Error).message));
  const { packAsync, unpackAsync } = await import("../src/index.js");
  assert.deepEqual(await unpackAsync(await packAsync(recs, { codec: 7, dictionary: dict }), { dictionaries: [dict] }), recs);
  const long = "x".repeat(200), prev = JSON.parse(`{"__proto__":{"a":1,"b":2,"c":"${long}"},"z":1}`), cur = JSON.parse(`{"__proto__":{"a":1,"b":3,"c":"${long}"},"z":1}`);
  const p = patch(prev, cur, { deep: true });
  assert.equal(JSON.stringify(applyPatch(prev, p)), JSON.stringify(cur));
  assert.throws(() => applyPatch({ l: [1, 2] }, { a: { l: { p: -1, s: 0, m: [] } } }));
});

test("1.9: content-defined chunks - one byte added at the start changes the chunks around it, not all of them", (t) => {
  const d = mkdtempSync(join(tmpdir(), "rp-cdc-")); t.after(() => rmSync(d, { recursive: true, force: true }));
  const base = randomBytes(16 * 1024 * 1024);
  writeFileSync(join(d, "a.bin"), base); writeFileSync(join(d, "b.bin"), Buffer.concat([Buffer.from([42]), base]));
  const hashes = (f: string, o: object) => archiveFile(join(d, f), join(d, f + JSON.stringify(o).replace(/\W/g, "") + ".rpa"), o).chunks.map((c) => c.sha256);
  const share = (x: string[], y: string[]) => { const s = new Set(x); return y.filter((h) => s.has(h)).length / y.length; };
  const fixed = share(hashes("a.bin", { chunk: 256 * 1024 }), hashes("b.bin", { chunk: 256 * 1024 }));
  const cdc = share(hashes("a.bin", { cdc: 256 * 1024 }), hashes("b.bin", { cdc: 256 * 1024 }));
  console.log(`chunks shared after one byte at the start: fixed ${Math.round(fixed * 100)}%, content-defined ${Math.round(cdc * 100)}%`);
  assert.ok(fixed < 0.05 && cdc > 0.9);
  extractFile(join(d, "b.bincdc262144.rpa"), join(d, "back.bin"));
  assert.ok(readFileSync(join(d, "back.bin")).equals(readFileSync(join(d, "b.bin"))));
});
