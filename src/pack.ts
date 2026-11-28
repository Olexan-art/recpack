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
import * as zlib from "node:zlib";
import { promisify } from "node:util";
import { FormatError } from "./bytes.js";
import { decodeColumns, encodeColumns, LoneKeyError, PAGE, type Profile } from "./columns.js";

export const CODEC = { JSON_ZSTD: 1, JSON_BROTLI: 2, COLUMNS_ZSTD: 3, COLUMNS_BROTLI: 4, COLUMNS2_ZSTD: 5, COLUMNS2_BROTLI: 6 } as const;
export const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";
/** What one block may inflate to, by default: a block from another computer cannot ask for more memory than this. */
export const MAX_BLOCK_BYTES = 64 * 1024 * 1024;
/** What one block may make, by default (values, for the columns). */
export const MAX_BLOCK_VALUES = 20_000_000;

export interface Packed { codec: number; bytes: Buffer }
export interface PackOptions { codec?: number; profile?: Profile; table?: string[]; /** 1.6: the records are plain JSON already (see encodeColumns) */ normalized?: boolean }
export interface UnpackOptions { table?: string[]; maxBytes?: number; maxValues?: number; profiles?: readonly Profile[] }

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
  compress(raw: Buffer): Buffer;
  decompress(bytes: Buffer, maxBytes: number): Buffer;
  compressAsync?(raw: Buffer): Promise<Buffer>;
  decompressAsync?(bytes: Buffer, maxBytes: number): Promise<Buffer>;
}
const zstdP = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 9 } };
const brotliP = (n: number) => ({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: n } });
const zstdAsync = HAS_ZSTD ? promisify(zlib.zstdCompress) : null, unzstdAsync = HAS_ZSTD ? promisify(zlib.zstdDecompress) : null;
const brAsync = promisify(zlib.brotliCompress), unbrAsync = promisify(zlib.brotliDecompress);
const Z = { available: HAS_ZSTD, compress: (b: Buffer) => zlib.zstdCompressSync(b, zstdP), decompress: (b: Buffer, max: number) => zlib.zstdDecompressSync(b, { maxOutputLength: max }),
  compressAsync: (b: Buffer) => zstdAsync!(b, zstdP) as Promise<Buffer>, decompressAsync: (b: Buffer, max: number) => unzstdAsync!(b, { maxOutputLength: max }) as Promise<Buffer> };
const BR = { available: true, compress: (b: Buffer) => zlib.brotliCompressSync(b, brotliP(b.length)), decompress: (b: Buffer, max: number) => zlib.brotliDecompressSync(b, { maxOutputLength: max }),
  compressAsync: (b: Buffer) => brAsync(b, brotliP(b.length)) as Promise<Buffer>, decompressAsync: (b: Buffer, max: number) => unbrAsync(b, { maxOutputLength: max }) as Promise<Buffer> };
const lines = { encode: (records: unknown[]) => Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"), "utf8"),
  decode: (raw: Buffer) => { const s = raw.toString("utf8"); try { return s ? s.split("\n").map((l) => JSON.parse(l)) : []; } catch { throw new FormatError("bad JSON lines"); } } };
const cols = (version: 1 | 2) => ({
  encode: (records: unknown[], o: PackOptions) => encodeColumns(records, { profile: o.profile ?? PAGE, table: o.table, version, normalized: o.normalized }),
  decode: (raw: Buffer, o: UnpackOptions) => decodeColumns(raw, { table: o.table, maxValues: o.maxValues ?? MAX_BLOCK_VALUES, profiles: o.profiles }).records,
});
const REGISTRY = new Map<number, Codec>();
for (const c of [{ id: 1, ...lines, ...Z }, { id: 2, ...lines, ...BR }, { id: 3, ...cols(1), ...Z }, { id: 4, ...cols(1), ...BR }, { id: 5, ...cols(2), ...Z }, { id: 6, ...cols(2), ...BR }] as Codec[]) REGISTRY.set(c.id, c);

/** What this build decodes, for a handshake: "rp<codec>" (registered codecs join it). */
export const CAPS: string[] = [...REGISTRY.values()].filter((c) => c.available).map((c) => "rp" + c.id);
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

const isColumns = (id: number) => id >= 3 && id <= 6;
const fallback = (id: number) => (id === 3 || id === 5 ? CODEC.JSON_ZSTD : CODEC.JSON_BROTLI);
function layout(records: unknown[], o: PackOptions, codec: number): { codec: number; raw: Buffer } {
  try { return { codec, raw: codecOf(codec).encode(records, o) }; }
  catch (e) {
    // a record key with a lone surrogate cannot be a column shape: the same compressor over JSON lines keeps it
    if (!(e instanceof LoneKeyError) || !isColumns(codec)) throw e;
    const f = fallback(codec);
    return { codec: f, raw: codecOf(f).encode(records, o) };
  }
}
const defaultCodec = () => (HAS_ZSTD ? CODEC.COLUMNS_ZSTD : CODEC.COLUMNS_BROTLI);

export function pack(records: unknown[], o: PackOptions = {}): Packed {
  const want = o.codec ?? defaultCodec();
  if (!CAPS.includes("rp" + want)) throw new FormatError("codec " + want + " not available here");
  const { codec, raw } = layout(records, o, want);
  return { codec, bytes: codecOf(codec).compress(raw) };
}

export function unpack(p: Packed, o: UnpackOptions = {}): unknown[] {
  const c = codecOf(p.codec);
  let raw: Buffer;
  try { raw = c.decompress(p.bytes, o.maxBytes ?? MAX_BLOCK_BYTES); } catch (e) { throw new FormatError("not decompressible: " + (e as Error).message); }
  return c.decode(raw, o);
}

/** 1.4: pack with the compression off the main thread (zlib's thread pool); the layout itself is still built here. */
export async function packAsync(records: unknown[], o: PackOptions = {}): Promise<Packed> {
  const want = o.codec ?? defaultCodec();
  if (!CAPS.includes("rp" + want)) throw new FormatError("codec " + want + " not available here");
  const { codec, raw } = layout(records, o, want), c = codecOf(codec);
  return { codec, bytes: c.compressAsync ? await c.compressAsync(raw) : c.compress(raw) };
}
/** 1.4: unpack with the decompression off the main thread. */
export async function unpackAsync(p: Packed, o: UnpackOptions = {}): Promise<unknown[]> {
  const c = codecOf(p.codec), max = o.maxBytes ?? MAX_BLOCK_BYTES;
  let raw: Buffer;
  try { raw = c.decompressAsync ? await c.decompressAsync(p.bytes, max) : c.decompress(p.bytes, max); } catch (e) { throw new FormatError("not decompressible: " + (e as Error).message); }
  return c.decode(raw, o);
}
