// Golden vectors (test/vectors): bytes an earlier version wrote must read back to the same JSON forever, and the
// uncompressed layouts must be written byte for byte as they were. A red test here is a format change: give the new
// format a new number (FORMAT.md), never regenerate the vectors to make it green.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { zstdDecompressSync } from "node:zlib";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeColumns, encodeColumns, extractFile, packTable, PAGE, unpack, unpackTable } from "../src/index.js";
import { Reader } from "../src/bytes.js";
import { INPUT, TABLE, TABLE_OPTS } from "./vectors/input.js";

const dir = fileURLToPath(new URL("./vectors/", import.meta.url));
const v = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<string, string>;
const bin = (name: string) => readFileSync(join(dir, "bin", name));
const want = JSON.stringify(INPUT);

test("column batches: written byte for byte as stored, and read back", () => {
  assert.ok(encodeColumns(INPUT).equals(bin(v.columnsGeneric)), "generic profile");
  assert.ok(encodeColumns(INPUT, { profile: PAGE }).equals(bin(v.columnsPage)), "page profile");
  const table = ["https://site.example/", "https://site.example/a"];
  assert.ok(encodeColumns(INPUT, { table }).equals(bin(v.columnsShared)), "shared table");
  for (const [name, o] of [[v.columnsGeneric, {}], [v.columnsPage, {}], [v.columnsShared, { table }]] as const) assert.equal(JSON.stringify(decodeColumns(bin(name), o).records), want, name);
});

test("blocks of every codec written by 1.3.0 read back (compressed bytes may differ between zstd builds; reading may not)", () => {
  for (const codec of [1, 2, 3, 4, 5, 6]) assert.equal(JSON.stringify(unpack({ codec, bytes: bin(v["block" + codec]) })), want, "codec " + codec);
});

test("column batch v2 (1.4): written byte for byte, read back, and refused under another shared table", () => {
  const table = ["https://site.example/", "https://site.example/a"];
  assert.ok(encodeColumns(INPUT, { profile: PAGE, table, version: 2 }).equals(bin(v.columnsV2Shared)));
  assert.equal(JSON.stringify(decodeColumns(bin(v.columnsV2Shared), { table }).records), want);
  assert.throws(() => decodeColumns(bin(v.columnsV2Shared), { table: [table[1], table[0]] }));
});

/** A table file taken apart: its header, then each column's bytes before compression (hex). */
function layoutOf(file: Buffer): string[] {
  const r = new Reader(file.subarray(4)), out = [r.bytes().toString("utf8")];
  while (r.left) out.push(zstdDecompressSync(r.bytes()).toString("hex"));
  return out;
}

test("a table: its layout written byte for byte as stored, and read back", () => {
  const back = unpackTable(bin(v.table));
  assert.deepEqual(back.extra, TABLE_OPTS.extra);
  for (const [k, col] of Object.entries(TABLE)) assert.ok(col.every((x, i) => Object.is(x, back.cols[k][i])), k);
  // 1.13: the frames carry a checksum now (a zstd option every reader knows), so the layout is compared: header and column bodies
  assert.deepEqual(layoutOf(packTable(TABLE, TABLE_OPTS)), layoutOf(bin(v.table)));
});

test("an archive written by 1.3.0 extracts to its file", (t) => {
  const d = mkdtempSync(join(tmpdir(), "rpv-")); t.after(() => rmSync(d, { recursive: true, force: true }));
  extractFile(join(dir, "bin", v.archive), join(d, "out.txt"));
  assert.equal(readFileSync(join(d, "out.txt"), "utf8"), "line of text\n".repeat(30_000) + "tail");
});

test("codecs 8 and 9 (1.15) read back what 1.15 wrote", () => {
  const long = readFileSync(join(dir, "vectors-long.json"), "utf8").trim();
  for (const codec of [8, 9]) {
    assert.equal(JSON.stringify(unpack({ codec, bytes: bin(v["block" + codec]) })), want, "codec " + codec);
    assert.equal(JSON.stringify(unpack({ codec, bytes: bin(v["long" + codec]) })), long, "long, codec " + codec);
  }
  // what is written is compared by reading only: integers choose their layout by a trial compression, which another zstd may judge otherwise
  assert.equal(JSON.stringify(decodeColumns(bin(v.columnsV3)).records), want);
});
