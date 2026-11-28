import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { CAPS, CODEC, FormatError, GENERIC, PAGE, bestCodec, decodeColumns, encodeColumns, pack, unpack } from "../src/index.js";

const same = (a: unknown, b: unknown) => assert.equal(JSON.stringify(a), JSON.stringify(b));

/** Records shaped like crawled pages, with the awkward cases a real crawl has. */
function pages(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    crawledAt: new Date(1795795009107 + i * 1337).toISOString(),
    url: `https://example.test/p/${i}/`, finalUrl: i % 7 ? `https://example.test/p/${i}/` : `https://example.test/q/${i}`,
    status: i % 11 ? 200 : 404, title: i % 5 ? "Page " + i : "", titleLength: i % 5 ? ("Page " + i).length : 3,
    metaDescription: i % 3 ? "About " + i : "", wordCount: 300 + i, rawWordCount: i % 4 ? 300 + i : 12,
    ratio: i / 7, big: 2 ** 60, neg: -i, zero: i % 2 ? 0 : -0, maybe: i % 2 ? null : "x", flag: i % 2 === 0,
    canonical: i % 9 ? `https://example.test/p/${i}/` : "",
    headers: { "content-type": "text/html", date: new Date(1795795009000 + i * 1000).toUTCString(), etag: i % 2 ? "a1b2c3d4e5f6" : "W/\"xyz\"" },
    contentHash: (i * 2654435761 >>> 0).toString(16).padStart(8, "0") + "deadbeef",
    textSig: Buffer.alloc(24, i).toString("base64"),
    internalOutlinks: Array.from({ length: 40 }, (_, k) => `https://example.test/menu/${k}/`).concat(i % 2 ? [`https://example.test/p/${i + 1}/`] : []),
    externalOutlinks: i % 3 ? ["https://other.test/"] : [],
    images: i % 4 ? [{ src: "https://example.test/i.png", alt: "", w: 10 }] : [],
    social: { ogTitle: i % 2 ? "Page " + i : "Other", ogUrl: `https://example.test/p/${i}/` },
    mixed: i % 2 ? [1, "a", null, { b: true }] : { k: [1, 2] },
    ...(i % 6 ? {} : { onlySome: "yes", ["__proto__"]: { polluted: true } }),
  }));
}

test("columns: byte-exact JSON back, every awkward value and key order included", () => {
  for (const profile of [GENERIC, PAGE]) {
    const recs = JSON.parse(JSON.stringify(pages(120)));
    const { records } = decodeColumns(encodeColumns(recs, { profile }));
    same(records, recs);
    assert.equal(({} as any).polluted, undefined, "no prototype pollution");
    assert.ok(Object.hasOwn(records[0] as object, "__proto__"));
  }
});

test("pack and unpack through every codec this build has", () => {
  const recs = pages(50);
  for (const c of CAPS.map((x) => Number(x.slice(2)))) { const dictionary = Buffer.from("recpack test dictionary ".repeat(100)); same(unpack(pack(recs, { codec: c, dictionary }), { dictionaries: [dictionary] }), JSON.parse(JSON.stringify(recs))); }
});

test("a shared string table: a batch carries only what it adds", () => {
  const recs = pages(50), table = recs.map((r) => r.url);
  const alone = encodeColumns(recs, { profile: PAGE }), shared = encodeColumns(recs, { profile: PAGE, table });
  assert.ok(shared.length < alone.length);
  same(decodeColumns(shared, { table }).records, JSON.parse(JSON.stringify(recs)));
  assert.throws(() => decodeColumns(shared, { table: table.slice(0, 3) }), FormatError);
});

test("a broken or hostile block is refused, never half-read", () => {
  const good = pack(pages(20), { codec: CODEC.COLUMNS_ZSTD });
  assert.throws(() => unpack({ codec: 99, bytes: good.bytes }), FormatError);
  assert.throws(() => unpack({ codec: good.codec, bytes: good.bytes.subarray(0, good.bytes.length >> 1) }), FormatError);
  const raw = encodeColumns(pages(20), { profile: PAGE });
  for (let cut = 4; cut < raw.length; cut += 97) assert.throws(() => decodeColumns(raw.subarray(0, cut)), FormatError, "cut at " + cut);
  for (let i = 0; i < 200; i++) {
    const bad = Buffer.from(raw); bad[5 + ((i * 7919) % (bad.length - 5))] ^= 1 + (i % 255);
    try { decodeColumns(bad); } catch (e) { assert.ok(e instanceof FormatError || e instanceof SyntaxError || e instanceof RangeError, String(e)); }
  }
});

test("codec choice follows what the other side says it decodes", () => {
  assert.equal(bestCodec([]), 0);
  assert.equal(bestCodec(["rp2"]), 2);
  assert.equal(bestCodec(CAPS), CAPS.includes("rp3") ? 3 : 4);
});

// The research sample (1000 real pages of one site), when it is on this machine: columns must beat JSON + zstd.
// RECPACK_SAMPLE: a JSON-lines file of real pages (or .gz); by default the 200 anonymised pages kept with the tests
const SAMPLE = process.env.RECPACK_SAMPLE || fileURLToPath(new URL("./fixtures/pages-200.jsonl.gz", import.meta.url));
const sampleText = () => { const b = readFileSync(SAMPLE); return (SAMPLE.endsWith(".gz") ? gunzipSync(b) : b).toString("utf8"); };
test("on real pages: smaller than JSON + zstd, byte-exact", { skip: !SAMPLE || !existsSync(SAMPLE) }, () => {
  const recs = sampleText().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  let json = 0, cols = 0, raw = 0;
  for (let i = 0; i < recs.length; i += 50) {
    const b = recs.slice(i, i + 50);
    raw += Buffer.byteLength(b.map((r) => JSON.stringify(r)).join("\n"));
    json += pack(b, { codec: CODEC.JSON_ZSTD }).bytes.length;
    const p = pack(b, { codec: CODEC.COLUMNS_ZSTD }); cols += p.bytes.length;
    same(unpack(p), b);
  }
  const kb = (n: number) => (n / recs.length / 1024).toFixed(3);
  console.log(`raw ${kb(raw)} KB/page, json+zstd ${kb(json)} (x${(raw / json).toFixed(1)}), columns+zstd ${kb(cols)} (x${(raw / cols).toFixed(1)})`);
  assert.ok(cols < json);
});
