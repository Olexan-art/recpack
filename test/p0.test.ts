// 1.1.1: the data-loss fixes. Each test was red before its fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { archiveFile, archiveInfo, decodeColumns, encodeColumns, extractFile, FormatError, pack, unpack } from "../src/index.js";

const same = (recs: unknown[], codec = 3) => assert.equal(JSON.stringify(unpack(pack(recs, { codec }))), JSON.stringify(recs));

test("front-coding never splits a surrogate pair (two addresses differing in one emoji)", () => {
  same([{ u: "https://x.test/😀" }, { u: "https://x.test/😁" }, { u: "https://x.test/😁/a" }]);
  same([{ links: ["https://x.test/😀", "https://x.test/😁"] }]);
});

test("large integers keep their sign and value: +-2^52, +-(2^52+1), the safe limits, big time steps", () => {
  const vals = [2 ** 52, -(2 ** 52), 2 ** 52 + 1, -(2 ** 52 + 1), -(2 ** 52 + 3), Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0, -1];
  same(vals.map((v) => ({ v })));
  for (const v of vals) same([{ v }, { v: 1 }]);
  // ISO times far apart: the difference between them is past 2^52 ms
  same([{ t: "-271821-04-20T00:00:00.000Z" }, { t: "+275760-09-13T00:00:00.000Z" }]);
  same([{ t: "0001-01-01T00:00:00.000Z" }, { t: "9999-12-31T23:59:59.999Z" }]);
});

test("lone surrogates survive the columns: in values, addresses, dictionaries, link lists and keys", () => {
  same([{ s: "a\ud800" }, { s: "\udc00b" }]);
  same([{ s: "x" }, { s: "x" }, { s: "x" }, { s: "\ud800" }, { s: "x" }]);
  same([{ u: "https://x.test/\ud800" }, { u: "https://x.test/ok" }]);
  same([{ l: ["https://x.test/\udfff", "https://x.test/b"] }]);
  same([{ o: { "k\ud800": 1 } }, { o: { "k\ud800": 2 } }]);
  same([{ "top\ud800": 1 }, { "top\ud800": 2 }]); // a top-level key: the block falls back to JSON lines
  same([{ "top\ud800": 1 }], 4);
});

test("deep nesting up to 64 levels is kept, deeper is refused by pack (1.10.5), and a decoder error is always a FormatError", () => {
  let deep: unknown = 1; for (let i = 0; i < 63; i++) deep = { d: deep };
  same([{ deep }, { deep }]);
  let arr: unknown = 1; for (let i = 0; i < 63; i++) arr = [arr];
  same([{ arr }]);
  let far: unknown = 1; for (let i = 0; i < 200; i++) far = [far];
  for (const codec of [1, 2, 3, 4, 5, 6] as const) assert.throws(() => pack([{ far }], { codec }), RangeError);
  // a hand-made batch whose ISO column decodes to an impossible date, and one with a broken JSON column
  const good = encodeColumns([{ t: "2026-01-01T00:00:00.000Z", m: [1, "a", { z: true }] }, { t: "2026-01-02T00:00:00.000Z", m: "b" }]);
  for (let k = 3; k < good.length; k++) for (const x of [0xff, 0x7f, 0x00]) {
    const b = Buffer.from(good); b[k] = x;
    try { decodeColumns(b); } catch (e) { assert.ok(e instanceof FormatError, `byte ${k} = ${x}: ${(e as Error).name} ${(e as Error).message}`); }
  }
});

test("decompression limits are options: a small block that inflates past maxBytes is refused", () => {
  const recs = Array.from({ length: 2000 }, (_, i) => ({ i, pad: "x".repeat(1000) }));
  const p = pack(recs, { codec: 1 });
  assert.throws(() => unpack(p, { maxBytes: 100_000 }), FormatError);
  assert.equal(unpack(p).length, 2000);
  const c = pack(recs, { codec: 3 });
  assert.throws(() => unpack(c, { maxValues: 1000 }), FormatError);
});

test("archives: a forged manifest is refused before anything is allocated; extraction never leaves a half file", (t) => {
  const d = mkdtempSync(join(tmpdir(), "rpa-p0-")); t.after(() => rmSync(d, { recursive: true, force: true }));
  const src = join(d, "a.bin"), arc = join(d, "a.rpa"), out = join(d, "out.bin");
  writeFileSync(src, Buffer.concat([randomBytes(300_000), Buffer.alloc(900_000, 7)]));
  const m = archiveFile(src, arc, { chunk: 256 * 1024 });
  const forge = (edit: (m: any) => void) => {
    const buf = readFileSync(arc), ml = buf.readUInt32LE(buf.length - 8), man = JSON.parse(buf.subarray(buf.length - 8 - ml, buf.length - 8).toString());
    edit(man);
    const mj = Buffer.from(JSON.stringify(man)), tail = Buffer.alloc(4); tail.writeUInt32LE(mj.length, 0);
    const f = join(d, "forged.rpa"); writeFileSync(f, Buffer.concat([buf.subarray(0, buf.length - 8 - ml), mj, tail, Buffer.from("RPA1")])); return f;
  };
  const bad: Array<(m: any) => void> = [
    (x) => { x.chunks[0].len = 2 ** 31; },
    (x) => { x.chunks[1].at = x.chunks[0].at; },
    (x) => { x.chunks[0].raw = x.chunk + 1; },
    (x) => { x.size += 1; },
    (x) => { x.chunks[0].codec = 7; },
    (x) => { x.chunks[0].sha256 = "zz"; },
    (x) => { x.chunk = 2 ** 40; },
    (x) => { x.chunks = "no"; },
    (x) => { x.chunks.pop(); },
  ];
  for (const [k, edit] of bad.entries()) assert.throws(() => archiveInfo(forge(edit)), FormatError, `forgery ${k}`);
  // a damaged chunk: the error names it, and nothing is left at the destination
  const buf = readFileSync(arc); buf[m.chunks[0].at + 5 + 1000] ^= 1; writeFileSync(join(d, "dmg.rpa"), buf);
  assert.throws(() => extractFile(join(d, "dmg.rpa"), out), /chunk 0: damaged/);
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(out + ".part"), false);
  // an existing file is not replaced unless asked
  writeFileSync(out, "mine");
  assert.throws(() => extractFile(arc, out), /exists/);
  assert.equal(readFileSync(out, "utf8"), "mine");
  extractFile(arc, out, { overwrite: true });
  assert.ok(readFileSync(out).equals(readFileSync(src)));
});
