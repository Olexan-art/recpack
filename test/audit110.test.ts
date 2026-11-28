// 1.10: the security review's findings for archives (docs/AUDIT-5.0.md in hromada's repository covers both libraries).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFile, archiveFileAsync, extractFile, extractFileAsync, FormatError } from "../src/index.js";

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
