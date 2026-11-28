// 1.11: parallel extractions to one path, the depth of what is serialized (toJSON), checks before work: the archive's
// magic before its manifest, maxCells before inflating, a closing bracket with nothing open.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { archiveFile, archiveInfoAsync, encodeColumns, extractFile, extractFileAsync, FormatError, pack, packAsync, unpack } from "../src/index.js";
import { packTable, unpackTable, unpackTableAsync } from "../src/table.js";
import { Reader, scanJson } from "../src/bytes.js";

const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), "rp-111-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const parts = (d: string) => readdirSync(d).filter((f) => f.endsWith(".part"));

test("two extractFileAsync to one path at once, overwrite false: one wins, the other is told dest exists; no part left", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), arc = join(d, "f.rpa"), out = join(d, "out.bin");
  writeFileSync(src, randomBytes(3 * 1024 * 1024 + 7)); archiveFile(src, arc, { chunk: 256 * 1024 });
  for (let round = 0; round < 5; round++) {
    rmSync(out, { force: true });
    const r = await Promise.allSettled([extractFileAsync(arc, out), extractFileAsync(arc, out), extractFileAsync(arc, out)]);
    assert.equal(r.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(r.map((x) => x.status === "rejected" ? String(x.reason) : "ok")));
    for (const x of r) if (x.status === "rejected") assert.ok(x.reason instanceof FormatError && /exists/.test(x.reason.message), String(x.reason));
    assert.deepEqual(readFileSync(out), readFileSync(src));
    assert.deepEqual(parts(d), [], "no part is left");
  }
});

test("parallel extractions with overwrite: each its own part, the file whole at the end; sync and async together", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), arc = join(d, "f.rpa"), out = join(d, "out.bin");
  writeFileSync(src, randomBytes(2 * 1024 * 1024)); archiveFile(src, arc, { chunk: 128 * 1024 });
  writeFileSync(out, "old");
  await Promise.all([extractFileAsync(arc, out, { overwrite: true }), extractFileAsync(arc, out, { overwrite: true }), Promise.resolve().then(() => extractFile(arc, out, { overwrite: true }))]);
  assert.deepEqual(readFileSync(out), readFileSync(src));
  assert.deepEqual(parts(d), []);
  // an existing dest without overwrite: refused, kept, nothing left
  writeFileSync(out, "mine");
  assert.throws(() => extractFile(arc, out), /exists/);
  await assert.rejects(extractFileAsync(arc, out), /exists/);
  assert.equal(readFileSync(out, "utf8"), "mine");
  assert.deepEqual(parts(d), []);
  // archiveFile has its own part too
  await Promise.all([Promise.resolve().then(() => archiveFile(src, join(d, "g.rpa"))), Promise.resolve().then(() => archiveFile(src, join(d, "g.rpa")))]);
  assert.deepEqual(parts(d), []);
});

const nest = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };

test("the depth is checked on what is serialized: a toJSON that returns 65 levels does not pass", async () => {
  const sneaky = { a: { toJSON: () => nest(64) } }; // the record (1) + 64 arrays
  for (const codec of [1, 2, 3, 4, 5, 6] as const) {
    assert.throws(() => pack([sneaky], { codec }), RangeError, `codec ${codec}`);
    await assert.rejects(packAsync([sneaky], { codec }), RangeError, `codec ${codec} async`);
  }
  assert.throws(() => encodeColumns([sneaky]), RangeError);
  // the other way: deep inside, one level once serialized, packs (it was refused on the object before)
  const deep = { a: Object.assign(nest(100) as object, { toJSON: () => "flat" }) };
  for (const codec of [1, 3, 5] as const) assert.deepEqual(unpack(pack([deep], { codec })), [{ a: "flat" }]);
  // 64 levels in all still packs
  for (const codec of [1, 5] as const) assert.deepEqual(unpack(pack([{ a: { toJSON: () => nest(63) } }], { codec })), [{ a: nest(63) }]);
});

test("archiveInfoAsync: a wrong magic is refused before the manifest is read", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), arc = join(d, "f.rpa");
  writeFileSync(src, randomBytes(50_000)); archiveFile(src, arc);
  const b = readFileSync(arc);
  for (const at of [0, b.length - 1]) {
    const x = Buffer.from(b); x[at] = 0x58; writeFileSync(join(d, "x.rpa"), x);
    await assert.rejects(archiveInfoAsync(join(d, "x.rpa")), (e) => e instanceof FormatError && /not a recpack archive/.test(e.message));
  }
});

test("maxCells is checked from the header, before any column is inflated (async too)", async () => {
  const rows = 50_000, t = packTable({ a: Array.from({ length: rows }, (_, i) => i % 2 === 0), b: Array.from({ length: rows }, (_, i) => i % 5 === 0) });
  // break the first column's compressed bytes: a check made after inflating would say "cannot decompress"
  const r = new Reader(t.subarray(4)); r.bytes(); const lenAt = 4 + r.p; r.bytes();
  const broken = Buffer.from(t); broken[lenAt + 3] ^= 0xff; broken[lenAt + 4] ^= 0xff;
  assert.throws(() => unpackTable(broken), (e) => e instanceof FormatError && !/maxCells/.test(e.message), "broken: refused anyway");
  assert.throws(() => unpackTable(broken, { maxCells: rows }), (e) => e instanceof FormatError && /maxCells/.test(e.message));
  await assert.rejects(unpackTableAsync(broken, { maxCells: rows }), (e) => e instanceof FormatError && /maxCells/.test(e.message));
});

test("scanJson: a closing bracket with nothing open is bad JSON at once", () => {
  for (const s of ["]", "}", "[]]", "{}}[", "1]"]) assert.throws(() => scanJson(Buffer.from(s), 100, 64), (e) => e instanceof FormatError && /bad JSON/.test(e.message), s);
  assert.equal(scanJson(Buffer.from('["]"]'), 100, 64), 2, "a bracket inside a string does not count");
});
