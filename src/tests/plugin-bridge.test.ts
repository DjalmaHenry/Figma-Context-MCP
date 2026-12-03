import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { FigmaService } from "~/services/figma.js";
import { getFigmaData } from "~/services/get-figma-data.js";
import { PluginBridge } from "~/services/plugin-bridge.js";

// The plugin side is played by a WebSocket client that behaves like the
// Framelink Bridge plugin UI: it sends `Origin: null` (a sandboxed iframe) and
// answers requests with REST-shaped payloads.

const FILE_KEY = "FILEKEY123";
const auth = { figmaApiKey: "", figmaOAuthToken: "", useOAuth: false };

let dir: string;
let port: number;
const cleanup: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "framelink-bridge-"));
  port = 40000 + Math.floor(Math.random() * 20000);
});

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  await rm(dir, { recursive: true, force: true });
});

async function bridge(): Promise<PluginBridge> {
  const created = PluginBridge.create(port, join(dir, "token"));
  await created.start();
  cleanup.push(() => created.close());
  return created;
}

async function fakePlugin(
  respond: (method: string, params: Record<string, unknown>) => unknown,
  fileKey: string | null = FILE_KEY,
): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "null" });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "hello", role: "plugin", fileKey, fileName: "Design" }));
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.type !== "request") return;
    const result = respond(message.method, message.params ?? {});
    socket.send(JSON.stringify({ type: "response", id: message.id, ok: true, result }));
  });
  cleanup.push(() => socket.terminate());
  return socket;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met");
}

const screen = {
  id: "1:1",
  name: "Screen",
  type: "FRAME",
  layoutMode: "VERTICAL",
  absoluteBoundingBox: { x: 0, y: 0, width: 390, height: 800 },
  fills: [
    {
      type: "SOLID",
      color: { r: 1, g: 1, b: 1, a: 1 },
      boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1:1" } },
    },
  ],
  children: [],
};

function nodesResult() {
  return {
    name: "Design",
    nodes: { "1:1": { document: screen, components: {}, componentSets: {}, styles: {} } },
    variables: {
      collections: [{ id: "VariableCollectionId:1:0", name: "Theme", modes: [] }],
      variables: [
        {
          id: "VariableID:1:1",
          name: "color/surface",
          variableCollectionId: "VariableCollectionId:1:0",
          valuesByMode: {},
        },
      ],
    },
  };
}

describe("plugin bridge", () => {
  it("serves design reads from the plugin, token names included, without a token", async () => {
    const hub = await bridge();
    const methods: string[] = [];
    await fakePlugin((method) => {
      methods.push(method);
      return nodesResult();
    });
    await until(async () => !!(await hub.findFile(FILE_KEY)));

    const service = new FigmaService(auth, { bridge: hub });
    const { formatted } = await getFigmaData(service, { fileKey: FILE_KEY, nodeId: "1:1" }, "tree");

    expect(methods[0]).toBe("getNodes");
    expect(formatted).toContain("color/surface");
  });

  it("lets a second MCP process reach the plugin through the hub", async () => {
    const hub = await bridge();
    await fakePlugin(() => nodesResult());
    await until(async () => !!(await hub.findFile(FILE_KEY)));

    const second = await bridge();
    expect(hub.isHub).toBe(true);
    expect(second.isHub).toBe(false);

    const { data, origin } = await new FigmaService(auth, { bridge: second }).getRawNode(
      FILE_KEY,
      "1:1",
    );
    expect(origin).toMatchObject({ kind: "plugin", fileName: "Design", exact: true });
    expect(data.nodes["1:1"]?.document.name).toBe("Screen");
  });

  it("accepts the only open file under another key, flagged as not exact", async () => {
    const hub = await bridge();
    await fakePlugin(() => nodesResult(), "DRAFTCOPY");
    await until(async () => !!(await hub.findFile(FILE_KEY)));

    const { formatted } = await getFigmaData(
      new FigmaService(auth, { bridge: hub }),
      { fileKey: FILE_KEY, nodeId: "1:1" },
      "tree",
    );
    expect(formatted).toContain("whose key differs");
  });

  // A web page in the user's browser must not be able to read the open file.
  it("refuses connections from a browser origin", async () => {
    await bridge();
    const page = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "https://example.com" });
    const [error] = await once(page, "error");
    expect(String(error)).toMatch(/401|Unexpected server response/);
  });
});
