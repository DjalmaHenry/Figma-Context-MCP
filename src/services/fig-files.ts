import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { FigDocument } from "~/fig/index.js";
import { Logger } from "~/utils/logger.js";

export type FigFileMatch = {
  document: FigDocument;
  path: string;
};

type Entry = {
  mtimeMs: number;
  size: number;
  document?: FigDocument;
};

/**
 * Design files saved from Figma ("File → Save local copy…") that design reads
 * can be served from: no REST quota, no token, no Figma seat beyond view
 * access. A saved file records the key of the file it came from, so a Figma
 * link resolves to it with no configuration beyond where to look.
 *
 * Locations are files or directories (scanned one level deep for *.fig). Each
 * file is decoded once and kept until it changes on disk; when several saves
 * of the same design are present, the most recently saved one wins.
 */
export class FigFileLibrary {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly locations: string[]) {}

  async find(fileKey: string): Promise<FigFileMatch | undefined> {
    let best: (FigFileMatch & { savedAt: number }) | undefined;
    for (const path of await this.candidates()) {
      const document = await this.open(path);
      if (!document || document.fileKey !== fileKey) continue;
      const savedAt = Date.parse(document.exportedAt ?? "") || 0;
      if (!best || savedAt > best.savedAt) best = { document, path, savedAt };
    }
    return best && { document: best.document, path: best.path };
  }

  private async candidates(): Promise<string[]> {
    const paths: string[] = [];
    for (const location of this.locations) {
      const info = await stat(location).catch(() => undefined);
      if (info?.isFile()) {
        paths.push(location);
      } else if (info?.isDirectory()) {
        const names = await readdir(location).catch(() => [] as string[]);
        for (const name of names) {
          if (name.toLowerCase().endsWith(".fig")) paths.push(join(location, name));
        }
      }
    }
    return paths;
  }

  private async open(path: string): Promise<FigDocument | undefined> {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const cached = this.entries.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.document;
    }
    const entry: Entry = { mtimeMs: info.mtimeMs, size: info.size };
    try {
      entry.document = new FigDocument(await readFile(path));
    } catch (error) {
      // A .fig from another tool, or one whose format this reader can't follow.
      // Skipped rather than fatal: another file may still match. Cached as a
      // miss so it is not decoded again until it changes.
      Logger.log(`Skipping ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.entries.set(path, entry);
    return entry.document;
  }
}
