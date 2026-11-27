// Files of any kind - pages, audio, video, images, documents - kept in one archive file each, in chunks.
//
// Archive:  "RPA1" | chunks | manifest (JSON) | u32 LE manifest length | "RPA1"
// Chunk:    u32 LE length of what follows | u8 codec (0 stored, 1 zstd) | data
// Manifest: { name, mime, size, sha256, chunk, chunks: [{ at, len, raw, codec, sha256 }] }
//
// A chunk is compressed only when that pays (zstd level 3 must save at least 5 %): text, JSON and pages shrink; audio,
// video and images are compressed already and are stored as they are, so a film costs no time spent compressing it.
// Every chunk and the whole file carry SHA-256, so a damaged archive says which chunk is damaged instead of handing
// out a broken file. The manifest is at the end so an archive is written in one pass, chunk after chunk.
import { closeSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { FormatError } from "./bytes.js";

export const ARCHIVE_CHUNK = 1024 * 1024;
const MAGIC = Buffer.from("RPA1");
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";

export interface ArchiveChunk { at: number; len: number; raw: number; codec: 0 | 1; sha256: string }
export interface ArchiveManifest { name: string; mime: string; size: number; sha256: string; chunk: number; chunks: ArchiveChunk[] }

/** A file's type from its name (enough to tell media from text; the archive itself never depends on it). */
export function mimeOf(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const m: Record<string, string> = {
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
    mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo",
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif", svg: "image/svg+xml",
    pdf: "application/pdf", zip: "application/zip", json: "application/json", jsonl: "application/x-ndjson",
    txt: "text/plain", html: "text/html", csv: "text/csv", xml: "application/xml", md: "text/markdown",
  };
  return m[ext] ?? "application/octet-stream";
}

const zstd = (b: Buffer) => zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });

/** Packs `src` into the archive `dest`, chunk by chunk (a file of any size: never more than a chunk in memory). */
export function archiveFile(src: string, dest: string, o: { name?: string; mime?: string; chunk?: number } = {}): ArchiveManifest {
  const chunk = o.chunk ?? ARCHIVE_CHUNK, name = o.name ?? basename(src);
  const size = statSync(src).size, whole = createHash("sha256"), chunks: ArchiveChunk[] = [];
  const fin = openSync(src, "r"), fout = openSync(dest, "w");
  try {
    let pos = writeSync(fout, MAGIC);
    const buf = Buffer.alloc(chunk);
    for (let off = 0; off < size; off += chunk) {
      const n = readSync(fin, buf, 0, Math.min(chunk, size - off), off), raw = buf.subarray(0, n);
      whole.update(raw);
      let data: Buffer = raw, codec: 0 | 1 = 0;
      if (HAS_ZSTD) { const z = zstd(raw); if (z.length < n * 0.95) { data = z; codec = 1; } }
      const head = Buffer.alloc(5); head.writeUInt32LE(data.length + 1, 0); head[4] = codec;
      writeSync(fout, head); writeSync(fout, data);
      chunks.push({ at: pos, len: data.length, raw: n, codec, sha256: createHash("sha256").update(raw).digest("hex") });
      pos += 5 + data.length;
    }
    const man: ArchiveManifest = { name, mime: o.mime ?? mimeOf(name), size, sha256: whole.digest("hex"), chunk, chunks };
    const mj = Buffer.from(JSON.stringify(man)), tail = Buffer.alloc(4); tail.writeUInt32LE(mj.length, 0);
    writeSync(fout, mj); writeSync(fout, tail); writeSync(fout, MAGIC);
    return man;
  } finally { closeSync(fin); closeSync(fout); }
}

/** An archive's manifest, read from its end (nothing else is read). */
export function archiveInfo(file: string): ArchiveManifest {
  const size = statSync(file).size, fd = openSync(file, "r");
  try {
    if (size < 16) throw new FormatError("not a recpack archive");
    const end = Buffer.alloc(8); readSync(fd, end, 0, 8, size - 8);
    if (!end.subarray(4).equals(MAGIC)) throw new FormatError("not a recpack archive");
    const ml = end.readUInt32LE(0);
    if (ml > size - 12 || ml > 64 * 1024 * 1024) throw new FormatError("bad manifest length");
    const mj = Buffer.alloc(ml); readSync(fd, mj, 0, ml, size - 8 - ml);
    const m = JSON.parse(mj.toString("utf8")) as ArchiveManifest;
    if (!Array.isArray(m.chunks) || typeof m.sha256 !== "string") throw new FormatError("bad manifest");
    return m;
  } catch (e) { if (e instanceof FormatError) throw e; throw new FormatError("bad manifest: " + (e as Error).message); }
  finally { closeSync(fd); }
}

/**
 * Unpacks the archive into `dest`, checking every chunk and the whole file; a damaged chunk is named in the error and
 * nothing is left claiming to be the file (the caller writes to a temporary name and renames it on success).
 */
export function extractFile(file: string, dest: string): ArchiveManifest {
  const m = archiveInfo(file), fd = openSync(file, "r"), out = openSync(dest, "w"), whole = createHash("sha256");
  try {
    for (const [i, c] of m.chunks.entries()) {
      const head = Buffer.alloc(5); readSync(fd, head, 0, 5, c.at);
      if (head.readUInt32LE(0) !== c.len + 1 || head[4] !== c.codec) throw new FormatError(`chunk ${i}: bad header`);
      const data = Buffer.alloc(c.len); readSync(fd, data, 0, c.len, c.at + 5);
      let raw: Buffer;
      try { raw = c.codec === 1 ? zlib.zstdDecompressSync(data, { maxOutputLength: m.chunk + 1024 }) : data; } catch { throw new FormatError(`chunk ${i}: not decompressible`); }
      if (raw.length !== c.raw || createHash("sha256").update(raw).digest("hex") !== c.sha256) throw new FormatError(`chunk ${i}: damaged`);
      whole.update(raw); writeSync(out, raw);
    }
    if (whole.digest("hex") !== m.sha256) throw new FormatError("the file does not match its checksum");
    return m;
  } finally { closeSync(fd); closeSync(out); }
}
