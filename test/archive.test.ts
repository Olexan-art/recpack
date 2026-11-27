// Files of any kind in an archive: text shrinks, media is stored as it is, every chunk checked on the way out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { FormatError, archiveFile, archiveInfo, extractFile, mimeOf } from "../src/index.js";

function inDir(fn: (d: string) => void) { const d = mkdtempSync(join(tmpdir(), "rpa-")); try { fn(d); } finally { rmSync(d, { recursive: true, force: true }); } }

test("text shrinks, a media-like file (random bytes) is stored as it is, and both come back byte for byte", () => inDir((d) => {
  const text = Buffer.from(Array.from({ length: 40000 }, (_, i) => `{"url":"https://example.test/p/${i}","title":"Page ${i}","status":200}`).join("\n"));
  const media = randomBytes(3 * 1024 * 1024 + 123);
  for (const [name, data] of [["pages.jsonl", text], ["clip.mp4", media]] as const) {
    const src = join(d, name), arc = src + ".rpa", back = src + ".back";
    writeFileSync(src, data);
    const m = archiveFile(src, arc);
    extractFile(arc, back);
    assert.ok(readFileSync(back).equals(data), name);
    const ratio = statSync(arc).size / data.length;
    if (name === "pages.jsonl") { assert.ok(ratio < 0.2, `text ${ratio}`); assert.ok(m.chunks.every((c) => c.codec === 1)); }
    else { assert.ok(ratio < 1.001 && ratio >= 1, `media ${ratio}`); assert.ok(m.chunks.every((c) => c.codec === 0)); assert.equal(m.mime, "video/mp4"); }
  }
}));

test("an empty file, and the manifest read alone", () => inDir((d) => {
  const src = join(d, "empty.bin"); writeFileSync(src, "");
  archiveFile(src, src + ".rpa");
  assert.equal(archiveInfo(src + ".rpa").size, 0);
  extractFile(src + ".rpa", src + ".back");
  assert.equal(statSync(src + ".back").size, 0);
}));

test("a damaged chunk is named, never handed out as the file", () => inDir((d) => {
  const src = join(d, "a.txt"); writeFileSync(src, Buffer.from("hello ".repeat(400000)));
  const m = archiveFile(src, src + ".rpa", { chunk: 256 * 1024 });
  const arc = readFileSync(src + ".rpa"); arc[m.chunks[2].at + 20] ^= 0xff; writeFileSync(src + ".rpa", arc);
  assert.throws(() => extractFile(src + ".rpa", src + ".back"), (e: unknown) => e instanceof FormatError && /chunk 2/.test((e as Error).message));
  writeFileSync(join(d, "junk.rpa"), randomBytes(500));
  assert.throws(() => archiveInfo(join(d, "junk.rpa")), FormatError);
}));

test("types from names", () => {
  assert.equal(mimeOf("song.MP3"), "audio/mpeg");
  assert.equal(mimeOf("a.webm"), "video/webm");
  assert.equal(mimeOf("noext"), "application/octet-stream");
});
