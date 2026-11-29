// 100 000 rows of analytics in one small file, and one column read back without touching the others.
// Run it: node examples/03-fast-table-one-column.mjs
import { packTable, unpackTable } from "@hromada/recpack";

let seed = 3; const rnd = (n) => (seed = (seed * 16807) % 2147483647) % n;
const N = 100_000, pages = ["/", "/pricing", "/blog", "/docs", "/signup"];
const day = [], page = [], clicks = [], cost = [];
for (let i = 0; i < N; i++) { day.push(20260101 + Math.floor(i / 1000)); page.push(pages[rnd(5)]); clicks.push(rnd(40)); cost.push(rnd(1000) / 100); }

const buf = packTable({ day, page, clicks, cost }, { delta: ["day"] }); // "day" grows: stored as steps
const csv = ["day,page,clicks,cost", ...day.map((d, i) => `${d},${page[i]},${clicks[i]},${cost[i]}`)].join("\n");
console.log(`CSV:     ${(csv.length / 1024).toFixed(0)} KB`);
console.log(`recpack: ${(buf.length / 1024).toFixed(0)} KB`);

const t0 = performance.now();
const { cols } = unpackTable(buf, { columns: ["cost"], typed: true }); // only "cost" is decoded, as a Float64Array
let total = 0; for (const c of cols.cost) total += c;
console.log(`sum of cost over ${cols.cost.length} rows: ${total.toFixed(2)} (${(performance.now() - t0).toFixed(1)} ms)`);
