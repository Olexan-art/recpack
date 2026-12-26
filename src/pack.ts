// A packed block: a codec number carried beside the bytes. The codec number is the format's whole version story: a reader
// that meets a number it does not know says so (FormatError) instead of guessing, and a sender only uses a codec the
// reader said it knows (see `CAPS`). Numbers are never reused. 1-63 are the library's, 64 and up an application's own.
//
//   1  JSON lines + zstd level 9        (recpack 1.0)
//   2  JSON lines + brotli quality 5    (where zstd is missing)
//   3  columns v1 + zstd level 9
//   4  columns v1 + brotli quality 5
//   5  columns v2 + zstd level 9        (1.4: the batch names its profile's and shared table's hashes)
//   6  columns v2 + brotli quality 5
//   7  columns v2 + zstd level 9 with a dictionary (1.7): 8 bytes naming the dictionary (its hash), then the frame
//   8  columns v3 + zstd                (1.15: integers, texts and decimals laid out for the compressor; see `small`)
//   9  columns v3 + brotli
import * as zlib from "node:zlib";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { asBuffer, defaultMaxValues, FormatError, MAX_BLOCK_VALUES, scanJson, tooLarge, wholeFrame } from "./bytes.js";
import { decodeColumns, encodeColumns, LoneKeyError, PAGE, type Profile, MAX_DEPTH } from "./columns.js";

export const CODEC = { JSON_ZSTD: 1, JSON_BROTLI: 2, COLUMNS_ZSTD: 3, COLUMNS_BROTLI: 4, COLUMNS2_ZSTD: 5, COLUMNS2_BROTLI: 6, COLUMNS2_ZSTD_DICT: 7, COLUMNS3_ZSTD: 8, COLUMNS3_BROTLI: 9 } as const;
export const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";
/**
 * 1.14: whether this Node uses a zstd dictionary, tried once at start. Node 22.15-22.18, 23.8-23.11 and 24.0-24.5 take
 * the option and ignore it without a word: what they write reads anywhere, but a block made with a dictionary does not
 * read there. Tried rather than told from the version, so other builds and runtimes are told right too.
 */
export const HAS_ZSTD_DICTIONARY = HAS_ZSTD && (() => {
  try {
    const d = Buffer.concat(Array.from({ length: 8 }, (_, i) => createHash("sha256").update("recpack " + i).digest())); // 256 bytes zstd alone cannot shrink
    const z = zlib.zstdCompressSync(d, { dictionary: d } as zlib.ZstdOptions);
    return z.length < 128 && zlib.zstdDecompressSync(z, { dictionary: d } as zlib.ZstdOptions).equals(d);
  } catch { return false; }
})();
/** What one block may inflate to, by default: a block from another computer cannot ask for more memory than this. */
export const MAX_BLOCK_BYTES = 64 * 1024 * 1024;
export { defaultMaxValues, MAX_BLOCK_VALUES };

export interface Packed { codec: number; bytes: Buffer }
/** 1.13: what unpack takes: the bytes may be any Uint8Array (a blob from node:sqlite), read in place. */
export interface PackedBytes { codec: number; bytes: Uint8Array }
export interface PackOptions { codec?: number; profile?: Profile; table?: string[]; /** 1.6: the records are plain JSON already (see encodeColumns) */ normalized?: boolean; /** 1.7: codec 7's dictionary (see makeDictionary) */ dictionary?: Buffer; /** 1.12: the compression level - zstd 1-19 for codecs 1, 3, 5, 7 (9 by default), brotli quality 0-11 for 2, 4, 6 (5 by default). Lower is faster and larger; unpacking is the same */ level?: number; /** 1.15: the smallest block over the fastest: codec 8 unless another is asked for, and a longer search by the compressor (a `level` given wins). recpack before 1.15 does not read codec 8 */ small?: boolean }
export interface UnpackOptions { table?: string[]; /** what the block may inflate to (64 MiB) */ maxBytes?: number; /** the values it may make (1.14: 2 million and 64 a byte of the block, 20 million at most; see defaultMaxValues) */ maxValues?: number; profiles?: readonly Profile[]; /** 1.7: dictionaries codec 7 blocks may name (besides those registered) */ dictionaries?: readonly Buffer[] }

/**
 * 1.4: a codec as a row of the registry: its number, the cap a peer says to show it decodes it ("rp<id>"), and how it
 * turns records into bytes and back. A new format is a new row, never a change to pack, unpack or bestCodec.
 */
export interface Codec {
  id: number;
  available: boolean;
  /** records to the uncompressed layout, and back */
  encode(records: unknown[], o: PackOptions): Buffer;
  decode(raw: Buffer, o: UnpackOptions): unknown[];
  /** the compressor around the layout */
  compress(raw: Buffer, o?: PackOptions): Buffer;
  decompress(bytes: Buffer, maxBytes: number, o?: UnpackOptions): Buffer;
  compressAsync?(raw: Buffer, o?: PackOptions): Promise<Buffer>;
  decompressAsync?(bytes: Buffer, maxBytes: number, o?: UnpackOptions): Promise<Buffer>;
}
/** 1.12: the level asked for, checked: a whole number within the compressor's range. */
function levelOf(o: PackOptions | undefined, min: number, max: number, def: number): number {
  const l = o?.level;
  if (l === undefined) return def;
  if (!Number.isSafeInteger(l) || l < min || l > max) throw new RangeError(`level ${l}: ${min} to ${max} for this codec`);
  return l;
}
// 1.13: with the frame's own checksum (4 bytes; every zstd reader checks it): a flipped bit in a stored block is an error, not other data
// 1.15: `small` - level 9's tables with the optimal parser. On pages with their texts it is smaller than level 16 and takes less time
const SMALL = { [zlib.constants.ZSTD_c_strategy]: zlib.constants.ZSTD_btopt, [zlib.constants.ZSTD_c_searchLog]: 4, [zlib.constants.ZSTD_c_minMatch]: 3, [zlib.constants.ZSTD_c_targetLength]: 48 };
const zstdP = (o?: PackOptions) => ({ params: { [zlib.constants.ZSTD_c_compressionLevel]: levelOf(o, 1, 19, 9), [zlib.constants.ZSTD_c_checksumFlag]: 1, ...(o?.small && o.level === undefined ? SMALL : {}) } });
const brotliP = (n: number, o?: PackOptions) => ({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: levelOf(o, 0, 11, o?.small ? 9 : 5), [zlib.constants.BROTLI_PARAM_SIZE_HINT]: n } });
const zstdAsync = HAS_ZSTD ? promisify(zlib.zstdCompress) : null, unzstdAsync = HAS_ZSTD ? promisify(zlib.zstdDecompress) : null;
const brAsync = promisify(zlib.brotliCompress), unbrAsync = promisify(zlib.brotliDecompress);
const Z = { available: HAS_ZSTD, compress: (b: Buffer, o?: PackOptions) => zlib.zstdCompressSync(b, zstdP(o)), decompress: (b: Buffer, max: number) => zlib.zstdDecompressSync(wholeFrame(b), { maxOutputLength: max }),
  compressAsync: (b: Buffer, o?: PackOptions) => zstdAsync!(b, zstdP(o)) as Promise<Buffer>, decompressAsync: async (b: Buffer, max: number) => unzstdAsync!(wholeFrame(b), { maxOutputLength: max }) as Promise<Buffer> };
const BR = { available: true, compress: (b: Buffer, o?: PackOptions) => zlib.brotliCompressSync(b, brotliP(b.length, o)), decompress: (b: Buffer, max: number) => zlib.brotliDecompressSync(b, { maxOutputLength: max }),
  compressAsync: (b: Buffer, o?: PackOptions) => brAsync(b, brotliP(b.length, o)) as Promise<Buffer>, decompressAsync: (b: Buffer, max: number) => unbrAsync(b, { maxOutputLength: max }) as Promise<Buffer> };
/**
 * 1.10.4: JSON lines are measured on their bytes before anything is parsed: the values they would make (records, and
 * every array, object and comma-separated item in them) against `maxValues`, and nesting against 64 levels - the limits
 * the column codecs keep. Parsing first would have made the values the limit is there to stop (64 MB of "0" lines are
 * 32 million of them, from a block of a few KB).
 */
function checkLines(raw: Buffer, maxValues: number) { scanJson(raw, maxValues, MAX_DEPTH); }
/** 1.11: JSON lines measured on the bytes written (toJSON applied): deeper than 64 is refused, as the column codecs refuse it. */
function linesOf(records: unknown[]): Buffer {
  const b = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"), "utf8");
  try { scanJson(b, Number.POSITIVE_INFINITY, MAX_DEPTH); } catch { throw new RangeError(`a record nested deeper than ${MAX_DEPTH} levels`); }
  return b;
}
const lines = { encode: (records: unknown[]) => linesOf(records),
  decode: (raw: Buffer, o: UnpackOptions = {}) => {
    checkLines(raw, o.maxValues ?? MAX_BLOCK_VALUES);
    const s = raw.toString("utf8"); try { return s ? s.split("\n").map((l) => JSON.parse(l)) : []; } catch { throw new FormatError("bad JSON lines"); }
  } };
const cols = (version: 1 | 2 | 3) => ({
  encode: (records: unknown[], o: PackOptions) => encodeColumns(records, { profile: o.profile ?? PAGE, table: o.table, version, normalized: o.normalized }),
  decode: (raw: Buffer, o: UnpackOptions) => decodeColumns(raw, { table: o.table, maxValues: o.maxValues ?? MAX_BLOCK_VALUES, profiles: o.profiles }).records,
});
// ---------- 1.7: zstd with a dictionary ----------
/** A dictionary's name: the first 8 bytes of its SHA-256, as hex. */
export const dictionaryId = (d: Buffer) => createHash("sha256").update(d).digest().subarray(0, 8).toString("hex");
const DICTS = new Map<string, Buffer>();
/** Makes a dictionary known to every unpack in this process (an application registers the ones it ships or receives). */
export function registerDictionary(d: Buffer): string { const id = dictionaryId(d); DICTS.set(id, Buffer.from(d)); return id; } // 1.11.1: a copy (the caller's buffer could change under packed blocks)
/**
 * A dictionary from sample records, for many small blocks of the same kind (a site's pages, one app's events): the
 * uncompressed column layout of the samples, newest last, cut to `maxBytes` (110 KB) from the end. zstd uses it as raw
 * content (Node has no dictionary trainer); both sides must hold the same bytes.
 */
export function makeDictionary(samples: unknown[], o: { maxBytes?: number; batch?: number; profile?: Profile } = {}): Buffer {
  const max = o.maxBytes ?? 110 * 1024, batch = o.batch ?? 10, parts: Buffer[] = [];
  // 1.11: a batch of 0 looped for ever
  if (!Number.isSafeInteger(batch) || batch < 1) throw new RangeError(`batch ${batch}: a whole number, 1 or more`);
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError(`maxBytes ${max}: a whole number, 0 or more`);
  for (let i = 0; i < samples.length; i += batch) parts.push(encodeColumns(samples.slice(i, i + batch), { profile: o.profile ?? PAGE, version: 2 }));
  const all = Buffer.concat(parts);
  return Buffer.from(all.length > max ? all.subarray(all.length - max) : all);
}
/**
 * 1.14: where the dictionary is ignored a block is still tried (one that such a Node wrote holds no reference to it and
 * reads); when that fails the error says what to do, not only "corrupted".
 */
const dictError = (e: unknown) => (HAS_ZSTD_DICTIONARY || tooLarge(e) ? e : new FormatError(`codec 7: this block needs zstd dictionaries, which Node ${process.versions.node} ignores (22.19, 24.6 or later has them), or it is damaged`, { cause: e, code: "dictionary_unsupported" }));
const ZD = {
  available: HAS_ZSTD,
  compress: (raw: Buffer, o?: PackOptions) => {
    if (!o?.dictionary) throw new FormatError("codec 7 needs a dictionary");
    return Buffer.concat([Buffer.from(dictionaryId(o.dictionary), "hex"), zlib.zstdCompressSync(raw, { ...zstdP(o), dictionary: o.dictionary } as zlib.ZstdOptions)]);
  },
  decompress: (bytes: Buffer, max: number, o?: UnpackOptions) => {
    if (bytes.length < 8) throw new FormatError("codec 7: short block");
    const id = bytes.subarray(0, 8).toString("hex");
    const d = o?.dictionaries?.find((x) => dictionaryId(x) === id) ?? DICTS.get(id);
    if (!d) throw new FormatError("codec 7: unknown dictionary " + id, { code: "unknown_dictionary" });
    const frame = wholeFrame(bytes.subarray(8));
    try { return zlib.zstdDecompressSync(frame, { maxOutputLength: max, dictionary: d } as zlib.ZstdOptions); } catch (e) { throw dictError(e); }
  },
  // 1.7.1: codec 7 on the thread pool too
  compressAsync: async (raw: Buffer, o?: PackOptions) => {
    if (!o?.dictionary) throw new FormatError("codec 7 needs a dictionary");
    return Buffer.concat([Buffer.from(dictionaryId(o.dictionary), "hex"), (await zstdAsync!(raw, { ...zstdP(o), dictionary: o.dictionary } as zlib.ZstdOptions)) as Buffer]);
  },
  decompressAsync: async (bytes: Buffer, max: number, o?: UnpackOptions) => {
    if (bytes.length < 8) throw new FormatError("codec 7: short block");
    const id = bytes.subarray(0, 8).toString("hex"), d = o?.dictionaries?.find((x) => dictionaryId(x) === id) ?? DICTS.get(id);
    if (!d) throw new FormatError("codec 7: unknown dictionary " + id, { code: "unknown_dictionary" });
    const frame = wholeFrame(bytes.subarray(8));
    try { return (await unzstdAsync!(frame, { maxOutputLength: max, dictionary: d } as zlib.ZstdOptions)) as Buffer; } catch (e) { throw dictError(e); }
  },
};
const REGISTRY = new Map<number, Codec>();
for (const c of [{ id: 1, ...lines, ...Z }, { id: 2, ...lines, ...BR }, { id: 3, ...cols(1), ...Z }, { id: 4, ...cols(1), ...BR }, { id: 5, ...cols(2), ...Z }, { id: 6, ...cols(2), ...BR }, { id: 7, ...cols(2), ...ZD }, { id: 8, ...cols(3), ...Z }, { id: 9, ...cols(3), ...BR }] as Codec[]) REGISTRY.set(c.id, c);

/** What this build decodes, for a handshake: "rp<codec>" (registered codecs join it). 1.14: no "rp7" where Node ignores dictionaries. */
export const CAPS: string[] = [...REGISTRY.values()].filter((c) => c.available && (c.id !== CODEC.COLUMNS2_ZSTD_DICT || HAS_ZSTD_DICTIONARY)).map((c) => "rp" + c.id);
/** The order bestCodec prefers. Columns v2 (5, 6) is not preferred by default yet: blocks kept as v1 then travel as they are. */
export const DEFAULT_PREFERENCE: readonly number[] = [3, 4, 1, 2];

/** 1.4: an application's own codec (id 64 and up, never one already taken). */
export function registerCodec(c: Codec) {
  if (!Number.isInteger(c.id) || c.id < 64 || c.id > 255) throw new RangeError(`codec ${c.id}: application codecs take 64-255`);
  if (REGISTRY.has(c.id)) throw new RangeError(`codec ${c.id} is taken`);
  REGISTRY.set(c.id, c);
  if (c.available) CAPS.push("rp" + c.id);
}
const codecOf = (id: number): Codec => { const c = REGISTRY.get(id); if (!c?.available) throw new FormatError("unknown codec " + id); return c; };

/** The best codec both sides know, in `prefer` order (columns over JSON, zstd over brotli); 0 when there is none. */
export function bestCodec(theirs: readonly string[] | undefined, prefer: readonly number[] = DEFAULT_PREFERENCE): number {
  for (const c of prefer) if (CAPS.includes("rp" + c) && theirs?.includes("rp" + c)) return c;
  return 0;
}

const isColumns = (id: number) => id >= 3 && id <= 9;
const fallback = (id: number) => (id === 3 || id === 5 || id === 7 || id === 8 ? CODEC.JSON_ZSTD : CODEC.JSON_BROTLI);
function layout(records: unknown[], o: PackOptions, codec: number): { codec: number; raw: Buffer } {
  try { return { codec, raw: codecOf(codec).encode(records, o) }; }
  catch (e) {
    // a record key with a lone surrogate cannot be a column shape: the same compressor over JSON lines keeps it
    if (!(e instanceof LoneKeyError) || !isColumns(codec)) throw e;
    const f = fallback(codec);
    return { codec: f, raw: codecOf(f).encode(records, o) };
  }
}
const defaultCodec = (o: PackOptions) => (o.small ? (HAS_ZSTD ? CODEC.COLUMNS3_ZSTD : CODEC.COLUMNS3_BROTLI) : HAS_ZSTD ? CODEC.COLUMNS_ZSTD : CODEC.COLUMNS_BROTLI);

/** 1.14: codec 7 where Node ignores the dictionary: codec 5, the same columns without one, which every reader since 1.4 reads. */
function wanted(o: PackOptions): number {
  const want = o.codec ?? defaultCodec(o);
  if (want !== CODEC.COLUMNS2_ZSTD_DICT || !HAS_ZSTD || HAS_ZSTD_DICTIONARY) return want;
  if (!o.dictionary) throw new FormatError("codec 7 needs a dictionary");
  return CODEC.COLUMNS2_ZSTD;
}
/** 1.14: the limit on values, from the block's own size unless the caller gave one (an application's codec gets the options as they are). */
const limited = (p: PackedBytes, o: UnpackOptions): UnpackOptions => (p.codec >= 64 || o.maxValues !== undefined ? o : { ...o, maxValues: defaultMaxValues(p.bytes.length) });
const notInflated = (e: unknown, max: number) => (e instanceof FormatError ? e : tooLarge(e) ? new FormatError(`the block inflates past maxBytes (${max}); raise maxBytes if you trust it`, { cause: e, code: "too_large" }) : new FormatError("not decompressible: " + (e as Error).message, { cause: e }));

export function pack(records: unknown[], o: PackOptions = {}): Packed {
  const want = wanted(o);
  if (!CAPS.includes("rp" + want)) throw new FormatError("codec " + want + " not available here");
  const { codec, raw } = layout(records, o, want);
  return { codec, bytes: codecOf(codec).compress(raw, o) };
}

export function unpack(p: PackedBytes, o: UnpackOptions = {}): unknown[] {
  const c = codecOf(p.codec), max = o.maxBytes ?? MAX_BLOCK_BYTES;
  let raw: Buffer;
  try { raw = c.decompress(asBuffer(p.bytes), max, o); } catch (e) { throw notInflated(e, max); }
  return c.decode(raw, limited(p, o));
}

/** 1.4: pack with the compression off the main thread (zlib's thread pool); the layout itself is still built here. */
export async function packAsync(records: unknown[], o: PackOptions = {}): Promise<Packed> {
  const want = wanted(o);
  if (!CAPS.includes("rp" + want)) throw new FormatError("codec " + want + " not available here");
  const { codec, raw } = layout(records, o, want), c = codecOf(codec);
  return { codec, bytes: c.compressAsync ? await c.compressAsync(raw, o) : c.compress(raw, o) };
}
/** 1.4: unpack with the decompression off the main thread. */
export async function unpackAsync(p: PackedBytes, o: UnpackOptions = {}): Promise<unknown[]> {
  const c = codecOf(p.codec), max = o.maxBytes ?? MAX_BLOCK_BYTES;
  let raw: Buffer;
  try { raw = c.decompressAsync ? await c.decompressAsync(asBuffer(p.bytes), max, o) : c.decompress(asBuffer(p.bytes), max, o); } catch (e) { throw notInflated(e, max); }
  return c.decode(raw, limited(p, o));
}
