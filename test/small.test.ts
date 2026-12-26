// 1.15: codecs 8 and 9 (columns v3) and `small`: byte-exact on batches long enough for every layout, smaller than codec 3,
// and nothing but a FormatError from damaged bytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { Reader, Writer } from "../src/bytes.js";
import { decDec, decInts, decTemplates, encDec, encInts, encTemplates } from "../src/columns3.js";
import { bestCodec, CODEC, decodeColumns, encodeColumns, FormatError, HAS_ZSTD, pack, packAsync, unpack, unpackAsync } from "../src/index.js";

let seed = 7;
const rnd = (n: number) => { seed = (seed * 16807) % 2147483647; return seed % n; };
const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
const json = JSON.stringify;
const LOG = many(3000, (i) => ({ at: new Date(1.79e12 + i * 1000 + rnd(900)).toISOString(), id: i * 3, ms: rnd(400), path: `/items/${rnd(5000)}/view`, user: `u${rnd(900)}`, price: rnd(100000) / 100, trace: rnd(2 ** 31 - 1).toString(16).padStart(8, "0"), url: `https://x.test/${rnd(300)}` }));

test("integers: every layout gives the same numbers back", () => {
  const M = 2 ** 52;
  for (const vals of [[], [5], many(31, (i) => i), many(500, (i) => i), many(500, () => rnd(1e6) - 5e5), many(500, (i) => 1.79e12 + i * 1000 + rnd(9)), many(40, (i) => (i % 2 ? M : -M)), many(40, () => 7), many(500, (i) => rnd(2 ** 31 - 1) * 2 ** 20 - (i % 2) * 3)]) {
    const w = new Writer(); encInts(w, vals); const r = new Reader(w.out());
    assert.deepEqual(decInts(r, vals.length), vals); assert.equal(r.left, 0);
  }
});

test("decimals and strings with a number are kept so only when they read back the same", () => {
  for (const [vals, fits] of [[[0.1, 0.25, -3], true], [[1.005, 2.675, 0.1 + 0.2], false], [[-0, 0.5], false], [[1e300], false], [[1e-12], false], [[0.5, 0.000000001], true]] as Array<[number[], boolean]>) {
    const w = new Writer(); assert.equal(encDec(w, vals), fits, json(vals)); if (fits) assert.deepEqual(decDec(new Reader(w.out()), vals.length), vals);
  }
  const good = many(100, (i) => `/a1/${rnd(9999)}${i % 2 ? "/x" : ""}`), w = new Writer(); assert.ok(encTemplates(w, good)); assert.deepEqual(decTemplates(new Reader(w.out()), 100), good);
  for (const bad of ["/a/007", "/a/", "12345678901234567", `${"x".repeat(300)}1`]) assert.equal(encTemplates(new Writer(), [...good, bad]), false, bad);
});

test("records come back byte for byte through codecs 8 and 9, and `small` is the smaller block", async () => {
  const pages = gunzipSync(readFileSync(new URL("./fixtures/pages-200.jsonl.gz", import.meta.url))).toString("utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
  const odd = many(200, (i) => ({ n: [-0, 1e300, 2 ** 53 + 2, 0.1, i][i % 5], s: ["\ud800", "/a/01", "", "é9", `k${i}`][i % 5], h: "ab".repeat(4 + (i % 3)), b: Buffer.from(many(12 + (i % 4), () => rnd(256))).toString("base64"), t: i % 9 ? new Date(i * 1e9).toISOString() : "0000-00-00T00:00:00.000Z", x: i % 4 ? null : { deep: [i, `v${i}`] } }));
  for (const [name, recs, less] of [["log", LOG, 0.9], ["pages", pages, 0.97], ["odd", odd, 9]] as Array<[string, unknown[], number]>) {
    for (const codec of HAS_ZSTD ? [CODEC.COLUMNS3_ZSTD, CODEC.COLUMNS3_BROTLI] : [CODEC.COLUMNS3_BROTLI]) assert.equal(json(unpack(pack(recs, { codec }))), json(recs), `${name}, codec ${codec}`);
    const p = pack(recs, { small: true }), a = await packAsync(recs, { small: true });
    assert.equal(p.codec, HAS_ZSTD ? CODEC.COLUMNS3_ZSTD : CODEC.COLUMNS3_BROTLI); assert.equal(json(await unpackAsync(a)), json(recs));
    assert.ok(p.bytes.length < pack(recs).bytes.length * less, `${name}: ${p.bytes.length} against ${pack(recs).bytes.length}`);
  }
});

test("the default stays readable by older versions, and `small` keeps a codec asked for", () => {
  assert.equal(pack(LOG).codec, HAS_ZSTD ? CODEC.COLUMNS_ZSTD : CODEC.COLUMNS_BROTLI);
  const p = pack(LOG, { small: true, codec: CODEC.COLUMNS_BROTLI }); assert.equal(p.codec, CODEC.COLUMNS_BROTLI); assert.equal(json(unpack(p)), json(LOG));
  assert.equal(bestCodec(["rp1", "rp3", "rp8"]), HAS_ZSTD ? 3 : 0);
  // a key with a lone surrogate cannot be a column: JSON lines, as with every column codec
  assert.ok([1, 2].includes(pack([{ "k\ud800": 1 }], { small: true }).codec));
  // the new column types belong to version 3 alone
  const v3 = encodeColumns(LOG, { version: 3 }), old = Buffer.from(v3); old[2] = 2; assert.throws(() => decodeColumns(old), FormatError);
});

test("damaged version 3 batches are a FormatError, never another exception", () => {
  const raw = encodeColumns(LOG.slice(0, 200), { version: 3 });
  for (let i = 0; i < 4000; i++) {
    const b = Buffer.from(raw); for (let k = 1 + rnd(3); k > 0; k--) b[rnd(b.length)] = rnd(256);
    try { decodeColumns(i % 4 ? b : b.subarray(0, rnd(b.length))); } catch (e) { assert.ok(e instanceof FormatError, String(e)); assert.ok(!(e.cause instanceof RangeError && /Invalid array length/.test(String(e.cause)))); }
  }
});
