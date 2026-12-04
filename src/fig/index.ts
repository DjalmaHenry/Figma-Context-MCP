import { readFigArchive } from "./read.js";
import { FigScene, type View } from "./scene.js";
import { newRestContext, RestConverter, type VariablesExport } from "./to-rest.js";
import { renderSvg } from "./svg.js";

export type FigImage = { bytes: Uint8Array; mime: string } | null;

/**
 * A .fig file opened for design reads. Answers in the shapes the plugin bridge
 * answers in — REST responses plus the variables they reference — so the
 * service treats both local sources alike.
 */
export class FigDocument {
  private readonly scene: FigScene;

  constructor(bytes: Uint8Array) {
    this.scene = new FigScene(readFigArchive(bytes));
  }

  get fileKey(): string | undefined {
    return this.scene.fileKey;
  }

  get fileName(): string {
    return this.scene.fileName;
  }

  get exportedAt(): string | undefined {
    return this.scene.exportedAt;
  }

  getNodes(ids: string[], depth: number | null) {
    const ctx = newRestContext();
    const converter = new RestConverter(this.scene, ctx);
    const nodes: Record<string, unknown> = {};
    for (const id of ids) {
      const view = this.scene.view(id);
      nodes[id] = view ? { document: converter.convert(view, depth) } : null;
    }
    // Each entry carries the whole context, as the REST response does per node.
    for (const entry of Object.values(nodes) as Array<Record<string, unknown> | null>) {
      if (!entry) continue;
      entry.components = ctx.components;
      entry.componentSets = ctx.componentSets;
      entry.styles = ctx.styles;
    }
    return {
      name: this.scene.fileName,
      lastModified: this.scene.exportedAt ?? new Date(0).toISOString(),
      nodes,
      variables: converter.variables() satisfies VariablesExport,
    };
  }

  /** Page names in file order, as the user sees them in Figma's sidebar. */
  get pageNames(): string[] {
    return this.scene.pages().map((page) => String(page.name ?? ""));
  }

  getFile(depth: number | null) {
    const ctx = newRestContext();
    const converter = new RestConverter(this.scene, ctx);
    const next = depth === null ? null : depth - 1;
    const pages = this.scene
      .pages()
      .map((page) =>
        converter.convert(this.scene.view(`${page.guid.sessionID}:${page.guid.localID}`)!, next),
      );
    return {
      name: this.scene.fileName,
      lastModified: this.scene.exportedAt ?? new Date(0).toISOString(),
      document: { id: "0:0", name: "Document", type: "DOCUMENT", children: pages },
      components: ctx.components,
      componentSets: ctx.componentSets,
      styles: ctx.styles,
      variables: converter.variables(),
    };
  }

  /** An image fill's original bytes, by REST `imageRef` (the image hash). */
  imageFill(imageRef: string): FigImage {
    const bytes = this.scene.images.get(imageRef);
    return bytes ? { bytes, mime: sniff(bytes) } : null;
  }

  /** A node rendered as SVG from its stored geometry; null when it can't be drawn that way. */
  nodeSvg(nodeId: string): FigImage {
    const view = this.scene.view(nodeId);
    if (!view) return null;
    const converter = new RestConverter(this.scene, newRestContext());
    const svg = renderSvg(view, {
      children: (v: View) => this.scene.children(v),
      blob: (index) => this.scene.blobs[index],
      fills: (v) => converter.paintsOf(v, "fillPaints"),
      strokes: (v) => converter.paintsOf(v, "strokePaints"),
    });
    return svg ? { bytes: new TextEncoder().encode(svg), mime: "image/svg+xml" } : null;
  }
}

function sniff(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return "image/webp";
  }
  return "image/png";
}
