# Changelog

Package versions (semver of the API) and format versions are separate: see FORMAT.md. Every format recpack ever wrote
is read by every later version.

## 1.15.2 - 2026-12-31

Less work for the same blocks. The formats are the same; what `pack` writes by default is the same byte for byte.

- Writing is some 15-30 % faster in blocks of dozens of records (crawled pages, 50 a block): records with the keys of the one
  before are recognised without writing their keys out, the depth check makes no lists, lone surrogates are looked for by the
  engine, and a profile's root records are carried only to the columns that use them. Reading is up to 10 % faster.
- `small`: the layout of a column of 512 integers or fewer is chosen by an estimate instead of trial compressions. With the
  above, such blocks are written about a quarter faster. Crawled pages come out 0.1 % larger; logs and orders in large blocks
  are the same size.

## 1.15.1 - 2026-12-27

The code and the format are the same as in 1.15.0.

- npm shows the English README: the Ukrainian one is now `docs/README.uk.md`. npm puts every `README*` of the root into the package
  and had picked the wrong one. Links in the README work on npm too. A test holds both.
- README: what recpack replaces, and the sizes beside JSON + zstd and MessagePack + zstd. `bench/journal.ts` measures `small`,
  MessagePack + zstd and CBOR + zstd too.

## 1.15.0 - 2026-12-26

What `pack` writes by default is the same: older versions read it. Everything older reads as before.

- **`pack(records, { small: true })`: a smaller block.** Against the default: a service's log 15 % smaller, nested orders 37 %,
  crawled pages 7-8 %. Writing takes 1.4 to 2 times as long (4 to 5 times on megabytes of running text), reading about the same or
  less. It is two things together: codec 8 and a longer search by zstd. **recpack before 1.15 does not read codec 8**; for a
  reader that may be older, `{ small: true, codec: 3 }` keeps the old layout and the longer search. A `level` given wins.
- **Codecs 8 (zstd) and 9 (brotli): column batch version 3.** Integers choose their layout (whole, differences, byte by byte),
  texts, hex and base64 keep lengths away from bytes, decimals are integers with a scale, and strings that end in a number
  (`/items/2041`, `u77`) are templates and a column of integers. `encodeColumns(records, { version: 3 })`. Peers say `rp8`, `rp9`;
  `bestCodec` does not choose them unless told to.
- `bench/compare.ts`: recpack beside gzip, brotli, zstd, MessagePack and CBOR, on three sets anybody can run.

## 1.14.0 - 2026-12-26

The format is the same: older versions read what this one writes, and this one reads everything older.

- **Dictionary blocks (codec 7) on Node 22.15-22.18, 23.8-23.11 and 24.0-24.5.** These versions take zstd's
  `dictionary` option and ignore it. Blocks written there read everywhere (they are only larger), but blocks made with a
  dictionary on a later Node failed there as "Data corruption detected". recpack now tries at start whether dictionaries
  work (`HAS_ZSTD_DICTIONARY`). Where they do not, `pack` with codec 7 gives a codec 5 block (the same columns, no
  dictionary), `CAPS` does not say `rp7`, and a block that needs its dictionary is a `FormatError` with the code
  `dictionary_unsupported` that names the Node versions to use.
- **Default limits follow the size of the data.** A block of 21 bytes could make 19.9 million records and take 2.8 GB; a
  table of 896 bytes, 200 million cells and 3 GB. A block now makes at most 2 million values and 64 more for each of its
  bytes (20 million at most, as before); a table 20 million cells and 64 more a byte (200 million at most, as before).
  Checked before the records or cells are made. `maxValues` and `maxCells` set another limit; a call that gives
  `maxRows` keeps 200 million cells. `defaultMaxValues` and `defaultMaxCells` tell the default for a size.
  **Who may notice:** a very regular block (rows that all follow from the one before) of more than 2 million values that
  packs to a few hundred bytes now needs `maxValues`; the error says so.
- **`FormatError` has a `code`** where a program may act on it: `too_many_values`, `too_many_cells`, `too_large`,
  `unknown_dictionary`, `dictionary_unsupported`. A block past `maxBytes` says so instead of "not decompressible".
- `bench/journal.ts`: recpack beside gzip, brotli and zstd on a service's log. CI also runs on Node 22.15.0.

## 1.13.0 - 2026-12-17

Fixes from a review, each with a test that fails without it. The format is the same: older versions read what this one
writes, and this one reads everything older.

- **A string in the form of an ISO time that is no date (`0000-00-00T00:00:00.000Z`, month 13) made `pack` throw**
  "Invalid time value". It packs as a string.
- **A JSON-lines block (codec 1) cut short unpacked to fewer records, or none, with no error.** Node returns what a cut
  zstd frame holds so far. Every zstd codec and table column now has to be one whole frame, else `FormatError`.
- **Blocks and tables carry zstd's checksum** (4 bytes a frame). A flipped bit in a stored block came back as other data in
  4 of 10 cases; it is a `FormatError` now. Compressed bytes therefore differ from 1.12's; the layouts inside do not.
- **Records that each have keys of their own took time with the square of their number**, packing and unpacking: 20 000
  of them, 9 s and 13 s -> under 0.1 s each. A 200 KB hostile block held the process for half a minute.
- **Hex and base64 strings of millions of characters** (an image inside a record) made `pack` throw "Maximum call stack
  size exceeded".
- **`patch` is about four times faster** on page records: no copy of what is JSON already, and values compared in place
  instead of written out. The patch now holds the new record's own values, not copies: pack it before changing the record.
- **`orderBy` is about 2.5 times faster** on whole numbers in a small range (ids, days). The same order.
- `unpack`, `unpackTable`, `isTable` and their async forms take any `Uint8Array` (a blob from `node:sqlite`), read in place.
- `archiveFile` and `extractFile` (and async) close the source when the destination cannot be opened.
- Docs: a block to be read with the default limits holds under 64 MB of JSON; `typed` tables do not take less memory.

## 1.12.0 - 2026-11-29

Speed, the same bytes. Measured on the 200 real pages in test/fixtures (Node 22, Windows, best of several runs):

- **`encodeColumns` no longer copies records that are JSON already.** The `JSON.parse(JSON.stringify(...))` copy was 95%
  of its own time in a CPU profile. One pass that allocates nothing tells whether the copy would change anything (`-0`,
  `NaN`, `undefined`, holes, `toJSON`, `Date`, class instances...); only then is it made. 200 pages in 4 batches: 40 ms
  -> 13 ms. The bytes are the same as before (a test compares them on the pages and on every case the copy changes).
- **A frozen string table's map is made once** (`Object.freeze(table)`, as its hash since 1.10.5): a batch of 20
  records with a table of 100 000 URLs, 17.9 ms -> 0.04 ms.
- **`archiveFileAsync` with content-defined chunks reads each byte once** (it read every chunk up to the largest chunk
  again: about 3.5 times the file). The same cuts and hashes as `archiveFile`. On a file in the system's cache the time
  is the same (compression decides it); on a cold disk or a network share it reads a third.
- **`pack(records, { level })`**: zstd 1-19 for codecs 1, 3, 5, 7 (9 stays the default), brotli 0-11 for 2, 4, 6 (5).
  Codec 5 on the pages: level 1 packs about twice as fast for 8.6% more bytes. Unpacking is unchanged.

## 1.11.1 - 2026-11-29

- **A short write no longer publishes a short file.** `extractFileAsync` wrote each chunk once and ignored how many bytes
  the write took: a write that took part of its buffer (a full disk, a network share) left a truncated file reported as
  extracted. Every write in `extractFile`, `extractFileAsync`, `archiveFile` and `archiveFileAsync` now goes on until
  the whole buffer is written; a write that takes nothing is an error, and the part is removed.
- `archiveFile` and `archiveFileAsync` remove their part when the final rename fails (a destination that is a folder
  left it behind).
- With `overwrite`, the final rename is tried again on Windows' passing EPERM, EBUSY and EACCES (5 x 20 ms): parallel
  extractions to one path failed now and then.
- `registerDictionary` keeps a copy of the buffer: a caller changing its buffer afterwards made packed blocks unreadable.
- `reorder` refuses (`RangeError`) a row a column does not have - a ragged table's shorter column got `NaN` in a
  `Float64Array` or `undefined` in a list - and indexes that are not whole numbers of 0 or more.
- One value budget in a block: a single count was also capped at 10 million, below the 20 million `maxValues` default
  (it refused, never let through; now the budget alone decides).

## 1.11.0 - 2026-11-29

- **Parallel extractions to one path.** `extractFile` and `extractFileAsync` (and `archiveFile`) write a part of their own,
  `dest.<pid>.<random>.part`, opened as a new file (`O_EXCL`), so two calls never write one part. Without `overwrite`
  the part becomes `dest` by a hard link, which fails if `dest` exists (where links are not possible, a copy with
  `COPYFILE_EXCL`): two extractions to one path, one wins and the other is told `dest` exists. With `overwrite`, a
  rename as before.
- **The depth limit holds on what is serialized**: `toJSON` could return 65 levels from an object of one. The column
  codecs check the JSON copy they make; the JSON-lines codecs scan the bytes they write. (An object deep inside whose
  `toJSON` is flat now packs.)
- `archiveInfoAsync` checks the magic at both ends and the manifest's length before it reads the manifest.
- `maxCells` is counted from the table's header before any column is inflated (`unpackTableAsync` started zlib first).
- The JSON scanner refuses a closing bracket with nothing open at once.
- **Every codec keeps the same limits.** A column kept as JSON text (type 0: lone surrogates, deep values) is measured
  on its bytes before it is parsed, as JSON lines are since 1.10.4: its values count against what is left of the block's
  `maxValues`, its nesting against what is left of the 64 levels at that column. Before, such a column was parsed
  whole first, past both limits.
- **Behaviour change: `pack`, `packAsync` and `encodeColumns` refuse records nested deeper than 64 levels** (the
  record counts as one) with a `RangeError`, in every codec. Before, the column codecs kept such values as JSON text
  and the JSON-lines codecs wrote them, and the decoders, which hold to 64 levels, could refuse what had been packed.
  What packs now unpacks.
- `reorder` keeps a column named `__proto__` as an own column (an assignment changed the prototype) and keeps a
  `Float64Array` a `Float64Array` (it came back as an Array).
- `makeDictionary` throws a `RangeError` for a `batch` that is not a whole number of 1 or more (`batch: 0` looped
  for ever), and for a `maxBytes` that is not a whole number of 0 or more.
- `maxValues: 0` refuses any non-empty JSON-lines block (`[0]`, `[true]`, `[null]`): the first value was counted
  but not checked.
- Types: `UnpackedTable` columns are `Float64Array | Array<number | null> | Array<string | null> | Array<boolean | null>`,
  as they come back (it said `number[] | string[]`). TypeScript code calling array methods on a column may need to
  narrow it first.
- Tables: `maxCells` (200 million by default) caps the cells all decoded columns make together. A bool column or a
  column of nulls takes a bit a row, so `maxTotalBytes` alone let 2 GiB of columns make 16 billion values.
- Archives: `archiveInfo` checks `RPA1` at the start of the file as well as at its end; new `archiveInfoAsync` (on
  fs/promises; `extractFileAsync` uses it). `extractFile` and `extractFileAsync` never write or rename through a symbolic
  link at `dest` or `dest.part` (checked before the part is opened and again before the rename; `O_NOFOLLOW` where the
  system has it).
- A varint read as a count, length or offset past 2^53 - 1 is a `FormatError` ("varint too large"); zigzag integers
  keep their range (to 2^52).
- `tableHash` is cached for a frozen string table (`Object.freeze(table)`), which cannot change: a large shared table is
  hashed once per length instead of once per batch. A table that can change is hashed every time, as since 1.5.

## 1.10.4 - 2026-11-28

- The JSON-lines codecs (1 and 2) keep `maxValues` and the 64-level nesting limit, as the column codecs do: the bytes are
  measured before anything is parsed (records, arrays, objects and items against `maxValues`; nesting against 64), so a
  block of a few KB of zstd that unpacks to 64 MB of tiny values is a `FormatError`, not 32 million values made first.
- CI runs on every push to main and every pull request (and by hand).

## 1.10.3 - 2026-11-28

- **CommonJS consumers resolve the package**: every export has a `default` condition beside `import` (tsx in CommonJS
  mode and `require` on Node 22.12+ failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`). Nothing else changes.

## 1.10.2 - 2026-11-28

A security release - please update.

- **Every value a column makes counts against the block's budget** (`maxValues`, 20 million by default). A column of one
  repeated dictionary string costs a few bytes for any number of rows: a block of about 500 bytes could make 50 million
  values and end the process for lack of memory, past the budget that was meant to stop exactly that. A block within
  the budget decodes as before; the golden vectors are unchanged.
- `applyPatch` checks a patch before using it: plain objects where they belong, lists of strings for `d` and `o`, no key
  twice in `o`, 64 levels at most; anything else is a `FormatError` (it could throw a `TypeError` or overflow the stack).
- A number column holds finite numbers only (`NaN` and `Infinity` are not JSON).

## 1.10.1 - 2026-11-28

- The package is lighter: no source maps (they pointed at `src/`, which the package does not ship); the build cleans
  `dist` first.
- README links are absolute, so they work on npmjs.com too.
- Published from GitHub Actions with provenance.

## 1.10.0 - 2026-11-28 (the first public release)

- The package is `@hromada/recpack` on npm (`recpack` alone was refused by npm as too close to another name). No format changes: every block, table and archive reads and writes as in 1.9.0,
  and the golden vectors are unchanged.
- `extractFile` / `extractFileAsync(file, dest, { maxBytes })`: an archive whose file is larger is refused before anything
  is written (under 1 MB of archive can name 21 GB of zeros). **Default 20 GiB** (`MAX_EXTRACT_BYTES`); `maxBytes:
  Infinity` lifts it. Before, extraction wrote whatever size the manifest declared. (Security review, finding R1.)
- `archiveFileAsync(src, dest, { cdc })`: content-defined chunks in the async pipeline too, cut exactly where `archiveFile`
  cuts.
- `archiveFile({ cdc })` takes an average chunk of 4 KB to 16 MB, an integer (`CDC_MIN_AVG`, `CDC_MAX_AVG`); anything
  else is a `RangeError` (it made degenerate chunk lists). (R2.)
- `FormatError` has the name `FormatError` (it said `Error`).
- `test/audit110.test.ts`: the two above, and 400 mutated archives that give the exact file back or a `FormatError`.
- `bench/records.ts`: bytes and speed of every codec on the 200 real pages in `test/fixtures`.
- recpack grew out of the GLLmolfar app; FORMAT.md, SECURITY.md and the source no longer refer to it (the README keeps one
  line of history).
- `llms.txt`, `AGENTS.md`; a publish workflow (started by hand only).

## Pre-public history

Before the first public release the library lived inside the GLLmolfar app, and its versions were internal
milestones of that work (most of them in one long stretch), so they carry no dates here.

### 1.9.0

- Content-defined chunks (FastCDC): `archiveFile(src, dest, { cdc: avg })` cuts where the bytes say (a rolling gear hash
  meets a mask; chunks between avg/4 and avg*4), so an edit changes the chunks around it only. One byte added at the
  start of a 16 MB file: 98 % of the chunks keep their SHA-256 (0 % with fixed chunks). The manifest says `cdc`; a reader
  before 1.9 refuses such an archive. `cdcCut` is exported. (`archiveFileAsync` keeps fixed chunks for now.)
- `unpackTable(buf, { typed: true })`: number columns without nulls come back as `Float64Array`.

### 1.8.0

- Tables: boolean columns (a bit a row), and nulls in any column (a bit a row says which rows hold a value; the column
  below holds only those). New column kind `bool` and flag `nulls`: a reader before 1.8 refuses such a column; tables
  without them are written as before (the golden vectors hold).
- `archiveFileAsync` is a pipeline: up to four chunks compress at once on the thread pool and are written in order -
  458 MB/s against 322 MB/s for `archiveFile` on 27 MB of JSON lines.
- From the second review (1.7.1): `unpackTableAsync` inflates four columns at a time, the total budget checked as each
  lands; a build without zstd still imports the package; a deep patch keeps a `__proto__` key and `applyPatch` checks an
  array's bounds; an unknown dictionary is reported as such (not wrapped twice); codec 7 also works in packAsync/unpackAsync.

### 1.7.0

- Codec 7: columns v2 with zstd and a dictionary. The block names its dictionary by hash (8 bytes), so a reader without it
  gets a clear `FormatError`. `makeDictionary(samples)` builds one from sample records (raw content: Node has no trainer);
  `registerDictionary`, `unpack(p, { dictionaries })`. On real pages, blocks of 10 with a dictionary from 100 others:
  42% smaller (93.8 KB -> 54.1 KB). Works in Node and in Electron's zlib. Not preferred by `bestCodec` by default.
- Deep delta: `patch(prev, cur, { deep: true })` gives an object key its own patch (`n`) and an array key what it keeps at
  both ends plus its new middle (`a`), two levels down, when that is smaller. 100 real pages with one header changed and
  one link added: 9 KB of patches instead of 95 KB. Opt-in: an older `applyPatch` does not know `n` and `a`.

### 1.6.0

- `encodeColumns` / `pack` take `normalized: true` for records that are plain JSON already (parsed from JSON): the copy
  through JSON is skipped - 200 real pages encode in 8 ms instead of 19, the same bytes. `digests` no longer copies the
  record; `patchByDigests` copies it once (it was twice). `encodeColumns` copies its output once (it was three times).
- Tables: `unpackTable(buf, { columns })` inflates and decodes only the columns asked for; `maxTotalBytes` (2 GiB) is a
  budget over all columns together. `packTableAsync` / `unpackTableAsync` compress and inflate the columns in parallel on
  zlib's thread pool (the same columns; an async zstd frame omits the content size, so the bytes may differ by a few).
- Archives: `archiveFileAsync` / `extractFileAsync` on fs/promises and the thread pool, the same checks and `.part`.
- From the second review: a build without zstd no longer calls it for the media sample; front-coding prefixes count
  against the batch's value budget.

### 1.5.0

From an outside review, each finding with a test (`test/review.test.ts`):

- `unpackTable(buf, { maxRows, maxBytes, maxColumns })`: a column that inflates past `maxBytes` (512 MiB) or claims more
  rows than its bytes can hold is refused before memory is taken for it (a few kilobytes could ask for gigabytes).
- Column batches: a front-coding prefix longer than 255 (what every encoder writes) is refused.
- `tableHash` is no longer cached (a cache keyed by the array and its length kept the old hash after a string changed).
- Delta: key orders compared as JSON lists (a key holding the old separator hid a reorder); the group of a key cached.
- `archiveFile`: written to `.part` and renamed; a chunk size outside 1 byte - 64 MiB refused; a file that changes while
  it is read is an error; after three chunks that did not shrink, a 64 KB sample decides whether zstd is tried at all.

### 1.4.1

- `noUncheckedIndexedAccess` on for the sources: every index read in the hot loops is bounded by its array and asserted;
  nothing that runs changed. Tests keep it off (`tsconfig.test.json`); `npm run typecheck` checks both.

### 1.4.0

- A registry of codecs (`Codec`, `registerCodec`): a new format is a new row; ids 1-63 the library's, 64-255 an
  application's. `bestCodec(theirs, prefer)` takes an order.
- Column batch version 2, as codecs 5 and 6: the header names the profile's and the shared table's hashes, so a decoder
  with another profile or table refuses the batch instead of deriving other values or swapping addresses. Not preferred
  by default yet (kept blocks of version 1 travel as they are); versions 1 and 2 are read.
- Application profiles (ids 64 and up) passed to the decoder: `decodeColumns(buf, { profiles })`, `unpack(p, { profiles })`.
- `packAsync`, `unpackAsync`: compression and decompression on zlib's thread pool.
- Golden vectors for version 2 and codecs 5 and 6, added beside the 1.3.0 ones.

### 1.3.1

- Golden vectors (`test/vectors`): column batches and tables written byte for byte as stored, blocks of every codec and an
  archive of 1.3.0 read back. A red vector test is a format change, never a reason to regenerate.
- 200 anonymised real pages kept with the tests (`test/fixtures/pages-200.jsonl.gz`): the two tests that skipped without
  the research sample run every time (columns + zstd x14.6 on them).
- Biome lint (`npm run lint`), clean; `TableOptions.delta` takes a readonly list.

### 1.3.0

- Builds to `dist/` (ESM, type declarations, source maps); `exports` with subpaths: `recpack`, `recpack/columns`,
  `recpack/delta` (experimental), `recpack/archive`, `recpack/table`, `recpack/internal` (no guarantees).
- Apache-2.0 licence, its own lockfile, CI on Windows, Linux and macOS with Node 22 and 24.
- FORMAT.md (every byte), SECURITY.md (what the decoders guarantee and what they do not).
- Strict TypeScript; `noUncheckedIndexedAccess` came in 1.4.1.

### 1.2.2

- A type cast (no change in behaviour).

### 1.2.1

- The data-loss fixes: surrogate pairs kept by front-coding; integers and ISO time steps past 2^52; lone surrogates in
  strings and keys; a record with no keys and a record with the key "" were one shape.
- Every decoder error is a `FormatError` (with `cause`); `unpack(p, { maxBytes, maxValues })`.
- Archives: every manifest field checked before use, short reads refused, extraction to `.part` then rename, an existing
  file kept unless `overwrite`.
- Generated round-trip and fuzz tests.

### 1.2.0

- Tables of columns: `packTable`, `unpackTable`, `orderBy`, `reorder`.

### 1.1.0

- Archives of files of any kind: `archiveFile`, `extractFile`, `archiveInfo`.

### 1.0.0

- Blocks (codecs 1-4), columns, profiles, shared string tables, delta.
