// The golden vectors added in 1.4 (columns v2, codecs 5 and 6). Written once, by hand; never rewritten.
//   npx tsx test/vectors/make-1.4.ts
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeColumns, pack, PAGE } from "../../src/index.js";
import { INPUT } from "./input.js";

const dir = dirname(fileURLToPath(import.meta.url)), file = join(dir, "vectors.json");
const v = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
const put = (key: string, name: string, b: Uint8Array) => { if (v[key]) throw new Error(key + " exists: vectors are never rewritten"); writeFileSync(join(dir, "bin", name), b); v[key] = name; };
put("columnsV2Shared", "columns-v2-shared.bin", encodeColumns(INPUT, { profile: PAGE, table: ["https://site.example/", "https://site.example/a"], version: 2 }));
for (const codec of [5, 6]) put("block" + codec, `block-${codec}.bin`, pack(INPUT, { codec }).bytes);
writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
console.log(v);
