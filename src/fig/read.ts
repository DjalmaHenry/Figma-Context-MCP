import { inflateRawSync } from "node:zlib";
import * as zlib from "node:zlib";
import { unzipSync, strFromU8 } from "fflate";
import { decompress as zstdDecompress } from "fzstd";
import { compileSchema, decodeBinarySchema } from "kiwi-schema";

/**
 * A Figma document decoded from its native binary format: the `.fig` file
 * Figma saves ("Save local copy…"), or the same `fig-kiwi` payload alone.
 *
 * The format is Figma's internal multiplayer encoding (Evan Wallace's Kiwi),
 * and it is not a public API: Figma changes the schema between versions. What
 * makes reading it stable anyway is that every file carries its own schema in
 * its first chunk, so decoding never depends on a schema copy that can go out
 * of date — only the field names this module reads can.
 */
export type FigArchive = {
  /** The decoded `Message`: `nodeChanges` (every node, flat) and `blobs` (geometry). */
  message: KiwiMessage;
  /** Image fills by hash (hex SHA-1, the same string REST calls `imageRef`). */
  images: Map<string, Uint8Array>;
  /** The key of the file this was saved from, when Figma recorded it. */
  fileKey?: string;
  fileName?: string;
  /** When Figma wrote the file (ISO), from meta.json. */
  exportedAt?: string;
};

// The decoded message is schema-driven; its shape is whatever the embedded
// schema says, so it is typed loosely here and read field by field in scene.ts.
export type KiwiNode = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type KiwiMessage = {
  nodeChanges: KiwiNode[];
  blobs?: Array<{ bytes: Uint8Array }>;
  pasteFileKey?: string;
} & KiwiNode;

const FIG_KIWI = "fig-kiwi";

export function readFigArchive(bytes: Uint8Array): FigArchive {
  if (startsWith(bytes, FIG_KIWI)) return { message: decodeCanvas(bytes), images: new Map() };
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error("Not a Figma file: expected a .fig archive (ZIP) or fig-kiwi data.");
  }

  const entries = unzipSync(bytes);
  const canvas = entries["canvas.fig"];
  if (!canvas) throw new Error("The .fig archive has no canvas.fig entry.");
  const message = decodeCanvas(canvas);

  const images = new Map<string, Uint8Array>();
  for (const [path, data] of Object.entries(entries)) {
    const match = /^images\/([0-9a-f]{40})$/.exec(path);
    if (match) images.set(match[1], data);
  }

  let meta: { file_name?: string; exported_at?: string } = {};
  if (entries["meta.json"]) meta = JSON.parse(strFromU8(entries["meta.json"]));

  return {
    message,
    images,
    fileKey: message.pasteFileKey || undefined,
    fileName: meta.file_name,
    exportedAt: meta.exported_at,
  };
}

/**
 * `fig-kiwi` + uint32 version, then length-prefixed chunks: the compressed
 * binary schema, then the compressed message encoded with it.
 */
function decodeCanvas(bytes: Uint8Array): KiwiMessage {
  if (!startsWith(bytes, FIG_KIWI)) throw new Error("canvas.fig is not fig-kiwi data.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Uint8Array[] = [];
  let offset = 12;
  while (offset + 4 <= bytes.length) {
    const length = view.getUint32(offset, true);
    offset += 4;
    chunks.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  if (chunks.length < 2) throw new Error("canvas.fig is truncated: missing schema or data chunk.");

  const schema = compileSchema(decodeBinarySchema(decompress(chunks[0])));
  return schema.decodeMessage(decompress(chunks[1])) as KiwiMessage;
}

// Older files deflate their chunks; newer ones use zstd. Node gained zstd in
// 22.15, so fzstd covers the older runtimes the package still supports.
function decompress(chunk: Uint8Array): Uint8Array {
  const isZstd = chunk[0] === 0x28 && chunk[1] === 0xb5 && chunk[2] === 0x2f && chunk[3] === 0xfd;
  if (!isZstd) return inflateRawSync(chunk);
  const native = (zlib as { zstdDecompressSync?: (b: Uint8Array) => Uint8Array })
    .zstdDecompressSync;
  return native ? native(chunk) : zstdDecompress(chunk);
}

function startsWith(bytes: Uint8Array, text: string): boolean {
  for (let i = 0; i < text.length; i++) if (bytes[i] !== text.charCodeAt(i)) return false;
  return true;
}
