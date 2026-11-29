// Shrink JSON logs, API answers or scraped pages many times over, and get back exactly the same JSON.
// Run it: node examples/01-shrink-json.mjs
import { gzipSync } from "node:zlib";
import { pack, unpack } from "@hromada/recpack";

let seed = 1; const rnd = (n) => (seed = (seed * 16807) % 2147483647) % n; // the same "random" data every run
const sites = ["shop.example", "blog.example", "docs.example"], tags = ["new", "sale", "kids", "garden", "tools"];
const rows = Array.from({ length: 1000 }, (_, i) => ({
  url: `https://${sites[rnd(3)]}/item/${10_000 + rnd(5000)}`,
  status: rnd(20) ? 200 : 404,
  fetchedAt: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(),
  title: `Item ${rnd(5000)} - ${tags[rnd(5)]}`,
  tags: [tags[rnd(5)], tags[rnd(5)]],
  bytes: 20_000 + rnd(80_000),
}));

const json = Buffer.from(JSON.stringify(rows)), gz = gzipSync(json), block = pack(rows);
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(`JSON:    ${kb(json.length)}`);
console.log(`gzip:    ${kb(gz.length)}`);
console.log(`recpack: ${kb(block.bytes.length)} (${(json.length / block.bytes.length).toFixed(0)}x smaller than JSON)`);
// keep both: block.codec (a number) and block.bytes
console.log(`exact match: ${JSON.stringify(unpack(block)) === JSON.stringify(rows)}`);
