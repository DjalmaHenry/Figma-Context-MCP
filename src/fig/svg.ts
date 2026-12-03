import type { KiwiNode } from "./read.js";
import { multiply, type Matrix, type View } from "./scene.js";

/**
 * Vector export from the geometry a .fig stores. Every shape carries its
 * outline already flattened by Figma — `fillGeometry` for the fill area and
 * `strokeGeometry` for the stroke outline — as path-command blobs, so an icon
 * renders to SVG without reimplementing Figma's vector networks or boolean ops.
 *
 * Covers what icons and simple vector art use: solid and linear-gradient
 * paints, opacity, visibility. Text is not drawn (glyph outlines would need the
 * font files) and neither are effects or image fills; a node whose look depends
 * on those must be exported as PNG through the REST API or the plugin.
 */
export type SvgSource = {
  children(view: View): View[];
  blob(index: number): Uint8Array | undefined;
  fills(view: View): KiwiNode[];
  strokes(view: View): KiwiNode[];
};

export function renderSvg(root: View, source: SvgSource): string | undefined {
  const width = root.k.size?.x ?? 0;
  const height = root.k.size?.y ?? 0;
  if (!width && !height) return undefined;
  const toRoot = invert(root.world);
  const defs: string[] = [];
  const body: string[] = [];

  const visit = (view: View, isRoot: boolean) => {
    if (!isRoot && view.k.visible === false) return;
    const local = multiply(toRoot, view.world);
    const transform = isIdentity(local) ? "" : ` transform="matrix(${local.map(num).join(" ")})"`;
    const opacity = typeof view.k.opacity === "number" && view.k.opacity < 1 ? view.k.opacity : 1;
    const parts: string[] = [];

    for (const geometry of view.k.fillGeometry ?? []) {
      const d = pathData(source.blob(geometry.commandsBlob));
      if (!d) continue;
      for (const paint of source.fills(view)) {
        const fill = paintAttr(paint, defs);
        if (fill) parts.push(`<path d="${d}" fill-rule="${rule(geometry)}"${fill}/>`);
      }
    }
    const strokes: string[] = [];
    for (const geometry of view.k.strokeGeometry ?? []) {
      const d = pathData(source.blob(geometry.commandsBlob));
      if (!d) continue;
      for (const paint of source.strokes(view)) {
        const fill = paintAttr(paint, defs);
        if (fill) strokes.push(`<path d="${d}" fill-rule="nonzero"${fill}/>`);
      }
    }
    if (strokes.length) parts.push(alignStroke(view.k, strokes.join(""), source, defs));
    if (parts.length) {
      const group = opacity < 1 ? ` opacity="${num(opacity)}"` : "";
      body.push(`<g${transform}${group}>${parts.join("")}</g>`);
    }
    for (const child of source.children(view)) visit(child, false);
  };
  visit(root, true);

  const defsBlock = defs.length ? `<defs>${defs.join("")}</defs>` : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${num(width)}" height="${num(height)}" ` +
    `viewBox="0 0 ${num(width)} ${num(height)}" fill="none">${defsBlock}${body.join("")}</svg>`
  );
}

/**
 * `strokeGeometry` is the outline of a stroke centred on the path, twice the
 * stroke weight wide whatever the alignment: Figma clips it at draw time. An
 * INSIDE stroke keeps the half within the fill area, an OUTSIDE one the half
 * beyond it. Drawn unclipped, a 2px inside border renders 4px wide and spills
 * past the node's bounds.
 */
function alignStroke(k: KiwiNode, strokes: string, source: SvgSource, defs: string[]): string {
  const align = k.strokeAlign;
  if (align !== "INSIDE" && align !== "OUTSIDE") return strokes;
  const area = (k.fillGeometry ?? [])
    .map((g: KiwiNode) => {
      const d = pathData(source.blob(g.commandsBlob));
      return d ? `<path d="${d}" fill-rule="${rule(g)}"` : "";
    })
    .filter(Boolean);
  // No fill area stored (an open path): nothing to clip against.
  if (!area.length) return strokes;
  const id = `s${defs.length}`;
  if (align === "INSIDE") {
    defs.push(`<clipPath id="${id}">${area.map((p: string) => `${p}/>`).join("")}</clipPath>`);
    return `<g clip-path="url(#${id})">${strokes}</g>`;
  }
  const w = (k.size?.x ?? 0) + 2 * (k.strokeWeight ?? 0) + 2;
  const h = (k.size?.y ?? 0) + 2 * (k.strokeWeight ?? 0) + 2;
  const pad = (k.strokeWeight ?? 0) + 1;
  defs.push(
    `<mask id="${id}" maskUnits="userSpaceOnUse" x="${num(-pad)}" y="${num(-pad)}" width="${num(w)}" height="${num(h)}">` +
      `<rect x="${num(-pad)}" y="${num(-pad)}" width="${num(w)}" height="${num(h)}" fill="#fff"/>` +
      area.map((p: string) => `${p} fill="#000"/>`).join("") +
      `</mask>`,
  );
  return `<g mask="url(#${id})">${strokes}</g>`;
}

function rule(geometry: KiwiNode): string {
  return geometry.windingRule === "ODD" || geometry.windingRule === "EVENODD"
    ? "evenodd"
    : "nonzero";
}

function paintAttr(paint: KiwiNode, defs: string[]): string | undefined {
  if (paint.visible === false) return undefined;
  const opacity = typeof paint.opacity === "number" ? paint.opacity : 1;
  if (paint.type === "SOLID") {
    const c = paint.color ?? {};
    const alpha = (c.a ?? 1) * opacity;
    if (alpha <= 0) return undefined;
    const opacityAttr = alpha < 1 ? ` fill-opacity="${num(alpha)}"` : "";
    return ` fill="${hexColor(c)}"${opacityAttr}`;
  }
  if (paint.type === "GRADIENT_LINEAR" && paint.stops?.length) {
    const id = `g${defs.length}`;
    const stops = paint.stops
      .map(
        (s: KiwiNode) =>
          `<stop offset="${num(s.position)}" stop-color="${hexColor(s.color)}" stop-opacity="${num((s.color?.a ?? 1) * opacity)}"/>`,
      )
      .join("");
    // Gradient space → node space: the inverse of the stored transform.
    const t = paint.transform;
    const m = t
      ? invert([t.m00, t.m10, t.m01, t.m11, t.m02, t.m12])
      : ([1, 0, 0, 1, 0, 0] as Matrix);
    defs.push(
      `<linearGradient id="${id}" gradientUnits="objectBoundingBox" x1="0" y1="0.5" x2="1" y2="0.5" gradientTransform="matrix(${m.map(num).join(" ")})">${stops}</linearGradient>`,
    );
    return ` fill="url(#${id})"`;
  }
  return undefined;
}

/** Figma's path blob: a command byte, then little-endian float32 coordinates. */
export function pathData(blob: Uint8Array | undefined): string | undefined {
  if (!blob?.length) return undefined;
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: string[] = [];
  let i = 0;
  const read = (count: number) => {
    const values: string[] = [];
    for (let n = 0; n < count; n++, i += 4) values.push(num(view.getFloat32(i, true)));
    return values.join(" ");
  };
  while (i < blob.length) {
    const command = blob[i++];
    if (command === 0) out.push("Z");
    else if (command === 1) out.push(`M${read(2)}`);
    else if (command === 2) out.push(`L${read(2)}`);
    else if (command === 3) out.push(`Q${read(4)}`);
    else if (command === 4) out.push(`C${read(6)}`);
    else return undefined; // unknown command: the blob is not path data
  }
  return out.join("");
}

function invert([a, b, c, d, e, f]: Matrix): Matrix {
  const det = a * d - b * c;
  if (!det) return [1, 0, 0, 1, 0, 0];
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

function isIdentity(m: Matrix): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

function hexColor(c: KiwiNode | undefined): string {
  const to = (v: number | undefined) =>
    Math.round((v ?? 0) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${to(c?.r)}${to(c?.g)}${to(c?.b)}`.toUpperCase();
}

function num(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}
