import { z } from "zod";
import type { FigmaService } from "~/services/figma.js";
import { getFigmaOutline } from "~/services/get-figma-outline.js";
import { Logger } from "~/utils/logger.js";

const parametersSchema = z.object({
  fileKey: z
    .string()
    .regex(/^[a-zA-Z0-9]+$/, "File key must be alphanumeric")
    .describe("The key of the Figma file, from a URL like figma.com/(file|design)/<fileKey>/..."),
  nodeId: z
    .string()
    .regex(/^I?\d+[:|-]\d+(?:;\d+[:|-]\d+)*$/, "Node ID must be like '1234:5678'")
    .optional()
    .describe(
      "Optional. A SECTION, page or frame to list the direct children of. Omit to list every page and its top-level frames.",
    ),
});

export type GetFigmaOutlineParams = z.infer<typeof parametersSchema>;

async function handler(params: GetFigmaOutlineParams, figmaService: FigmaService) {
  try {
    const { fileKey, nodeId } = parametersSchema.parse(params);
    const text = await getFigmaOutline(figmaService, {
      fileKey,
      nodeId: nodeId?.replace(/-/g, ":"),
    });
    return { content: [{ type: "text" as const, text }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    Logger.error(`Error fetching outline of ${params.fileKey}:`, message);
    return {
      isError: true,
      content: [{ type: "text" as const, text: `Error fetching outline: ${message}` }],
    };
  }
}

export const getFigmaOutlineTool = {
  name: "get_figma_outline",
  description:
    "Map of a Figma file: pages, their top-level frames and sections (id, type, name, size), " +
    "prototype flow starting points, Dev Mode status and frame-level prototype links. Cheap even on " +
    "large files. Use it first when given a file or page URL without a specific frame, or to find the " +
    "screens a prototype navigates to; then call get_figma_data once per frame. Element-level " +
    "prototype wires (a button's click target) are in get_figma_data's `interactions`.",
  parametersSchema,
  handler,
} as const;
