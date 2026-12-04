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
      "The key from a Figma link, only when the user gave one: a copy of a different file is then rejected instead of silently serving the wrong design. Omit it when the user names screens by page and frame.",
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
    const {
      document,
      path: resolved,
      fileKey: key,
    } = await figmaService.useFigFile(normalizePath(path), fileKey);
    const saved = document.exportedAt ? `, saved ${document.exportedAt}` : "";
    const pages = document.pageNames.map((name) => `"${name}"`).join(", ");
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Loaded "${document.fileName}" from ${resolved}${saved}. Use fileKey ${key} for every read of this file. ` +
            `Pages: ${pages}. ` +
            "When the user names screens by page and frame, call get_figma_outline with this fileKey, " +
            "match their page and frame names (ask if a name matches more than one frame or none), " +
            "then call get_figma_data once per frame by its id; continue the task.",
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
    "Load a .fig file the user saved from Figma (File → Save local copy…). Returns the fileKey to use with the other tools and the file's page names, with no Figma API call. " +
    "Call it as soon as the user sends a .fig path in the chat, before any other tool.",
  parametersSchema,
  handler,
} as const;
