import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { CODEC, applyPatch, digests, pack, patch, patchByDigests, unpack } from "../src/index.js";

const same = (a: unknown, b: unknown) => assert.equal(JSON.stringify(a), JSON.stringify(b));
const prev = { url: "https://example.test/", crawledAt: "2026-11-20T10:00:00.000Z", status: 200, title: "Home", gone: 1, h2: ["a", "b"], headers: { date: "x" } };

test("patch: only what changed goes, and the earlier record plus the patch is the new one, byte for byte", () => {
  const cur = { url: "https://example.test/", crawledAt: "2026-11-27T10:00:00.000Z", status: 200, title: "Home", h2: ["a", "b", "c"], headers: { date: "y" }, added: true };
  const p = patch(prev, cur);
  assert.deepEqual(Object.keys(p.s!), ["crawledAt", "h2", "headers", "added"]);
  assert.deepEqual(p.d, ["gone"]);
  same(applyPatch(prev, p), cur);
  same(patch(prev, prev), {});
  const reordered = { status: 200, url: "https://example.test/", crawledAt: prev.crawledAt, title: "Home", gone: 1, h2: ["a", "b"], headers: { date: "x" } };
  same(applyPatch(prev, patch(prev, reordered)), reordered);
});

test("by digests: the other side has only 44 characters of the earlier record and still gets it back exactly", () => {
  const vol = ["crawledAt", "headers"];
  const d = digests(prev, vol);
  assert.equal(d.length, 44);
  const cur = { ...prev, crawledAt: "2026-11-27T10:00:00.000Z", headers: { date: "y" } };
  const p = patchByDigests(d, cur, vol);
  assert.deepEqual(Object.keys(p.s!).sort(), ["crawledAt", "headers"], "nothing but the volatile keys");
  same(applyPatch(prev, p), cur);
  const changed = { ...cur, title: "New home", extra: [1] } as Record<string, unknown>; delete changed.gone;
  same(applyPatch(prev, patchByDigests(d, changed, vol)), changed);
});

// RECPACK_SAMPLE: a JSON-lines file of real pages (or .gz); by default the 200 anonymised pages kept with the tests
const SAMPLE = process.env.RECPACK_SAMPLE || fileURLToPath(new URL("./fixtures/pages-200.jsonl.gz", import.meta.url));
const sampleText = () => { const b = readFileSync(SAMPLE); return (SAMPLE.endsWith(".gz") ? gunzipSync(b) : b).toString("utf8"); };
test("on real pages, a second crawl of the same site", { skip: !SAMPLE || !existsSync(SAMPLE) }, () => {
  const recs = sampleText().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // the earlier crawl: the same pages with another fetch's time, speed and answer headers (as Fable's simulation)
  const earlier = recs.map((r, i) => { const o = recs[(i + 1) % recs.length]; return { ...r, crawledAt: o.crawledAt, responseMs: o.responseMs, headers: o.headers }; });
  const vol = ["crawledAt", "responseMs", "headers"];
  for (const changedShare of [0, 0.1]) {
    const cur = recs.map((r, i) => (i % 10 < changedShare * 10 ? { ...r, title: r.title + " (new)", h2: [...(r.h2 ?? []), "New section"] } : r));
    let raw = 0, full = 0, local = 0, remote = 0;
    for (let i = 0; i < cur.length; i += 50) {
      const b = cur.slice(i, i + 50), e = earlier.slice(i, i + 50);
      raw += Buffer.byteLength(b.map((r) => JSON.stringify(r)).join("\n"));
      full += pack(b, { codec: CODEC.COLUMNS_ZSTD }).bytes.length;
      const lp = b.map((r, k) => patch(e[k], r)), pl = pack(lp, { codec: CODEC.COLUMNS_ZSTD });
      local += pl.bytes.length;
      (unpack(pl) as any[]).forEach((p, k) => { same(applyPatch(e[k], p), b[k]); });
      const rp = b.map((r, k) => patchByDigests(digests(e[k], vol), r, vol)), pr = pack(rp, { codec: CODEC.COLUMNS_ZSTD });
      remote += pr.bytes.length;
      (unpack(pr) as any[]).forEach((p, k) => { same(applyPatch(e[k], p), b[k]); });
    }
    const per = (n: number) => `${(n / cur.length).toFixed(0)} B/page x${(raw / n).toFixed(0)}`;
    console.log(`${changedShare * 100}% changed: full ${per(full)}, patch ${per(local)}, by digests ${per(remote)}`);
    assert.ok(local * 5 < full);
  }
});
