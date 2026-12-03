import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import type { FigmaService } from "~/services/figma.js";
import { Logger } from "~/utils/logger.js";

const parametersSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      "Path to a .fig file the user saved from Figma (File → Save local copy…), exactly as they sent it. A leading ~ is expanded; surrounding quotes and escaped spaces from a dragged-in path are accepted.",
    ),
  fileKey: z
    .string()
    .regex(/^[a-zA-Z0-9]+$/, "File key must be alphanumeric")
    .optional()
    .describe(
      "The key from the Figma link being implemented. Pass it whenever there is a link: a copy of a different file is rejected instead of silently serving the wrong design, and a copy that does not record its key is tied to this one.",
    ),
});

export type UseFigFileParams = z.infer<typeof parametersSchema>;

/**
 * A path pasted into a terminal arrives quoted ('…' or "…") or with escaped
 * spaces (`My\ File.fig`), depending on the shell and the terminal. Either
 * form names the same file.
 */
function normalizePath(raw: string): string {
  let path = raw.trim();
  if (/^(['"]).*\1$/.test(path)) path = path.slice(1, -1);
  path = path.replace(/\\ /g, " ");
  if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
  return resolve(path);
}

async function handler(params: UseFigFileParams, figmaService: FigmaService) {
  try {
    const { path, fileKey } = parametersSchema.parse(params);
    const { document, path: resolved } = await figmaService.useFigFile(
      normalizePath(path),
      fileKey,
    );
    const key = document.fileKey ?? fileKey;
    if (!key) {
      throw new Error(
        `${resolved} does not record which Figma file it was saved from. Call use_fig_file again with the fileKey from the Figma link.`,
      );
    }
    const saved = document.exportedAt ? `, saved ${document.exportedAt}` : "";
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Loaded "${document.fileName}" from ${resolved} (file key ${key}${saved}). ` +
            `Design reads for figma.com/design/${key} now come from this copy; continue the task.`,
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    Logger.error(`Error loading .fig ${params.path}:`, message);
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: `Could not use that file: ${message} Ask the user for the correct path before continuing.`,
        },
      ],
    };
  }
}

export const useFigFileTool = {
  name: "use_fig_file",
  description:
    "Load a .fig file the user saved from Figma (File → Save local copy…) so design reads for that file come from it, with no Figma API call. " +
    "Call it as soon as the user sends a .fig path in the chat, before get_figma_data. " +
    "Copies saved in ~/Downloads are found without it.",
  parametersSchema,
  handler,
} as const;
