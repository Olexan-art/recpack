// Archive benchmark: npx tsx bench/archive.ts <file> [file...]
// For each file: archive size against the original, chunks compressed or stored, packing and unpacking speed.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { archiveFile, extractFile } from "../src/index.js";

const d = mkdtempSync(join(tmpdir(), "rpa-bench-"));
try {
  for (const src of process.argv.slice(2)) {
    const size = statSync(src).size, arc = join(d, basename(src) + ".rpa"), back = join(d, basename(src) + ".back");
    let t = performance.now();
    const m = archiveFile(src, arc);
    const pack = performance.now() - t;
    t = performance.now();
    extractFile(arc, back);
    const unpack = performance.now() - t;
    const a = statSync(arc).size, mb = size / 1048576;
    console.log(JSON.stringify({ file: basename(src), mime: m.mime, MB: +mb.toFixed(1), archiveMB: +(a / 1048576).toFixed(2), ratio: +(size / a).toFixed(2), compressedChunks: `${m.chunks.filter((c) => c.codec).length}/${m.chunks.length}`, packMBps: +(mb / (pack / 1000)).toFixed(0), unpackMBps: +(mb / (unpack / 1000)).toFixed(0) }));
  }
} finally { rmSync(d, { recursive: true, force: true }); }
