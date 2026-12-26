# Security

**recpack has had no external security audit.** The last internal review is in hromada's repository
(`docs/AUDIT-5.0.md`, findings R1 and R2).

## What recpack defends against

Blocks, tables and archives may come from another computer or from a damaged disk. The decoders are built for that:

| Input | Guarantee |
|---|---|
| Any bytes given to `unpack`, `decodeColumns`, `unpackTable` | A result or a `FormatError`; never another exception, never a hang |
| A block or table cut short, or with a bit flipped on a disk | A `FormatError`: the zstd frame must be whole, and carries a checksum (written since 1.13; older blocks have none, and a flipped bit in one may read as other data) |
| A block that inflates without end | Refused past `maxBytes` (64 MiB by default) |
| A block that makes millions of values from a few bytes | Refused past `maxValues`, before the records are made (by default 2 million and 64 for each byte of the block, 20 million at most, 1.14) |
| Nesting deeper than 64 | Refused, in every codec and in values kept as JSON text (1.11); `pack` refuses such records with a `RangeError` |
| A table of bool or null columns (a bit a row) | Refused past `maxCells` (by default 20 million cells and 64 for each byte of the table, 200 million at most, 1.14) |
| A symbolic link at the destination of `extractFile` | Refused: nothing is written or renamed through it; the part is a new file of its own (1.11) |
| Two extractions to one path at once | Each writes its own part; without `overwrite` one wins and the other is told the file exists (1.11) |
| Keys such as `__proto__` | Set as own properties, never a prototype change |
| An archive manifest with sizes, offsets or counts that do not fit | Refused before anything is allocated or read |
| A damaged archive chunk | Named in the error; nothing is left at the destination (`.part`, then rename) |
| An archive that expands far past its own size (zstd turns zeros into almost nothing) | Refused before anything is written past `maxBytes` (20 GiB by default, 1.10; `Infinity` lifts it) |
| An archive with any bytes changed | The exact file back or a `FormatError` (`test/audit110.test.ts`: 400 mutated archives) |

`test/property.test.ts` packs generated records through every codec and feeds mutated and random bytes to every
decoder; `test/p0.test.ts` holds a test for each fixed weakness.

## What it does not do

- It does not encrypt or sign. A block or archive says nothing about who made it; integrity against an attacker needs a
  signature or a secure channel around it (for example an encrypted, authenticated link such as hromada).
- The delta digests (`digests`, `patchByDigests`) are 4 bytes a group: an accidental match is unlikely, a deliberate one
  is easy. Do not use them where an attacker chooses the records.
- The checksum is for accidents, not attackers: anyone who changes a block can write a matching one.
- Decoding is synchronous: a large block blocks the thread for as long as it takes. Use a worker for large inputs.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability), not a public
issue. Supported: the latest 1.x release.
