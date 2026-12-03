import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FigmaService } from "~/services/figma.js";
import { getFigmaData } from "~/services/get-figma-data.js";
import { renderFileOutline } from "~/services/get-figma-outline.js";
import type { GetFileResponse } from "@figma/rest-api-spec";

// Figma's per-seat REST budgets can be exhausted in a handful of calls, after
// which a seat waits days on a 429. These tests pin the behaviors that keep
// the server usable under that budget: extra lookups are opt-in, repeats come
// from disk, and a 429 falls back to the last copy with its age stated.

const auth = { figmaApiKey: "test-key", figmaOAuthToken: "", useOAuth: false };

const frame = {
  id: "1:1",
  name: "Screen",
  type: "FRAME",
  visible: true,
  clipsContent: false,
  absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
  fills: [
    {
      type: "SOLID",
      visible: true,
      color: { r: 1, g: 1, b: 1, a: 1 },
      boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:5:30" } },
    },
  ],
  children: [
    {
      id: "1:2",
      name: "CTA",
      type: "FRAME",
      visible: true,
      clipsContent: false,
      absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 },
      interactions: [
        {
          trigger: { type: "ON_CLICK" },
          actions: [
            { type: "NODE", destinationId: "9:9", navigation: "NAVIGATE", transition: null },
          ],
        },
      ],
    },
  ],
};

const nodesBody = {
  name: "File",
  nodes: { "1:1": { document: frame, components: {}, componentSets: {}, styles: {} } },
};

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, statusText: String(status) });
}

let calls: string[];
let cacheDir: string;

beforeEach(async () => {
  calls = [];
  cacheDir = await mkdtemp(join(tmpdir(), "framelink-cache-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(cacheDir, { recursive: true, force: true });
});

function stubFetch(handler: (url: string) => Response) {
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    return handler(url);
  });
}

describe("API quota", () => {
  it("makes exactly one API call per fetch by default and explains what it left unresolved", async () => {
    stubFetch(() => respond(200, nodesBody));
    const service = new FigmaService(auth);

    const { formatted } = await getFigmaData(service, { fileKey: "abc", nodeId: "1:1" }, "tree");

    expect(calls).toHaveLength(1);
    expect(formatted).toContain("design-token bindings omitted");
    expect(formatted).toContain("prototype destinations are outside this node");
    expect(formatted).not.toContain("vars=");
  });

  it("serves repeats from the disk cache within the TTL", async () => {
    stubFetch(() => respond(200, nodesBody));
    const options = { cacheTtlMinutes: 60, cacheDir };

    await new FigmaService(auth, options).getRawNode("abc", "1:1");
    const second = await new FigmaService(auth, options).getRawNode("abc", "1:1");

    expect(calls).toHaveLength(1);
    expect(second.cachedAt).toBeTypeOf("number");
  });

  it("falls back to an expired cached copy on 429 and says the data may be outdated", async () => {
    stubFetch(() => respond(200, nodesBody));
    await new FigmaService(auth, { cacheTtlMinutes: 60, cacheDir }).getRawNode("abc", "1:1");

    vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60_000, toFake: ["Date"] });
    try {
      stubFetch(() => respond(429, { status: 429, err: "Rate limit exceeded" }));
      const service = new FigmaService(auth, { cacheTtlMinutes: 60, cacheDir });
      const { formatted } = await getFigmaData(service, { fileKey: "abc", nodeId: "1:1" }, "tree");

      expect(formatted).toContain("rate-limited (429): this is a cached copy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("with reference resolution on, names out-of-node destinations in one batched call", async () => {
    stubFetch((url) => {
      if (url.includes("/variables/local")) return respond(403, { status: 403, err: "Forbidden" });
      if (url.includes("depth=1")) {
        return respond(200, {
          name: "File",
          nodes: { "9:9": { document: { id: "9:9", name: "Checkout", type: "FRAME" } } },
        });
      }
      return respond(200, nodesBody);
    });
    const service = new FigmaService(auth, { resolveReferences: true });

    const { formatted } = await getFigmaData(service, { fileKey: "abc", nodeId: "1:1" }, "tree");

    expect(calls).toHaveLength(3);
    expect(formatted).toMatch(/PROTOTYPE_DESTINATIONS:\n\s*'?9:9'?: Checkout/);
    expect(formatted).toContain("Enterprise plan");
  });
});

describe("renderFileOutline", () => {
  it("lists pages, flows and top-level frames with ids and sizes", () => {
    const outline = renderFileOutline({
      name: "App",
      lastModified: "2026-12-01T00:00:00Z",
      document: {
        children: [
          {
            id: "0:1",
            name: "Screens",
            type: "CANVAS",
            flowStartingPoints: [{ nodeId: "1:1", name: "Onboarding" }],
            children: [
              { ...frame, devStatus: { type: "READY_FOR_DEV" } },
              { id: "1:5", name: "Old", type: "FRAME", visible: false },
            ],
          },
        ],
      },
    } as unknown as GetFileResponse);

    expect(outline).toContain('FLOW "Onboarding" start=#1:1');
    expect(outline).toContain('[FRAME] "Screen" #1:1 100x100 devStatus=ready_for_dev');
    expect(outline).not.toContain("Old");
  });
});
