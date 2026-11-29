// Back up a big file into a compact archive where every piece has its own SHA-256, and restore it checked.
// Run it: node examples/04-verified-backup.mjs
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFileAsync, archiveInfoAsync, extractFileAsync } from "@hromada/recpack";

const tmp = mkdtempSync(join(tmpdir(), "recpack-backup-"));
const src = join(tmp, "events.jsonl");
writeFileSync(src, Array.from({ length: 100_000 }, (_, i) => JSON.stringify({ i, user: `u${i % 997}`, event: i % 7 ? "view" : "buy" })).join("\n"));

// pieces of about 64 KB cut by content: an edit later changes only the pieces around it
await archiveFileAsync(src, join(tmp, "events.rpa"), { cdc: 64 * 1024 });
const info = await archiveInfoAsync(join(tmp, "events.rpa"));
const size = (f) => (readFileSync(f).length / 1024 / 1024).toFixed(2) + " MB";
console.log(`file ${size(src)} -> archive ${size(join(tmp, "events.rpa"))}, ${info.chunks.length} pieces, each with its SHA-256`);

await extractFileAsync(join(tmp, "events.rpa"), join(tmp, "restored.jsonl")); // every piece is checked on the way out
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
console.log(`restored file identical: ${sha(src) === sha(join(tmp, "restored.jsonl"))}`);
rmSync(tmp, { recursive: true, force: true });
