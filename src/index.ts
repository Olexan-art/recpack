// recpack: compact, versioned blocks of JSON records. See README.md.
export { CAPS, CODEC, DEFAULT_PREFERENCE, HAS_ZSTD, MAX_BLOCK_BYTES, MAX_BLOCK_VALUES, bestCodec, dictionaryId, makeDictionary, pack, packAsync, registerCodec, registerDictionary, unpack, unpackAsync, type Codec, type Packed, type PackOptions, type UnpackOptions } from "./pack.js";
export { decodeColumns, encodeColumns, GENERIC, LoneKeyError, MAX_DEPTH, PAGE, PROFILES, profileHash, profilesWith, tableHash, type DecodeColumnsOptions, type Profile } from "./columns.js";
export { FormatError } from "./bytes.js";
export { applyPatch, digests, isPatch, patch, patchByDigests, type Patch } from "./delta.js";
export { ARCHIVE_CHUNK, CDC_MAX_AVG, CDC_MIN_AVG, MAX_ARCHIVE_CHUNK, MAX_EXTRACT_BYTES, archiveFile, archiveFileAsync, cdcCut, archiveInfo, archiveInfoAsync, extractFile, extractFileAsync, mimeOf, type ArchiveChunk, type ArchiveManifest } from "./archive.js";
export { isTable, orderBy, packTable, packTableAsync, reorder, unpackTable, unpackTableAsync, type Column, type Table, type TableOptions, type UnpackedTable, type UnpackTableOptions } from "./table.js";
