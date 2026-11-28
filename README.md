# recpack

Compact, versioned blocks of JSON records. Used by GLLmolfar's network (helpers' kept pages and the hand-back) and,
next, by the app's own crawl store. It has no dependencies beyond Node's `zlib` and nothing GLLmolfar-specific except
the `PAGE` profile.

```ts
import { pack, unpack, CAPS, bestCodec } from "./src/index.js";
const block = pack(records);                 // { codec: 3, bytes }: columns + zstd
const back = unpack(block);                  // JSON.stringify(back) === JSON.stringify(records)
const codec = bestCodec(peerCaps);           // what both sides decode; 0 = send plain JSON
```

## Use

Node 22.15 or later (zstd in `node:zlib`). No dependencies.

```sh
npm ci && npm run build && npm test
```

| Import | What | Stability |
|---|---|---|
| `recpack` | `pack`, `unpack`, `bestCodec`, `CAPS`, `FormatError`, and everything below | stable |
| `recpack/columns` | `encodeColumns`, `decodeColumns`, profiles | stable |
| `recpack/table` | `packTable`, `unpackTable`, `orderBy`, `reorder` | stable |
| `recpack/archive` | `archiveFile`, `extractFile`, `archiveInfo` | stable |
| `recpack/delta` | `patch`, `applyPatch`, `digests`, `patchByDigests` | experimental |
| `recpack/internal` | `Writer`, `Reader` | no guarantees |

Guarantees: `JSON.stringify(unpack(pack(x)))` equals `JSON.stringify(x)` for any array of JSON objects; anything wrong
with a block is a `FormatError`. The byte layout is in FORMAT.md, what the decoders defend against in SECURITY.md,
changes in CHANGELOG.md. Licence: Apache-2.0 (LICENSE, NOTICE).



A block is `codec number + bytes`. A number is never reused; a reader that meets one it does not know throws
`FormatError`. Peers exchange `CAPS` (`"rp1"`…) and send only what the other side decodes.

| Codec | Layout | Measured, 1000 real pages, blocks of 50 |
|---|---|---|
| 1 | JSON lines + zstd 9 | 0.72 KB/page, x13 |
| 2 | JSON lines + brotli 5 | 0.72 KB/page, x13 |
| 3 | columns + zstd 9 | 0.64 KB/page, x15 |
| 4 | columns + brotli 5 | — |

## Tables

`packTable(columns, { delta, ragged, level, extra })` keeps millions of rows of numbers and strings, one zstd frame per
column, and `unpackTable` gives them back exactly. Each column takes the narrowest kind its values allow, checked value by
value: integers as zigzag varints (optionally as differences from the row before), decimals as scaled integers, anything
else as doubles; strings with a dictionary when they repeat. A value or difference past 2^52 is never squeezed into an
integer, and a string with a lone surrogate is kept as its JSON text, so nothing is rounded or replaced. `ragged` lets a
row table carry its list of names and its daily totals in the same file. `orderBy` sorts rows by integer keys natively.

Measured on GLLmolfar's search watch files (rows sorted by page then day where that is allowed):

| File | JSON | Table | Write / read |
|---|---|---|---|
| Day x page history, 2.3 million rows, 149,080 pages | 51.2 MB | 8.8 MB (x5.8) | 1.3 s / 0.25 s |
| Query x page, four windows of 50,000 rows | 8.7 MB | 2.2 MB (x4.0) | 0.16 s / 0.05 s |
| Page x query pairs, 100,000 rows | 16.3 MB | 1.1 MB (x14.4) | 0.16 s / 0.16 s |



`archiveFile(src, dest)` keeps a file of any kind in an archive of 1 MB chunks, each compressed only when that saves 5 %
or more (zstd 3), each with SHA-256, the whole file too. `extractFile` checks every chunk and the whole file and names a
damaged chunk instead of handing out a broken file. `archiveInfo` reads only the manifest at the end.

Measured with `bench/archive.ts`:

| File | Size | Archive | Chunks compressed | Pack / unpack |
|---|---|---|---|---|
| Crawled pages (JSON lines) | 9.2 MB | 0.73 MB (x12.6) | 10 of 10 | 367 / 281 MB/s |
| Video (mp4) | 5.7 MB | 5.67 MB (x1, stored) | 0 of 6 | 251 / 363 MB/s |
| Audio (PCM wav) | 2.5 MB | 2.52 MB (x1) | 0 of 3 | 243 / 211 MB/s |

Video and images are compressed already: they are stored and cost no compression time. Raw audio does not shrink with a
general compressor; that needs an audio codec (FLAC-style prediction, about half the size), which this does not have.

## Columns

A batch is turned inside out: one typed column per key (booleans as bits, integers as zigzag varints, ISO times as
deltas, hex and base64 as bytes, repeated strings as a dictionary, URLs as ids in a string table, link lists as what each
shares with the previous one). Objects keep their key orders as shapes, so the JSON comes back byte for byte.

A **profile** names fields that usually equal a function of others (`titleLength`, `finalUrl` = `url`, …). They cost a
bit each when they match. A profile changes size only, never what comes back.

A **string table** both sides already hold (a crawl's addresses) lets a batch carry only the strings it adds.

## Safety

Blocks may come from another computer. The reader refuses to read past the end, caps the values one block may make,
refuses unknown codecs and column types, and sets every key as an own property (`__proto__` included).
`test/recpack.test.ts` feeds it truncated and bit-flipped blocks.

## 1.2.1: what comes back is what went in

Fixed in the encoder only, so every older decoder reads the new blocks and every older block reads as before:

- two addresses that differ inside an emoji no longer share half of it (front-coding stops before a surrogate pair);
- integers past 2^52 (and ISO times further apart than that in milliseconds) keep their value and sign;
- a string or key with a lone surrogate is kept as JSON text instead of turning into U+FFFD; a top-level key of that
  kind makes `pack` use JSON lines with the same compressor;
- a record with no keys and a record whose only key is "" are no longer one shape (found by the generated test);
- objects nested deeper than 64 are kept as one JSON column.

The decoder: anything wrong with a block is a `FormatError` (with `cause`), never a `RangeError` or `SyntaxError`;
`unpack(p, { maxBytes, maxValues })`, by default 64 MB and 20 million values. Archives: every manifest field is checked
before it is used (chunks one after another, sizes adding up, a codec it knows, SHA-256 in form, 64 MB chunks at most),
short reads are an error, and `extractFile` writes `dest.part` and renames it only when every check passed; an existing
file is kept unless `overwrite`.

`test/property.test.ts` packs 2000 generated batches through every codec (`RECPACK_CASES=20000` for more) and feeds
mutated and random bytes to every decoder.



- Delta against the previous crawl of the same site: an unchanged page as an id and a hash (about 30 bytes).
- Per-site string tables and zstd dictionaries.
