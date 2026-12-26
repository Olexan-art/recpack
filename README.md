# recpack

**Shrink arrays of JSON records 13-18x: 21-49 % smaller than JSON + zstd, 25-54 % smaller than MessagePack + zstd.** Zero
dependencies, and what comes back is the same JSON, byte for byte. A columnar format for Node.js, with tables, deep deltas and
chunked archives.

[![npm](https://img.shields.io/npm/v/%40hromada%2Frecpack)](https://www.npmjs.com/package/@hromada/recpack)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/Olexan-art/recpack/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.15-brightgreen)](https://github.com/Olexan-art/recpack/blob/main/package.json)
[![deps](https://img.shields.io/badge/dependencies-0-brightgreen)](https://github.com/Olexan-art/recpack/blob/main/package.json)

English · [Українська](https://github.com/Olexan-art/recpack/blob/main/docs/README.uk.md) · [Docs and examples](https://hromada.pages.dev/recpack/)

```sh
npm i @hromada/recpack
```

> In production: it stores the crawls of [GLLmolfar CLI](https://github.com/Olexan-art/gllmolfar-cli) (500 pages with their full texts: 10.3 MB of JSON -> 1.8 MB), and [@hromada/sync](https://www.npmjs.com/package/@hromada/sync) cuts files into chunks with it.

<sub>13-18x is `pack(records, { small: true })` on the three sets of the [benchmarks](https://github.com/Olexan-art/recpack/blob/main/README.md#benchmarks); the faster default gives 9-17x.</sub>

Arrays of JSON objects go in, a compact versioned block comes out, and `JSON.stringify` of what comes back is **the same
string, byte for byte**: key order, numbers past 2^53, lone surrogates and all. Columns of millions of rows, patches
between two versions of a nested object, and files of any size in checked, content-defined chunks. Nothing but
Node's own `zlib`.

<img alt="200 crawled pages: 1.73 MB of JSON packed to 102 KB, unpacked byte-exact" src="https://raw.githubusercontent.com/Olexan-art/recpack/main/docs/demo.gif">

<sub>One block of all 200 pages (x16.9); the table below packs them in batches of 50 (x14.6).</sub>

```ts
import { pack, unpack, packTable, unpackTable } from "@hromada/recpack";
const block = pack(records);                                 // { codec: 3, bytes }: columns + zstd
JSON.stringify(unpack(block)) === JSON.stringify(records);   // always true
const file = packTable({ day: days, page: pages, clicks }, { delta: ["day"] });   // a Buffer
const { rows, cols } = unpackTable(file, { columns: ["clicks"] });                // only what you ask for
```

## 4 things it replaces

1. **JSON or NDJSON + gzip/zstd on disk**: `pack` / `unpack`. Logs and nested records take 44-49 % less than JSON + zstd with `small`, 19-35 % less with the default.
2. **A Parquet or Arrow stack, when all you need is Node.js and a few columns**: `packTable` / `unpackTable` read only the columns you name.
3. **A full copy for every snapshot**: `patch` / `applyPatch` keep what changed between two versions of a nested object (experimental).
4. **Uploading a whole file again after a small edit**: `archiveFile` with `cdc` cuts by content (FastCDC), so an edit changes only the chunks around it.

**Examples you can run:** [examples/](https://github.com/Olexan-art/recpack/tree/main/examples) - JSON logs shrunk, a daily history kept as patches, one column of a
100 000-row table read alone, a checked backup; each a whole program of about 20 lines (`node examples/01-shrink-json.mjs`).

## New in 1.15

- **`pack(records, { small: true })`**: blocks 15 % smaller on a service's log, 37 % on nested orders, 8 % on crawled pages. Slower to
  write, about as fast to read. The reader needs recpack 1.15; what `pack` writes without it is read by older versions as before.

Everything in [CHANGELOG.md](https://github.com/Olexan-art/recpack/blob/main/CHANGELOG.md).

## Benchmarks

Size in KB, and milliseconds to write / read, the whole set in one block. Reproduce: `npm ci && npm i --no-save msgpackr cbor-x
&& npx tsx bench/compare.ts`; give it a `.jsonl` file to measure your own.
The log alone, with more settings: `npx tsx bench/journal.ts`. AMD Ryzen 9 8945HS, Node 22.22, Windows 11.

| | Service log, 17,000 lines (3,235 KB) | Nested orders, 5,000 (1,197 KB) | 200 crawled pages (1,730 KB) |
|---|---|---|---|
| JSON + gzip 6 | 490 · 39 / 15 | 192 · 18 / 10 | 156 · 17 / 8 |
| JSON + zstd 9 | 448 · 46 / 14 | 171 · 24 / 10 | 119 · 16 / 8 |
| MessagePack | 2,578 · **8** / 16 | 998 · **4 / 6** | 1,605 · **4 / 4** |
| MessagePack + zstd 9 | 452 · 44 / 17 | 190 · 21 / 8 | 126 · 13 / 5 |
| CBOR + zstd 9 | 453 · 43 / 19 | 190 · 23 / 8 | 126 · 14 / 5 |
| **recpack** (the default) | 292 · 67 / 24 | 139 · 28 / 12 | 102 · 19 / 6 |
| **recpack, `small`** | **249** · 110 / 26 | **88** · 43 / 10 | **94** · 39 / 6 |

The log and the orders are generated, the same on every run; the pages are real. Where recpack is not the choice: MessagePack writes
several times faster, and records that are mostly running text gain little (150 long pages: 5 % under JSON + zstd, 11 % with `small`).

Records: 200 real crawled web pages (`test/fixtures/pages-200.jsonl.gz`), batches of 50, every block checked
byte-exact on the way back. AMD Ryzen 9 8945HS, Node 22.22, Windows 11. Reproduce: `npm ci && npx tsx bench/records.ts`.

| Codec | Layout | Bytes a record | Smaller than JSON | Pack / unpack (MB of JSON a second) |
|---|---|---|---|---|
| 1 | JSON lines + zstd 9 | 670 | x12.9 | 81 / 129 |
| 3 | **columns + zstd 9** (the default) | 593 | **x14.6** | 54 / 135 |
| 4 | columns + brotli 5 | 561 | x15.4 | 52 / 190 |
| 5 | columns v2 + zstd | 593 | x14.6 | 65 / 174 |

Honest reading: on records like these zstd alone already gets x13; the columns add 13-19 % on top, more on records
that repeat structure (URLs, timestamps, enums). What zstd alone does not give you is the byte-exact round trip
with a schema-free columnar layout, and tables you can read a column at a time.

Tables (`packTable`), measured on search-analytics exports:

| File | JSON | Table | Write / read |
|---|---|---|---|
| Day x page history, 2.3 million rows, 149,080 pages | 51.2 MB | 8.8 MB (x5.8) | 1.3 s / 0.25 s |
| Page x query pairs, 100,000 rows | 16.3 MB | 1.1 MB (x14.4) | 0.16 s / 0.16 s |

Archives (`archiveFile`, `bench/archive.ts <file>`): 9.2 MB of JSON lines -> 0.73 MB at 367 MB/s packing; video and
images are stored as they are (already compressed) at 250+ MB/s; one byte inserted at the start of a 16 MB file keeps 98 %
of the content-defined chunks (`cdc`).

## When NOT to use recpack

- **You need queries.** It is a format, not a database: no indexes, no SQL. Use SQLite, DuckDB or Parquet.
- **Other languages must read it.** It is TypeScript/Node only; the format is documented ([FORMAT.md](https://github.com/Olexan-art/recpack/blob/main/FORMAT.md), golden vectors in
  `test/vectors`), but there is no reader in another language yet. Parquet or Arrow are everywhere.
- **Tiny payloads.** Under a few hundred bytes plain JSON + zstd is as good.
- **Secrecy or authenticity.** It does not encrypt or sign; put it inside a channel that does (for example hromada).
- **Browsers.** It needs `node:zlib` with zstd (Node 22.15+).

## What is in it

| Import | What | Stability |
|---|---|---|
| `@hromada/recpack` | `pack`, `unpack` (and async), `bestCodec`, `CAPS`, `makeDictionary`, `FormatError`, and everything below | stable |
| `@hromada/recpack/table` | `packTable`, `unpackTable` (and async), `orderBy`, `reorder`: int, decimal, f64, string, bool columns, nulls, projection, typed arrays | stable |
| `@hromada/recpack/archive` | `archiveFile`, `extractFile`, `archiveInfo` (and async), `cdcCut`: any file in checked 1 MB or content-defined chunks | stable |
| `@hromada/recpack/delta` | `patch`, `applyPatch` (deep), `digests`, `patchByDigests` | experimental |
| `@hromada/recpack/columns` | `encodeColumns`, `decodeColumns`, profiles | stable |
| `@hromada/recpack/internal` | `Writer`, `Reader` | no guarantees |

- **Codecs** 1-9: JSON lines or columns, zstd or brotli, codec 7 with a dictionary named by its hash. A codec number is
  never reused; a reader that meets one it does not know throws `FormatError`. Peers exchange `CAPS` and send only what
  the other side decodes (`bestCodec`).
- **Columns**: booleans as bits, integers as zigzag varints, ISO times as deltas, hex and base64 as bytes, repeated
  strings as a dictionary, URLs as ids, objects' key orders as shapes. A **profile** names fields that usually equal a
  function of others; it changes the size only, never what comes back.
- **Safety**: anything wrong with a block, table or archive is a `FormatError`, never another exception; every decoder
  has limits by default (`maxBytes`, `maxValues`, `maxRows`, `maxTotalBytes`, `maxCells`; those on values and cells follow the
  size of the data; `extractFile` stops at 20 GiB unless told
  otherwise). Details: [SECURITY.md](https://github.com/Olexan-art/recpack/blob/main/SECURITY.md).

The byte layout: [FORMAT.md](https://github.com/Olexan-art/recpack/blob/main/FORMAT.md). Changes: [CHANGELOG.md](https://github.com/Olexan-art/recpack/blob/main/CHANGELOG.md). For agents and LLMs:
[AGENTS.md](https://github.com/Olexan-art/recpack/blob/main/AGENTS.md), [llms.txt](https://github.com/Olexan-art/recpack/blob/main/llms.txt).

## Develop

```sh
npm ci && npm test        # 123 tests; npm run typecheck, npm run lint, npm run build
```

Node 22.15 or later (zstd in `node:zlib`). No dependencies. recpack grew out of the GLLmolfar app's crawl store.
Licence: Apache-2.0.
