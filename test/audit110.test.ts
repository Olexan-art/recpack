// 1.10: the security review's findings for archives (docs/AUDIT-5.0.md in hromada's repository covers both libraries).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFile, archiveFileAsync, extractFile, extractFileAsync, FormatError, MAX_EXTRACT_BYTES } from "../src/index.js";

const tmp = (t: { after: (f: () => void) => void }) => { const d = mkdtempSync(join(tmpdir(), "rp-audit-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test("a small archive of a large file (zstd turns zeros into almost nothing) is refused by maxBytes before anything is written", async (t) => {
  const d = tmp(t), src = join(d, "zeros.bin");
  writeFileSync(src, Buffer.alloc(32 * 1024 * 1024));
  archiveFile(src, join(d, "a.rpa")); await archiveFileAsync(src, join(d, "b.rpa"));
  assert.ok(statSync(join(d, "a.rpa")).size < 64 * 1024, "32 MB of zeros archive to a few KB");
  assert.throws(() => extractFile(join(d, "a.rpa"), join(d, "out"), { maxBytes: 1024 * 1024 }), (e) => e instanceof FormatError && /maxBytes/.test(e.message));
  await assert.rejects(extractFileAsync(join(d, "b.rpa"), join(d, "out"), { maxBytes: 1024 * 1024 }), /maxBytes/);
  assert.equal(existsSync(join(d, "out")) || existsSync(join(d, "out.part")), false, "nothing was written");
  assert.equal(extractFile(join(d, "a.rpa"), join(d, "out"), { maxBytes: 32 * 1024 * 1024 }).size, 32 * 1024 * 1024, "at the limit it extracts");
});

test("cdc takes an average chunk of 4 KB to 16 MB, an integer", (t) => {
  const d = tmp(t), src = join(d, "f.bin");
  writeFileSync(src, Buffer.alloc(100_000, 1));
  for (const cdc of [1, 1000, 4095, 16 * 1024 * 1024 + 1, 5000.5, Number.NaN, -8192]) assert.throws(() => archiveFile(src, join(d, "x.rpa"), { cdc }), RangeError, String(cdc));
  assert.equal(archiveFile(src, join(d, "ok.rpa"), { cdc: 4096 }).size, 100_000);
});

test("hostile archives: 400 mutated copies (manifest, headers, chunks) give the file back exactly or a FormatError, never anything else", (t) => {
  const d = tmp(t), src = join(d, "f.jsonl");
  const lines: string[] = []; for (let i = 0; i < 3000; i++) lines.push(JSON.stringify({ i, url: `https://example.test/p/${i % 97}`, t: "x".repeat(i % 50) }));
  writeFileSync(src, lines.join("\n"));
  for (const o of [{ chunk: 16 * 1024 }, { cdc: 4096 }]) {
    archiveFile(src, join(d, "good.rpa"), o);
    const good = readFileSync(join(d, "good.rpa")), want = readFileSync(src);
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
    for (let k = 0; k < 200; k++) {
      const bad = Buffer.from(good), n = 1 + rnd(4);
      for (let j = 0; j < n; j++) { const at = rnd(4) === 0 ? rnd(bad.length) : bad.length - 1 - rnd(Math.min(bad.length, 2000)); bad[at] = rnd(256); }
      writeFileSync(join(d, "bad.rpa"), bad);
      try { extractFile(join(d, "bad.rpa"), join(d, "out"), { overwrite: true }); assert.ok(readFileSync(join(d, "out")).equals(want), "extracted means exact"); }
      catch (e) { assert.ok(e instanceof FormatError, `copy ${k}: ${(e as Error).name}: ${(e as Error).message}`); }
    }
  }
});

test("1.10: archiveFileAsync takes cdc and cuts exactly where archiveFile does", async (t) => {
  const d = tmp(t), src = join(d, "f.bin");
  const { randomBytes } = await import("node:crypto");
  writeFileSync(src, Buffer.concat([randomBytes(3 * 1024 * 1024), Buffer.alloc(2 * 1024 * 1024, 7), randomBytes(1024 * 1024)]));
  const a = archiveFile(src, join(d, "a.rpa"), { cdc: 64 * 1024 }), b = await archiveFileAsync(src, join(d, "b.rpa"), { cdc: 64 * 1024 });
  assert.ok(a.chunks.length > 10);
  assert.deepEqual(b.chunks.map((c) => [c.raw, c.sha256]), a.chunks.map((c) => [c.raw, c.sha256]), "the same chunks");
  assert.deepEqual(b.cdc, a.cdc);
  await extractFileAsync(join(d, "b.rpa"), join(d, "back"));
  assert.ok(readFileSync(join(d, "back")).equals(readFileSync(src)));
  await assert.rejects(archiveFileAsync(src, join(d, "x.rpa"), { cdc: 100 }), RangeError);
});

test("1.10: by default extractFile refuses a file past 20 GiB - an archive under 1 MB that names 21 GB of zeros", async (t) => {
  const d = tmp(t), { zstdCompressSync } = await import("node:zlib"), { createHash } = await import("node:crypto");
  const real = join(d, "r.rpa"); writeFileSync(join(d, "one"), "x"); archiveFile(join(d, "one"), real);
  const magic = readFileSync(real).subarray(0, 4);
  const CH = 64 * 1024 * 1024, zeros = Buffer.alloc(CH), z = zstdCompressSync(zeros), sha = createHash("sha256").update(zeros).digest("hex");
  const n = 330, parts: Buffer[] = [magic], chunks: unknown[] = []; let at = magic.length;
  for (let i = 0; i < n; i++) { const h = Buffer.alloc(5); h.writeUInt32LE(z.length + 1, 0); h[4] = 1; parts.push(h, z); chunks.push({ at, len: z.length, raw: CH, codec: 1, sha256: sha }); at += 5 + z.length; }
  const man = Buffer.from(JSON.stringify({ name: "z", mime: "application/octet-stream", size: n * CH, sha256: sha, chunk: CH, chunks })), tail = Buffer.alloc(4); tail.writeUInt32LE(man.length, 0);
  parts.push(man, tail, magic); writeFileSync(join(d, "bomb.rpa"), Buffer.concat(parts));
  assert.ok(statSync(join(d, "bomb.rpa")).size < 1024 * 1024, "the bomb is small");
  assert.throws(() => extractFile(join(d, "bomb.rpa"), join(d, "out")), (e) => e instanceof FormatError && /maxBytes/.test(e.message));
  await assert.rejects(extractFileAsync(join(d, "bomb.rpa"), join(d, "out")), /maxBytes/);
  assert.equal(existsSync(join(d, "out.part")), false);
  assert.equal(MAX_EXTRACT_BYTES, 20 * 1024 ** 3);
});
