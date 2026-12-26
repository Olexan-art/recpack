// Run by review114.test.ts with no-dictionary.mjs loaded first: what recpack does where Node ignores dictionaries.
import { readFileSync } from "node:fs";
import { bestCodec, CAPS, HAS_ZSTD_DICTIONARY, pack, packAsync, unpack, unpackAsync } from "../../src/index.js";

const f = JSON.parse(readFileSync(new URL("./codec7.json", import.meta.url), "utf8")) as { dictionary: string; records: unknown[]; used: string; ignored: string };
const dictionary = Buffer.from(f.dictionary, "base64"), o = { dictionaries: [dictionary] }, want = JSON.stringify(f.records);
const tell = async (run: () => unknown) => { try { return JSON.stringify(await run()) === want ? "same" : "other"; } catch (e) { return [(e as Error).name, (e as { code?: string }).code, (e as Error).message]; } };
const block = (s: string, codec = 7) => ({ codec, bytes: Buffer.from(s, "base64") });
const mine = [pack(f.records, { codec: 7, dictionary }), await packAsync(f.records, { codec: 7, dictionary })];
console.log(JSON.stringify({
  has: HAS_ZSTD_DICTIONARY, says7: CAPS.includes("rp7"), best: bestCodec(["rp3", "rp5", "rp7"], [7, 5]),
  codecs: mine.map((p) => p.codec), blocks: mine.map((p) => p.bytes.toString("base64")),
  readMine: [await tell(() => unpack(mine[0]!)), await tell(() => unpackAsync(mine[1]!))],
  ignored: [await tell(() => unpack(block(f.ignored), o)), await tell(() => unpackAsync(block(f.ignored), o))],
  used: [await tell(() => unpack(block(f.used), o)), await tell(() => unpackAsync(block(f.used), o))],
  noDictionary: await tell(() => pack(f.records, { codec: 7 })),
}));
