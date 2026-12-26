// recpack against gzip, brotli, zstd, MessagePack and CBOR on a journal: npx tsx bench/journal.ts [file.jsonl[.gz]]
// MessagePack and CBOR are not dependencies of recpack: npm i --no-save msgpackr cbor-x (rows without them are left out).
// Without a file: 17 000 lines of a service's log, made the same way on every run (random within each field; nothing
// secret, nothing real). gzip, brotli and zstd get the same JSON lines, or what MessagePack and CBOR made of the records; recpack's block is checked byte-exact on the way back.
import { readFileSync } from "node:fs";
import { brotliCompressSync, constants, gunzipSync, gzipSync, zstdCompressSync } from "node:zlib";
import { CODEC, pack, unpack } from "../src/index.js";

let seed = 1;
const rnd = (n: number) => {
  seed = (seed * 16807) % 2147483647;
  return seed % n;
};
const one = <T>(a: readonly T[]) => a[rnd(a.length)]!;
function journal(n: number) {
  let t = Date.UTC(2026, 10, 1);
  return Array.from({ length: n }, () => {
    t += rnd(4000);
    const failed = rnd(40) === 0;
    return {
      time: new Date(t).toISOString(), request: Array.from({ length: 4 }, () => rnd(65_536).toString(16).padStart(4, "0")).join(""), level: failed ? "error" : one(["info", "info", "info", "debug"]), service: one(["web", "api", "worker"]),
      method: one(["GET", "GET", "GET", "POST"]), path: `/${one(["items", "users", "orders"])}/${rnd(5000)}`,
      status: failed ? one([500, 502, 404]) : 200, ms: 3 + rnd(400), user: `u${rnd(900)}`, msg: failed ? "request failed" : "request done",
    };
  });
}
const file = process.argv[2], raw = file ? readFileSync(file) : null;
const records = raw ? (file!.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown) : journal(17_000);
const json = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"));
const zstd = (level: number, b: Uint8Array = json) => zstdCompressSync(b, { params: { [constants.ZSTD_c_compressionLevel]: level } }).length;
const brotli = (q: number) => brotliCompressSync(json, { params: { [constants.BROTLI_PARAM_QUALITY]: q } }).length;
const block = (o: { codec?: number; small?: boolean }) => { const p = pack(records, o); if (JSON.stringify(unpack(p)) !== JSON.stringify(records)) throw new Error(`codec ${p.codec}: not byte-exact`); return p.bytes.length; };
const load = async (name: string) => { try { return (await import(name)) as { encode: (v: unknown) => Uint8Array }; } catch { console.log(`(${name} is not installed)`); return null; } };
const mp = await load("msgpackr"), cbor = await load("cbor-x");
console.log(`${records.length} records, ${(json.length / 1000).toFixed(0)} KB as JSON lines, Node ${process.version}`);
for (const [name, bytes] of [
  ["gzip 6 (its default)", gzipSync(json).length], ["gzip 9", gzipSync(json, { level: 9 }).length], ["brotli 5", brotli(5)], ["zstd 9", zstd(9)],
  ...(mp ? [["MessagePack + zstd 9", zstd(9, mp.encode(records))]] : []), ...(cbor ? [["CBOR + zstd 9", zstd(9, cbor.encode(records))]] : []),
  ["recpack (its default)", block({ codec: CODEC.COLUMNS_ZSTD })], ["recpack, brotli", block({ codec: CODEC.COLUMNS_BROTLI })], ["recpack, small", block({ small: true })],
] as Array<[string, number]>) console.log(`${name.padEnd(22)} ${(bytes / 1000).toFixed(0).padStart(5)} KB  x${(json.length / bytes).toFixed(1)}`);
