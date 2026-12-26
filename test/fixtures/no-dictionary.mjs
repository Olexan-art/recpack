// Loaded before a test program (node --import): zlib as it is in Node 22.15-22.18, 23.8-23.11 and 24.0-24.5, where the
// zstd functions take the `dictionary` option and ignore it.
import { createRequire, syncBuiltinESMExports } from "node:module";
const zlib = createRequire(import.meta.url)("node:zlib");
for (const name of ["zstdCompressSync", "zstdDecompressSync", "zstdCompress", "zstdDecompress"]) {
  const real = zlib[name];
  zlib[name] = (data, opts, cb) => real(data, opts && typeof opts === "object" ? { ...opts, dictionary: undefined } : opts, cb);
}
syncBuiltinESMExports();
