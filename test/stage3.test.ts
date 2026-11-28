// 1.6: async tables and archives (the same bytes), reading only some columns, a total budget, normalized records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { archiveFile, archiveFileAsync, extractFileAsync, FormatError, pack, packTable, packTableAsync, unpack, unpackTable, unpackTableAsync } from "../src/index.js";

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
