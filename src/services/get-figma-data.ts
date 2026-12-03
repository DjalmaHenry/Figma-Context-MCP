import type { GetFileResponse, GetFileNodesResponse } from "@figma/rest-api-spec";
import { FigmaService, type RawResponse } from "~/services/figma.js";
import {
  simplifyRawFigmaObject,
  allExtractors,
  collapseSvgContainers,
  designBodies,
} from "~/extractors/index.js";
import type { SimplifiedDesign } from "~/extractors/types.js";
import { simplifyPropertyDefinitions } from "~/transformers/component.js";
import { writeLogs } from "~/utils/logger.js";
import { serializeResult, type OutputFormat } from "~/utils/serialize.js";
import { wrapForSerialization } from "~/utils/serializable-design.js";
import { tagError } from "~/utils/error-meta.js";
import {
  type GetFigmaDataMetrics,
  measureSimplifiedDesign,
  countNamedStyles,
  detectVariables,
} from "~/services/get-figma-data-metrics.js";

export type { GetFigmaDataMetrics } from "~/services/get-figma-data-metrics.js";

export type GetFigmaDataInput = {
  fileKey: string;
  nodeId?: string;
  depth?: number;
};

export type GetFigmaDataResult = {
  formatted: string;
  metrics: GetFigmaDataMetrics;
};

export type GetFigmaDataOutcome = {
  input: GetFigmaDataInput;
  outputFormat: OutputFormat;
  durationMs: number;
  metrics?: GetFigmaDataMetrics;
  error?: unknown;
};

/**
 * Live progress reader exposed to onSimplifyStart so callers can render
 * heartbeats showing real-time node counts. Closes over the per-call counter
 * the walker is incrementing — no module-global state involved.
 */
export type SimplifyProgress = {
  getNodeCount: () => number;
};

export type GetFigmaDataHooks = {
  onFetchStart?: () => void | Promise<void>;
  onFetchComplete?: () => void | Promise<void>;
  onSimplifyStart?: (progress: SimplifyProgress) => void | Promise<void>;
  onSimplifyComplete?: () => void | Promise<void>;
  onSerializeStart?: () => void | Promise<void>;
  /**
   * Fires exactly once per call, after the pipeline completes (success or
   * failure). Lets shells observe outcomes without embedding telemetry
   * bookkeeping in the core. Observer errors are swallowed silently — a
   * broken observer must never break the pipeline.
   */
  onComplete?: (outcome: GetFigmaDataOutcome) => void;
};

/**
 * Shared pipeline for "get figma data": fetch raw response, simplify, serialize.
 * Used by both the MCP `get_figma_data` tool and the `fetch` CLI command, which
 * differ only in how they wrap this pipeline (progress notifications vs. plain
 * stdout) and how they report errors (MCP envelope vs. process exit).
 *
 * Hooks are optional — the MCP tool uses them to drive progress heartbeats; the
 * CLI passes none.
 */
export async function getFigmaData(
  figmaService: FigmaService,
  input: GetFigmaDataInput,
  outputFormat: OutputFormat,
  hooks: GetFigmaDataHooks = {},
): Promise<GetFigmaDataResult> {
  const { fileKey, nodeId, depth } = input;
  const startedAt = Date.now();
  let metrics: GetFigmaDataMetrics | undefined;
  let caughtError: unknown;
  // Per-call counter shared with the walker. Lives in the call closure so
  // overlapping HTTP requests each have their own — no module-global state.
  const nodeCounter = { count: 0 };

  try {
    await hooks.onFetchStart?.();
    let rawResult: RawResponse<GetFileResponse | GetFileNodesResponse>;
    const fetchStart = Date.now();
    try {
      if (nodeId) {
        rawResult = await figmaService.getRawNode(fileKey, nodeId, depth);
      } else {
        rawResult = await figmaService.getRawFile(fileKey, depth);
      }
    } catch (error) {
      tagError(error, { phase: "fetch" });
    } finally {
      await hooks.onFetchComplete?.();
    }
    const fetchMs = Date.now() - fetchStart;
    const rawApiResponse = rawResult.data;
    const rawSizeKb = rawResult.rawSize / 1024;

    await hooks.onSimplifyStart?.({ getNodeCount: () => nodeCounter.count });
    let simplifiedDesign;
    const simplifyStart = Date.now();
    try {
      // A local read carries the definitions of the variables it binds. Otherwise
      // cached per file: an API call only with resolveReferences on, else
      // FIGMA_VARIABLES_FILE or the reason names are missing.
      const variables = rawResult.variables
        ? { lookup: rawResult.variables, problems: [] }
        : await figmaService.getVariableLookup(fileKey);
      simplifiedDesign = await simplifyRawFigmaObject(rawApiResponse, allExtractors, {
        maxDepth: depth,
        afterChildren: collapseSvgContainers,
        nodeCounter,
        variables,
      });
    } catch (error) {
      tagError(error, { phase: "simplify" });
    } finally {
      await hooks.onSimplifyComplete?.();
    }
    const simplifyMs = Date.now() - simplifyStart;

    // Locally, references cost no quota, so they are always resolved.
    const origin = rawResult.origin;
    const resolve = figmaService.resolveReferences || !!origin;
    await resolveDesignReferences(figmaService, fileKey, simplifiedDesign, resolve);
    if (origin?.kind === "plugin" && !origin.exact) {
      simplifiedDesign.notes = [
        `Read from the file open in Figma (${JSON.stringify(origin.fileName)}), whose key differs from ${fileKey} — likely a copy. Node ids matched; confirm it is the intended design.`,
        ...(simplifiedDesign.notes ?? []),
      ];
    }
    if (origin?.kind === "fig") {
      const saved = origin.savedAt ? ` saved ${origin.savedAt}` : "";
      simplifiedDesign.notes = [
        `Read from a local copy of the file (${origin.path},${saved}). Edits made in Figma after it was saved are not in it; save a new copy (File → Save local copy…) to refresh.`,
        ...(simplifiedDesign.notes ?? []),
      ];
    }
    if (rawResult.cachedAt) {
      const fetched = new Date(rawResult.cachedAt).toISOString();
      simplifiedDesign.notes = [
        rawResult.stale
          ? `Figma API is rate-limited (429): this is a cached copy fetched ${fetched}, past its TTL. Recent design edits may be missing.`
          : `Served from the local cache (fetched ${fetched}, FRAMELINK_CACHE_TTL).`,
        ...(simplifiedDesign.notes ?? []),
      ];
    }

    writeLogs("figma-simplified.json", simplifiedDesign);

    const rawNodeCount = nodeCounter.count;
    const hasVariables = detectVariables(rawApiResponse);
    const namedStyleCount = countNamedStyles(rawApiResponse);
    const measured = measureSimplifiedDesign(simplifiedDesign);

    await hooks.onSerializeStart?.();
    const serializeStart = Date.now();
    let formatted: string;
    try {
      formatted = serializeResult(wrapForSerialization(simplifiedDesign), outputFormat);
      const sizeNote = oversizeNote(simplifiedDesign, formatted.length);
      if (sizeNote && outputFormat !== "json") {
        simplifiedDesign.notes = [...(simplifiedDesign.notes ?? []), sizeNote];
        formatted = serializeResult(wrapForSerialization(simplifiedDesign), outputFormat);
      }
    } catch (error) {
      tagError(error, { phase: "serialize" });
    }
    const simplifiedSizeKb = Buffer.byteLength(formatted, "utf8") / 1024;
    const serializeMs = Date.now() - serializeStart;

    metrics = {
      rawSizeKb,
      simplifiedSizeKb,
      rawNodeCount,
      simplifiedNodeCount: measured.simplifiedNodeCount,
      maxDepth: measured.maxDepth,
      namedStyleCount,
      componentCount: measured.componentCount,
      instanceCount: measured.instanceCount,
      textNodeCount: measured.textNodeCount,
      imageNodeCount: measured.imageNodeCount,
      componentPropertyCount: measured.componentPropertyCount,
      hasVariables,
      fetchMs,
      simplifyMs,
      serializeMs,
    };
    return { formatted, metrics };
  } catch (error) {
    caughtError = error;
    throw error;
  } finally {
    if (hooks.onComplete) {
      // Observer errors must never break the pipeline — e.g. a telemetry
      // failure should not mask the tool's real result or its original error.
      try {
        hooks.onComplete({
          input,
          outputFormat,
          durationMs: Date.now() - startedAt,
          metrics,
          error: caughtError,
        });
      } catch {
        // intentionally empty
      }
    }
  }
}

/**
 * Fill in what the pure extraction pass leaves as ids because naming them
 * needs the API: names of prototype destinations outside the fetched
 * subtree, and the property definitions
 * (variant axes and their options) of component sets that live elsewhere in
 * the file — fetching one screen almost never includes the design-system page
 * where its component sets are defined. All best effort: they enrich the
 * payload and never fail the fetch.
 */
async function resolveDesignReferences(
  figmaService: FigmaService,
  fileKey: string,
  design: SimplifiedDesign,
  resolveReferences: boolean,
): Promise<void> {
  const bodies = [...designBodies(design)];
  const notes: string[] = [];

  const known = design.prototypeDestinations ?? {};
  const missingDestinations = new Set<string>();
  for (const body of bodies) {
    for (const interaction of body.interactions ?? []) {
      if (interaction.to && !known[interaction.to]) missingDestinations.add(interaction.to);
    }
  }

  // Standalone components are skipped: their definitions sit on the component
  // node itself, which is in the payload whenever its properties matter.
  const undefinedSets = Object.values(design.componentSets).filter(
    (set) => !set.propertyDefinitions,
  );

  const referenced = resolveReferences
    ? [...missingDestinations, ...undefinedSets.map(({ id }) => id)]
    : [];

  const referencedNodes = referenced.length
    ? await figmaService.getShallowNodes(fileKey, referenced)
    : undefined;

  for (const set of undefinedSets) {
    const node = referencedNodes?.[set.id];
    if (node && "componentPropertyDefinitions" in node && node.componentPropertyDefinitions) {
      const props = simplifyPropertyDefinitions(node.componentPropertyDefinitions);
      if (Object.keys(props).length) {
        set.propertyDefinitions = props;
        delete set.variants;
      }
    }
  }

  if (missingDestinations.size && !resolveReferences) {
    notes.push(
      `${missingDestinations.size} prototype destinations are outside this node and unnamed ` +
        `(FRAMELINK_RESOLVE_REFERENCES is off to save API quota); get_figma_outline lists the file's screens by id.`,
    );
  } else if (missingDestinations.size && referencedNodes) {
    const destinations = { ...known };
    const unnamed: string[] = [];
    for (const id of missingDestinations) {
      const node = referencedNodes[id];
      if (node) destinations[id] = node.name;
      else unnamed.push(id);
    }
    design.prototypeDestinations = destinations;
    if (unnamed.length) {
      notes.push(
        `Prototype destinations not found in the file (deleted frames or broken links): ${unnamed.join(", ")}.`,
      );
    }
  } else if (missingDestinations.size) {
    notes.push(
      `Could not look up the names of prototype destinations outside this node: ${[...missingDestinations].join(", ")}.`,
    );
  }

  if (notes.length) design.notes = [...(design.notes ?? []), ...notes];
}

// Claude Code spills MCP results above ~25k tokens to a file the agent then
// has to page through; ~4 characters per token puts the line near 80k chars.
// Past it, tell the agent which smaller nodes to fetch instead.
const OVERSIZE_CHARS = 80_000;

function oversizeNote(design: SimplifiedDesign, length: number): string | undefined {
  if (length <= OVERSIZE_CHARS) return undefined;
  const root = design.nodes.length === 1 ? design.nodes[0] : undefined;
  const candidates = (root?.children ?? design.nodes).slice(0, 25);
  const list = candidates
    .map((node) => `${node.id}${node.name ? ` "${node.name}"` : ""}`)
    .join(", ");
  return (
    `Large payload (~${Math.round(length / 4000)}k tokens). For precise implementation, ` +
    `fetch one section at a time with get_figma_data nodeId set to one of: ${list}.`
  );
}
