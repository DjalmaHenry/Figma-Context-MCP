import type {
  GetFileNodesResponse,
  GetFileResponse,
  Node as FigmaDocumentNode,
} from "@figma/rest-api-spec";
import type { FigmaService } from "~/services/figma.js";
import { simplifyInteractions } from "~/transformers/interactions.js";
import { isVisible, pixelRound } from "~/utils/common.js";
import { isRectangle } from "~/utils/identity.js";

export type GetFigmaOutlineInput = { fileKey: string; nodeId?: string };

/**
 * A map of the file, not its design: pages, top-level frames and sections, flow
 * starting points, and where each screen's prototype wires lead. It exists so
 * an agent can pick the exact frame to fetch with get_figma_data instead of
 * pulling a whole page — full-detail payloads for a page routinely exceed what
 * fits in one tool result, and a frame-sized fetch is also more precise.
 *
 * Without nodeId: pages and their direct children (depth=2, cheap even on huge
 * files). With nodeId: that node's direct children, to drill into a SECTION or
 * a frame.
 */
export async function getFigmaOutline(
  figmaService: FigmaService,
  { fileKey, nodeId }: GetFigmaOutlineInput,
): Promise<string> {
  if (nodeId) {
    const { data } = await figmaService.getRawNode(fileKey, nodeId, 1);
    return renderNodeOutline(data, nodeId);
  }
  const { data } = await figmaService.getRawFile(fileKey, 2);
  return renderFileOutline(data);
}

export function renderFileOutline(file: GetFileResponse): string {
  const lines = [`FILE: ${JSON.stringify(file.name)} lastModified=${file.lastModified}`];
  for (const page of file.document.children) {
    lines.push(`PAGE ${JSON.stringify(page.name)} #${page.id}`);
    if (page.type === "CANVAS") {
      for (const flow of page.flowStartingPoints ?? []) {
        lines.push(`  FLOW ${JSON.stringify(flow.name)} start=#${flow.nodeId}`);
      }
    }
    for (const child of visibleChildren(page)) {
      lines.push(`  ${describe(child)}`);
    }
  }
  lines.push(
    "Fetch a frame with get_figma_data(nodeId); list a SECTION's contents with get_figma_outline(nodeId).",
  );
  return lines.join("\n");
}

export function renderNodeOutline(response: GetFileNodesResponse, nodeId: string): string {
  const entry = response.nodes[nodeId];
  if (!entry) return `Node ${nodeId} not found in file ${JSON.stringify(response.name)}.`;
  const root = entry.document;
  const lines = [describe(root)];
  for (const child of visibleChildren(root)) {
    lines.push(`  ${describe(child)}`);
  }
  return lines.join("\n");
}

function visibleChildren(node: FigmaDocumentNode): FigmaDocumentNode[] {
  if (!("children" in node)) return [];
  return (node.children as FigmaDocumentNode[]).filter(isVisible);
}

function describe(node: FigmaDocumentNode): string {
  const parts = [`[${node.type}]`, JSON.stringify(node.name), `#${node.id}`];
  if (isRectangle("absoluteBoundingBox", node)) {
    const { width, height } = node.absoluteBoundingBox;
    parts.push(`${pixelRound(width)}x${pixelRound(height)}`);
  }
  if ("devStatus" in node && node.devStatus && node.devStatus.type !== "NONE") {
    parts.push(`devStatus=${node.devStatus.type.toLowerCase()}`);
  }
  const targets = new Set(
    (simplifyInteractions(node) ?? []).flatMap((interaction) =>
      interaction.to ? [interaction.to] : [],
    ),
  );
  if (targets.size) parts.push(`links→${[...targets].map((id) => `#${id}`).join(",")}`);
  return parts.join(" ");
}
