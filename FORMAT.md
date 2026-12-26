# recpack formats

This document describes, byte by byte, what recpack 1.2 writes. Package versions and format versions are different
numbers. **Rule: anything recpack ever wrote is read forever** (it is a storage format, not only a transfer format). A
codec number, a column type or a header field is never reused for something else.

## Primitives

| Name | Encoding |
|---|---|
| vu | unsigned integer, 7 bits a byte, least significant group first, high bit = more (values up to 2^53) |
| vs | signed integer as zigzag (`v ≥ 0 ? 2v : -2v-1`) then vu; writers use it only for \|v\| ≤ 2^52 |
| str | vu byte length, then UTF-8 bytes; writers never put a lone surrogate here (see JSON fallbacks) |
| bytes | vu length, then bytes |
| bits(n) | ceil(n/8) bytes, bit i at byte i>>3, bit i&7 |

## Blocks (`pack`, `unpack`)

A block is a codec number carried beside the bytes (a transport puts it in its frame header, a store in a column).

| Codec | Bytes |
|---|---|
| 1 | zstd (level 9) of the records as JSON lines (`\n` between records) |
| 2 | brotli (quality 5) of the same |
| 3 | zstd (level 9) of a column batch, version 1 |
| 4 | brotli (quality 5) of a column batch, version 1 |
| 5 | zstd (level 9) of a column batch, version 2 (1.4) |
| 6 | brotli (quality 5) of a column batch, version 2 (1.4) |
| 7 | 8 bytes (the dictionary's SHA-256, first 8) then zstd (level 9, with that dictionary) of a column batch, version 2 (1.7) |
| 8 | zstd of a column batch, version 3 (1.15) |
| 9 | brotli of a column batch, version 3 (1.15) |
| 64-255 | an application's own codecs (`registerCodec`) |

Peers say what they decode as `"rp1"`…`"rp9"`; `bestCodec` prefers 3, 4, 1, 2 by default (an order the caller may pass); the others are used when asked for. Decoders refuse output past `maxBytes`
(default 64 MiB) and batches making more than `maxValues` values (default since 1.14: 2 million and 64 for each byte of the block, 20
million at most). Some Node versions ignore zstd dictionaries (22.15-22.18, 23.8-23.11, 24.0-24.5): a codec 7 block written
there before 1.14 holds a frame without a reference to its dictionary, which is a valid codec 7 block; since 1.14 codec
5 is written there instead.

## Column batch (codecs 3-9)

```
"R" "P" | version u8 (1, 2 or 3) | profile id vu | record count vu | shared table length vu
| versions 2 and 3: profile hash, 4 bytes | shared table hash, 8 bytes
| new strings count vu
| new strings, front-coded: for each, vu prefix length shared with the previous string, then str of the rest
| the records, as one object column (below)
```

Strings referred to by id (URL columns, link lists) are numbered: the shared table first (a table both sides already
hold, of which the batch uses the first `shared table length`), then the new strings in order. A writer never cuts a
prefix between the two halves of a surrogate pair. A decoder refuses a shared table shorter than the batch says. **Version 2** also names, in its header, the first 4 bytes of
SHA-256 over the profile's JSON fingerprint (`{ id, first, derive: sorted names, relDates, timeBase }`) and the first 8
bytes of SHA-256 over `JSON.stringify` of the shared table's used prefix; a decoder whose profile or table differs refuses
the batch, where version 1 would have derived other values or swapped addresses silently.

**Object column** (`OBJ` body, and the records themselves):

```
shape count vu | each shape: key count vu, keys as str | if shape count > 1: a shape id vu per object
| then, for each key in the union of the shapes (the profile's `first` keys first, then in order of appearance),
  the column of that key's values over the objects whose shape has it
```

A shape is the object's key list in order; objects come back with their keys in that order (`__proto__` set as an own
property). Records nested deeper than 64 levels (the record counts as one) are refused by the writer (1.11; earlier
writers kept such values as one JSON column); decoders refuse deeper nesting, in a JSON column too.

**Column**: `type u8 | body`, for n values (n = 0: nothing at all).

| Type | Name | Body |
|---|---|---|
| 0 | JSON | str of `JSON.stringify(values)`; a decoder requires an array of n |
| 1 | BOOL | bits(n) |
| 2 | INT | n × vs (writers: safe integers with \|v\| ≤ 2^52, not -0) |
| 3 | NUM | n × str of `String(v)` |
| 4 | STR | n × str |
| 5 | SDICT | vu u, u × str, then (if u > 1) n × vu index |
| 6 | URL | n × vu string id |
| 7 | ARR | n × vu length, then the column of all items (path `key[]`) |
| 8 | URLLIST | per list: vu shared-prefix, vu shared-suffix (with the previous list), vu middle count, middle × vu id |
| 9 | OBJ | object column |
| 10 | NULLABLE | bits(n) present, then the column of the present values |
| 11 | DERIVE | bits(n) equal-to-profile-function, then the column of the others |
| 12 | ISO | n × vs millisecond differences from the previous (from 0); each difference \|d\| ≤ 2^52 |
| 13 | RELDATE | n × vs seconds from the profile's time base field of the same record (HTTP dates) |
| 14 | HEX | n × bytes (lowercase hex strings, even length ≥ 8) |
| 15 | B64 | n × bytes (canonical base64 ≥ 16 chars) |

**Version 3 (1.15)** is version 2 with these types besides; a version 1 or 2 batch must not hold them. "ints(n)" is n integers
in one of four layouts: `layout u8 | body` (nothing at all for n = 0).

| Layout | Body |
|---|---|
| 0 | n × vs |
| 1 | vs of the first, then (n - 1) × vs differences from the previous |
| 2 | vs of the least value, width u8 (0-7), then width × n bytes: every (value - least)'s lowest byte, then every next byte |
| 3 | vs of the first, then layout 2's body for the n - 1 differences |

| Type | Name | Body |
|---|---|---|
| 16 | INTS | ints(n) |
| 17 | TEXTS | ints(n) byte lengths, then the UTF-8 bytes of all values one after another |
| 18 | HEXS | as 17, the bytes of HEX values |
| 19 | B64S | as 17, the bytes of B64 values |
| 20 | TEMPLATE | vu t, t × (str before, str after), if t > 1 ints(n) template ids, ints(n) numbers ≥ 0: the value is before + number + after |
| 21 | DEC | scale u8 (1-9), ints(n): the value is int / 10^scale |
| 22 | IDS | ints(n) string ids, as URL |
| 23 | TIMES | ints(n) milliseconds since 1970, as ISO |

A writer chooses an integer layout by a trial compression, so two builds of zstd may write different bytes for the same
records; reading does not depend on it.

**JSON fallbacks.** A writer uses type 0 for: strings with a lone surrogate, link lists or objects whose strings or keys
have one. A top-level key with a lone surrogate cannot be a shape: `pack` then writes JSON lines
(codec 3 → 1, 4 → 2).

**Profiles.** 0 GENERIC (nothing derived). 1 PAGE: `first` = crawledAt, url, title, metaDescription, wordCount;
derived: finalUrl, canonical, social.ogUrl = url; titleLength, metaDescriptionLength = lengths; rawWordCount =
wordCount; social.ogTitle = title; social.ogDescription = metaDescription; relative date `headers.date` from crawledAt.
A profile changes size only, never what comes back. Profile ids are frozen; 0–63 are the library's, 64+ applications'
(passed to the decoder: `decodeColumns(buf, { profiles })`, `unpack(p, { profiles })`).

## Tables (`packTable`, "RPT1")

```
"RPT1" | bytes(header JSON) | per column: bytes(zstd(column body))
header: { rows, cols: [{ name, kind, n?, delta?, scale?, dict?, json?, nulls? }], extra? }
(1.8) with `nulls`, a column's bytes start with bits(rows), 1 where the row holds a value; the kind's bytes follow for those rows only.
```

| kind | Body |
|---|---|
| int | (rows or n) × vs; with delta, each the difference from the previous value |
| dec | as int, of value × 10^scale (scale 1–6) |
| f64 | 8 bytes little-endian per value |
| bool | (1.8) bits(rows) |
| str | vu dictionary size, dictionary as str, then vs index differences (with dict); else str per value; with json, every str is a JSON string literal |

Writers choose the narrowest kind each column's every value allows; a value or difference past 2^52 is never an int.

## Archives (`archiveFile`, "RPA1")

```
"RPA1" | chunks | manifest JSON | u32 LE manifest length | "RPA1"
chunk: u32 LE (data length + 1) | codec u8 (0 stored, 1 zstd level 3) | data
manifest: { name, mime, size, sha256, chunk, chunks: [{ at, len, raw, codec, sha256 }] }
```

A chunk is compressed only when that saves at least 5 %. (1.9) With `cdc: { min, avg, max }` in the manifest the chunks are
content-defined (FastCDC: a 32-bit gear hash, masks of log2(avg)+2 and log2(avg)-2 top bits before and after avg) and any
chunk may be short; `chunk` is then max. Readers check, before using any field: chunks one after another
from byte 4, none past the manifest, nothing between them and the manifest; every chunk `raw = chunk` but the last;
sizes adding up to `size`; codecs 0 or 1; SHA-256 as 64 lowercase hex; chunk size at most 64 MiB, manifest at most
64 MiB. Extraction writes `dest.part` and renames it once every chunk and the whole file match.

## Delta (`patch`, `digests`) - experimental

Not frozen yet: the planned `d2` digests take 8 bytes a group (now 4), and a patch will be a block of its own codec
carrying its base's id and hash instead of being recognised by its shape.
