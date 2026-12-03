import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  GetLocalVariablesResponse,
  GetImagesResponse,
  GetFileResponse,
  GetFileNodesResponse,
  GetImageFillsResponse,
  Node as FigmaDocumentNode,
  Transform,
} from "@figma/rest-api-spec";
import { downloadAndProcessImage, type ImageProcessingResult } from "~/utils/image-processing.js";
import { Logger, writeLogs } from "~/utils/logger.js";
import { fetchJSON } from "~/utils/fetch-json.js";
import { getErrorMeta } from "~/utils/error-meta.js";
import { buildForbiddenMessage, buildRateLimitMessage } from "./errors/index.js";
import { parseVariableLookup, type VariableLookup } from "~/transformers/variables.js";
import { ResponseCache } from "./response-cache.js";
import { PluginBridge } from "./plugin-bridge.js";
import { FigFileLibrary, type FigFileMatch } from "./fig-files.js";

export type FigmaAuthOptions = {
  figmaApiKey: string;
  figmaOAuthToken: string;
  useOAuth: boolean;
};

export type FigmaServiceOptions = {
  /**
   * JSON file with variable definitions, for accounts where the variables API
   * is unavailable (it requires a Figma Enterprise plan). Consulted before the
   * API, so a team can also use it to pin names for library variables.
   */
  variablesFile?: string;
  /**
   * Spend extra API calls to name what a fetch references but doesn't contain:
   * variable names via the variables API, variant axes of component sets
   * defined elsewhere, and prototype destination names. Off by default because
   * each call draws from the same per-seat budget as the design fetch itself.
   */
  resolveReferences?: boolean;
  /** Serve repeated design reads from disk for this long. 0/undefined disables the cache. */
  cacheTtlMinutes?: number;
  cacheDir?: string;
  /**
   * Local port for the Framelink Bridge plugin. While the plugin runs in Figma
   * Desktop, design reads go through it instead of the REST API: no quota, no
   * token, and variable names on any plan. 0/undefined disables the bridge.
   */
  pluginPort?: number;
  /** For tests: a bridge to use instead of the shared one for `pluginPort`. */
  bridge?: PluginBridge;
  /**
   * Where to look for .fig files saved from Figma (files or directories). A
   * saved copy of the requested file serves design reads with no API call.
   */
  figFiles?: string[];
};

/**
 * Where a design read came from when it did not come from the REST API: the
 * Figma Desktop plugin (live) or a .fig file saved from Figma (a snapshot).
 */
export type LocalOrigin =
  | { kind: "plugin"; fileName: string; exact: boolean }
  | { kind: "fig"; fileName: string; path: string; savedAt?: string };

/** Raw response plus where it came from, so the payload can state its age. */
export type RawResponse<T> = {
  data: T;
  rawSize: number;
  /** Set when served from the disk cache: when it was originally fetched. */
  cachedAt?: number;
  /** Served from cache past its TTL because the API answered 429. */
  stale?: boolean;
  /** Read from the plugin or a saved .fig, not the REST API. */
  origin?: LocalOrigin;
  /** Variable definitions that came with a local read. */
  variables?: VariableLookup;
};

/**
 * Variable names for one file. `problems` says why some or all names may be
 * missing, so the payload can explain dropped token bindings instead of
 * silently looking token-free.
 */
export type VariableLookupResult = {
  lookup?: VariableLookup;
  problems: string[];
  /** The failure may not repeat (429, network), so the result must not be memoized. */
  transient?: boolean;
};

type SvgOptions = {
  outlineText: boolean;
  includeId: boolean;
  simplifyStroke: boolean;
};

export class FigmaService {
  private readonly apiKey: string;
  private readonly oauthToken: string;
  private readonly useOAuth: boolean;
  private readonly baseUrl = "https://api.figma.com/v1";
  private readonly variablesFile?: string;
  // Per-file, per-instance memo (stdio keeps one instance for the process; HTTP
  // builds one per request, where only the disk cache spares repeat calls).
  // Variable definitions change rarely relative to how often an agent
  // re-fetches frames of the same file, and a 403 is a property of the plan.
  private readonly variableLookups = new Map<string, Promise<VariableLookupResult>>();
  private fileVariables?: Promise<VariableLookup>;
  private readonly cache?: ResponseCache;
  private readonly bridge?: PluginBridge;
  private readonly figFiles: FigFileLibrary;
  readonly resolveReferences: boolean;

  constructor(
    { figmaApiKey, figmaOAuthToken, useOAuth }: FigmaAuthOptions,
    {
      variablesFile,
      resolveReferences = false,
      cacheTtlMinutes,
      cacheDir = join(homedir(), ".cache", "framelink-mcp"),
      pluginPort,
      bridge,
      figFiles,
    }: FigmaServiceOptions = {},
  ) {
    this.apiKey = figmaApiKey || "";
    this.oauthToken = figmaOAuthToken || "";
    this.useOAuth = !!useOAuth && !!this.oauthToken;
    this.variablesFile = variablesFile;
    this.resolveReferences = resolveReferences;
    if (cacheTtlMinutes && cacheTtlMinutes > 0) {
      this.cache = new ResponseCache(cacheDir, cacheTtlMinutes * 60_000);
    }
    this.bridge = bridge ?? (pluginPort ? PluginBridge.shared(pluginPort) : undefined);
    this.figFiles = new FigFileLibrary([...(figFiles ?? [])]);
  }

  /** Serve design reads for the file saved at `path` from now on. */
  useFigFile(path: string, fileKey?: string): Promise<FigFileMatch> {
    return this.figFiles.add(path, fileKey);
  }

  private get hasCredentials(): boolean {
    return !!(this.apiKey || this.oauthToken);
  }

  /**
   * A source that can answer for `fileKey` without the REST API. The plugin
   * comes first because it reads the live file; a saved .fig is a snapshot.
   */
  private async localSource(
    fileKey: string,
  ): Promise<{ kind: "plugin"; fileName: string; exact: boolean } | FigFileMatch | undefined> {
    const plugin = await this.bridge?.findFile(fileKey);
    if (plugin) return { kind: "plugin", fileName: plugin.fileName, exact: plugin.exact };
    return this.figFiles.find(fileKey);
  }

  /**
   * A design read from a local source. Its answer has the REST response's
   * shape plus the definitions of the variables it binds — a local source has
   * them on any plan — which travel beside the data so the extractors see a
   * REST payload. Undefined when no local source has the file.
   */
  private async localRead<T>(
    fileKey: string,
    method: "getNodes" | "getFile",
    params: { ids?: string[]; depth: number | null },
  ): Promise<RawResponse<T> | undefined> {
    const source = await this.localSource(fileKey);
    if (!source) {
      if (!this.hasCredentials) throw new MissingLocalCopyError(fileKey);
      return undefined;
    }

    let result: T & { variables?: unknown };
    let origin: LocalOrigin;
    if ("kind" in source) {
      ({ result } = await this.bridge!.call<T & { variables?: unknown }>(method, params, fileKey));
      origin = source;
    } else {
      const { document, path } = source;
      result = (method === "getNodes"
        ? document.getNodes(params.ids ?? [], params.depth)
        : document.getFile(params.depth)) as unknown as T & { variables?: unknown };
      origin = { kind: "fig", fileName: document.fileName, path, savedAt: document.exportedAt };
    }
    const { variables, ...data } = result;
    writeLogs("figma-raw.json", data);
    return {
      data: data as T,
      rawSize: Buffer.byteLength(JSON.stringify(data)),
      origin,
      variables: variables ? parseVariableLookup(variables) : undefined,
    };
  }

  /**
   * Design-data GET through the disk cache (when enabled): fresh entries skip
   * the network; a 429 falls back to any cached copy, however old, marked
   * stale. Without a cache this is requestWithSize.
   */
  private async cachedRequest<T>(endpoint: string): Promise<RawResponse<T>> {
    if (!this.cache) return this.requestWithSize<T>(endpoint);
    const scope = this.useOAuth ? this.oauthToken : this.apiKey;
    const fresh = await this.cache.get<T>(endpoint, scope, "fresh");
    if (fresh) return { data: fresh.data, rawSize: fresh.rawSize, cachedAt: fresh.fetchedAt };
    try {
      const result = await this.requestWithSize<T>(endpoint);
      await this.cache.set(endpoint, scope, result.data, result.rawSize);
      return result;
    } catch (error) {
      if (getErrorMeta(error).http_status !== 429) throw error;
      const stale = await this.cache.get<T>(endpoint, scope, "any");
      if (!stale) throw error;
      Logger.log(
        `Rate limited; serving cached ${endpoint} from ${new Date(stale.fetchedAt).toISOString()}`,
      );
      return { data: stale.data, rawSize: stale.rawSize, cachedAt: stale.fetchedAt, stale: true };
    }
  }

  private getAuthHeaders(): Record<string, string> {
    if (this.useOAuth) {
      Logger.log("Using OAuth Bearer token for authentication");
      return { Authorization: `Bearer ${this.oauthToken}` };
    }

    if (!this.apiKey) {
      throw new Error(
        "Figma API authentication is required for this request. Configure FIGMA_API_KEY or FIGMA_OAUTH_TOKEN on the server, or send X-Figma-Token / Authorization: Bearer on the HTTP request.",
      );
    }

    Logger.log("Using Personal Access Token for authentication");
    return { "X-Figma-Token": this.apiKey };
  }

  /**
   * Filters out null values from Figma image responses. This ensures we only work with valid image URLs.
   */
  private filterValidImages(
    images: { [key: string]: string | null } | undefined,
  ): Record<string, string> {
    if (!images) return {};
    return Object.fromEntries(Object.entries(images).filter(([, value]) => !!value)) as Record<
      string,
      string
    >;
  }

  private async request<T>(endpoint: string): Promise<T> {
    const { data } = await this.requestWithSize<T>(endpoint);
    return data;
  }

  /**
   * Like `request`, but also surfaces the raw response body size so callers
   * can record it for telemetry. Only used by endpoints whose payload size
   * we care about (`getRawFile` / `getRawNode`); image-fetching endpoints
   * continue to use `request` unchanged.
   */
  private async requestWithSize<T>(endpoint: string): Promise<{ data: T; rawSize: number }> {
    try {
      Logger.log(`Calling ${this.baseUrl}${endpoint}`);
      const headers = this.getAuthHeaders();

      return await fetchJSON<T & { status?: number }>(`${this.baseUrl}${endpoint}`, {
        headers,
        redactFromResponseBody: [this.apiKey, this.oauthToken],
      });
    } catch (error) {
      const meta = getErrorMeta(error);
      if (meta.http_status === 429) {
        throw new Error(buildRateLimitMessage(error), { cause: error });
      }
      if (meta.http_status === 403) {
        throw new Error(buildForbiddenMessage(endpoint, error), { cause: error });
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to make request to Figma API endpoint '${endpoint}': ${errorMessage}`,
        { cause: error },
      );
    }
  }

  /**
   * Builds URL query parameters for SVG image requests.
   */
  private buildSvgQueryParams(svgIds: string[], svgOptions: SvgOptions): string {
    const params = new URLSearchParams({
      ids: svgIds.join(","),
      format: "svg",
      svg_outline_text: String(svgOptions.outlineText),
      svg_include_id: String(svgOptions.includeId),
      svg_simplify_stroke: String(svgOptions.simplifyStroke),
    });
    return params.toString();
  }

  /**
   * Gets download URLs for image fills without downloading them.
   *
   * @returns Map of imageRef to download URL
   */
  async getImageFillUrls(fileKey: string): Promise<Record<string, string>> {
    const endpoint = `/files/${fileKey}/images`;
    const response = await this.request<GetImageFillsResponse>(endpoint);
    return response.meta.images || {};
  }

  /**
   * Gets download URLs for rendered nodes without downloading them.
   *
   * @returns Map of node ID to download URL
   */
  async getNodeRenderUrls(
    fileKey: string,
    nodeIds: string[],
    format: "png" | "svg",
    options: { pngScale?: number; svgOptions?: SvgOptions } = {},
  ): Promise<Record<string, string>> {
    if (nodeIds.length === 0) return {};

    if (format === "png") {
      const scale = options.pngScale || 2;
      const endpoint = `/images/${fileKey}?ids=${nodeIds.join(",")}&format=png&scale=${scale}`;
      const response = await this.request<GetImagesResponse>(endpoint);
      return this.filterValidImages(response.images);
    } else {
      const svgOptions = options.svgOptions || {
        outlineText: true,
        includeId: false,
        simplifyStroke: true,
      };
      const params = this.buildSvgQueryParams(nodeIds, svgOptions);
      const endpoint = `/images/${fileKey}?${params}`;
      const response = await this.request<GetImagesResponse>(endpoint);
      return this.filterValidImages(response.images);
    }
  }

  /**
   * Download images method with post-processing support for cropping and returning image dimensions.
   *
   * Supports:
   * - Image fills vs rendered nodes (based on imageRef vs nodeId)
   * - PNG vs SVG format (based on filename extension)
   * - Image cropping based on transform matrices
   * - CSS variable generation for image dimensions
   *
   * @returns Array of local file paths for successfully downloaded images
   */
  async downloadImages(
    fileKey: string,
    localPath: string,
    items: Array<{
      imageRef?: string;
      gifRef?: string;
      nodeId?: string;
      fileName: string;
      needsCropping?: boolean;
      cropTransform?: Transform;
      requiresImageDimensions?: boolean;
    }>,
    options: { pngScale?: number; svgOptions?: SvgOptions } = {},
  ): Promise<ImageProcessingResult[]> {
    if (items.length === 0) return [];

    const source = await this.localSource(fileKey);
    if (source && "kind" in source) {
      return this.downloadImagesViaPlugin(fileKey, localPath, items, options);
    }
    if (source) return this.downloadImagesFromFig(source, localPath, items);
    if (!this.hasCredentials) throw new MissingLocalCopyError(fileKey);

    const resolvedPath = localPath;
    const { pngScale = 2, svgOptions } = options;
    const downloadPromises: Promise<ImageProcessingResult[]>[] = [];

    // Separate items by type: image/gif fills vs rendered nodes
    const imageFills = items.filter(
      (item): item is typeof item & ({ imageRef: string } | { gifRef: string }) =>
        !!item.imageRef || !!item.gifRef,
    );
    const renderNodes = items.filter(
      (item): item is typeof item & { nodeId: string } => !!item.nodeId,
    );

    // Download image fills (static images and animated GIFs) with processing
    if (imageFills.length > 0) {
      const fillUrls = await this.getImageFillUrls(fileKey);
      const fillDownloads = imageFills
        .map(
          ({
            imageRef,
            gifRef,
            fileName,
            needsCropping,
            cropTransform,
            requiresImageDimensions,
          }) => {
            // gifRef takes priority when present — it points to the animated GIF file.
            // imageRef only points to a static snapshot frame for GIF nodes.
            const fillRef = gifRef ?? imageRef;
            const imageUrl = fillRef ? fillUrls[fillRef] : undefined;
            return imageUrl
              ? downloadAndProcessImage(
                  fileName,
                  resolvedPath,
                  imageUrl,
                  needsCropping,
                  cropTransform,
                  requiresImageDimensions,
                )
              : null;
          },
        )
        .filter((promise): promise is Promise<ImageProcessingResult> => promise !== null);

      if (fillDownloads.length > 0) {
        downloadPromises.push(Promise.all(fillDownloads));
      }
    }

    // Download rendered nodes with processing
    if (renderNodes.length > 0) {
      const pngNodes = renderNodes.filter((node) => !node.fileName.toLowerCase().endsWith(".svg"));
      const svgNodes = renderNodes.filter((node) => node.fileName.toLowerCase().endsWith(".svg"));

      // Download PNG renders
      if (pngNodes.length > 0) {
        const pngUrls = await this.getNodeRenderUrls(
          fileKey,
          pngNodes.map((n) => n.nodeId),
          "png",
          { pngScale },
        );
        const pngDownloads = pngNodes
          .map(({ nodeId, fileName, needsCropping, cropTransform, requiresImageDimensions }) => {
            const imageUrl = pngUrls[nodeId];
            return imageUrl
              ? downloadAndProcessImage(
                  fileName,
                  resolvedPath,
                  imageUrl,
                  needsCropping,
                  cropTransform,
                  requiresImageDimensions,
                )
              : null;
          })
          .filter((promise): promise is Promise<ImageProcessingResult> => promise !== null);

        if (pngDownloads.length > 0) {
          downloadPromises.push(Promise.all(pngDownloads));
        }
      }

      // Download SVG renders
      if (svgNodes.length > 0) {
        const svgUrls = await this.getNodeRenderUrls(
          fileKey,
          svgNodes.map((n) => n.nodeId),
          "svg",
          { svgOptions },
        );
        const svgDownloads = svgNodes
          .map(({ nodeId, fileName, needsCropping, cropTransform, requiresImageDimensions }) => {
            const imageUrl = svgUrls[nodeId];
            return imageUrl
              ? downloadAndProcessImage(
                  fileName,
                  resolvedPath,
                  imageUrl,
                  needsCropping,
                  cropTransform,
                  requiresImageDimensions,
                )
              : null;
          })
          .filter((promise): promise is Promise<ImageProcessingResult> => promise !== null);

        if (svgDownloads.length > 0) {
          downloadPromises.push(Promise.all(svgDownloads));
        }
      }
    }

    const results = await Promise.all(downloadPromises);
    return results.flat();
  }

  /**
   * Images exported by the plugin: node renders through exportAsync and image
   * fills by hash (imageRef is the fill's image hash). The bytes arrive as
   * base64 and go through the same post-processing (crop, dimensions) as a
   * download, by way of a data: URL.
   */
  private async downloadImagesViaPlugin(
    fileKey: string,
    localPath: string,
    items: Parameters<FigmaService["downloadImages"]>[2],
    { pngScale = 2, svgOptions }: { pngScale?: number; svgOptions?: SvgOptions },
  ): Promise<ImageProcessingResult[]> {
    const svg = svgOptions ?? { outlineText: true, includeId: false, simplifyStroke: true };
    const requests = items.map((item, index) => {
      const isSvg = item.fileName.toLowerCase().endsWith(".svg");
      const fill = item.gifRef ?? item.imageRef;
      return fill
        ? { key: String(index), imageRef: fill }
        : {
            key: String(index),
            nodeId: item.nodeId,
            format: isSvg ? "SVG" : "PNG",
            scale: pngScale,
            svg,
          };
    });
    const { result } = await this.bridge!.call<{
      images: Record<string, { base64: string; mime: string } | null>;
    }>("exportImages", { items: requests }, fileKey);

    const downloads = items.map((item, index) => {
      const image = result.images[String(index)];
      if (!image) return null;
      return downloadAndProcessImage(
        item.fileName,
        localPath,
        `data:${image.mime};base64,${image.base64}`,
        item.needsCropping,
        item.cropTransform,
        item.requiresImageDimensions,
      );
    });
    return Promise.all(
      downloads.filter((promise): promise is Promise<ImageProcessingResult> => promise !== null),
    );
  }

  /**
   * Images from a saved .fig: image fills are in the file byte for byte, and
   * vector nodes render to SVG from the outlines the file stores. A raster
   * render of a node needs Figma's renderer, which only the API and the plugin
   * have — so a PNG request is refused up front with the way out, rather than
   * skipped and left for the caller to notice.
   */
  private async downloadImagesFromFig(
    { document }: FigFileMatch,
    localPath: string,
    items: Parameters<FigmaService["downloadImages"]>[2],
  ): Promise<ImageProcessingResult[]> {
    const rasterRenders = items.filter(
      (item) => !(item.gifRef ?? item.imageRef) && !item.fileName.toLowerCase().endsWith(".svg"),
    );
    if (rasterRenders.length) {
      throw new Error(
        `A saved .fig can't render nodes to PNG (${rasterRenders.map((i) => i.nodeId).join(", ")}). ` +
          `Request vector nodes as .svg, use image fills by imageRef, or render through the Framelink Bridge plugin or the REST API.`,
      );
    }
    const downloads = items.map((item) => {
      const fill = item.gifRef ?? item.imageRef;
      const image = fill ? document.imageFill(fill) : document.nodeSvg(item.nodeId ?? "");
      if (!image) return null;
      return downloadAndProcessImage(
        item.fileName,
        localPath,
        `data:${image.mime};base64,${Buffer.from(image.bytes).toString("base64")}`,
        item.needsCropping,
        item.cropTransform,
        item.requiresImageDimensions,
      );
    });
    return Promise.all(
      downloads.filter((promise): promise is Promise<ImageProcessingResult> => promise !== null),
    );
  }

  /**
   * Get raw Figma API response for a file (for use with flexible extractors).
   *
   * Returns the parsed body alongside the raw body size in bytes so callers
   * can record payload size in telemetry.
   */
  async getRawFile(fileKey: string, depth?: number | null): Promise<RawResponse<GetFileResponse>> {
    const endpoint = `/files/${fileKey}${depth ? `?depth=${depth}` : ""}`;
    Logger.log(`Retrieving raw Figma file: ${fileKey} (depth: ${depth ?? "default"})`);
    const local = await this.localRead<GetFileResponse>(fileKey, "getFile", {
      depth: depth ?? null,
    });
    if (local) return local;

    const result = await this.cachedRequest<GetFileResponse>(endpoint);
    writeLogs("figma-raw.json", result.data);

    return result;
  }

  /**
   * Get raw Figma API response for specific nodes (for use with flexible extractors).
   *
   * Returns the parsed body alongside the raw body size in bytes so callers
   * can record payload size in telemetry.
   */
  async getRawNode(
    fileKey: string,
    nodeId: string,
    depth?: number | null,
  ): Promise<RawResponse<GetFileNodesResponse>> {
    const endpoint = `/files/${fileKey}/nodes?ids=${nodeId}${depth ? `&depth=${depth}` : ""}`;
    Logger.log(
      `Retrieving raw Figma node: ${nodeId} from ${fileKey} (depth: ${depth ?? "default"})`,
    );
    const local = await this.localRead<GetFileNodesResponse>(fileKey, "getNodes", {
      ids: nodeId.split(","),
      depth: depth ?? null,
    });
    if (local) return local;

    const result = await this.cachedRequest<GetFileNodesResponse>(endpoint);
    writeLogs("figma-raw.json", result.data);

    return result;
  }

  /**
   * Resolve variable ids to names for a file: the local variables API first
   * (covers local and library variables the file uses), merged over the
   * optional variables file. Never throws — missing token names degrade the
   * payload, they must not fail the design fetch.
   */
  getVariableLookup(fileKey: string): Promise<VariableLookupResult> {
    let pending = this.variableLookups.get(fileKey);
    if (!pending) {
      pending = this.loadVariableLookup(fileKey);
      this.variableLookups.set(fileKey, pending);
      // Keep plan-level answers (success, 403) but not transient failures: a
      // rate limit or network blip must not hide token names until restart.
      void pending.then((result) => {
        if (result.transient) this.variableLookups.delete(fileKey);
      });
    }
    return pending;
  }

  private async loadVariableLookup(fileKey: string): Promise<VariableLookupResult> {
    const problems: string[] = [];
    let fromFile: VariableLookup | undefined;
    if (this.variablesFile) {
      try {
        this.fileVariables ??= readFile(this.variablesFile, "utf8").then((text) =>
          parseVariableLookup(JSON.parse(text)),
        );
        fromFile = await this.fileVariables;
      } catch (error) {
        this.fileVariables = undefined;
        const message = error instanceof Error ? error.message : String(error);
        problems.push(`FIGMA_VARIABLES_FILE could not be read (${message})`);
      }
    }

    try {
      if (!this.resolveReferences) {
        if (!fromFile) {
          problems.push(
            "no FIGMA_VARIABLES_FILE is set and the variables API is not queried (FRAMELINK_RESOLVE_REFERENCES is off)",
          );
        }
        return { lookup: fromFile, problems };
      }
      const { data: response } = await this.cachedRequest<GetLocalVariablesResponse>(
        `/files/${fileKey}/variables/local`,
      );
      const { variables, variableCollections } = response.meta;
      return {
        lookup: {
          variables: { ...fromFile?.variables, ...variables },
          collections: { ...fromFile?.collections, ...variableCollections },
        },
        problems,
      };
    } catch (error) {
      // Expected on non-Enterprise plans; the variables file is the fallback,
      // so the API failure only matters when there is no file.
      const status = getErrorMeta(error).http_status;
      if (!fromFile) {
        problems.push(
          status === 403
            ? "the variables API needs a Figma Enterprise plan and a token with the file_variables:read scope (HTTP 403)"
            : `the variables API call failed (${status ? `HTTP ${status}` : "network error"})`,
        );
      }
      return { lookup: fromFile, problems, transient: status !== 403 };
    }
  }

  /**
   * Nodes referenced by — but outside — the fetched subtree: prototype
   * destinations on other screens, and the component sets whose variant axes
   * the fetched instances use. depth=1 is the shallowest the nodes endpoint
   * returns; callers read only the root node's own fields. Best effort: on
   * failure returns undefined, which callers must not read as "these nodes
   * don't exist".
   */
  async getShallowNodes(
    fileKey: string,
    nodeIds: string[],
  ): Promise<Record<string, FigmaDocumentNode | undefined> | undefined> {
    if (nodeIds.length === 0) return {};
    try {
      const { data: response } =
        (await this.localRead<GetFileNodesResponse>(fileKey, "getNodes", {
          ids: nodeIds,
          depth: 1,
        })) ??
        (await this.cachedRequest<GetFileNodesResponse>(
          `/files/${fileKey}/nodes?ids=${nodeIds.join(",")}&depth=1`,
        ));
      return Object.fromEntries(
        Object.entries(response.nodes).map(([id, entry]) => [id, entry?.document]),
      );
    } catch (error) {
      Logger.log(`Could not fetch referenced nodes: ${String(error)}`);
      return undefined;
    }
  }
}

/**
 * No saved copy of the file and no API credentials: nothing can answer. The
 * message is addressed to the model reading the tool result, and it is a stop
 * — a model told only "not found" goes on to build the screen from a
 * screenshot, memory or guesswork, which is the outcome this server exists to
 * prevent. Only the user can produce the file, so the turn ends with them.
 */
export class MissingLocalCopyError extends Error {
  constructor(readonly fileKey: string) {
    super(
      `STOP — the design for file ${fileKey} is not available, and the task cannot continue without it. ` +
        "Do not implement, estimate or guess any part of the design, and do not use screenshots or earlier context in its place. " +
        "End your turn by asking the user to: (1) open the file in Figma and use File → Save local copy…; " +
        "(2) send the path of the saved .fig in the chat (dragging the file into the terminal pastes its path). " +
        "When they reply, call use_fig_file with that path, then repeat this request. " +
        "If the user prefers, they can instead save the copy into ~/Downloads (or a folder in FIGMA_FIG_FILES) and say so.",
    );
    this.name = "MissingLocalCopyError";
  }
}
