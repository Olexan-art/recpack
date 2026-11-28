// Varints, strings and bitmaps over a growing buffer, and a reader that refuses to read past its end.

export class Writer {
  private b = Buffer.allocUnsafe(1 << 16);
  n = 0;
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

export class FormatError extends Error {
  // 1.10: the name says what it is (it said "Error" in logs and in `e.name`)
  override name = "FormatError";
}

/** A lone surrogate: UTF-8 cannot carry it (it would come back as U+FFFD), so such strings go as JSON text instead. */
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Integers go through zigzag, which doubles them; past this magnitude the doubled value is no longer exact. */
export const ZIGZAG_MAX = 2 ** 52;

export class Reader {
  p = 0;
  constructor(private b: Buffer, budget = 20_000_000) { this.budget = budget; }
  private has(k: number) { if (this.p + k > this.b.length) throw new FormatError("truncated"); }
  u8(): number { this.has(1); return this.b[this.p++]!; }
  vu(): number {
    let v = 0, m = 1, c: number;
    do {
      this.has(1); c = this.b[this.p++]!;
      v += (c & 127) * m; m *= 128;
      if (m > 2 ** 63) throw new FormatError("varint too long");
    } while (c & 128);
    return v;
  }
  vs(): number { const u = this.vu(); return u % 2 ? -(u + 1) / 2 : u / 2; }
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
   * what is left; a block as a whole may make at most 20 million values (a hostile or broken one stops there).
   */
  private budget: number;
  count(): number { const n = this.vu(); this.spend(n); return n; }
  spend(n: number) { this.budget -= n; if (n > 10_000_000 || this.budget < 0) throw new FormatError("count too large"); }
  get left() { return this.b.length - this.p; }
}
