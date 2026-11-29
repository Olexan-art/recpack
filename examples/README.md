# recpack examples

Each `.mjs` file is a whole program of about 20 lines, with its own made-up data. Run one from the repository (after
`npm ci && npm run build`):

```sh
node examples/01-shrink-json.mjs
```

In your own project: `npm i @hromada/recpack`, copy the file, done (Node.js 22.15 or later, no dependencies).

| File | What it shows |
|---|---|
| [01-shrink-json.mjs](01-shrink-json.mjs) | 1 000 JSON records: 155 KB as JSON, 17 KB gzip, 13 KB recpack, byte-exact back |
| [02-save-only-diffs.mjs](02-save-only-diffs.mjs) | A day of catalogue history as patches: 0.4 KB instead of a 15 KB copy |
| [03-fast-table-one-column.mjs](03-fast-table-one-column.mjs) | 100 000 analytics rows: 2.2 MB as CSV, 250 KB packed; one column summed alone |
| [04-verified-backup.mjs](04-verified-backup.mjs) | A file archived in pieces, each with its SHA-256, and restored checked |

## Use it with Cursor / Claude Code / Codex

Paste this into your AI coding agent:

```text
Read https://raw.githubusercontent.com/Olexan-art/recpack/main/llms.txt and
https://raw.githubusercontent.com/Olexan-art/recpack/main/AGENTS.md. Replace raw JSON.stringify storage in my project
with @hromada/recpack (pack/unpack or packTable/unpackTable), keeping exact JSON round-trip.
```

The examples are run by the test suite on every change (`test/examples.test.ts`), so they keep working.
