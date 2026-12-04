import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  FigmaService,
  type FigmaAuthOptions,
  type FigmaServiceOptions,
} from "../services/figma.js";
import { Logger } from "../utils/logger.js";
import { authMode, type AuthMode, type ClientInfo, type Transport } from "~/telemetry/index.js";
import type { OutputFormat } from "~/utils/serialize.js";
import { installValidationRejectCapture } from "./validation-capture.js";
import type { ToolExtra } from "./progress.js";
import {
  downloadFigmaImagesTool,
  getFigmaDataTool,
  getFigmaOutlineTool,
  useFigFileTool,
  type DownloadImagesParams,
  type GetFigmaDataParams,
  type GetFigmaOutlineParams,
  type UseFigFileParams,
} from "./tools/index.js";

const serverInfo = {
  name: "FigLocal MCP",
  version: process.env.NPM_PACKAGE_VERSION ?? "unknown",
  description:
    "Gives AI coding agents exact Figma design data — layout, styling, tokens, components — read from a .fig saved from Figma, with no Figma API quota.",
};

// Sent to the client at initialize; Claude Code puts it in the model's context.
// It carries the workflow that tool descriptions alone can't: which tool to call
// first, how to scope fetches, and how to read fields whose meaning isn't
// obvious from their names.
const SERVER_INSTRUCTIONS = `Workflow for implementing a Figma design:
1. Design data comes from a .fig the user saved from Figma (File → Save local copy…), with no Figma API call. The usual request names the screens by page and frame ("page Flows, frames Mobile / 01 and Desktop / 01") and gives the .fig's path: call use_fig_file with the path, then get_figma_outline with the fileKey it returns to find each named frame (a SECTION's frames are listed by passing its id as nodeId), then get_figma_data once per frame. Match names as the user wrote them; if one matches several frames or none, ask. A Figma URL works too: node-id "1-6" is nodeId "1:6", and a saved copy in ~/Downloads is found by the URL's file key. Fetch one frame at a time — whole-page payloads lose precision and may exceed the tool-result limit.
2. Treat get_figma_data values as exact: px sizes, gaps, paddings, colors and text styles are the design's own numbers. Do not round or substitute.
3. layout.dimensions.minWidth/maxWidth/minHeight/maxHeight are authored constraints; apply them as CSS min-/max- properties. A stroke takes no space (draw it as an inset box-shadow or outline) unless strokesInLayout is true, where it adds to the size like a CSS border.
4. vars maps a property to the design token (Figma variable) bound to it; VARIABLES lists each token's value per mode (e.g. Light/Dark). Prefer emitting tokens as CSS custom properties over hardcoding the resolved values.
5. interactions are prototype wires: on (trigger), do (navigate/overlay/swap/back/open_url…), to (destination node id; its name is in PROTOTYPE_DESTINATIONS). Implement them as routes/handlers, and fetch a destination with get_figma_data(nodeId=to) to build the next screen.
6. componentId points into COMPONENTS; COMPONENT_SETS hold variant axes (propertyDefinitions with type variant and options) — model them as component props.
7. template=EL-… nodes share the body in ELEMENTS; GLOBAL_VARS holds styles used 2+ times.
8. Read NOTES first: they say what data is missing and why.
9. For images and icons, call download_figma_images with the imageRef / node ids from the data. Compare your result against a PNG render of the frame when possible.
10. No .fig, no design: if the user asks to implement Figma screens without sending a .fig path (or a link to a file already saved in ~/Downloads), or a call answers STOP, end your turn and ask them to save the file with File → Save local copy… and send its path (dragging the file into the terminal pastes it). Never implement, estimate or fall back to screenshots or memory while it is missing. A NOTE names the copy and the date it was saved; if the user mentions design edits made after that date, ask them to save the copy again.`;

type ServerTransport = Extract<Transport, "stdio" | "http">;

export type CreateServerOptions = {
  transport: ServerTransport;
  outputFormat?: OutputFormat;
  skipImageDownloads?: boolean;
  imageDir?: string;
  figma?: FigmaServiceOptions;
};

function createServer(
  authOptions: FigmaAuthOptions,
  {
    transport,
    outputFormat = "tree",
    skipImageDownloads = false,
    imageDir,
    figma,
  }: CreateServerOptions,
) {
  const server = new McpServer(serverInfo, { instructions: SERVER_INSTRUCTIONS });
  const figmaService = new FigmaService(authOptions, figma);
  const mode = authMode(authOptions);

  const getClientInfo = (): ClientInfo | undefined => {
    const info = server.server.getClientVersion();
    if (!info) return undefined;
    return { name: info.name, version: info.version };
  };

  registerTools(server, figmaService, {
    transport,
    authMode: mode,
    outputFormat,
    skipImageDownloads,
    imageDir,
    getClientInfo,
  });

  installValidationRejectCapture(server, {
    transport,
    authMode: mode,
    outputFormat,
    getClientInfo,
  });

  Logger.isHTTP = transport !== "stdio";

  return server;
}

type RegisterToolsOptions = {
  transport: ServerTransport;
  authMode: AuthMode;
  outputFormat: OutputFormat;
  skipImageDownloads: boolean;
  imageDir?: string;
  getClientInfo: () => ClientInfo | undefined;
};

function registerTools(
  server: McpServer,
  figmaService: FigmaService,
  options: RegisterToolsOptions,
): void {
  server.registerTool(
    getFigmaDataTool.name,
    {
      title: "Get Figma Data",
      description: getFigmaDataTool.description,
      inputSchema: getFigmaDataTool.parametersSchema,
      annotations: { readOnlyHint: true },
    },
    (params: GetFigmaDataParams, extra: ToolExtra) =>
      getFigmaDataTool.handler(
        params,
        figmaService,
        options.outputFormat,
        options.transport,
        options.authMode,
        options.getClientInfo(),
        extra,
      ),
  );

  server.registerTool(
    getFigmaOutlineTool.name,
    {
      title: "Get Figma Outline",
      description: getFigmaOutlineTool.description,
      inputSchema: getFigmaOutlineTool.parametersSchema,
      annotations: { readOnlyHint: true },
    },
    (params: GetFigmaOutlineParams) => getFigmaOutlineTool.handler(params, figmaService),
  );

  server.registerTool(
    useFigFileTool.name,
    {
      title: "Use .fig File",
      description: useFigFileTool.description,
      inputSchema: useFigFileTool.parametersSchema,
      annotations: { readOnlyHint: true },
    },
    (params: UseFigFileParams) => useFigFileTool.handler(params, figmaService),
  );

  if (!options.skipImageDownloads) {
    server.registerTool(
      downloadFigmaImagesTool.name,
      {
        title: "Download Figma Images",
        description: downloadFigmaImagesTool.getDescription(options.imageDir),
        inputSchema: downloadFigmaImagesTool.parametersSchema,
        annotations: { openWorldHint: true },
      },
      (params: DownloadImagesParams, extra: ToolExtra) =>
        downloadFigmaImagesTool.handler(
          params,
          figmaService,
          options.imageDir,
          options.transport,
          options.authMode,
          options.getClientInfo(),
          extra,
        ),
    );
  }
}

export { createServer };
