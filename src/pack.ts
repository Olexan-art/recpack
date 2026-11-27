// A packed block: one byte naming how it was made, then the bytes. The codec number is the format's whole version story:
// a reader that meets a number it does not know says so (FormatError) instead of guessing, and a sender only uses a
// codec the reader said it knows (see `CAPS`). Numbers are never reused.
//
//   1  JSON lines + zstd level 9        (recpack 1.0; what GLLmolfar's network sent from 0.4.21)
//   2  JSON lines + brotli quality 5    (where zstd is missing)
//   3  columns + zstd level 9           (columns.ts)
//   4  columns + brotli quality 5
import * as zlib from "node:zlib";
import { FormatError } from "./bytes.js";
import { decodeColumns, encodeColumns, PAGE, type Profile } from "./columns.js";

export const CODEC = { JSON_ZSTD: 1, JSON_BROTLI: 2, COLUMNS_ZSTD: 3, COLUMNS_BROTLI: 4 } as const;
export const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";
/** What this build decodes, for a handshake: "rp<codec>". */
export const CAPS: string[] = (HAS_ZSTD ? [1, 2, 3, 4] : [2, 4]).map((c) => "rp" + c);
const MAX_OUT = 256 * 1024 * 1024;

export interface Packed { codec: number; bytes: Buffer }
export interface PackOptions { codec?: number; profile?: Profile; table?: string[] }

const zstd = (b: Buffer) => zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 9 } });
const brotli = (b: Buffer) => zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: b.length } });

/** The best codec both sides know: columns over JSON, zstd over brotli; 0 when the other side knows none. */
export function bestCodec(theirs: readonly string[] | undefined): number {
  for (const c of [3, 4, 1, 2]) if (CAPS.includes("rp" + c) && theirs?.includes("rp" + c)) return c;
  return 0;
}

export function pack(records: unknown[], o: PackOptions = {}): Packed {
  const codec = o.codec ?? (HAS_ZSTD ? CODEC.COLUMNS_ZSTD : CODEC.COLUMNS_BROTLI);
  if (!CAPS.includes("rp" + codec)) throw new FormatError("codec " + codec + " not available here");
  const columns = codec === 3 || codec === 4;
  const raw = columns ? encodeColumns(records, { profile: o.profile ?? PAGE, table: o.table }) : Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"), "utf8");
  return { codec, bytes: codec === 1 || codec === 3 ? zstd(raw) : brotli(raw) };
}

export function unpack(p: Packed, o: { table?: string[] } = {}): unknown[] {
  if (!CAPS.includes("rp" + p.codec)) throw new FormatError("unknown codec " + p.codec);
  let raw: Buffer;
  try {
    raw = p.codec === 1 || p.codec === 3 ? zlib.zstdDecompressSync(p.bytes, { maxOutputLength: MAX_OUT }) : zlib.brotliDecompressSync(p.bytes, { maxOutputLength: MAX_OUT });
  } catch (e) { throw new FormatError("not decompressible: " + (e as Error).message); }
  if (p.codec === 3 || p.codec === 4) return decodeColumns(raw, o).records;
  const s = raw.toString("utf8");
  try { return s ? s.split("\n").map((l) => JSON.parse(l)) : []; } catch { throw new FormatError("bad JSON lines"); }
}
