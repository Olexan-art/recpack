// Records benchmark: npx tsx bench/records.ts [file.jsonl[.gz]] [batch=50]
// Default input: test/fixtures/pages-200.jsonl.gz (200 crawled web pages, real ones). For each codec: bytes against the
// JSON lines, the ratio, and pack / unpack speed in MB of JSON a second. Every block is checked byte-exact on the way back.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { CAPS, CODEC, pack, unpack } from "../src/index.js";

const file = process.argv[2] ?? join(import.meta.dirname, "..", "test", "fixtures", "pages-200.jsonl.gz");
const batch = Number(process.argv[3] ?? 50);
const raw = readFileSync(file), text = (file.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
const records = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown);
const batches: unknown[][] = []; for (let i = 0; i < records.length; i += batch) batches.push(records.slice(i, i + batch));
const jsonBytes = batches.reduce((n, b) => n + Buffer.byteLength(b.map((r) => JSON.stringify(r)).join("\n")), 0);
console.log(`${records.length} records, batches of ${batch}, ${(jsonBytes / 1e6).toFixed(2)} MB as JSON lines, Node ${process.version}`);
console.log("codec  layout              bytes/record  ratio   pack MB/s  unpack MB/s");
const names: Record<number, string> = { 1: "JSON + zstd 9", 2: "JSON + brotli 5", 3: "columns + zstd 9", 4: "columns + brotli 5", 5: "columns v2 + zstd", 6: "columns v2 + brotli" };
for (const codec of [CODEC.JSON_ZSTD, CODEC.JSON_BROTLI, CODEC.COLUMNS_ZSTD, CODEC.COLUMNS_BROTLI, CODEC.COLUMNS2_ZSTD, CODEC.COLUMNS2_BROTLI]) {
  if (!CAPS.includes("rp" + codec)) continue;
  const reps = 5;
  let t = performance.now(), blocks = batches.map((b) => pack(b, { codec }));
  for (let r = 1; r < reps; r++) blocks = batches.map((b) => pack(b, { codec }));
  const packS = (performance.now() - t) / 1000 / reps;
  t = performance.now();
  for (let r = 0; r < reps; r++) for (const [i, p] of blocks.entries()) { const back = unpack(p); if (r === 0 && JSON.stringify(back) !== JSON.stringify(batches[i])) throw new Error(`codec ${codec}: not byte-exact`); }
  const unpackS = (performance.now() - t) / 1000 / reps;
  const bytes = blocks.reduce((n, p) => n + p.bytes.length, 0);
  console.log(`${String(codec).padEnd(6)} ${names[codec]!.padEnd(19)} ${(bytes / records.length).toFixed(0).padStart(12)}  x${(jsonBytes / bytes).toFixed(1).padEnd(5)} ${(jsonBytes / 1e6 / packS).toFixed(0).padStart(9)}  ${(jsonBytes / 1e6 / unpackS).toFixed(0).padStart(11)}`);
}
