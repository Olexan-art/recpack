// Writes the golden vectors (run by hand, once per new format; never to "fix" a failing vector test):
//   npx tsx test/vectors/make.ts
// Each vector is the input, the bytes this version wrote for it, and what reading them must give back. vectors.test.ts
// checks that every stored vector still reads (formats are read forever) and that the uncompressed layouts are written
// byte for byte the same (the encoder is deterministic and the format did not drift).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveFile, encodeColumns, pack, packTable, PAGE } from "../../src/index.js";
import { INPUT, TABLE, TABLE_OPTS } from "./input.js";

const dir = dirname(fileURLToPath(import.meta.url)), v = JSON.parse(JSON.stringify({ version: "1.3.0" })) as Record<string, unknown>;
mkdirSync(join(dir, "bin"), { recursive: true });
const put = (name: string, b: Uint8Array) => { writeFileSync(join(dir, "bin", name), b); return name; };
v.columnsGeneric = put("columns-generic.bin", encodeColumns(INPUT));
v.columnsPage = put("columns-page.bin", encodeColumns(INPUT, { profile: PAGE }));
v.columnsShared = put("columns-shared.bin", encodeColumns(INPUT, { table: ["https://site.example/", "https://site.example/a"] }));
for (const codec of [1, 2, 3, 4]) v["block" + codec] = put(`block-${codec}.bin`, pack(INPUT, { codec }).bytes);
v.table = put("table.bin", packTable(TABLE, TABLE_OPTS));
const src = join(dir, "bin", "archive-src.txt");
writeFileSync(src, "line of text\n".repeat(30_000) + "tail");
archiveFile(src, join(dir, "bin", "archive.rpa"), { chunk: 64 * 1024 });
v.archive = "archive.rpa";
writeFileSync(join(dir, "vectors.json"), JSON.stringify(v, null, 2) + "\n");
console.log(v);
