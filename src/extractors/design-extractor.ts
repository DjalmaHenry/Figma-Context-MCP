import type {
  GetFileResponse,
  GetFileNodesResponse,
  Node as FigmaDocumentNode,
  Component,
  ComponentSet,
  Style,
} from "@figma/rest-api-spec";
import {
  deriveVariantAxes,
  simplifyComponents,
  simplifyComponentSets,
} from "~/transformers/component.js";
import { tagError } from "~/utils/error-meta.js";
import { applyVariableNames, droppedBindingsNote } from "~/transformers/variables.js";
import type {
  ElementBody,
  ExtractorFn,
  TraversalOptions,
  SimplifiedDesign,
  SimplifiedNode,
} from "./types.js";
import { extractFromDesign } from "./node-walker.js";
import { finalizeDesign } from "./finalize.js";

/**
 * Extract a complete SimplifiedDesign from raw Figma API response using extractors.
 */
export async function simplifyRawFigmaObject(
  apiResponse: GetFileResponse | GetFileNodesResponse,
  nodeExtractors: ExtractorFn[],
  options: TraversalOptions = {},
): Promise<SimplifiedDesign> {
  // Extract components, componentSets, and raw nodes from API response
  const { metadata, rawNodes, components, componentSets, extraStyles, flows } =
    parseAPIResponse(apiResponse);

  // Process nodes using the flexible extractor system
  const {
    nodes: extractedNodes,
    globalVars: walkedGlobalVars,
    traversalState,
  } = await extractFromDesign(rawNodes, nodeExtractors, options, { styles: {} }, extraStyles);

  // Finalize pass: count-gate style hoisting (and, later, element dedup). Runs
  // here, after the full walk, because it needs whole-tree usage counts the
  // single-pass extractors can't see. See finalize.ts.
  const { definitions, dropped } = applyVariableNames(
    designBodies({ nodes: extractedNodes, elements: {} }),
    options.variables?.lookup,
  );

  const { nodes, globalVars, elements } = finalizeDesign(
    extractedNodes,
    walkedGlobalVars,
    traversalState.namedStyleKeys,
  );

  const design: SimplifiedDesign = {
    ...metadata,
    nodes,
    components: simplifyComponents(components, traversalState.componentPropertyDefinitions),
    componentSets: simplifyComponentSets(
      componentSets,
      traversalState.componentPropertyDefinitions,
    ),
    globalVars,
    elements,
  };
  if (flows.length) design.flows = flows;
  if (Object.keys(definitions).length) design.variables = definitions;
  if (dropped) design.notes = [droppedBindingsNote(dropped, options.variables?.problems ?? [])];
  deriveVariantAxes(design.components, design.componentSets);

  const destinations = collectDestinationIds(design);
  if (destinations.size) {
    design.prototypeDestinations = nameNodes(rawNodes, destinations);
  }
  return design;
}

/**
 * Every node body in the design: tree nodes plus deduplicated element bodies.
 * Post-walk passes that rewrite per-node fields must visit both, because after
 * dedup a repeated body lives only in `elements`.
 */
export function* designBodies(
  design: Pick<SimplifiedDesign, "nodes" | "elements">,
): Generator<SimplifiedNode | ElementBody> {
  const stack = [...design.nodes];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if (node.children) stack.push(...node.children);
  }
  yield* Object.values(design.elements);
}

function collectDestinationIds(design: SimplifiedDesign): Set<string> {
  const ids = new Set<string>();
  for (const body of designBodies(design)) {
    for (const interaction of body.interactions ?? []) {
      if (interaction.to) ids.add(interaction.to);
    }
  }
  return ids;
}

/**
 * Name the wanted ids from the raw tree, hidden nodes included — a prototype
 * can target a frame the walker skipped. Ids outside the fetched subtree stay
 * unnamed here; the caller resolves those with an API lookup.
 */
function nameNodes(roots: FigmaDocumentNode[], wanted: Set<string>): Record<string, string> {
  const names: Record<string, string> = {};
  const stack = [...roots];
  while (stack.length) {
    const node = stack.pop()!;
    if (wanted.has(node.id)) names[node.id] = node.name;
    if ("children" in node) stack.push(...(node.children as FigmaDocumentNode[]));
  }
  return names;
}

/**
 * Parse the raw Figma API response to extract metadata, nodes, and components.
 */
function parseAPIResponse(data: GetFileResponse | GetFileNodesResponse) {
  const aggregatedComponents: Record<string, Component> = {};
  const aggregatedComponentSets: Record<string, ComponentSet> = {};
  let extraStyles: Record<string, Style> = {};
  let nodesToParse: Array<FigmaDocumentNode>;

  if ("nodes" in data) {
    // GetFileNodesResponse
    const [nodeId, nodeData] = Object.entries(data.nodes)[0];
    if (nodeData === null) {
      tagError(
        new Error(
          `Node ${nodeId} was not found in the Figma file. Likely causes: ` +
            `(1) The source URL was a /proto/, /figjam/, /slides/, /board/, or /deck/ link — ` +
            `only /design/ and /file/ URLs are supported by the Figma REST API. ` +
            `(2) The node is inside a Figma branch — branches have their own fileKey ` +
            `(the value after /branch/ in the URL), use that instead of the parent file's key. ` +
            `(3) The link is stale or the node was deleted. ` +
            `Ask the user for a fresh /design/ URL pointing to the specific frame.`,
        ),
        { category: "not_found" },
      );
    }

    Object.assign(aggregatedComponents, nodeData.components);
    Object.assign(aggregatedComponentSets, nodeData.componentSets);
    if (nodeData.styles) {
      Object.assign(extraStyles, nodeData.styles);
    }
    nodesToParse = [nodeData.document];
  } else {
    // GetFileResponse
    Object.assign(aggregatedComponents, data.components);
    Object.assign(aggregatedComponentSets, data.componentSets);
    if (data.styles) {
      extraStyles = data.styles;
    }
    nodesToParse = data.document.children;
  }

  // Flows are declared on pages (CANVAS nodes), so a node-scoped fetch never
  // sees them; the outline tool surfaces them for that case.
  const flows: NonNullable<SimplifiedDesign["flows"]> = [];
  for (const node of nodesToParse) {
    if (node.type !== "CANVAS") continue;
    for (const flow of node.flowStartingPoints ?? []) {
      flows.push({ name: flow.name, startNodeId: flow.nodeId });
    }
  }

  const { name } = data;

  return {
    metadata: {
      name,
    },
    rawNodes: nodesToParse,
    extraStyles,
    components: aggregatedComponents,
    componentSets: aggregatedComponentSets,
    flows,
  };
}
