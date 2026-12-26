// The golden vectors of codecs 8 and 9 (1.15), written once: npx tsx test/vectors/make-1.15.ts. Never to "fix" a failing test.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeColumns, pack } from "../../src/index.js";
import { INPUT } from "./input.js";

const dir = import.meta.dirname, file = join(dir, "vectors.json"), v = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
const put = (key: string, name: string, b: Uint8Array) => { const at = join(dir, "bin", name); if (existsSync(at)) throw new Error(`${name} is there already`); writeFileSync(at, b); v[key] = name; };
// the records, and enough copies with other numbers for the layouts that need 32 values
const long = Array.from({ length: 60 }, (_, i) => ({ i: i * 7, at: new Date(1.79e12 + i * 1234).toISOString(), path: `/p/${(i * 37) % 90}`, price: i / 4, hex: (i * 99_991 + 4096).toString(16).padStart(8, "0"), text: `word ${"a".repeat(i % 5)}` }));
for (const codec of [8, 9]) { put(`block${codec}`, `block-${codec}.bin`, pack(INPUT, { codec }).bytes); put(`long${codec}`, `long-${codec}.bin`, pack(long, { codec }).bytes); }
put("columnsV3", "columns-v3.bin", encodeColumns(INPUT, { version: 3 }));
writeFileSync(join(dir, "vectors-long.json"), JSON.stringify(long) + "\n");
writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
