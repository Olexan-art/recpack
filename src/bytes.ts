// Varints, strings and bitmaps over a growing buffer, and a reader that refuses to read past its end.

export class Writer {
  private b: Buffer;
  n = 0;
  constructor(size = 1 << 16) { this.b = Buffer.allocUnsafe(size); }
  private need(k: number) {
    if (this.n + k <= this.b.length) return;
    const nb = Buffer.allocUnsafe(Math.max(this.b.length * 2, this.n + k));
    this.b.copy(nb, 0, 0, this.n); this.b = nb;
  }
  u8(v: number) { this.need(1); this.b[this.n++] = v; }
  /** An unsigned integer, 7 bits a byte (safe integers only). */
  vu(v: number) { this.need(10); while (v >= 0x80) { this.b[this.n++] = (v % 128) | 0x80; v = Math.floor(v / 128); } this.b[this.n++] = v; }
  /** A signed integer, zigzag. */
  vs(v: number) { this.vu(v < 0 ? -2 * v - 1 : 2 * v); }
  str(s: string) { const l = Buffer.byteLength(s); this.vu(l); this.need(l); this.b.write(s, this.n, "utf8"); this.n += l; }
  bytes(buf: Uint8Array) { this.vu(buf.length); this.need(buf.length); this.b.set(buf, this.n); this.n += buf.length; }
  raw(buf: Uint8Array) { this.need(buf.length); this.b.set(buf, this.n); this.n += buf.length; }
  bits(arr: ArrayLike<boolean | number>) {
    const nb = (arr.length + 7) >> 3; this.need(nb); this.b.fill(0, this.n, this.n + nb);
    for (let i = 0; i < arr.length; i++) if (arr[i]) this.b[this.n + (i >> 3)]! |= 1 << (i & 7);
    this.n += nb;
  }
  out(): Buffer { return Buffer.from(this.b.subarray(0, this.n)); }
  /** 1.6: the bytes written so far, not copied (valid until the next write). */
  view(): Buffer { return this.b.subarray(0, this.n); }
}

/** 1.14: what a program may want to tell apart: a limit an option raises, a dictionary it does not hold or this Node cannot use. */
export type FormatErrorCode = "too_many_values" | "too_many_cells" | "too_large" | "unknown_dictionary" | "dictionary_unsupported";
export class FormatError extends Error {
  // 1.10: the name says what it is (it said "Error" in logs and in `e.name`)
  override name = "FormatError";
  /** 1.14: set for the cases of FormatErrorCode; undefined when the data is simply broken. */
  readonly code?: FormatErrorCode;
  constructor(message?: string, o: { cause?: unknown; code?: FormatErrorCode } = {}) {
    super(message, "cause" in o ? { cause: o.cause } : undefined);
    if (o.code) this.code = o.code;
  }
}
/** 1.14: zlib stopped at maxOutputLength: the data is larger than the limit, not broken. */
export const tooLarge = (e: unknown) => (e as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE";
const tooMany = (max: number) => new FormatError(`more than maxValues (${max}) values; raise maxValues if you trust this data`, { code: "too_many_values" });

/** The most values one block may make by default, however large it is. */
export const MAX_BLOCK_VALUES = 20_000_000;
/**
 * 1.14: the values a block of this many bytes may make by default: 2 million and 64 more a byte, 20 million at most.
 * A block of 21 bytes could say "20 million empty records" and take 2.8 GB. Real pages make about 1 value a byte.
 */
export const defaultMaxValues = (bytes: number) => Math.min(MAX_BLOCK_VALUES, 2_000_000 + 64 * bytes);

/** A lone surrogate: UTF-8 cannot carry it (it would come back as U+FFFD), so such strings go as JSON text instead. */
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Integers go through zigzag, which doubles them; past this magnitude the doubled value is no longer exact. */
export const ZIGZAG_MAX = 2 ** 52;

/**
 * 1.11: JSON text measured on its bytes before it is parsed: the values it would make (each array, object, comma-
 * separated item and line) against `maxValues`, and its nesting against `maxDepth`. Returns the count. Used by the
 * JSON-lines codecs and by column values kept as JSON text, so every codec keeps the same limits.
 * `stated`: the limit to name in the error, when `maxValues` is what is left of it.
 */
export function scanJson(raw: Uint8Array, maxValues: number, maxDepth: number, stated = maxValues): number {
  let values = raw.length ? 1 : 0, depth = 0, inStr = false;
  if (values > maxValues) throw tooMany(stated);
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (inStr) { if (c === 0x5c) i++; else if (c === 0x22) inStr = false; continue; }
    if (c === 0x22) inStr = true;
    else if (c === 0x5b || c === 0x7b) { if (++depth > maxDepth) throw new FormatError(`nested deeper than the limit (${maxDepth} here)`); values++; }
    else if (c === 0x5d || c === 0x7d) { if (--depth < 0) throw new FormatError("bad JSON"); }
    else if (c === 0x2c || c === 0x0a) values++;
    else continue;
    if (values > maxValues) throw tooMany(stated);
  }
  return values;
}

/** 1.13: the same memory as a Buffer (node:sqlite gives a blob as a plain Uint8Array), never a copy. */
export const asBuffer = (b: Uint8Array): Buffer => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));
/**
 * 1.13: one whole zstd frame and nothing after it, told from its block headers (RFC 8878). Node gives what a cut frame
 * holds so far instead of an error: a JSON-lines block cut short came back as fewer records, or none, and no error.
 */
export function wholeFrame(b: Buffer): Buffer {
  const cut = () => new FormatError("not a whole zstd frame (cut short?)");
  if (b.length < 6 || b.readUInt32LE(0) !== 0xfd2fb528) throw cut();
  const d = b[4]!, fcs = d >> 6, single = (d >> 5) & 1;
  let p = 5 + (single ? 0 : 1) + [0, 1, 2, 4][d & 3]! + (fcs ? 1 << fcs : single);
  for (;;) {
    if (p + 3 > b.length) throw cut();
    const h = b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16), rle = ((h >> 1) & 3) === 1;
    p += 3 + (rle ? 1 : h >>> 3);
    if (h & 1) break;
  }
  if (p + ((d >> 2) & 1 ? 4 : 0) !== b.length) throw cut();
  return b;
}

export class Reader {
  p = 0;
  constructor(private b: Buffer, readonly max = MAX_BLOCK_VALUES) { this.budget = max; }
  private has(k: number) { if (this.p + k > this.b.length) throw new FormatError("truncated"); }
  u8(): number { this.has(1); return this.b[this.p++]!; }
  /** An unsigned count, length or offset: exact, so 2^53 - 1 at most (1.11: "varint too large" past it). */
  vu(): number {
    const v = this.vuWide();
    if (v > Number.MAX_SAFE_INTEGER) throw new FormatError("varint too large");
    return v;
  }
  /** The varint as read (a zigzag integer's may pass 2^53: -(2^53 - 1) is 2^54 - 3). */
  private vuWide(): number {
    let v = 0, m = 1, c: number;
    do {
      this.has(1); c = this.b[this.p++]!;
      v += (c & 127) * m; m *= 128;
      if (m > 2 ** 63) throw new FormatError("varint too long");
    } while (c & 128);
    return v;
  }
  vs(): number { const u = this.vuWide(); return u % 2 ? -(u + 1) / 2 : u / 2; }
  str(): string { const l = this.vu(); this.has(l); const s = this.b.toString("utf8", this.p, this.p + l); this.p += l; return s; }
  bytes(): Buffer { const l = this.vu(); this.has(l); const s = this.b.subarray(this.p, this.p + l); this.p += l; return s; }
  /** Exactly n bytes, no length before them. */
  raw(n: number): Buffer { this.has(n); const s = this.b.subarray(this.p, this.p + n); this.p += n; return s; }
  bits(n: number): Uint8Array {
    const nb = (n + 7) >> 3; this.has(nb);
    const a = new Uint8Array(n);
    for (let i = 0; i < n; i++) a[i] = (this.b[this.p + (i >> 3)]! >> (i & 7)) & 1;
    this.p += nb; return a;
  }
  /**
   * A count read from the data. Values repeated in a column cost no bytes each, so a count cannot be checked against
   * what is left; a block as a whole may make at most maxValues (see defaultMaxValues; a hostile or broken one stops there).
   */
  private budget: number;
  count(): number { const n = this.vu(); this.spend(n); return n; }
  /** 1.11: what is left of the block's budget of values. */
  get remaining(): number { return Math.max(0, this.budget); }
  spend(n: number) { this.budget -= n; if (this.budget < 0) throw tooMany(this.max); } // 1.11.1: the block's budget alone (a 10 million cap per count was lower than the 20 million default)
  get left() { return this.b.length - this.p; }
}
