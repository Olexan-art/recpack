# AGENTS.md - using recpack from code (for AI coding agents and people in a hurry)

recpack stores JSON records, tables and files compactly and gives them back byte-exact. Node.js 22.15+, ESM only,
no dependencies. Install: `npm i @hromada/recpack`.

## The functions you need

```ts
import { pack, unpack, packTable, unpackTable, archiveFile, extractFile, patch, applyPatch, FormatError } from "@hromada/recpack";
const block = pack(records);              // records: an array of JSON objects -> { codec, bytes }
const back = unpack(block);               // store or send BOTH codec and bytes; unpack needs the codec number
const buf = packTable({ id: ids, name: names, price: prices }, { delta: ["id"] });  // columns of equal length -> Buffer
const t = unpackTable(buf);               // { rows, cols: { id: number[], ... }, extra }
archiveFile("big.jsonl", "big.rpa");      // any file; extractFile("big.rpa", "out.jsonl") (20 GiB at most by default)
const p = patch(oldObj, newObj, { deep: true }); const again = applyPatch(oldObj, p);
```

## Recipes

**Store 1M JSON records small:** batch them (1000-10 000 per block, each under 64 MB of JSON: `unpack`
refuses a larger block unless it is given `maxBytes`), `pack` each batch, write `codec` (1 byte) and
`bytes` with a length prefix, or keep them in a database column pair. Read with `unpack({ codec, bytes })`. Records that
share a structure (same keys) shrink most; sort them by a key that repeats (site, day) first.

**The smallest block:** `pack(records, { small: true })` (1.15): slower to write, as fast to read. Every reader must have recpack
1.15 or later; if one may be older, `{ small: true, codec: 3 }`.

**A table of numbers and strings (analytics, logs, prices):** `packTable(columns, { delta: [sortedIntColumns] })`. Read
one column without the others: `unpackTable(buf, { columns: ["price"] })`; numbers as `Float64Array`:
`{ typed: true }`. Sort rows first with `reorder(cols, orderBy(cols, ["day", "page"]))` for better compression.

**Send records between two programs that may be different versions:** each side says `CAPS`; the sender uses
`pack(records, { codec: bestCodec(peerCaps) })`; codec 0 means "send plain JSON".

**Back up a large file with dedup-friendly chunks:** `archiveFile(src, dest, { cdc: 1 << 20 })` - an edit changes only
the chunks around it (compare `archiveInfo(dest).chunks[i].sha256`).

**Only what changed in a nested object:** `patch(prev, cur, { deep: true })` and `applyPatch(prev, p)`.

## Common mistakes

- **Losing the codec number.** A block is `{ codec, bytes }`; `bytes` alone cannot be decoded.
- **Packing one record per block.** Batches of at least a few dozen records; one record compresses badly.
- **Untrusted input without limits.** `unpack(b, { maxBytes, maxValues })`, `unpackTable(b, { maxRows, maxTotalBytes })`,
  and `extractFile(..., { maxBytes })` lower than its 20 GiB default when you know the size to expect.
- **Swallowing a limit as "no data".** `e.code` of `too_many_values`, `too_many_cells` or `too_large` means the data is
  whole and a limit stopped it: raise `maxValues`, `maxCells` or `maxBytes` when you trust the source.
- **Assuming codec 7 came back.** `pack` may return another codec than asked (5 where Node ignores dictionaries, 1 for
  keys with a lone surrogate): always store the `codec` it returns.
- **Changing a record after `patch(prev, cur)`** and before the patch is packed: the patch holds `cur`'s own values (1.13).
- **Catching the wrong error.** Bad input is always `FormatError` (with `cause`); anything else is a bug - report it.
- **Columns of different lengths** need `{ ragged: true }` in `packTable`.
- **Expecting encryption.** recpack neither encrypts nor signs.
- **Blocking the event loop with huge blocks.** Use `packAsync`, `unpackAsync`, `packTableAsync`, `unpackTableAsync`,
  `archiveFileAsync`, `extractFileAsync`, or a worker.

## Working on this repository

`npm ci`, `npm test`, `npm run typecheck`, `npm run lint` (biome), `npm run build`. Code, comments, docs and commits in
English. The format is frozen: never change what an existing codec number, column type or table kind means, and never
change `test/vectors` - every format recpack ever wrote must stay readable. A new layout takes a new number.
