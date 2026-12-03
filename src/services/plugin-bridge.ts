import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { Logger } from "~/utils/logger.js";

/**
 * Bridge to the Framelink Bridge Figma plugin (figma-plugin/bridge).
 *
 * Why it exists: the REST API meters design reads per seat, and View/Collab
 * seats get a handful of file reads per month — a 429 then blocks the token
 * for days. The Plugin API reads the open document directly with no quota, so
 * when the plugin is running in Figma Desktop every design read goes through
 * it and the REST API is not called at all. The plugin answers with the same
 * shapes as the REST endpoints, so the extractors cannot tell the difference.
 *
 * Topology: the first MCP process to bind the port is the hub; plugins (one per
 * open Figma file) connect to it, and any further MCP process (another Claude
 * Code session) connects as a consumer whose requests the hub relays. Without
 * this, only one session at a time could reach Figma.
 *
 * Trust: the socket binds to loopback only. A plugin UI is a sandboxed iframe
 * and always sends `Origin: null`; any other browser origin is refused, so a web
 * page cannot pose as a consumer and read the open file. Consumers must present
 * the hub's token, kept in a 0600 file a browser cannot read.
 */

export const DEFAULT_PLUGIN_PORT = 38450;

export type PluginFile = { fileKey: string | null; fileName: string };

export type PluginMatch = PluginFile & {
  /** False when the only open file has a different key (e.g. a copy in drafts). */
  exact: boolean;
};

type Hello =
  | { type: "hello"; role: "plugin"; fileKey: string | null; fileName: string }
  | { type: "hello"; role: "consumer"; token: string };
type RequestMessage = {
  type: "request";
  id: string;
  method: string;
  params?: unknown;
  fileKey?: string;
};
type ResponseMessage = {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  file?: PluginFile;
};
type Message = Hello | RequestMessage | ResponseMessage;

type Pending = {
  resolve: (value: ResponseMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type PluginConnection = PluginFile & { socket: WebSocket; connectedAt: number };

const REQUEST_TIMEOUT_MS = 120_000;
// A plugin retries every ~2s, so right after this process becomes the hub an
// already-running plugin needs a moment to find it.
const PLUGIN_GRACE_MS = 3_000;
const MAX_PAYLOAD = 512 * 1024 * 1024;

const bridges = new Map<number, PluginBridge>();

/** Release every shared bridge, so a short-lived process (the fetch CLI) can exit. */
export async function closeSharedBridges(): Promise<void> {
  await Promise.all([...bridges.values()].map((bridge) => bridge.close()));
}

export class PluginBridge {
  private role: "hub" | "consumer" | "none" = "none";
  private server?: WebSocketServer;
  private upstream?: WebSocket;
  private token = "";
  private hubSince = 0;
  private readonly plugins = new Set<PluginConnection>();
  private readonly pending = new Map<string, Pending>();
  private starting?: Promise<void>;

  private constructor(
    private readonly port: number,
    private readonly tokenFile: string,
    private readonly graceMs: number,
  ) {}

  /** One bridge per port per process: HTTP mode builds a FigmaService per request. */
  static shared(port: number): PluginBridge {
    let bridge = bridges.get(port);
    if (!bridge) {
      const tokenFile = join(homedir(), ".cache", "framelink-mcp", `bridge-${port}.token`);
      bridge = new PluginBridge(port, tokenFile, PLUGIN_GRACE_MS);
      bridges.set(port, bridge);
      void bridge.ensureStarted().catch((error) => Logger.log(`Plugin bridge: ${String(error)}`));
    }
    return bridge;
  }

  /** For tests: an unshared bridge with its own token file and no startup grace. */
  static create(port: number, tokenFile: string): PluginBridge {
    return new PluginBridge(port, tokenFile, 0);
  }

  get isHub(): boolean {
    return this.role === "hub";
  }

  async close(): Promise<void> {
    this.failAll("Plugin bridge closed");
    this.upstream?.terminate();
    for (const plugin of this.plugins) plugin.socket.terminate();
    const server = this.server;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = undefined;
    this.role = "none";
    if (bridges.get(this.port) === this) bridges.delete(this.port);
  }

  /** Start listening (or join the existing hub) now rather than on first use. */
  async start(): Promise<void> {
    await this.ensureStarted();
  }

  /** The plugin to read `fileKey` from, or undefined when no plugin can serve it. */
  async findFile(fileKey: string): Promise<PluginMatch | undefined> {
    try {
      await this.ensureStarted();
    } catch {
      return undefined;
    }
    if (this.role === "hub") {
      const waited = Date.now() - this.hubSince;
      if (!this.plugins.size && waited < this.graceMs) {
        await new Promise((resolve) => setTimeout(resolve, this.graceMs - waited));
      }
      return pickPlugin([...this.plugins], fileKey).match;
    }
    try {
      const response = await this.send({ type: "request", id: randomUUID(), method: "status" });
      const files = (response.result as PluginFile[] | undefined) ?? [];
      return pickPlugin(
        files.map((file) => ({ ...file, connectedAt: 0 })),
        fileKey,
      ).match;
    } catch {
      return undefined;
    }
  }

  /** Run `method` in the plugin that has `fileKey` open (see findFile). */
  async call<T>(
    method: string,
    params: unknown,
    fileKey: string,
  ): Promise<{ result: T; file: PluginFile }> {
    await this.ensureStarted();
    const request: RequestMessage = { type: "request", id: randomUUID(), method, params, fileKey };
    const response = this.role === "hub" ? await this.dispatch(request) : await this.send(request);
    if (!response.ok) throw new Error(`Figma plugin: ${response.error ?? "request failed"}`);
    return {
      result: response.result as T,
      file: response.file ?? { fileKey: null, fileName: "" },
    };
  }

  // ---- lifecycle ---------------------------------------------------------

  private ensureStarted(): Promise<void> {
    if (this.role === "hub") return Promise.resolve();
    if (this.role === "consumer" && this.upstream?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    this.starting ??= this.becomeHubOrConsumer().finally(() => (this.starting = undefined));
    return this.starting;
  }

  // Becoming the hub is retried on every (re)start: if the hub process exited,
  // the next session that needs Figma takes its place.
  private async becomeHubOrConsumer(): Promise<void> {
    try {
      await this.listen();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
    await this.connectUpstream();
  }

  private async listen(): Promise<void> {
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: this.port,
      maxPayload: MAX_PAYLOAD,
      // Browsers always send Origin on a WebSocket handshake. Only the plugin's
      // sandboxed iframe ("null") and non-browser processes (no Origin) get in.
      verifyClient: ({ origin }: { origin?: string }) => !origin || origin === "null",
    });
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    server.on("error", (error) => Logger.log(`Plugin bridge server error: ${String(error)}`));
    const token = randomBytes(32).toString("hex");
    await mkdir(dirname(this.tokenFile), { recursive: true, mode: 0o700 });
    await writeFile(this.tokenFile, token, { mode: 0o600 });
    this.token = token;
    this.server = server;
    this.role = "hub";
    this.hubSince = Date.now();
    server.on("connection", (socket, request) => this.accept(socket, request.headers.origin));
    Logger.log(`Plugin bridge listening on 127.0.0.1:${this.port}`);
  }

  private async connectUpstream(): Promise<void> {
    const token = (await readFile(this.tokenFile, "utf8")).trim();
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}`, { maxPayload: MAX_PAYLOAD });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ type: "hello", role: "consumer", token } satisfies Hello));
    socket.on("message", (data) => {
      const message = parse(data);
      if (message?.type === "response") this.settle(message);
    });
    socket.on("close", () => {
      if (this.upstream !== socket) return;
      this.upstream = undefined;
      this.role = "none";
      this.failAll("Lost connection to the Figma plugin hub");
    });
    this.upstream = socket;
    this.role = "consumer";
  }

  // ---- hub side ----------------------------------------------------------

  private accept(socket: WebSocket, origin: string | undefined): void {
    let identified = false;
    const helloTimer = setTimeout(() => identified || socket.close(), 5_000);
    socket.on("message", async (data) => {
      const message = parse(data);
      if (!message) return;
      if (!identified) {
        identified = true;
        clearTimeout(helloTimer);
        if (message.type !== "hello") return socket.close();
        if (message.role === "plugin" && origin === "null") return this.addPlugin(socket, message);
        if (message.role === "consumer" && !origin && this.validToken(message.token)) return;
        return socket.close();
      }
      if (message.type === "response") return this.settle(message);
      if (message.type === "request") {
        const response = await this.dispatch(message);
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(response));
      }
    });
  }

  private addPlugin(
    socket: WebSocket,
    { fileKey, fileName }: Extract<Hello, { role: "plugin" }>,
  ): void {
    const plugin: PluginConnection = {
      socket,
      fileKey: typeof fileKey === "string" && fileKey ? fileKey : null,
      fileName: String(fileName ?? ""),
      connectedAt: Date.now(),
    };
    this.plugins.add(plugin);
    Logger.log(`Figma plugin connected: ${plugin.fileName}`);
    socket.on("close", () => this.plugins.delete(plugin));
  }

  private validToken(candidate: unknown): boolean {
    if (typeof candidate !== "string" || candidate.length !== this.token.length) return false;
    return timingSafeEqual(Buffer.from(candidate), Buffer.from(this.token));
  }

  /** Answer a request locally (status) or relay it to the plugin with the file open. */
  private async dispatch(request: RequestMessage): Promise<ResponseMessage> {
    const plugins = [...this.plugins];
    if (request.method === "status") {
      const files = plugins.map(({ fileKey, fileName }) => ({ fileKey, fileName }));
      return { type: "response", id: request.id, ok: true, result: files };
    }
    const { plugin, open } = pickPlugin(plugins, request.fileKey ?? "");
    if (!plugin) {
      const error = open.length
        ? `file ${request.fileKey} is not open with the Framelink Bridge plugin (open: ${open.join(", ")})`
        : "no Figma file has the Framelink Bridge plugin running";
      return { type: "response", id: request.id, ok: false, error };
    }
    try {
      const response = await this.send(
        { type: "request", id: randomUUID(), method: request.method, params: request.params },
        plugin.socket,
      );
      return { ...response, id: request.id, file: strip(plugin) };
    } catch (error) {
      return { type: "response", id: request.id, ok: false, error: (error as Error).message };
    }
  }

  // ---- request plumbing --------------------------------------------------

  private send(request: RequestMessage, socket = this.upstream): Promise<ResponseMessage> {
    return new Promise((resolve, reject) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        reject(new Error("Figma plugin bridge is not connected"));
        return;
      }
      const onClose = () => {
        const pending = this.pending.get(request.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(request.id);
        reject(new Error("Figma plugin disconnected before answering"));
      };
      const timer = setTimeout(() => {
        this.pending.delete(request.id);
        socket.off("close", onClose);
        reject(new Error(`Figma plugin did not answer ${request.method} in time`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(request.id, {
        resolve: (response) => {
          socket.off("close", onClose);
          resolve(response);
        },
        reject,
        timer,
      });
      socket.once("close", onClose);
      socket.send(JSON.stringify(request));
    });
  }

  private settle(response: ResponseMessage): void {
    const pending = this.pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    pending.resolve(response);
  }

  private failAll(reason: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pending.delete(id);
    }
  }
}

/**
 * Prefer the plugin whose file key matches; otherwise a sole open file is
 * accepted as a non-exact match, because a dev without edit rights on the
 * original works in a copy in their drafts, which has a new key but the same
 * node ids. With several files open and none matching, guessing could read the
 * wrong design, so nothing is picked.
 */
function pickPlugin<T extends PluginFile & { connectedAt: number }>(
  plugins: T[],
  fileKey: string,
): { match?: PluginMatch; plugin?: T; open: string[] } {
  const open = plugins.map((p) => JSON.stringify(p.fileName));
  const exact = plugins
    .filter((p) => p.fileKey && p.fileKey === fileKey)
    .sort((a, b) => b.connectedAt - a.connectedAt)[0];
  if (exact) return { match: { ...strip(exact), exact: true }, plugin: exact, open };
  if (plugins.length === 1) {
    return { match: { ...strip(plugins[0]), exact: false }, plugin: plugins[0], open };
  }
  return { open };
}

function strip({ fileKey, fileName }: PluginFile): PluginFile {
  return { fileKey, fileName };
}

function parse(data: RawData): Message | undefined {
  try {
    const message = JSON.parse(data.toString()) as Message;
    return message && typeof message === "object" && "type" in message ? message : undefined;
  } catch {
    return undefined;
  }
}
