#!/usr/bin/env node

import { cli } from "cleye";
import { getServerConfig, UsageError } from "./config.js";
import { startServer } from "./server.js";
import { fetchCommand } from "./commands/fetch.js";

const argv = cli({
  name: "figlocal-mcp",
  version: process.env.NPM_PACKAGE_VERSION ?? "unknown",
  flags: {
    figmaApiKey: {
      type: String,
      description: "Figma API key (Personal Access Token)",
    },
    figmaOauthToken: {
      type: String,
      description: "Figma OAuth Bearer token",
    },
    env: {
      type: String,
      description: "Path to custom .env file to load environment variables from",
    },
    port: {
      type: Number,
      description: "Port to run the server on",
    },
    host: {
      type: String,
      description: "Host to run the server on",
    },
    json: {
      type: Boolean,
      description: "Output data from tools in JSON format. Back-compat alias for --format=json.",
    },
    format: {
      type: String,
      description: "Output format for design data: tree (default, compact), yaml, or json.",
    },
    skipImageDownloads: {
      type: Boolean,
      description: "Do not register the download_figma_images tool (skip image downloads)",
    },
    imageDir: {
      type: String,
      description:
        "Base directory for image downloads. The download tool will only write files within this directory. Defaults to the current working directory.",
    },
    variablesFile: {
      type: String,
      description:
        "JSON file with the file's variable definitions (REST /variables/local shape or a flat id→name map). Resolves design-token names when the variables API is unavailable (non-Enterprise plans).",
    },
    resolveReferences: {
      type: Boolean,
      description:
        "Spend extra Figma API calls to name variables (variables API), variant axes of component sets outside the fetched node, and prototype destinations. Off by default: each call uses the same per-seat quota as design fetches.",
    },
    cacheTtl: {
      type: Number,
      description:
        "Cache design responses on disk (~/.cache/framelink-mcp) for this many minutes; on a 429 rate limit, serve the cached copy regardless of age. Default 0 (off).",
    },
    pluginPort: {
      type: Number,
      description:
        "Local port for the Framelink Bridge Figma plugin (figma-plugin/bridge). While it runs in Figma Desktop, design reads go through it: no REST quota or token needed. Default 38450; 0 disables.",
    },
    figFiles: {
      type: String,
      description:
        "Comma-separated .fig files or folders to serve design reads from (File → Save local copy… in Figma). A saved copy matching the requested file key is used instead of the REST API. Default ~/Downloads.",
    },
    proxy: {
      type: String,
      description:
        "HTTP proxy URL for networks that require a proxy (e.g. http://proxy:8080). Pass 'none' to ignore HTTP_PROXY/HTTPS_PROXY from the environment and connect directly.",
    },
    stdio: {
      type: Boolean,
      description: "Run in stdio transport mode for MCP clients",
    },
    noTelemetry: {
      type: Boolean,
      description: "Disable usage telemetry (off unless FRAMELINK_TELEMETRY=on)",
    },
  },
  commands: [fetchCommand],
});

// Subcommand callbacks execute during cli() — only start the server when no subcommand ran.
if (!argv.command) {
  main().catch((error) => {
    if (error instanceof UsageError) {
      console.error(error.message);
    } else {
      console.error("Failed to start server:", error);
    }
    process.exit(1);
  });
}

async function main(): Promise<void> {
  // NODE_ENV=cli is a legacy backdoor for stdio mode
  const isStdio = argv.flags.stdio === true || process.env.NODE_ENV === "cli";
  const config = getServerConfig({ ...argv.flags, stdio: isStdio });
  await startServer(config);
}
