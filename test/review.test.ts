// 1.5: the findings of the outside review, each with its test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import zlib from "node:zlib";
import { applyPatch, archiveFile, decodeColumns, encodeColumns, extractFile, FormatError, packTable, patch, tableHash, unpackTable } from "../src/index.js";

test("a table that inflates past maxBytes, or claims more rows than its bytes hold, is refused before memory is taken", () => {
  const big = packTable({ s: Array.from({ length: 200_000 }, () => "same string, many times") });
  assert.throws(() => unpackTable(big, { maxBytes: 64 * 1024 }), FormatError);
  assert.equal(unpackTable(big).rows, 200_000);
  // a forged header: 100 million rows over a column of a few bytes
  const head = Buffer.from(JSON.stringify({ rows: 100_000_000, cols: [{ name: "x", kind: "int" }] }));
  const body = zlib.zstdCompressSync(Buffer.from([0, 0, 0]));
  const lenOf = (n: number) => { const b: number[] = []; while (n >= 0x80) { b.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); } b.push(n); return Buffer.from(b); };
  const forged = Buffer.concat([Buffer.from("RPT1"), lenOf(head.length), head, lenOf(body.length), body]);
  assert.throws(() => unpackTable(forged), /maxCells/); // 1.14: refused by its size already
  assert.throws(() => unpackTable(forged, { maxCells: 200_000_000 }), /more rows than bytes/);
});

test("front-coding: a prefix longer than any encoder writes (255) is refused (a few bytes could not make gigabytes)", () => {
  const good = encodeColumns([{ u: "https://x.test/" + "a".repeat(400) }, { u: "https://x.test/" + "a".repeat(400) + "b" }]);
  assert.equal(decodeColumns(good).records.length, 2);
  // the second string's prefix is written as a varint right after the first string; raise it past 255 by hand
  const first = "https://x.test/" + "a".repeat(400);
  const at = good.indexOf(Buffer.from(first)) + Buffer.byteLength(first);
  const forged = Buffer.concat([good.subarray(0, at), Buffer.from([0x90, 0x03]), good.subarray(at + 2)]); // 400
  assert.throws(() => decodeColumns(forged), FormatError);
});

test("delta: key orders compared as lists (a key holding the old separator no longer hides a reorder)", () => {
  const prev = { "a\u0001b": 1, c: 2 }, cur = { c: 2, "a\u0001b": 1 };
  assert.equal(JSON.stringify(applyPatch(prev, patch(prev, cur))), JSON.stringify(cur));
});

test("tableHash follows the table's contents, not a cache of its length", () => {
  const t = ["https://a.test/", "https://b.test/"], h1 = tableHash(t);
  t[1] = "https://c.test/";
  assert.notDeepEqual(tableHash(t), h1);
});

test("archives: written to .part and renamed, a bad chunk size refused, media stored without a zstd try on every chunk", (t) => {
  const d = mkdtempSync(join(tmpdir(), "rp-rev-")); t.after(() => rmSync(d, { recursive: true, force: true }));
  const media = randomBytes(12 * 64 * 1024); writeFileSync(join(d, "clip.mp4"), media);
  assert.throws(() => archiveFile(join(d, "clip.mp4"), join(d, "x.rpa"), { chunk: 0 }), RangeError);
  assert.equal(existsSync(join(d, "x.rpa.part")), false);
  const m = archiveFile(join(d, "clip.mp4"), join(d, "clip.rpa"), { chunk: 64 * 1024 });
  assert.equal(m.chunks.filter((c) => c.codec).length, 0);
  assert.equal(existsSync(join(d, "clip.rpa.part")), false);
  extractFile(join(d, "clip.rpa"), join(d, "back.mp4"));
  assert.ok(readFileSync(join(d, "back.mp4")).equals(media));
  // text after media still compresses (the sample said so)
  writeFileSync(join(d, "mixed.bin"), Buffer.concat([randomBytes(4 * 64 * 1024), Buffer.from("text line\n".repeat(30_000))]));
  const mm = archiveFile(join(d, "mixed.bin"), join(d, "mixed.rpa"), { chunk: 64 * 1024 });
  assert.ok(mm.chunks.some((c) => c.codec === 1));
});
