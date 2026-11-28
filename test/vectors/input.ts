// The fixed input of the golden vectors: every column type at least once. Never edit: a new case is a new vector.
export const INPUT = [
  { url: "https://site.example/", finalUrl: "https://site.example/", status: 200, ok: true, title: "Home", titleLength: 4, wordCount: 120, rawWordCount: 120,
    crawledAt: "2026-11-28T10:00:00.000Z", headers: { date: "Sat, 28 Nov 2026 10:00:00 GMT", etag: "abcdef0123456789" }, ratio: 0.25,
    links: ["https://site.example/a", "https://site.example/b"], h2: ["One", "Two"], hash: "0123456789abcdef0123", b64: "QUJDREVGR0hJSktMTU5PUA==",
    nested: { a: 1, b: [true, false] }, note: null, mixed: 1, "__proto__": "own", "": "empty key", emoji: "https://site.example/😀", lone: "x\ud800" },
  { url: "https://site.example/a", finalUrl: "https://site.example/a?x=1", status: 404, ok: false, title: "A", titleLength: 1, wordCount: 0, rawWordCount: 3,
    crawledAt: "2026-11-28T10:00:01.250Z", headers: { date: "Sat, 28 Nov 2026 10:00:01 GMT", etag: "ffffffff00000000" }, ratio: -1e-9,
    links: ["https://site.example/a", "https://site.example/b", "https://site.example/c"], h2: [], hash: "fedcba9876543210fedc", b64: "ZmFsc2V0cnVlbnVsbDEyMw==",
    nested: { a: 2, b: [] }, note: "n", mixed: "one", "__proto__": "own2", "": "", emoji: "https://site.example/😁", lone: "\udc00" },
  { url: "https://site.example/b", status: 301, ok: true, title: "Home", wordCount: 2 ** 52 + 1, crawledAt: "2026-11-28T10:00:02.000Z", headers: {}, ratio: 3,
    links: [], h2: ["One"], nested: {}, note: null, mixed: [1, { z: "q" }], big: -(2 ** 52 + 3), deep: [[[[{ k: [1] }]]]] },
  {},
];

export const TABLE = { p: [0, 0, 1, 1, 2], d: [0, 1, 0, 2, 5], c: [3, 0, 7, 1, 2 ** 52 + 5], q: [12.5, 3.1, 40, 7.25, 1], pages: ["/a", "/b", "/\ud800"], w: [0.1, Math.PI, -0] };
export const TABLE_OPTS = { ragged: true, delta: ["p", "d"], level: 3, extra: { v: 1, from: "2026-01-01" } } as const;
