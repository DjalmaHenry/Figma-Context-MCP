import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type CachedResponse<T> = { data: T; rawSize: number; fetchedAt: number };

/**
 * On-disk cache of Figma design responses, keyed by endpoint.
 *
 * Exists because the REST API's per-seat budgets are small enough to matter:
 * Viewer and Collaborator seats can exhaust their file-read quota in a handful
 * of calls and then wait days on a 429. An agent re-reads the same frame many
 * times while implementing it, so serving repeats from disk is the difference
 * between a usable server and a blocked one.
 *
 * Two read modes: `fresh` honors the TTL; `any` ignores age and is used only
 * after a 429, where stale data with its fetch time stated beats no data.
 *
 * Only design data goes through here — never image URLs, which expire.
 */
export class ResponseCache {
  constructor(
    private readonly dir: string,
    private readonly ttlMs: number,
  ) {}

  private path(endpoint: string, scope: string): string {
    // The token is part of the key so two credentials with different file
    // access never read each other's responses; hashed, so it never hits disk.
    const key = createHash("sha256").update(`${scope}\n${endpoint}`).digest("hex");
    return join(this.dir, `${key}.json`);
  }

  async get<T>(
    endpoint: string,
    scope: string,
    mode: "fresh" | "any",
  ): Promise<CachedResponse<T> | undefined> {
    try {
      const entry = JSON.parse(
        await readFile(this.path(endpoint, scope), "utf8"),
      ) as CachedResponse<T>;
      if (typeof entry.fetchedAt !== "number") return undefined;
      if (mode === "fresh" && Date.now() - entry.fetchedAt > this.ttlMs) return undefined;
      return entry;
    } catch {
      // Missing or corrupt entry: a cache miss, not an error.
      return undefined;
    }
  }

  async set<T>(endpoint: string, scope: string, data: T, rawSize: number): Promise<void> {
    const target = this.path(endpoint, scope);
    const temp = `${target}.${randomUUID()}.tmp`;
    const entry: CachedResponse<T> = { data, rawSize, fetchedAt: Date.now() };
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      // Write-then-rename so a concurrent reader never sees a half-written file.
      await writeFile(temp, JSON.stringify(entry), { mode: 0o600 });
      await rename(temp, target);
    } catch {
      // A cache that can't write degrades to no cache; the response is still served.
    }
  }
}
