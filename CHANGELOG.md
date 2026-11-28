# Changelog

Package versions (semver of the API) and format versions are separate: see FORMAT.md. Every format recpack ever wrote
is read by every later version.

## 1.3.1 - 2026-11-28

- Golden vectors (`test/vectors`): column batches and tables written byte for byte as stored, blocks of every codec and an
  archive of 1.3.0 read back. A red vector test is a format change, never a reason to regenerate.
- 200 anonymised real pages kept with the tests (`test/fixtures/pages-200.jsonl.gz`): the two tests that skipped without
  the research sample run every time (columns + zstd x14.6 on them).
- Biome lint (`npm run lint`), clean; `TableOptions.delta` takes a readonly list.

## 1.3.0 - 2026-11-28

- Builds to `dist/` (ESM, type declarations, source maps); `exports` with subpaths: `recpack`, `recpack/columns`,
  `recpack/delta` (experimental), `recpack/archive`, `recpack/table`, `recpack/internal` (no guarantees).
- Apache-2.0 licence, its own lockfile, CI on Windows, Linux and macOS with Node 22 and 24.
- FORMAT.md (every byte), SECURITY.md (what the decoders guarantee and what they do not).
- Strict TypeScript; `noUncheckedIndexedAccess` is still off (63 places in the hot loops, planned).

## 1.2.2 - 2026-11-28

- A type cast (no change in behaviour).

## 1.2.1 - 2026-11-28

- The data-loss fixes: surrogate pairs kept by front-coding; integers and ISO time steps past 2^52; lone surrogates in
  strings and keys; a record with no keys and a record with the key "" were one shape.
- Every decoder error is a `FormatError` (with `cause`); `unpack(p, { maxBytes, maxValues })`.
- Archives: every manifest field checked before use, short reads refused, extraction to `.part` then rename, an existing
  file kept unless `overwrite`.
- Generated round-trip and fuzz tests.

## 1.2.0 - 2026-11-28

- Tables of columns: `packTable`, `unpackTable`, `orderBy`, `reorder`.

## 1.1.0 - 2026-11-28

- Archives of files of any kind: `archiveFile`, `extractFile`, `archiveInfo`.

## 1.0.0 - 2026-11-28

- Blocks (codecs 1-4), columns, profiles, shared string tables, delta.
