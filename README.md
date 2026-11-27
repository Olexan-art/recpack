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

## Codecs

A block is `codec number + bytes`. A number is never reused; a reader that meets one it does not know throws
`FormatError`. Peers exchange `CAPS` (`"rp1"`…) and send only what the other side decodes.

| Codec | Layout | Measured, 1000 real pages, blocks of 50 |
|---|---|---|
| 1 | JSON lines + zstd 9 | 0.72 KB/page, x13 |
| 2 | JSON lines + brotli 5 | 0.72 KB/page, x13 |
| 3 | columns + zstd 9 | 0.64 KB/page, x15 |
| 4 | columns + brotli 5 | — |

## Files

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

## Next

- Delta against the previous crawl of the same site: an unchanged page as an id and a hash (about 30 bytes).
- Per-site string tables and zstd dictionaries.
