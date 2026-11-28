// 1.11 (second part): maxCells for tables, "RPA1" at both ends of an archive and archiveInfoAsync, no extraction through
// a symbolic link, varints past 2^53 refused, the frozen-table hash cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { archiveFile, archiveInfo, archiveInfoAsync, extractFile, extractFileAsync, FormatError } from "../src/index.js";
import { packTable, unpackTable, unpackTableAsync } from "../src/table.js";
import { Reader } from "../src/bytes.js";
import { tableHash } from "../src/columns.js";

const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), "rp-1105b-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test("maxCells: bool and null columns, a bit a row, cannot make more cells than the limit", async () => {
  const rows = 100_000, t = packTable({ a: Array.from({ length: rows }, (_, i) => i % 2 === 0), b: new Array(rows).fill(null), c: Array.from({ length: rows }, (_, i) => i % 3 === 0) });
  assert.ok(t.length < 20_000, `${t.length} bytes for ${3 * rows} cells`);
  assert.throws(() => unpackTable(t, { maxCells: 2 * rows }), (e) => e instanceof FormatError && /maxCells/.test(e.message));
  await assert.rejects(unpackTableAsync(t, { maxCells: 2 * rows }), (e) => e instanceof FormatError && /maxCells/.test(e.message));
  assert.equal(unpackTable(t, { maxCells: 3 * rows }).rows, rows, "at the limit it decodes");
  assert.equal(unpackTable(t, { maxCells: rows, columns: ["a"] }).cols.a!.length, rows, "only the decoded columns count");
  assert.equal(unpackTable(t).rows, rows, "the default (200 million) is far above this");
});

test("archiveInfo checks RPA1 at the start too; archiveInfoAsync reads the same manifest", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), arc = join(d, "f.rpa");
  writeFileSync(src, randomBytes(300_000)); archiveFile(src, arc);
  assert.deepEqual(await archiveInfoAsync(arc), archiveInfo(arc));
  const b = readFileSync(arc); b[0] = 0x58; writeFileSync(join(d, "bad.rpa"), b);
  assert.throws(() => archiveInfo(join(d, "bad.rpa")), (e) => e instanceof FormatError && /not a recpack archive/.test(e.message));
  await assert.rejects(archiveInfoAsync(join(d, "bad.rpa")), (e) => e instanceof FormatError && /not a recpack archive/.test(e.message));
  writeFileSync(join(d, "tiny.rpa"), "RPA1");
  await assert.rejects(archiveInfoAsync(join(d, "tiny.rpa")), FormatError);
  const lie = Buffer.from(b); lie[0] = 0x52; lie.writeUInt32LE(0xffffff, lie.length - 8); writeFileSync(join(d, "lie.rpa"), lie);
  await assert.rejects(archiveInfoAsync(join(d, "lie.rpa")), (e) => e instanceof FormatError && /manifest length/.test(e.message));
});

test("extraction never writes or renames through a symbolic link at dest; a link at the old dest.part is not used", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), arc = join(d, "f.rpa"), victim = join(d, "victim.txt");
  writeFileSync(src, randomBytes(100_000)); archiveFile(src, arc); writeFileSync(victim, "keep me");
  try { symlinkSync(victim, join(d, "out.bin.part")); } catch { t.skip("no right to make symbolic links here"); return; }
  // 1.11: the part has a name of its own (random), so a link put at dest.part is never written through
  extractFile(arc, join(d, "out.bin"));
  await extractFileAsync(arc, join(d, "out.bin"), { overwrite: true });
  assert.equal(readFileSync(victim, "utf8"), "keep me");
  assert.deepEqual(readFileSync(join(d, "out.bin")), readFileSync(src));
  symlinkSync(victim, join(d, "out2.bin"));
  for (const x of [() => extractFile(arc, join(d, "out2.bin"), { overwrite: true }), () => extractFileAsync(arc, join(d, "out2.bin"), { overwrite: true })]) {
    await assert.rejects(async () => x(), /symbolic link/);
    assert.equal(readFileSync(victim, "utf8"), "keep me");
  }
  extractFile(arc, join(d, "plain.bin"));
  assert.deepEqual(readFileSync(join(d, "plain.bin")), readFileSync(src));
});

test("a varint past 2^53 is 'varint too large'; zigzag integers keep their full range (to 2^52)", () => {
  const v = (bytes: number[]) => new Reader(Buffer.from(bytes));
  // 2^53: 0x80 x7 then 0x10
  assert.throws(() => v([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]).vu(), (e) => e instanceof FormatError && /too large/.test(e.message));
  // 2^53 - 1: 0xff x7 then 0x0f
  assert.equal(v([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f]).vu(), Number.MAX_SAFE_INTEGER);
  // the same bytes as a zigzag integer: 2^52 (ZIGZAG_MAX), which the writer makes
  assert.equal(v([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]).vs(), 2 ** 52);
});

test("tableHash: cached for a frozen table only, so a changed string always changes the hash", () => {
  const live = ["a", "b", "c"], h1 = tableHash(live);
  live[1] = "B";
  assert.notDeepEqual(tableHash(live), h1, "a table that can change is hashed again");
  const frozen = Object.freeze(["a", "b", "c"]);
  assert.deepEqual(tableHash(frozen), h1); assert.deepEqual(tableHash(frozen), h1, "the same from the cache");
  assert.deepEqual(tableHash(frozen, 2), tableHash(["a", "b"]), "per length");
  const got = tableHash(frozen); got.fill(0);
  assert.deepEqual(tableHash(frozen), h1, "a caller changing its copy does not change the cache");
});
