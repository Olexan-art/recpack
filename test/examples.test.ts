// The examples in examples/ are programs people copy: each runs to the end with the output it promises. They import the
// package by its name ("@hromada/recpack"), so they run against the build in dist/ (npm run build first; CI does).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, ".."), built = existsSync(join(root, "dist", "index.js"));
const run = (file: string) => new Promise<string>((ok, fail) => execFile(process.execPath, [join(root, "examples", file)], { cwd: root, timeout: 60_000 }, (e, out, err) => (e ? fail(new Error(`${file}: ${e.message}\n${err}`)) : ok(out))));
const expect: Record<string, RegExp[]> = {
  "01-shrink-json.mjs": [/recpack: +[\d.]+ KB \(\d+x smaller than JSON\)/, /exact match: true/],
  "02-save-only-diffs.mjs": [/only the changes: +[\d.]+ KB \(\d+ products changed\)/, /today rebuilt exactly: true/],
  "03-fast-table-one-column.mjs": [/sum of cost over 100000 rows: [\d.]+/],
  "04-verified-backup.mjs": [/\d+ pieces, each with its SHA-256/, /restored file identical: true/],
};

for (const [file, res] of Object.entries(expect)) {
  test(`examples/${file} runs and prints what it promises`, { skip: built ? false : "npm run build first" }, async () => {
    const out = await run(file);
    for (const re of res) assert.match(out, re);
  });
}
