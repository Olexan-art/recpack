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
import { closeSync, constants as FS, copyFileSync, existsSync, linkSync, lstatSync, openSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { copyFile, link, lstat, open, rename, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import * as zlib from "node:zlib";
import { FormatError } from "./bytes.js";

export const ARCHIVE_CHUNK = 1024 * 1024;
/** The largest chunk an archive may declare, and the largest manifest it may carry. */
export const MAX_ARCHIVE_CHUNK = 64 * 1024 * 1024, MAX_MANIFEST = 64 * 1024 * 1024;
const MAGIC = Buffer.from("RPA1");
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";

export interface ArchiveChunk { at: number; len: number; raw: number; codec: 0 | 1; sha256: string }
export interface ArchiveManifest { name: string; mime: string; size: number; sha256: string; chunk: number; chunks: ArchiveChunk[]; /** 1.9: content-defined chunks (FastCDC): `chunk` is the largest one */ cdc?: { min: number; avg: number; max: number } }

// ---------- 1.9: content-defined chunking (FastCDC) ----------
// Fixed chunks move with every inserted byte: one byte added at the start of a 500 MB file changes all its chunks. A
// content-defined cut falls where the bytes say (a rolling "gear" hash meets a mask), so the same content cuts the same
// way wherever it sits, and an edit changes the chunks around it only - the rest keep their SHA-256.
const GEAR = (() => { const g = new Uint32Array(256); let x = 0x9e3779b9; for (let i = 0; i < 256; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; g[i] = x; } return g; })();
const topBits = (k: number) => (k >= 32 ? 0xffffffff : (((1 << k) - 1) << (32 - k)) >>> 0);
/** Where the chunk that starts at buf[0] ends, within the first `n` bytes (n is the rest of the file, or max). */
export function cdcCut(buf: Uint8Array, n: number, p: { min: number; avg: number; max: number }): number {
  if (n <= p.min) return n;
  const bits = Math.round(Math.log2(p.avg)), maskS = topBits(bits + 2), maskL = topBits(Math.max(1, bits - 2));
  const end = Math.min(n, p.max), mid = Math.min(end, p.avg);
  let h = 0, i = p.min;
  for (; i < mid; i++) { h = ((h << 1) + GEAR[buf[i]!]!) >>> 0; if ((h & maskS) === 0) return i + 1; }
  for (; i < end; i++) { h = ((h << 1) + GEAR[buf[i]!]!) >>> 0; if ((h & maskL) === 0) return i + 1; }
  return end;
}
/** 1.10: an archive whose file would pass `maxBytes` is refused before anything is written. */
/** 1.10: the largest file extractFile writes unless told otherwise (20 GiB; `maxBytes: Infinity` lifts it). */
export const MAX_EXTRACT_BYTES = 20 * 1024 ** 3;
function withinLimit(m: ArchiveManifest, maxBytes = MAX_EXTRACT_BYTES): ArchiveManifest {
  if (m.size > maxBytes) throw new FormatError(`the archived file is ${m.size} bytes, more than maxBytes (${maxBytes})`);
  return m;
}
/** 1.10: the average chunk a caller may ask for (4 KB to 16 MB, an integer): outside it the cut points made no sense. */
export const CDC_MIN_AVG = 4096, CDC_MAX_AVG = 16 * 1024 * 1024;
const cdcOf = (avg: number) => ({ min: Math.max(1024, avg >> 2), avg, max: Math.min(MAX_ARCHIVE_CHUNK, avg * 4) });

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
export function archiveFile(src: string, dest: string, o: { name?: string; mime?: string; chunk?: number; /** 1.9: content-defined chunks around this average size (instead of fixed ones) */ cdc?: number } = {}): ArchiveManifest {
  if (o.cdc !== undefined && (!Number.isSafeInteger(o.cdc) || o.cdc < CDC_MIN_AVG || o.cdc > CDC_MAX_AVG)) throw new RangeError(`cdc ${o.cdc}: an average chunk of ${CDC_MIN_AVG} to ${CDC_MAX_AVG} bytes`);
  const cdc = o.cdc ? cdcOf(o.cdc) : null;
  const chunk = cdc ? cdc.max : o.chunk ?? ARCHIVE_CHUNK, name = o.name ?? basename(src);
  if (!Number.isSafeInteger(chunk) || chunk < 1 || chunk > MAX_ARCHIVE_CHUNK) throw new RangeError(`chunk ${chunk}: 1 byte to ${MAX_ARCHIVE_CHUNK}`);
  const size = statSync(src).size, whole = createHash("sha256"), chunks: ArchiveChunk[] = [];
  // 1.5: written beside and renamed at the end, as extraction is: a crash or an error never leaves half an archive
  const part = partOf(dest); // 1.11: a part of its own (two calls to one dest never write one part)
  const [fin, fout] = openPair(src, part);
  let ok = false, storedRun = 0;
  try {
    let pos = writeAllSync(fout, MAGIC);
    const buf = Buffer.alloc(chunk);
    let step = 0;
    for (let off = 0; off < size; off += step) {
      const want = Math.min(chunk, size - off);
      let n = 0; while (n < want) { const k = readSync(fin, buf, n, want - n, off + n); if (k <= 0) break; n += k; }
      if (n !== want) throw new FormatError("the file changed while it was archived");
      if (cdc) n = cdcCut(buf, n, cdc);
      step = n;
      const raw = buf.subarray(0, n);
      whole.update(raw);
      let data: Buffer = raw, codec: 0 | 1 = 0;
      // 1.5: after three chunks in a row that did not shrink (video, audio, images), a 64 KB sample decides whether the
      // whole chunk is worth a try: a film no longer costs zstd on every megabyte only to be stored as it was
      const worth = HAS_ZSTD && (storedRun < 3 || n <= 64 * 1024 || zstd(raw.subarray(0, 64 * 1024)).length < 64 * 1024 * 0.95);
      if (HAS_ZSTD && worth) { const z = zstd(raw); if (z.length < n * 0.95) { data = z; codec = 1; } }
      storedRun = codec ? 0 : storedRun + 1;
      const head = Buffer.alloc(5); head.writeUInt32LE(data.length + 1, 0); head[4] = codec;
      writeAllSync(fout, head); writeAllSync(fout, data);
      chunks.push({ at: pos, len: data.length, raw: n, codec, sha256: createHash("sha256").update(raw).digest("hex") });
      pos += 5 + data.length;
    }
    const man: ArchiveManifest = { name, mime: o.mime ?? mimeOf(name), size, sha256: whole.digest("hex"), chunk, chunks, ...(cdc ? { cdc } : {}) };
    const mj = Buffer.from(JSON.stringify(man)), tail = Buffer.alloc(4); tail.writeUInt32LE(mj.length, 0);
    writeAllSync(fout, mj); writeAllSync(fout, tail); writeAllSync(fout, MAGIC);
    closeSync(fin); closeSync(fout);
    renameRetrySync(part, dest);
    ok = true; // 1.11.1: after the rename - a rename that fails (dest a folder) leaves no part behind
    return man;
  } finally {
    if (!ok) { try { closeSync(fin); } catch { /* closed */ } try { closeSync(fout); } catch { /* closed */ } rmSync(part, { force: true }); }
  }
}

/** An archive's manifest, read from its end (and, 1.11, its first four bytes: "RPA1" at both ends). */
export function archiveInfo(file: string): ArchiveManifest {
  const size = statSync(file).size, fd = openSync(file, "r");
  try {
    if (size < 16) throw new FormatError("not a recpack archive");
    const start = Buffer.alloc(4); readAll(fd, start, 0);
    const end = Buffer.alloc(8); readAll(fd, end, size - 8);
    return readManifest(start, end, size, (ml, at) => { const mj = Buffer.alloc(ml); readAll(fd, mj, at); return mj; });
  } catch (e) { if (e instanceof FormatError) throw e; throw new FormatError("bad manifest: " + (e as Error).message); }
  finally { closeSync(fd); }
}
/** 1.11: archiveInfo on fs/promises. */
export async function archiveInfoAsync(file: string): Promise<ArchiveManifest> {
  const size = (await stat(file)).size, fh = await open(file, "r");
  try {
    if (size < 16) throw new FormatError("not a recpack archive");
    const at = async (len: number, pos: number) => { const b = Buffer.alloc(len); let got = 0; while (got < len) { const { bytesRead } = await fh.read(b, got, len - got, pos + got); if (!bytesRead) throw new FormatError("archive is shorter than its manifest says"); got += bytesRead; } return b; };
    const start = await at(4, 0), end = await at(8, size - 8);
    // 1.11: the magic at both ends and the manifest's length are checked before the manifest (up to 64 MB) is read
    const ml = end.readUInt32LE(0);
    if (!start.equals(MAGIC) || !end.subarray(4).equals(MAGIC)) throw new FormatError("not a recpack archive");
    if (ml > size - 12 || ml > MAX_MANIFEST) throw new FormatError("bad manifest length");
    const mj = await at(ml, size - 8 - ml);
    return readManifest(start, end, size, () => mj);
  } catch (e) { if (e instanceof FormatError) throw e; throw new FormatError("bad manifest: " + (e as Error).message); }
  finally { await fh.close(); }
}
function readManifest(start: Buffer, end: Buffer, size: number, read: (ml: number, at: number) => Buffer): ArchiveManifest {
  if (!start.equals(MAGIC) || !end.subarray(4).equals(MAGIC)) throw new FormatError("not a recpack archive");
  const ml = end.readUInt32LE(0);
  if (ml > size - 12 || ml > MAX_MANIFEST) throw new FormatError("bad manifest length");
  return checkManifest(JSON.parse(read(ml, size - 8 - ml).toString("utf8")), size - 8 - ml);
}

/**
 * 1.11: extraction never writes or renames through a symbolic link at `dest` (one put there could send the file
 * anywhere the process may write). Checked before the part is opened and again at the end; the part (1.11: a new file
 * with a random name, opened with O_EXCL) cannot be one.
 */
function refuseLinks(...paths: string[]) {
  for (const p of paths) { let link = false; try { link = lstatSync(p).isSymbolicLink(); } catch { /* not there */ } if (link) throw new Error(`${p} is a symbolic link: not written through`); }
}
async function refuseLinksAsync(...paths: string[]) {
  for (const p of paths) { let link = false; try { link = (await lstat(p)).isSymbolicLink(); } catch { /* not there */ } if (link) throw new Error(`${p} is a symbolic link: not written through`); }
}
/**
 * 1.11.1: the whole buffer, however many writes it takes (a write may take fewer bytes than it was given: a full disk, a
 * network file system); a write that takes nothing is an error. Before, the rest was dropped and the file published short.
 */
function writeAllSync(fd: number, buf: Uint8Array): number {
  for (let at = 0; at < buf.length;) {
    const n = writeSync(fd, buf, at, buf.length - at);
    if (!(n > 0)) throw new Error("a write took no bytes (is the disk full?)");
    at += n;
  }
  return buf.length;
}
async function writeAllAsync(fh: FileHandle, buf: Uint8Array): Promise<number> {
  for (let at = 0; at < buf.length;) {
    const { bytesWritten } = await fh.write(buf, at, buf.length - at);
    if (!(bytesWritten > 0)) throw new Error("a write took no bytes (is the disk full?)");
    at += bytesWritten;
  }
  return buf.length;
}
/** 1.11.1: Windows answers EPERM, EBUSY or EACCES for a moment (a scanner, another rename): tried again, 5 x 20 ms. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
function renameRetrySync(from: string, to: string) {
  for (let i = 1; ; i++) {
    try { renameSync(from, to); return; } catch (e) {
      if (i >= 5 || !TRANSIENT.has((e as { code?: string }).code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
async function renameRetry(from: string, to: string) {
  for (let i = 1; ; i++) {
    try { await rename(from, to); return; } catch (e) {
      if (i >= 5 || !TRANSIENT.has((e as { code?: string }).code ?? "")) throw e;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}
/** Open a new file for writing: never one that is there already, never through a link (O_EXCL; O_NOFOLLOW where it exists). */
const WRITE_NEW = FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | (FS.O_NOFOLLOW ?? 0);
/** 1.13: the source and the part, both open or neither (a missing destination folder left the source open on every try). */
function openPair(src: string, part: string): [number, number] {
  const from = openSync(src, "r");
  try { return [from, openSync(part, WRITE_NEW, 0o666)]; } catch (e) { closeSync(from); throw e; }
}
async function openPairAsync(src: string, part: string): Promise<[FileHandle, FileHandle]> {
  const from = await open(src, "r");
  try { return [from, await open(part, WRITE_NEW, 0o666)]; } catch (e) { await from.close().catch(() => {}); throw e; }
}
/** 1.11: a part of this call's own beside dest: two extractions to one path never write the same part. */
const partOf = (dest: string) => `${dest}.${process.pid}.${randomBytes(6).toString("hex")}.part`;
/** The links a hard link cannot be made on (FAT, some network shares): a copy that refuses an existing file instead. */
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL"]);
/**
 * 1.11: the checked part becomes dest. With overwrite, by a rename (atomic). Without it, never over a file that came in
 * the meantime: a hard link fails when dest exists (then the part goes); where links are not possible, a copy with
 * COPYFILE_EXCL. Two extractions to one path: one wins, the other is told dest exists.
 */
function commit(part: string, dest: string, overwrite: boolean | undefined) {
  try {
    refuseLinks(dest);
    if (overwrite) { renameRetrySync(part, dest); return; }
    try { linkSync(part, dest); } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      if (code === "EEXIST") throw new FormatError(`${dest} exists (pass overwrite to replace it)`);
      if (!NO_LINK.has(code)) throw e;
      try { copyFileSync(part, dest, FS.COPYFILE_EXCL); } catch (x) { if ((x as { code?: string }).code === "EEXIST") throw new FormatError(`${dest} exists (pass overwrite to replace it)`); throw x; }
    }
    unlinkSync(part);
  } finally { rmSync(part, { force: true }); }
}
async function commitAsync(part: string, dest: string, overwrite: boolean | undefined) {
  try {
    await refuseLinksAsync(dest);
    if (overwrite) { await renameRetry(part, dest); return; }
    try { await link(part, dest); } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      if (code === "EEXIST") throw new FormatError(`${dest} exists (pass overwrite to replace it)`);
      if (!NO_LINK.has(code)) throw e;
      try { await copyFile(part, dest, FS.COPYFILE_EXCL); } catch (x) { if ((x as { code?: string }).code === "EEXIST") throw new FormatError(`${dest} exists (pass overwrite to replace it)`); throw x; }
    }
    await unlink(part);
  } finally { await rm(part, { force: true }); }
}

/** Reads exactly buf.length bytes at `pos`, or says the file is short. */
function readAll(fd: number, buf: Buffer, pos: number) {
  let got = 0;
  while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, pos + got); if (n <= 0) throw new FormatError("archive is shorter than its manifest says"); got += n; }
}
const HEX64 = /^[0-9a-f]{64}$/;
const isCount = (v: unknown, max: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
/**
 * Every field the reader will use, checked before it is used: types, a codec it knows, chunk sizes within the declared
 * chunk (64 MB at most), chunks one after another from the start and none past the manifest, raw sizes that add up to the
 * file, the last chunk the only short one, SHA-256 in its form.
 */
function checkManifest(m: unknown, manifestAt: number): ArchiveManifest {
  const bad = (why: string): never => { throw new FormatError("bad manifest: " + why); };
  if (!m || typeof m !== "object") bad("not an object");
  const x = m as Record<string, unknown>;
  if (typeof x.name !== "string" || typeof x.mime !== "string") bad("name");
  if (typeof x.sha256 !== "string" || !HEX64.test(x.sha256)) bad("sha256");
  if (!isCount(x.chunk, MAX_ARCHIVE_CHUNK) || (x.chunk as number) < 1) bad("chunk size");
  if (!isCount(x.size, Number.MAX_SAFE_INTEGER)) bad("size");
  if (!Array.isArray(x.chunks)) bad("chunks");
  const chunk = x.chunk as number, size = x.size as number, list = x.chunks as unknown[];
  const cdcm = x.cdc as { min?: unknown; avg?: unknown; max?: unknown } | undefined;
  if (cdcm !== undefined && (!cdcm || !isCount(cdcm.max, MAX_ARCHIVE_CHUNK) || cdcm.max !== chunk)) bad("cdc");
  if (!cdcm && list.length !== Math.ceil(size / chunk)) bad("chunk count");
  if (cdcm && list.length > size + 1) bad("chunk count");
  let at = MAGIC.length, total = 0;
  for (const [i, c0] of list.entries()) {
    const c = c0 as Record<string, unknown>;
    if (!c || typeof c !== "object") bad(`chunk ${i}`);
    if (c.at !== at) bad(`chunk ${i}: not where the one before ended`);
    if (c.codec !== 0 && c.codec !== 1) bad(`chunk ${i}: codec`);
    if (!isCount(c.raw, chunk) || (c.raw as number) < 1) bad(`chunk ${i}: size`);
    if (!cdcm && i < list.length - 1 && c.raw !== chunk) bad(`chunk ${i}: short chunk before the last`);
    if (!isCount(c.len, MAX_ARCHIVE_CHUNK + 1024) || (c.codec === 0 && c.len !== c.raw)) bad(`chunk ${i}: length`);
    if (typeof c.sha256 !== "string" || !HEX64.test(c.sha256)) bad(`chunk ${i}: sha256`);
    at += 5 + (c.len as number); total += c.raw as number;
    if (at > manifestAt) bad(`chunk ${i}: past the manifest`);
  }
  if (at !== manifestAt) bad("bytes between the chunks and the manifest");
  if (total !== size) bad("sizes do not add up");
  return m as ArchiveManifest;
}

/**
 * Unpacks the archive into `dest`, checking every chunk and the whole file. It writes a part beside `dest` (1.11: its own,
 * `dest.<pid>.<random>.part`) and makes it `dest` only when everything matched, so a damaged chunk (named in the error)
 * leaves nothing behind. An existing `dest` is kept unless `overwrite` is set - also one that appears while the file is
 * being extracted (1.11: two extractions to one path, one wins and the other is told it exists).
 */
export function extractFile(file: string, dest: string, o: { overwrite?: boolean; /** 1.10: refuse an archive whose file is larger than this many bytes, before anything is written (a hostile archive can name a file far larger than itself: zstd turns a few bytes into a 64 MB chunk). Default 20 GiB; Infinity for no limit */ maxBytes?: number } = {}): ArchiveManifest {
  if (!o.overwrite && existsSync(dest)) throw new FormatError(`${dest} exists (pass overwrite to replace it)`);
  const part = partOf(dest);
  const m = withinLimit(archiveInfo(file), o.maxBytes);
  refuseLinks(dest);
  const [fd, out] = openPair(file, part), whole = createHash("sha256");
  let ok = false;
  try {
    for (const [i, c] of m.chunks.entries()) {
      const head = Buffer.alloc(5); readAll(fd, head, c.at);
      if (head.readUInt32LE(0) !== c.len + 1 || head[4] !== c.codec) throw new FormatError(`chunk ${i}: bad header`);
      const data = Buffer.alloc(c.len); readAll(fd, data, c.at + 5);
      let raw: Buffer;
      try { raw = c.codec === 1 ? zlib.zstdDecompressSync(data, { maxOutputLength: m.chunk + 1024 }) : data; } catch { throw new FormatError(`chunk ${i}: not decompressible`); }
      if (raw.length !== c.raw || createHash("sha256").update(raw).digest("hex") !== c.sha256) throw new FormatError(`chunk ${i}: damaged`);
      whole.update(raw);
      writeAllSync(out, raw);
    }
    if (whole.digest("hex") !== m.sha256) throw new FormatError("the file does not match its checksum");
    ok = true;
  } finally {
    closeSync(fd); closeSync(out);
    if (!ok) rmSync(part, { force: true });
  }
  commit(part, dest, o.overwrite);
  return m;
}

// ---------- 1.6: the same archives, without stopping the event loop ----------
// 1.7.1: a build without zstd still imports this module (the async functions then say so when called)
const noZstd = () => Promise.reject(new Error("zstd is not in this build of Node"));
const zstdAsync = typeof zlib.zstdCompress === "function" ? promisify(zlib.zstdCompress) : (noZstd as unknown as ReturnType<typeof promisify>), unzstdAsync = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : (noZstd as unknown as ReturnType<typeof promisify>);
const zstd3 = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } };

/** archiveFile on fs/promises and zlib's thread pool: the same file in it (async zstd frames omit the content size, so the bytes may differ). */
export async function archiveFileAsync(src: string, dest: string, o: { name?: string; mime?: string; chunk?: number; /** 1.10: content-defined chunks, as archiveFile (the same cuts, so the same archive) */ cdc?: number } = {}): Promise<ArchiveManifest> {
  if (o.cdc !== undefined && (!Number.isSafeInteger(o.cdc) || o.cdc < CDC_MIN_AVG || o.cdc > CDC_MAX_AVG)) throw new RangeError(`cdc ${o.cdc}: an average chunk of ${CDC_MIN_AVG} to ${CDC_MAX_AVG} bytes`);
  const cdc = o.cdc ? cdcOf(o.cdc) : null;
  const chunk = cdc ? cdc.max : o.chunk ?? ARCHIVE_CHUNK, name = o.name ?? basename(src);
  if (!Number.isSafeInteger(chunk) || chunk < 1 || chunk > MAX_ARCHIVE_CHUNK) throw new RangeError(`chunk ${chunk}: 1 byte to ${MAX_ARCHIVE_CHUNK}`);
  const part = partOf(dest), [fin, fout] = await openPairAsync(src, part);
  let ok = false, storedRun = 0;
  try {
    const size = (await fin.stat()).size, whole = createHash("sha256"), chunks: ArchiveChunk[] = [];
    let pos = await writeAllAsync(fout, MAGIC);
    // 1.8: a pipeline - up to four chunks compress at once on the thread pool, and are written in order
    type Job = { raw: Buffer; out: Promise<{ data: Buffer; codec: 0 | 1 }> };
    const pending: Job[] = [];
    const writeOne = async (j: Job) => {
      const { data, codec } = await j.out;
      storedRun = codec ? 0 : storedRun + 1;
      const head = Buffer.alloc(5); head.writeUInt32LE(data.length + 1, 0); head[4] = codec;
      await writeAllAsync(fout, head); await writeAllAsync(fout, data);
      chunks.push({ at: pos, len: data.length, raw: j.raw.length, codec, sha256: createHash("sha256").update(j.raw).digest("hex") });
      pos += 5 + data.length;
    };
    let step = 0, carry: Buffer = Buffer.alloc(0);
    for (let off = 0; off < size; off += step) {
      const want = Math.min(chunk, size - off), buf = Buffer.allocUnsafe(want);
      // 1.12: what the last read took past its cut is kept and only the rest is read (each byte is read once; with cdc
      // every chunk read up to the largest chunk again, about four times the file for an average a quarter of the largest)
      let n = carry.copy(buf, 0); while (n < want) { const { bytesRead } = await fin.read(buf, n, want - n, off + n); if (!bytesRead) break; n += bytesRead; }
      if (n !== want) throw new FormatError("the file changed while it was archived");
      if (cdc) n = cdcCut(buf, n, cdc);
      step = n;
      // a chunk of its own (the pipeline holds it while the next ones are read)
      const raw = n === want ? buf : Buffer.from(buf.subarray(0, n));
      carry = n === want ? Buffer.alloc(0) : buf.subarray(n);
      whole.update(raw);
      const sample = storedRun >= 3 && n > 64 * 1024;
      const out = (async (): Promise<{ data: Buffer; codec: 0 | 1 }> => {
        if (!HAS_ZSTD) return { data: raw, codec: 0 };
        if (sample && ((await zstdAsync(raw.subarray(0, 64 * 1024), zstd3)) as Buffer).length >= 64 * 1024 * 0.95) return { data: raw, codec: 0 };
        const z = (await zstdAsync(raw, zstd3)) as Buffer;
        return z.length < n * 0.95 ? { data: z, codec: 1 } : { data: raw, codec: 0 };
      })();
      pending.push({ raw, out });
      if (pending.length >= 4) await writeOne(pending.shift()!);
    }
    while (pending.length) await writeOne(pending.shift()!);
    const man: ArchiveManifest = { name, mime: o.mime ?? mimeOf(name), size, sha256: whole.digest("hex"), chunk, chunks, ...(cdc ? { cdc } : {}) };
    const mj = Buffer.from(JSON.stringify(man)), tail = Buffer.alloc(4); tail.writeUInt32LE(mj.length, 0);
    await writeAllAsync(fout, Buffer.concat([mj, tail, MAGIC]));
    await fin.close(); await fout.close();
    await renameRetry(part, dest);
    ok = true; // 1.11.1: after the rename, as archiveFile
    return man;
  } finally {
    if (!ok) { await fin.close().catch(() => {}); await fout.close().catch(() => {}); await rm(part, { force: true }); }
  }
}

/** extractFile on fs/promises and zlib's thread pool: the same checks, `.part` then rename. */
export async function extractFileAsync(file: string, dest: string, o: { overwrite?: boolean; /** 1.10: refuse an archive whose file is larger than this many bytes, before anything is written (a hostile archive can name a file far larger than itself: zstd turns a few bytes into a 64 MB chunk). Default 20 GiB; Infinity for no limit */ maxBytes?: number } = {}): Promise<ArchiveManifest> {
  if (!o.overwrite && existsSync(dest)) throw new FormatError(`${dest} exists (pass overwrite to replace it)`);
  const m = withinLimit(await archiveInfoAsync(file), o.maxBytes);
  const part = partOf(dest);
  await refuseLinksAsync(dest);
  const [fin, fout] = await openPairAsync(file, part), whole = createHash("sha256");
  let ok = false;
  const readAt = async (len: number, at: number) => { const b = Buffer.alloc(len); let got = 0; while (got < len) { const { bytesRead } = await fin.read(b, got, len - got, at + got); if (!bytesRead) throw new FormatError("archive is shorter than its manifest says"); got += bytesRead; } return b; };
  try {
    for (const [i, c] of m.chunks.entries()) {
      const head = await readAt(5, c.at);
      if (head.readUInt32LE(0) !== c.len + 1 || head[4] !== c.codec) throw new FormatError(`chunk ${i}: bad header`);
      const data = await readAt(c.len, c.at + 5);
      let raw: Buffer;
      try { raw = c.codec === 1 ? ((await unzstdAsync(data, { maxOutputLength: m.chunk + 1024 })) as Buffer) : data; } catch { throw new FormatError(`chunk ${i}: not decompressible`); }
      if (raw.length !== c.raw || createHash("sha256").update(raw).digest("hex") !== c.sha256) throw new FormatError(`chunk ${i}: damaged`);
      whole.update(raw); await writeAllAsync(fout, raw);
    }
    if (whole.digest("hex") !== m.sha256) throw new FormatError("the file does not match its checksum");
    ok = true;
  } finally {
    await fin.close().catch(() => {}); await fout.close().catch(() => {});
    if (!ok) await rm(part, { force: true });
  }
  await commitAsync(part, dest, o.overwrite);
  return m;
}
