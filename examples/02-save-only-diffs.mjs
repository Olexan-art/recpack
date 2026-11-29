// Keep a daily history of a product catalogue (or any JSON) without the disk filling up: store only what changed.
// Run it: node examples/02-save-only-diffs.mjs
import { applyPatch, pack, patch, unpack } from "@hromada/recpack";

let seed = 7; const rnd = (n) => (seed = (seed * 16807) % 2147483647) % n;
const yesterday = Array.from({ length: 2000 }, (_, i) => ({
  id: i, name: `Product ${i}`, price: 5 + rnd(500), stock: rnd(100),
  specs: { color: ["red", "blue", "green"][rnd(3)], weightKg: rnd(50) / 10, madeIn: "UA" },
}));
const today = structuredClone(yesterday);
for (let k = 0; k < 100; k++) { const p = today[rnd(today.length)]; p.price += 1; p.specs.color = "black"; } // 5% changed

// the day's change: one small patch per product that changed
const changes = [];
today.forEach((cur, i) => { const p = patch(yesterday[i], cur, { deep: true }); if (Object.keys(p).length) changes.push({ id: cur.id, p }); });

const full = pack(today), diff = pack(changes);
console.log(`full copy of today: ${(full.bytes.length / 1024).toFixed(1)} KB`);
console.log(`only the changes:   ${(diff.bytes.length / 1024).toFixed(1)} KB (${changes.length} products changed)`);

// rebuilding today from yesterday and the stored changes
const rebuilt = structuredClone(yesterday);
for (const { id, p } of unpack(diff)) rebuilt[id] = applyPatch(rebuilt[id], p);
console.log(`today rebuilt exactly: ${JSON.stringify(rebuilt) === JSON.stringify(today)}`);
