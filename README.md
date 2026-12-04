# FigLocal MCP

**Exact Figma designs for your coding agent, read from a file you saved — no Figma API, no token,
no paid seat.**

FigLocal is an [MCP](https://modelcontextprotocol.io/) server. You save a Figma file once with
**File → Save local copy…**, send its path to Claude Code (or any MCP client) with the page and
frame names to implement, and the agent gets each frame's exact layout, styles, design tokens, components and icons — decoded on your
machine from the saved `.fig`.

- **Free.** View access to the Figma file is enough. No REST quota to exhaust, no Dev or Full seat.
- **Exact.** Sizes, gaps, paddings, min/max constraints, borders that take layout space, text
  styles, colors — the design's own numbers, in the same structure Figma's REST API returns.
- **Tokens by name.** Variable names and per-mode values come out of the file itself; through the
  REST API they need an Enterprise plan.
- **Fast.** The first read of an 8.7 MB file takes about 140 ms; each frame after that, 3–20 ms.
- **Nothing leaves your machine.** No Figma call, and usage telemetry is off.

## How it works

```mermaid
flowchart LR
  F["Figma<br/>File → Save local copy…"] -->|design.fig| D[("~/Downloads<br/>or a path sent in chat")]
  A["Coding agent<br/>(Claude Code)"] -->|".fig path + page/frame names"| S

  subgraph S["FigLocal MCP"]
    direction TB
    L["Library<br/>load the .fig sent,<br/>find frames by name"] --> K["Decoder<br/>ZIP → Kiwi schema → nodes"]
    K --> C["Scene<br/>instances expanded:<br/>overrides, props, variables"]
    C --> R["REST-shaped nodes"]
    R --> X["Extractors<br/>layout · text · visuals ·<br/>components · tokens"]
    X --> O["Compact design output<br/>+ NOTES"]
    C --> V["SVG export<br/>from stored vector geometry"]
  end

  D --> L
  O --> A
  V --> A
```

1. **Library** (`src/services/fig-files.ts`) — loads the copy at the path the user sent and hands
   the agent a key to address it; frames are then found by name in the file's outline. A Figma
   link also works: its file key is matched against copies in `~/Downloads` and configured folders.
   Each file is decoded once and kept until it changes on disk; the newest save wins.
2. **Decoder** (`src/fig/read.ts`) — a `.fig` is a ZIP holding `canvas.fig` (a Kiwi-encoded
   message plus the schema that describes it), `meta.json` and the image assets.
3. **Scene** (`src/fig/scene.ts`) — expands component instances the way Figma does: overrides by
   path, component-property text and visibility, swapped instances, variable modes, scaled
   instances. Node ids match Figma's (`I21:97;10:39` for a node inside an instance).
4. **REST shape** (`src/fig/to-rest.ts`) — turns the scene into the node shape Figma's REST API
   returns, so the same extractors serve every source.
5. **Extractors** (`src/extractors/`, `src/transformers/`) — keep what an implementation needs and
   drop the rest: flex-style layout, text styles, fills and strokes, effects, component variants
   and properties, prototype links, and the design tokens bound to each property.
6. **SVG export** (`src/fig/svg.ts`) — icons render from the outlines Figma stores, with each
   instance's own colors and strokes clipped by alignment.

When no saved copy matches, FigLocal can also read through the bundled **Bridge plugin** running
in Figma Desktop, or through the **REST API** if a token is configured. Neither is needed for the
`.fig` workflow.

## Install

Requires Node.js 20.20 or later and [pnpm](https://pnpm.io/).

```bash
git clone https://github.com/DjalmaHenry/Figma-Context-MCP.git figlocal-mcp
cd figlocal-mcp && pnpm install && pnpm build
claude mcp add figlocal -s user -- node "$PWD/dist/bin.js" --stdio
```

Restart Claude Code after adding or rebuilding the server. For other MCP clients, run
`node /path/to/figlocal-mcp/dist/bin.js --stdio` as a stdio server.

## Use

1. **Save the design.** In Figma (web or desktop), open the file and use
   **File → Save local copy…**.
2. **Send the file and name the screens.** Give the `.fig` path (dragging the file into the
   terminal pastes it), the page, and the frame names:
   `Implement the frames "Mobile / 01 Event info" and "Mobile / 02 Ticket selection" from the
Flows page of ~/Downloads/design-system.fig`
   The agent loads the file, lists the page, and fetches each named frame. If a name matches more
   than one frame, or none, it asks. A frame link (`...?node-id=21-40`) works in place of names.
3. **Refresh after design changes.** The copy is a snapshot. Every response states which copy it
   was read from and when it was saved; save again when the design changes.

### When the file is missing, the agent stops

If you ask for screens without sending the `.fig`, the agent is instructed to stop and ask for it,
and any read with no saved copy behind it answers **STOP** instead of data: the agent must not
implement, estimate or fall back to screenshots, and ends its turn asking you for the file. Send
the path and the agent loads it with `use_fig_file` and continues. When a link was given, a copy
of a different file is rejected rather than served for the wrong design.

### Tools

| Tool                    | Use                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `get_figma_outline`     | Pages, top-level frames and sections with ids and sizes, prototype flow starting points. Lists a SECTION's frames when given its id. |
| `get_figma_data`        | Exact implementation data for one frame or node. Fetch frame by frame; `NOTES` says what is missing and why.                         |
| `download_figma_images` | Image fills and SVG icons. From a saved copy, request icons by the instance id in the data to get that instance's colors.            |
| `use_fig_file`          | Loads a `.fig` the user sent by path; returns the file key to read it with and its page names.                                       |

### What the output carries

- `layout` — direction, gaps, paddings, alignment, sizing (`fixed` / `hug` / `fill`), min/max
  constraints, absolute positioning, sticky/fixed scrolling.
- `strokes` — colors, per-side weights, alignment when not inside, and `strokesInLayout: true`
  when a border adds to the box's size like a CSS border.
- `textStyle` — family, weight, size, line height (`normal` when Figma's is auto), letter spacing,
  alignment, truncation.
- `vars` and `VARIABLES` — the token bound to each property and every token's value per mode,
  with aliases followed to a value.
- `COMPONENTS` and `COMPONENT_SETS` — variant axes, component properties, descriptions.
- `interactions` — prototype links, with destinations named.

## Configuration

| Env / flag                                | Default       | Effect                                                                                |
| ----------------------------------------- | ------------- | ------------------------------------------------------------------------------------- |
| `FIGMA_FIG_FILES` / `--fig-files`         | `~/Downloads` | Comma-separated `.fig` files or folders (scanned one level deep) to serve reads from. |
| `IMAGE_DIR` / `--image-dir`               | server cwd    | Where `download_figma_images` may write.                                              |
| `OUTPUT_FORMAT` / `--format`              | `tree`        | `tree`, `yaml` or `json`.                                                             |
| `FRAMELINK_PLUGIN_PORT` / `--plugin-port` | `38450`       | Port for the Bridge plugin; `0` disables it.                                          |
| `FIGMA_API_KEY` / `--figma-api-key`       | unset         | Optional REST fallback. Spends the seat's API quota.                                  |
| `FRAMELINK_CACHE_TTL` / `--cache-ttl`     | off           | Minutes to cache REST responses on disk.                                              |
| `FRAMELINK_TELEMETRY`                     | off           | `on` sends anonymous usage to the upstream Framelink analytics project. Leave it off. |

### Command line

```bash
node dist/bin.js fetch "https://www.figma.com/design/<fileKey>/...?node-id=21-40"
```

prints the same output an agent receives, read from the saved copy.

## Optional sources

### Bridge plugin (live file, Figma Desktop)

Reads the open file through the Plugin API instead of a saved copy, so edits show up without
saving again. Plugins only run where you can edit or in Dev Mode.

1. In Figma Desktop: **Plugins → Development → Import plugin from manifest…** and pick
   `figma-plugin/bridge/manifest.json`.
2. Open the design and run **Plugins → Development → Framelink Bridge**; keep its window open.

The server listens on `127.0.0.1:38450`. Only the plugin's sandboxed iframe and local processes
holding the hub's token (`~/.cache/framelink-mcp/bridge-38450.token`) may connect.

### REST API

With `FIGMA_API_KEY` set, a link with no saved copy is read through Figma's REST API. Viewer and
Collaborator seats get a handful of reads per month; `FRAMELINK_CACHE_TTL` caches responses, and
token names need the variables export in `figma-plugin/export-variables` (`FIGMA_VARIABLES_FILE`).

## Limits

- **The `.fig` format is Figma's internal one**, not a public API. Each file carries its own schema,
  so most format changes still decode, but field meanings can shift between Figma versions; the
  REST API remains available as a fallback.
- **Saving a copy needs the file's copy permission.** View access is enough unless the owner has
  disabled copying for viewers.
- **No full-frame renders.** Icons export as SVG; a PNG of a whole frame (text, shadows, photos)
  needs Figma's renderer — export it from Figma, or use the Bridge plugin or the REST API.

## Development

```bash
pnpm test          # Vitest
pnpm type-check
pnpm lint
pnpm build
```

Architecture and contribution notes are in [`CLAUDE.md`](CLAUDE.md).

## Credits

FigLocal started as a fork of [Framelink MCP for Figma](https://github.com/GLips/Figma-Context-MCP)
by Graham Lipsman, whose extractor pipeline it still builds on. Released under the MIT License —
see [`LICENSE`](LICENSE).
