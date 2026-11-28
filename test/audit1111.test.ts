// 1.11.1: short writes never publish a short file; a failed rename leaves no part; overwrite renames tried again on
// Windows' passing errors; registered dictionaries are copies; reorder refuses rows a column does not have.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as FS from "node:fs";
import type * as FSP from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { archiveFile, archiveFileAsync, extractFile, extractFileAsync, makeDictionary, pack, registerDictionary, unpack } from "../src/index.js";
import { reorder } from "../src/table.js";

const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), "rp-1111-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const parts = (d: string) => readdirSync(d).filter((f) => f.endsWith(".part"));
// the CommonJS objects (the ES module namespaces cannot be assigned to); syncBuiltinESMExports carries a change to imports
const fs = createRequire(import.meta.url)("node:fs") as typeof FS, fsp = fs.promises as typeof FSP;
const fsw = fs as { writeSync: typeof FS.writeSync; renameSync: typeof FS.renameSync };
const fspw = fsp as { rename: typeof FSP.rename };

test("a write that takes only part of its buffer: the rest is written, the file is whole (async and sync)", async (t) => {
  const d = tmp(t), src = join(d, "f.bin");
  writeFileSync(src, randomBytes(700_000));
  // FileHandle.write and writeSync take at most half of what they are given (as a full disk or a network share may)
  const probe = await fsp.open(src, "r"), proto = Object.getPrototypeOf(probe) as { write: (...a: unknown[]) => Promise<{ bytesWritten: number }> }; await probe.close();
  const realWrite = proto.write, realSync = fsw.writeSync;
  let short = 0;
  proto.write = function (this: unknown, buf: unknown, off?: unknown, len?: unknown, pos?: unknown) {
    if (Buffer.isBuffer(buf) || buf instanceof Uint8Array) { const o = typeof off === "number" ? off : 0, l = typeof len === "number" ? len : (buf as Uint8Array).length - o; if (l > 1) { short++; return realWrite.call(this, buf, o, Math.ceil(l / 2), pos); } }
    return realWrite.call(this, buf, off, len, pos);
  };
  fsw.writeSync = ((fd: number, buf: Uint8Array, off?: number, len?: number, pos?: number) => {
    const o = off ?? 0, l = len ?? buf.length - o;
    if (l > 1) { short++; return realSync(fd, buf, o, Math.ceil(l / 2), pos); }
    return realSync(fd, buf, o, l, pos);
  }) as typeof FS.writeSync;
  syncBuiltinESMExports();
  try {
    await archiveFileAsync(src, join(d, "a.rpa"), { chunk: 128 * 1024 }); archiveFile(src, join(d, "s.rpa"), { chunk: 128 * 1024 });
    await extractFileAsync(join(d, "a.rpa"), join(d, "out-a.bin")); extractFile(join(d, "s.rpa"), join(d, "out-s.bin"));
  } finally { proto.write = realWrite; fsw.writeSync = realSync; syncBuiltinESMExports(); }
  assert.ok(short > 10, `short writes made: ${short}`);
  assert.deepEqual(readFileSync(join(d, "out-a.bin")), readFileSync(src));
  assert.deepEqual(readFileSync(join(d, "out-s.bin")), readFileSync(src));
});

test("a write that takes nothing is an error, and the part goes", async (t) => {
  const d = tmp(t), src = join(d, "f.bin");
  writeFileSync(src, randomBytes(50_000)); archiveFile(src, join(d, "a.rpa"));
  const probe = await fsp.open(src, "r"), proto = Object.getPrototypeOf(probe) as { write: (...a: unknown[]) => Promise<{ bytesWritten: number }> }; await probe.close();
  const realWrite = proto.write;
  proto.write = async () => ({ bytesWritten: 0 });
  try { await assert.rejects(extractFileAsync(join(d, "a.rpa"), join(d, "out.bin")), /took no bytes/); } finally { proto.write = realWrite; }
  assert.deepEqual(parts(d), []);
  assert.ok(!fs.existsSync(join(d, "out.bin")));
});

test("archiveFile to a path that is a folder: an error, and no part is left (sync and async)", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), dest = join(d, "dest");
  writeFileSync(src, randomBytes(20_000)); mkdirSync(dest);
  mkdirSync(join(dest, "inside")); // a folder that is not empty: no system renames a file over it
  assert.throws(() => archiveFile(src, dest));
  await assert.rejects(archiveFileAsync(src, dest));
  assert.deepEqual(parts(d), []);
});

test("overwrite: a rename that Windows refuses for a moment (EPERM, EBUSY) is tried again", async (t) => {
  const d = tmp(t), src = join(d, "f.bin"), out = join(d, "out.bin");
  writeFileSync(src, randomBytes(30_000)); archiveFile(src, join(d, "a.rpa")); writeFileSync(out, "old");
  const realSync = fsw.renameSync, realAsync = fspw.rename;
  let fails = 0;
  const busy = () => Object.assign(new Error("busy"), { code: fails % 2 ? "EBUSY" : "EPERM" });
  fsw.renameSync = ((a: FS.PathLike, b: FS.PathLike) => { if (String(a).endsWith(".part") && fails < 2) { fails++; throw busy(); } return realSync(a, b); }) as typeof FS.renameSync;
  fspw.rename = (async (a: FS.PathLike, b: FS.PathLike) => { if (String(a).endsWith(".part") && fails < 4) { fails++; throw busy(); } return realAsync(a, b); }) as typeof FSP.rename;
  syncBuiltinESMExports();
  try {
    extractFile(join(d, "a.rpa"), out, { overwrite: true });
    assert.deepEqual(readFileSync(out), readFileSync(src));
    writeFileSync(out, "old");
    await extractFileAsync(join(d, "a.rpa"), out, { overwrite: true });
    assert.deepEqual(readFileSync(out), readFileSync(src));
  } finally { fsw.renameSync = realSync; fspw.rename = realAsync; syncBuiltinESMExports(); }
  assert.equal(fails, 4);
  assert.deepEqual(parts(d), []);
});

test("registerDictionary keeps a copy: the caller's buffer changing does not break packed blocks", () => {
  const samples = Array.from({ length: 50 }, (_, i) => ({ url: `https://example.com/page/${i}`, title: `Page ${i}`, n: i }));
  const dict = makeDictionary(samples);
  registerDictionary(dict);
  const p = pack(samples.slice(0, 5), { codec: 7, dictionary: dict });
  dict.fill(0);
  assert.deepEqual(unpack(p), samples.slice(0, 5));
});

test("reorder refuses a row a column does not have (a ragged table), and indexes that are not rows", () => {
  assert.throws(() => reorder({ a: [1, 2, 3], b: Float64Array.from([1, 2]) }, [2, 0, 1]), RangeError);
  assert.throws(() => reorder({ a: [1, 2, 3], s: ["x", "y"] }, [2, 0, 1]), RangeError);
  for (const bad of [[-1, 0, 1], [0, 1.5, 2], [0, 1, Number.NaN]]) assert.throws(() => reorder({ a: [1, 2, 3] }, bad), RangeError, String(bad));
  assert.deepEqual(reorder({ a: [1, 2, 3], s: ["x", "y", "z"] }, [2, 0, 1]), { a: [3, 1, 2], s: ["z", "x", "y"] });
});
