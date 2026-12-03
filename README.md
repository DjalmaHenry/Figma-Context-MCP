<a href="https://www.framelink.ai/?utm_source=github&utm_medium=referral&utm_campaign=readme" target="_blank" rel="noopener">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://www.framelink.ai/github/HeaderDark.png" />
    <img alt="Framelink" src="https://www.framelink.ai/github/HeaderLight.png" />
  </picture>
</a>

<div align="center">
  <h1>Framelink MCP for Figma</h1>
  <h3>Give your coding agent access to your Figma data.<br/>Implement designs in any framework in one-shot.</h3>
  <a href="https://npmcharts.com/compare/figma-developer-mcp?interval=30">
    <img alt="weekly downloads" src="https://img.shields.io/npm/dm/figma-developer-mcp.svg">
  </a>
  <a href="https://github.com/GLips/Figma-Context-MCP/blob/main/LICENSE">
    <img alt="MIT License" src="https://img.shields.io/github/license/GLips/Figma-Context-MCP" />
  </a>
  <a href="https://framelink.ai/discord">
    <img alt="Discord" src="https://img.shields.io/discord/1352337336913887343?color=7389D8&label&logo=discord&logoColor=ffffff" />
  </a>
  <br />
  <a href="https://twitter.com/glipsman">
    <img alt="Twitter" src="https://img.shields.io/twitter/url?url=https%3A%2F%2Fx.com%2Fglipsman&label=%40glipsman" />
  </a>
</div>

<br/>

Give [Cursor](https://cursor.sh/) and other AI-powered coding tools access to your Figma files with this [Model Context Protocol](https://modelcontextprotocol.io/introduction) server.

When Cursor has access to Figma design data, it's **way** better at one-shotting designs accurately than alternative approaches like pasting screenshots.

<h3><a href="https://www.framelink.ai/docs/quickstart?utm_source=github&utm_medium=referral&utm_campaign=readme">See quickstart instructions →</a></h3>

## Demo

[Watch a demo of building a UI in Cursor with Figma design data](https://youtu.be/6G9yb-LrEqg)

[![Watch the video](https://img.youtube.com/vi/6G9yb-LrEqg/maxresdefault.jpg)](https://youtu.be/6G9yb-LrEqg)

## How it works

1. Open your IDE's chat (e.g. agent mode in Cursor).
2. Paste a link to a Figma file, frame, or group.
3. Ask Cursor to do something with the Figma file—e.g. implement the design.
4. Cursor will fetch the relevant metadata from Figma and use it to write your code.

This MCP server is specifically designed for use with Cursor. Before responding with context from the [Figma API](https://www.figma.com/developers/api), it simplifies and translates the response so only the most relevant layout and styling information is provided to the model.

Reducing the amount of context provided to the model helps make the AI more accurate and the responses more relevant.

## Getting Started

Many code editors and other AI clients use a configuration file to manage MCP servers.

The `figma-developer-mcp` server can be configured by adding the following to your configuration file.

> NOTE: You will need to create a Figma access token to use this server. Instructions on how to create a Figma API access token can be found [here](https://help.figma.com/hc/en-us/articles/8085703771159-Manage-personal-access-tokens).

### MacOS / Linux

```json
{
  "mcpServers": {
    "Framelink MCP for Figma": {
      "command": "npx",
      "args": ["-y", "figma-developer-mcp", "--figma-api-key=YOUR-KEY", "--stdio"]
    }
  }
}
```

### Windows

```json
{
  "mcpServers": {
    "Framelink MCP for Figma": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "figma-developer-mcp", "--figma-api-key=YOUR-KEY", "--stdio"]
    }
  }
}
```

Or you can set `FIGMA_API_KEY` and `PORT` in the `env` field.

If you need more information on how to configure the Framelink MCP for Figma, see the [Framelink docs](https://www.framelink.ai/docs/quickstart?utm_source=github&utm_medium=referral&utm_campaign=readme).

## Claude Code

This fork is tuned for [Claude Code](https://claude.com/claude-code): the server sends usage
instructions on connect, adds a `get_figma_outline` tool for navigating large files, and
includes design intent the upstream output drops (min/max sizes, constraints, sticky/fixed
scrolling, clipping, rotation, blend modes, masks, variant axes, instance-swap slots, component
descriptions, Dev Mode status, prototype interactions and flows, design tokens with per-mode
values).

### Install from source

```bash
git clone https://github.com/DjalmaHenry/Figma-Context-MCP.git
cd Figma-Context-MCP && pnpm install && pnpm build
claude mcp add figma-framelink -s user \
  -e FIGMA_API_KEY=YOUR-KEY -e FRAMELINK_TELEMETRY=off -e FRAMELINK_CACHE_TTL=720 \
  -- node "$PWD/dist/bin.js" --stdio
```

Restart Claude Code after adding or rebuilding the server.

### Tools

| Tool                    | Use                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_figma_outline`     | Pages, top-level frames and sections with ids and sizes, prototype flow starting points, Dev Mode status. Call first for a file or page URL.                           |
| `get_figma_data`        | Exact implementation data for one frame or node. Fetch frame by frame: a whole page can exceed the tool-result limit, and the payload says so in `NOTES` when it does. |
| `download_figma_images` | Image fills, SVG icons and PNG renders.                                                                                                                                |

### Saved .fig files (no API quota, view access is enough)

Figma's REST API gives View and Collab seats only a handful of file reads per month. A file
saved from Figma needs none: in Figma, open the design and use **File → Save local copy…**. The
saved `.fig` records which file it came from, so the link you paste into Claude Code resolves to
it — every read (`get_figma_data`, `get_figma_outline`, `download_figma_images`) is served from
the copy, with design-token names and values included, on any plan and with view-only access.

1. Save the copy into `~/Downloads` (the default; `FIGMA_FIG_FILES` / `--fig-files` takes a
   comma-separated list of `.fig` files or folders).
2. Paste a frame link into Claude Code as usual.

The copy is a snapshot: the payload states when it was saved, and edits made in Figma after
that are not in it — save it again to refresh. The newest save of a file wins. Image fills come
out of the copy byte for byte, and vector nodes (icons) export as SVG from the outlines it
stores; rendering a node to PNG needs Figma's renderer, so request it through the plugin below
or the REST API.

The `.fig` format is Figma's internal one, not a public API. Each file carries its own schema,
so a format change rarely breaks decoding, but field meanings can shift between Figma versions.

### Framelink Bridge plugin (no API quota)

Figma's REST API gives View and Collab seats only a handful of file reads per month. The
bundled **Framelink Bridge** plugin removes that limit: while it runs in Figma Desktop, every
read (`get_figma_data`, `get_figma_outline`, `download_figma_images`) goes through the Plugin
API on your machine instead of the REST API — no quota, no token, and design-token names on any
plan. With no plugin running, the server falls back to the REST API.

1. In Figma Desktop: **Plugins → Development → Import plugin from manifest…** and pick
   `figma-plugin/bridge/manifest.json` (once per machine).
2. Open the design file and run **Plugins → Development → Framelink Bridge**. Keep its small
   window open; it shows "Connected" once Claude Code is running.
3. Paste a frame link into Claude Code as usual.

Plugins run where you can edit (or in Dev Mode). With view-only access, duplicate the file to
your drafts and run the plugin there: node ids survive the copy, so links to the original still
resolve, and the payload says it was read from a copy.

The server listens on `127.0.0.1:38450` (`FRAMELINK_PLUGIN_PORT` / `--plugin-port`, `0`
disables). The first server process owns the port; further Claude Code sessions relay through
it. Only the plugin's sandboxed iframe and local processes holding the hub's token
(`~/.cache/framelink-mcp/bridge-38450.token`) may connect; browser pages are refused.

### API quota

Figma's REST budgets are per seat, and Viewer or Collaborator seats can be exhausted in a
handful of calls, after which every request returns 429 for days. Two options protect it:

| Option               | Env / flag                                                                 | Effect                                                                                                                                                                                                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Disk cache           | `FRAMELINK_CACHE_TTL` / `--cache-ttl` (minutes, default off)               | Repeated reads of the same node come from `~/.cache/framelink-mcp`. On a 429, the last cached copy is served whatever its age, and the payload states when it was fetched.                                                                                                                                |
| Reference resolution | `FRAMELINK_RESOLVE_REFERENCES=true` / `--resolve-references` (default off) | Spends extra calls to name variables through the variables API, read the variant axes of component sets outside the fetched node, and name prototype destinations on other screens. Without it, variant axes are derived from the variant names present, and unresolved references are listed in `NOTES`. |

### Design tokens without an Enterprise plan

Figma's variables REST API requires an Enterprise plan. The Plugin API does not, so a designer
can export the file's variables once with the bundled development plugin:

1. In the Figma desktop app: **Plugins → Development → Import plugin from manifest…** and pick
   `figma-plugin/export-variables/manifest.json`.
2. Run **Framelink: Export Variables** in the design file and download `figma-variables.json`.
3. Point the server at it with `FIGMA_VARIABLES_FILE` (or `--variables-file`).

Nodes then carry `vars` (property → token name) and `modes` (collection → mode), and the
`VARIABLES` section lists each token's value per mode. Without a lookup, token bindings are
omitted and `NOTES` says how many and why; resolved values stay exact either way. Variables
from a library are named by an export made inside the library file.

## Star History

<a href="https://star-history.com/#GLips/Figma-Context-MCP"><img src="https://api.star-history.com/svg?repos=GLips/Figma-Context-MCP&type=Date" alt="Star History Chart" width="600" /></a>

## Learn More

The Framelink MCP for Figma is simple but powerful. Get the most out of it by learning more at the [Framelink](https://framelink.ai?utm_source=github&utm_medium=referral&utm_campaign=readme) site.
