// recpack beside gzip, brotli, zstd, MessagePack and CBOR: npx tsx bench/compare.ts [file.jsonl[.gz]]
// MessagePack and CBOR are not dependencies of recpack: npm i --no-save msgpackr cbor-x (rows without them are left out).
// Three sets: a service's log (generated, the same every run), nested orders (generated) and 200 real crawled pages.
// Every row is checked: what comes back is the same JSON. Times are the median of 7 runs, the whole set in one block.
import { readFileSync } from "node:fs";
import { brotliCompressSync, brotliDecompressSync, constants as C, gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { pack, type Packed, unpack } from "../src/index.js";

let seed = 1;
const rnd = (n: number) => { seed = (seed * 16807) % 2147483647; return seed % n; };
const one = <T>(a: readonly T[]) => a[rnd(a.length)]!;
let t = Date.UTC(2026, 10, 1);
const log = Array.from({ length: 17_000 }, () => {
  t += rnd(4000); const failed = rnd(40) === 0;
  return { time: new Date(t).toISOString(), request: Array.from({ length: 4 }, () => rnd(65_536).toString(16).padStart(4, "0")).join(""), level: failed ? "error" : one(["info", "info", "info", "debug"]), service: one(["web", "api", "worker"]),
    method: one(["GET", "GET", "GET", "POST"]), path: `/${one(["items", "users", "orders"])}/${rnd(5000)}`, status: failed ? one([500, 502, 404]) : 200, ms: 3 + rnd(400), user: `u${rnd(900)}`, msg: failed ? "request failed" : "request done" };
});
const orders = Array.from({ length: 5000 }, (_, i) => ({ id: 100_000 + i, customer: { name: `${one(["Ada", "Alan", "Grace", "Linus", "Edsger"])} ${one(["North", "Rivers", "Stone", "Field"])}`, tags: [one(["new", "vip", "b2b"]), `group-${rnd(50)}`] },
  geo: { lat: (rnd(180_000) - 90_000) / 1000, lon: (rnd(360_000) - 180_000) / 1000 }, items: Array.from({ length: 1 + rnd(4) }, () => ({ sku: `SKU-${rnd(9000)}`, qty: 1 + rnd(5), price: rnd(100_000) / 100 })), note: rnd(3) ? null : "leave at the door" }));
const read = (f: string) => { const b = readFileSync(f); return (f.endsWith(".gz") ? gunzipSync(b) : b).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown); };
const file = process.argv[2];
const sets: Array<[string, unknown[]]> = file ? [[file, read(file)]] : [["log, 17 000 lines", log], ["nested orders, 5 000", orders], ["200 crawled pages", read(new URL("../test/fixtures/pages-200.jsonl.gz", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"))]];

const zstd = (b: Uint8Array) => zstdCompressSync(b, { params: { [C.ZSTD_c_compressionLevel]: 9 } });
const br = (b: Uint8Array) => brotliCompressSync(b, { params: { [C.BROTLI_PARAM_QUALITY]: 5 } });
type Row = [string, (r: unknown[]) => { length: number }, (b: never) => unknown];
const rows: Row[] = [
  ["JSON + gzip 6", (r) => gzipSync(JSON.stringify(r)), (b: Buffer) => JSON.parse(gunzipSync(b).toString("utf8"))],
  ["JSON + brotli 5", (r) => br(Buffer.from(JSON.stringify(r))), (b: Buffer) => JSON.parse(brotliDecompressSync(b).toString("utf8"))],
  ["JSON + zstd 9", (r) => zstd(Buffer.from(JSON.stringify(r))), (b: Buffer) => JSON.parse(zstdDecompressSync(b).toString("utf8"))],
];
const load = async (name: string) => { try { return (await import(name)) as { pack?: (v: unknown) => Buffer; encode: (v: unknown) => Buffer; unpack?: (b: Buffer) => unknown; decode: (b: Buffer) => unknown }; } catch { console.log(`(${name} is not installed)`); return null; } };
const mp = await load("msgpackr"), cbor = await load("cbor-x");
if (mp) rows.push(["MessagePack", (r) => mp.pack!(r), (b: Buffer) => mp.unpack!(b)], ["MessagePack + zstd 9", (r) => zstd(mp.pack!(r)), (b: Buffer) => mp.unpack!(zstdDecompressSync(b))]);
if (cbor) rows.push(["CBOR + zstd 9", (r) => zstd(cbor.encode(r)), (b: Buffer) => cbor.decode(zstdDecompressSync(b))]);
const rp = (o: object): Row[1] => (r) => Object.assign(pack(r, o), { length: 0 });
rows.push(["recpack", rp({}), (p: Packed) => unpack(p)], ["recpack, small", rp({ small: true }), (p: Packed) => unpack(p)]);

const median = (f: () => void) => { const a: number[] = []; for (let i = 0; i < 7; i++) { const s = performance.now(); f(); a.push(performance.now() - s); } return a.sort((x, y) => x - y)[3]!; };
console.log(`Node ${process.version}`);
for (const [name, records] of sets) {
  const want = JSON.stringify(records), size = Buffer.byteLength(want);
  console.log(`\n${name}: ${(size / 1000).toFixed(0)} KB of JSON`);
  for (const [label, enc, dec] of rows) {
    const out = enc(records), bytes = (out as unknown as Packed).bytes?.length ?? out.length;
    const exact = JSON.stringify(dec(out as never)) === want;
    console.log(`  ${label.padEnd(21)} ${(bytes / 1000).toFixed(1).padStart(8)} KB  x${(size / bytes).toFixed(1).padEnd(5)} write ${median(() => { enc(records); }).toFixed(1).padStart(6)} ms  read ${median(() => { dec(out as never); }).toFixed(1).padStart(6)} ms${exact ? "" : "  NOT THE SAME JSON"}`);
  }
}
