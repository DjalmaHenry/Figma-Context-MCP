import type { KiwiNode } from "./read.js";
import { FigScene, guidId, type Matrix, type View } from "./scene.js";

/**
 * Converts .fig views into the shapes of Figma's REST responses
 * (GET /files/:key and GET /files/:key/nodes), so the extractors run on them
 * unchanged — the same contract the Framelink Bridge plugin meets. Anything a
 * REST payload carries that the extractors never read (render bounds, prototype
 * metadata the file doesn't have, exposed-instance bookkeeping) is left out.
 *
 * Validated field by field against REST responses for the same frames.
 */

type Rest = Record<string, unknown>;
type Alias = { type: "VARIABLE_ALIAS"; id: string };

export type RestContext = {
  components: Record<string, Rest>;
  componentSets: Record<string, Rest>;
  styles: Record<string, Rest>;
  variableIds: Set<string>;
};

export type VariablesExport = {
  collections: Rest[];
  variables: Rest[];
};

export function newRestContext(): RestContext {
  return { components: {}, componentSets: {}, styles: {}, variableIds: new Set() };
}

const TYPE_NAMES: Record<string, string> = {
  SYMBOL: "COMPONENT",
  ROUNDED_RECTANGLE: "RECTANGLE",
  BRUSH: "VECTOR",
};

const CONSTRAINT_H: Record<string, string> = {
  MIN: "LEFT",
  MAX: "RIGHT",
  CENTER: "CENTER",
  STRETCH: "LEFT_RIGHT",
  SCALE: "SCALE",
};
const CONSTRAINT_V: Record<string, string> = {
  MIN: "TOP",
  MAX: "BOTTOM",
  CENTER: "CENTER",
  STRETCH: "TOP_BOTTOM",
  SCALE: "SCALE",
};

// variableField → where REST puts the binding.
// A text field binds per segment in REST, hence the array marker.
const VARIABLE_FIELDS: Record<string, { rest: string; array?: boolean }> = {
  FONT_FAMILY: { rest: "fontFamily", array: true },
  FONT_SIZE: { rest: "fontSize", array: true },
  FONT_STYLE: { rest: "fontStyle", array: true },
  FONT_WEIGHT: { rest: "fontWeight", array: true },
  LETTER_SPACING: { rest: "letterSpacing", array: true },
  LINE_HEIGHT: { rest: "lineHeight", array: true },
  PARAGRAPH_SPACING: { rest: "paragraphSpacing", array: true },
  PARAGRAPH_INDENT: { rest: "paragraphIndent", array: true },
  STACK_SPACING: { rest: "itemSpacing" },
  STACK_COUNTER_SPACING: { rest: "counterAxisSpacing" },
  STACK_PADDING_LEFT: { rest: "paddingLeft" },
  STACK_PADDING_RIGHT: { rest: "paddingRight" },
  STACK_PADDING_TOP: { rest: "paddingTop" },
  STACK_PADDING_BOTTOM: { rest: "paddingBottom" },
  RECTANGLE_TOP_LEFT_CORNER_RADIUS: {
    rest: "rectangleCornerRadii.RECTANGLE_TOP_LEFT_CORNER_RADIUS",
  },
  RECTANGLE_TOP_RIGHT_CORNER_RADIUS: {
    rest: "rectangleCornerRadii.RECTANGLE_TOP_RIGHT_CORNER_RADIUS",
  },
  RECTANGLE_BOTTOM_LEFT_CORNER_RADIUS: {
    rest: "rectangleCornerRadii.RECTANGLE_BOTTOM_LEFT_CORNER_RADIUS",
  },
  RECTANGLE_BOTTOM_RIGHT_CORNER_RADIUS: {
    rest: "rectangleCornerRadii.RECTANGLE_BOTTOM_RIGHT_CORNER_RADIUS",
  },
  CORNER_RADIUS: { rest: "cornerRadius" },
  BORDER_TOP_WEIGHT: {
    rest: "individualStrokeWeights.BORDER_TOP_WEIGHT",
  },
  BORDER_RIGHT_WEIGHT: {
    rest: "individualStrokeWeights.BORDER_RIGHT_WEIGHT",
  },
  BORDER_BOTTOM_WEIGHT: {
    rest: "individualStrokeWeights.BORDER_BOTTOM_WEIGHT",
  },
  BORDER_LEFT_WEIGHT: {
    rest: "individualStrokeWeights.BORDER_LEFT_WEIGHT",
  },
  STROKE_WEIGHT: { rest: "strokeWeight" },
  WIDTH: { rest: "size.x" },
  HEIGHT: { rest: "size.y" },
  MIN_WIDTH: { rest: "minWidth" },
  MAX_WIDTH: { rest: "maxWidth" },
  MIN_HEIGHT: { rest: "minHeight" },
  MAX_HEIGHT: { rest: "maxHeight" },
  OPACITY: { rest: "opacity" },
  VISIBLE: { rest: "visible" },
  TEXT_DATA: { rest: "characters" },
};

const TEXT_STYLE_FIELDS = [
  "fontName",
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "textCase",
  "textDecoration",
  "paragraphSpacing",
  "paragraphIndent",
  "fontVariations",
];

export class RestConverter {
  constructor(
    private readonly scene: FigScene,
    private readonly ctx: RestContext,
  ) {}

  convert(view: View, depth: number | null, parent?: View): Rest {
    const k = this.effective(view);
    const type = this.restType(k);
    const out: Rest = { id: view.id, name: k.name ?? "", type };
    if (k.visible === false) out.visible = false;

    if (type === "CANVAS") {
      if (k.backgroundColor) out.backgroundColor = k.backgroundColor;
    } else if (type !== "DOCUMENT") {
      this.geometry(k, view.world, out);
      this.layout(k, out, parent?.k);
      this.visuals(k, out, view.scale);
      this.styles(k, out);
      this.bindings(k, out);
      this.component(view, k, out);
      if (k.type === "TEXT") this.text(k, out);
      const modes = this.explicitModes(k);
      if (modes) out.explicitVariableModes = modes;
    }

    if (depth === null || depth > 0) {
      const next = depth === null ? null : depth - 1;
      out.children = this.scene.children(view).map((child) => this.convert(child, next, view));
    }
    return out;
  }

  private restType(k: KiwiNode): string {
    if (k.type === "FRAME" && k.isStateGroup) return "COMPONENT_SET";
    if (k.type === "FRAME" && k.resizeToFit) return "GROUP";
    return TYPE_NAMES[k.type] ?? k.type;
  }

  // ---------------------------------------------------------------- variables

  /**
   * The node's fields with its text style applied. A text node keeps its own
   * copy of the style's fields, and that copy can lag behind the style (Figma
   * refreshes it lazily); the style is what renders.
   *
   * Paint colors bound to a variable are resolved in the node's modes: an
   * override stores the paint with a placeholder color (black) next to the
   * binding, and the color that renders is the variable's.
   *
   * Numeric fields bound to a variable are NOT recomputed: the file stores each
   * as Figma last laid it out, which is what REST reports too. Checked against
   * REST on a real file: a corner bound to a token valued 8 renders (and is
   * reported) as 999 — resolving the token would have been the wrong answer.
   * The binding still travels in `boundVariables`.
   */
  private effective(view: View): KiwiNode {
    const k: KiwiNode = { ...view.k };
    const textStyle = this.textStyleNode(k);
    if (textStyle) {
      for (const field of TEXT_STYLE_FIELDS) {
        if (textStyle[field] !== undefined) k[field] = textStyle[field];
      }
    }
    k.fillPaints = this.paintsOf(view, "fillPaints");
    k.strokePaints = this.paintsOf(view, "strokePaints");
    return k;
  }

  /** A node's fills or strokes as they render: style applied, bound colors resolved. */
  paintsOf(view: View, key: "fillPaints" | "strokePaints"): KiwiNode[] {
    const k = view.k;
    const style = this.styleNode(key === "fillPaints" ? k.styleIdForFill : k.styleIdForStrokeFill);
    const paints: KiwiNode[] = style?.fillPaints ?? k[key] ?? [];
    return paints.map((paint) => {
      const alias = paint.colorVar?.value?.alias?.guid;
      const color = alias ? this.variableValue(guidId(alias), view.modes) : undefined;
      return color && typeof color === "object" ? { ...paint, color } : paint;
    });
  }

  /** A variable's value in the given modes, following aliases to a literal. */
  private variableValue(id: string, modes: Map<string, string>, seen = new Set<string>()): unknown {
    if (seen.has(id)) return undefined;
    seen.add(id);
    const variable = this.scene.node(id);
    if (variable?.type !== "VARIABLE") return undefined;
    const setId = guidId(variable.variableSetID?.guid);
    const defaultMode = guidId(this.scene.node(setId)?.variableSetModes?.[0]?.id);
    const entries: KiwiNode[] = variable.variableDataValues?.entries ?? [];
    const modeId = modes.get(setId) ?? defaultMode;
    const entry =
      entries.find((e) => guidId(e.modeID) === modeId) ??
      entries.find((e) => guidId(e.modeID) === defaultMode);
    const value = entry?.variableData?.value;
    if (value?.alias?.guid) return this.variableValue(guidId(value.alias.guid), modes, seen);
    return value ? literalOf(value) : undefined;
  }

  private bindings(k: KiwiNode, out: Rest): void {
    const bound: Rest = {};
    const textStyle = this.textStyleNode(k);
    const entries = [
      ...(textStyle?.variableConsumptionMap?.entries ?? []),
      ...(k.variableConsumptionMap?.entries ?? []),
    ];
    for (const entry of entries) {
      const field = VARIABLE_FIELDS[entry.variableField];
      const aliasGuid = entry.variableData?.value?.alias?.guid;
      if (!field || !aliasGuid) continue;
      const alias = this.alias(guidId(aliasGuid));
      const [head, tail] = field.rest.split(".");
      if (tail) {
        const group = (bound[head] ??= {}) as Rest;
        group[tail] = alias;
      } else if (field.array) {
        const list = (bound[head] ??= []) as Alias[];
        if (!list.some((a) => a.id === alias.id)) list.push(alias);
      } else {
        bound[head] = alias;
      }
    }
    const fills = paintAliases(k.fillPaints, (id) => this.alias(id));
    if (fills.length) bound.fills = fills;
    const strokes = paintAliases(k.strokePaints, (id) => this.alias(id));
    if (strokes.length) bound.strokes = strokes;
    if (Object.keys(bound).length) out.boundVariables = bound;
  }

  private alias(guid: string): Alias {
    const id = `VariableID:${guid}`;
    this.ctx.variableIds.add(guid);
    return { type: "VARIABLE_ALIAS", id };
  }

  private explicitModes(k: KiwiNode): Record<string, string> | undefined {
    const entries: KiwiNode[] = k.variableModeBySetMap?.entries ?? [];
    if (!entries.length) return undefined;
    return Object.fromEntries(
      entries.map((e) => [
        `VariableCollectionId:${guidId(e.variableSetID?.guid)}`,
        guidId(e.variableModeID),
      ]),
    );
  }

  // ---------------------------------------------------------------- geometry & layout

  private geometry(k: KiwiNode, world: Matrix, out: Rest): void {
    const w = k.size?.x ?? 0;
    const h = k.size?.y ?? 0;
    const corners = [
      [0, 0],
      [w, 0],
      [0, h],
      [w, h],
    ].map(([x, y]) => [
      world[0] * x + world[2] * y + world[4],
      world[1] * x + world[3] * y + world[5],
    ]);
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const box = {
      x: round(Math.min(...xs)),
      y: round(Math.min(...ys)),
      width: round(Math.max(...xs) - Math.min(...xs)),
      height: round(Math.max(...ys) - Math.min(...ys)),
    };
    out.absoluteBoundingBox = box;
    const t = k.transform;
    if (t) {
      const rotation = Math.atan2(-t.m10, t.m00);
      if (Math.abs(rotation) > 1e-6) out.rotation = rotation;
    }
    if (k.proportionsConstrained) out.preserveRatio = true;
  }

  private layout(k: KiwiNode, out: Rest, parent: KiwiNode | undefined): void {
    const autoLayout =
      k.stackMode === "HORIZONTAL" || k.stackMode === "VERTICAL" || k.stackMode === "GRID";
    if (autoLayout) {
      out.layoutMode = k.stackMode;
      // REST states only FIXED; an omitted sizing mode means AUTO (hug). A
      // hidden node takes no part in layout, and REST reports it as fixed.
      const hidden = k.visible === false;
      if (hidden || !primaryHugs(k)) out.primaryAxisSizingMode = "FIXED";
      if (hidden || !hugs(k.stackCounterSizing)) out.counterAxisSizingMode = "FIXED";
      if (k.stackPrimaryAlignItems && k.stackPrimaryAlignItems !== "MIN") {
        out.primaryAxisAlignItems = k.stackPrimaryAlignItems;
      }
      if (k.stackCounterAlignItems && k.stackCounterAlignItems !== "MIN") {
        out.counterAxisAlignItems = k.stackCounterAlignItems;
      }
      if (k.stackSpacing) out.itemSpacing = k.stackSpacing;
      // Despite the names, these are the four sides: horizontal = left,
      // vertical = top. An absent side is 0.
      if (k.stackHorizontalPadding) out.paddingLeft = k.stackHorizontalPadding;
      if (k.stackPaddingRight) out.paddingRight = k.stackPaddingRight;
      if (k.stackVerticalPadding) out.paddingTop = k.stackVerticalPadding;
      if (k.stackPaddingBottom) out.paddingBottom = k.stackPaddingBottom;
      out.layoutWrap = k.stackWrap === "WRAP" ? "WRAP" : "NO_WRAP";
      if (k.stackWrap === "WRAP" && k.stackCounterSpacing) {
        out.counterAxisSpacing = k.stackCounterSpacing;
      }
      if (k.stackCounterAlignContent && k.stackCounterAlignContent !== "AUTO") {
        out.counterAxisAlignContent = k.stackCounterAlignContent;
      }
      out.strokesIncludedInLayout = !!k.bordersTakeSpace;
      if (k.stackReverseZIndex) out.itemReverseZIndex = true;
    }
    if (isContainer(k)) out.clipsContent = !k.frameMaskDisabled;

    const parentAuto =
      parent && (parent.stackMode === "HORIZONTAL" || parent.stackMode === "VERTICAL");
    const absolute = k.stackPositioning === "ABSOLUTE";
    if (parentAuto) {
      out.layoutAlign = k.stackChildAlignSelf === "STRETCH" ? "STRETCH" : "INHERIT";
      out.layoutGrow = k.stackChildPrimaryGrow ?? 0;
      if (absolute) out.layoutPositioning = "ABSOLUTE";
    }
    if (SIZED_TYPES.has(k.type)) {
      out.layoutSizingHorizontal = this.sizing(
        k,
        "x",
        parentAuto && !absolute ? parent : undefined,
      );
      out.layoutSizingVertical = this.sizing(k, "y", parentAuto && !absolute ? parent : undefined);
    }

    const min = k.minSize?.value;
    const max = k.maxSize?.value;
    if (isNum(min?.x) && min.x > 0) out.minWidth = min.x;
    if (isNum(min?.y) && min.y > 0) out.minHeight = min.y;
    if (isNum(max?.x)) out.maxWidth = max.x;
    if (isNum(max?.y)) out.maxHeight = max.y;

    out.constraints = {
      horizontal: CONSTRAINT_H[k.horizontalConstraint ?? "MIN"] ?? "LEFT",
      vertical: CONSTRAINT_V[k.verticalConstraint ?? "MIN"] ?? "TOP",
    };
    if (k.scrollBehavior === "FIXED_WHEN_CHILD_OF_SCROLLING_FRAME") out.scrollBehavior = "FIXED";
    else if (k.scrollBehavior === "STICKY_SCROLLS") out.scrollBehavior = "STICKY_SCROLLS";
    else out.scrollBehavior = "SCROLLS";
    if (k.scrollDirection && k.scrollDirection !== "NONE")
      out.overflowDirection = `${k.scrollDirection}_SCROLLING`;
  }

  private sizing(k: KiwiNode, axis: "x" | "y", parent: KiwiNode | undefined): string {
    if (k.visible === false) return "FIXED";
    if (parent) {
      const primary = parent.stackMode === "HORIZONTAL" ? "x" : "y";
      if (axis === primary && k.stackChildPrimaryGrow === 1) return "FILL";
      if (axis !== primary && k.stackChildAlignSelf === "STRETCH") return "FILL";
    }
    if (k.stackMode === "HORIZONTAL" || k.stackMode === "VERTICAL") {
      const primary = k.stackMode === "HORIZONTAL" ? "x" : "y";
      if (axis === primary ? primaryHugs(k) : hugs(k.stackCounterSizing)) return "HUG";
    }
    if (k.type === "TEXT") {
      if (k.textAutoResize === "WIDTH_AND_HEIGHT") return "HUG";
      if (k.textAutoResize === "HEIGHT" && axis === "y") return "HUG";
    }
    return "FIXED";
  }

  // ---------------------------------------------------------------- visuals

  private visuals(k: KiwiNode, out: Rest, scale: number): void {
    if (isNum(k.opacity) && k.opacity !== 1) out.opacity = k.opacity;
    out.blendMode = k.blendMode ?? "PASS_THROUGH";
    if (k.mask) out.isMask = true;

    out.fills = k.fillPaints.map((p: KiwiNode) => this.paint(p));
    out.strokes = k.strokePaints.map((p: KiwiNode) => this.paint(p));
    // Inside an instance scaled as a whole, strokes scale with it.
    out.strokeWeight = (k.strokeWeight ?? 0) * scale;
    out.strokeAlign = k.strokeAlign ?? "INSIDE";
    const sides = {
      top: k.borderTopWeight ?? 0,
      right: k.borderRightWeight ?? 0,
      bottom: k.borderBottomWeight ?? 0,
      left: k.borderLeftWeight ?? 0,
    };
    // Four equal sides are a plain stroke weight; REST reports sides only when
    // they differ, and then keeps the node's own weight beside them.
    if (k.borderStrokeWeightsIndependent) {
      const equal =
        sides.top === sides.right && sides.right === sides.bottom && sides.bottom === sides.left;
      if (equal) out.strokeWeight = sides.top * scale;
      else out.individualStrokeWeights = sides;
    }
    if (k.dashPattern?.length) out.strokeDashes = [...k.dashPattern];

    if (k.rectangleCornerRadiiIndependent) {
      const radii = [
        k.rectangleTopLeftCornerRadius ?? 0,
        k.rectangleTopRightCornerRadius ?? 0,
        k.rectangleBottomRightCornerRadius ?? 0,
        k.rectangleBottomLeftCornerRadius ?? 0,
      ];
      if (radii.every((r) => r === radii[0])) {
        if (radii[0]) out.cornerRadius = radii[0];
      } else {
        out.rectangleCornerRadii = radii;
      }
    } else if (k.cornerRadius) {
      out.cornerRadius = k.cornerRadius;
    }
    if (k.cornerSmoothing) out.cornerSmoothing = k.cornerSmoothing;

    const effectStyle = this.styleNode(k.styleIdForEffect);
    const effects = (effectStyle?.effects ?? k.effects ?? [])
      .filter((e: KiwiNode) => EFFECT_TYPES.has(e.type))
      .map(effect);
    out.effects = effects;
  }

  private paint(p: KiwiNode): Rest {
    const out: Rest = { type: p.type, blendMode: p.blendMode ?? "NORMAL" };
    if (p.visible === false) out.visible = false;
    if (isNum(p.opacity) && p.opacity !== 1) out.opacity = p.opacity;
    const alias = p.colorVar?.value?.alias?.guid;
    if (alias) out.boundVariables = { color: this.alias(guidId(alias)) };
    if (p.type === "SOLID") {
      out.color = rgba(p.color);
    } else if (p.type?.startsWith("GRADIENT_")) {
      out.gradientStops = (p.stops ?? []).map((s: KiwiNode) => ({
        position: s.position,
        color: rgba(s.color),
      }));
      out.gradientHandlePositions = gradientHandles(p.transform);
    } else if (p.type === "IMAGE") {
      out.imageRef = hex(p.image?.hash);
      const mode = p.imageScaleMode ?? "FILL";
      out.scaleMode = mode;
      if (mode === "STRETCH" && p.transform) {
        const t = p.transform;
        out.imageTransform = [
          [t.m00, t.m01, t.m02],
          [t.m10, t.m11, t.m12],
        ];
      }
      if (mode === "TILE" && isNum(p.scale)) out.scalingFactor = p.scale;
      if (p.rotation) out.rotation = p.rotation;
    }
    return out;
  }

  // ---------------------------------------------------------------- styles

  private styleNode(ref: KiwiNode | undefined): KiwiNode | undefined {
    const id = guidId(ref?.guid);
    return id ? this.scene.node(id) : undefined;
  }

  private textStyleNode(k: KiwiNode): KiwiNode | undefined {
    return k.type === "TEXT" ? this.styleNode(k.styleIdForText) : undefined;
  }

  private styles(k: KiwiNode, out: Rest): void {
    const refs: Record<string, KiwiNode | undefined> = {
      fill: k.styleIdForFill,
      stroke: k.styleIdForStrokeFill,
      effect: k.styleIdForEffect,
      text: k.type === "TEXT" ? k.styleIdForText : undefined,
      grid: k.styleIdForGrid,
    };
    const styles: Record<string, string> = {};
    for (const [kind, ref] of Object.entries(refs)) {
      const style = this.styleNode(ref);
      if (!style) continue;
      const id = guidId(style.guid);
      styles[kind] = id;
      this.ctx.styles[id] ??= {
        ...(style.key ? { key: style.key } : {}),
        name: style.name,
        styleType: style.styleType ?? kind.toUpperCase(),
        remote: false,
        description: style.styleDescription ?? "",
      };
    }
    if (Object.keys(styles).length) out.styles = styles;
  }

  // ---------------------------------------------------------------- text

  private text(k: KiwiNode, out: Rest): void {
    const textData = k.textData ?? {};
    const characters: string = textData.characters ?? "";
    out.characters = characters;
    const style = this.typeStyle(k);
    style.textAlignHorizontal = k.textAlignHorizontal ?? "LEFT";
    style.textAlignVertical = k.textAlignVertical ?? "TOP";
    style.textAutoResize = k.textAutoResize ?? "NONE";
    if (k.textTruncation === "ENDING") {
      style.textTruncation = "ENDING";
      if (k.maxLines) style.maxLines = k.maxLines;
    }
    out.style = style;

    const lines: KiwiNode[] = textData.lines ?? [];
    out.lineTypes = lines.map((l) =>
      l.lineType === "ORDERED_LIST"
        ? "ORDERED"
        : l.lineType === "UNORDERED_LIST"
          ? "UNORDERED"
          : "NONE",
    );
    out.lineIndentations = lines.map((l) => l.indentationLevel ?? 0);

    const ids: number[] = textData.characterStyleIDs ?? [];
    const table: Record<string, Rest> = {};
    for (const entry of textData.styleOverrideTable ?? []) {
      const merged: KiwiNode = { ...k };
      const entryStyle = this.styleNode(entry.styleIdForText);
      if (entryStyle)
        for (const f of TEXT_STYLE_FIELDS)
          if (entryStyle[f] !== undefined) merged[f] = entryStyle[f];
      for (const [key, value] of Object.entries(entry)) {
        if (key !== "styleID" && key !== "styleIdForText") merged[key] = value;
      }
      const segment = this.typeStyle(merged);
      const delta: Rest = {};
      for (const [key, value] of Object.entries(segment)) {
        if (JSON.stringify(value) !== JSON.stringify(style[key])) delta[key] = value;
      }
      if (entry.fillPaints) delta.fills = entry.fillPaints.map((p: KiwiNode) => this.paint(p));
      if (Object.keys(delta).length) table[String(entry.styleID)] = delta;
    }
    const used = ids.some((id) => table[String(id)]);
    out.characterStyleOverrides = used ? ids.map((id) => (table[String(id)] ? id : 0)) : [];
    out.styleOverrideTable = used ? table : {};
  }

  private typeStyle(k: KiwiNode): Rest {
    const style: Rest = {};
    const font = k.fontName ?? {};
    const fontSize: number = k.fontSize ?? 12;
    if (font.family) style.fontFamily = font.family;
    if (font.postscript) style.fontPostScriptName = font.postscript;
    if (font.style) {
      style.fontStyle = font.style;
      if (/italic|oblique/i.test(font.style)) style.italic = true;
    }
    style.fontWeight = this.fontWeight(k, font);
    style.fontSize = fontSize;

    const lh = k.lineHeight;
    const intrinsic = fontSize * this.fontLineHeight(k, font);
    if (!lh || (lh.units === "PERCENT" && lh.value === 100)) {
      style.lineHeightUnit = "INTRINSIC_%";
      style.lineHeightPx = intrinsic;
      style.lineHeightPercent = 100;
    } else if (lh.units === "PIXELS") {
      style.lineHeightUnit = "PIXELS";
      style.lineHeightPx = lh.value;
    } else if (lh.units === "RAW") {
      style.lineHeightUnit = "FONT_SIZE_%";
      style.lineHeightPercentFontSize = lh.value * 100;
      style.lineHeightPx = lh.value * fontSize;
      style.lineHeightPercent = ((lh.value * fontSize) / intrinsic) * 100;
    } else {
      // PERCENT other than 100: a percentage of the font's own line height.
      style.lineHeightUnit = "INTRINSIC_%";
      style.lineHeightPercent = lh.value;
      style.lineHeightPx = (intrinsic * lh.value) / 100;
    }

    const ls = k.letterSpacing;
    style.letterSpacing = ls
      ? ls.units === "PERCENT"
        ? (ls.value / 100) * fontSize
        : ls.value
      : 0;
    if (k.textCase && k.textCase !== "ORIGINAL") style.textCase = k.textCase;
    if (k.textDecoration && k.textDecoration !== "NONE") style.textDecoration = k.textDecoration;
    if (k.paragraphSpacing) style.paragraphSpacing = k.paragraphSpacing;
    if (k.paragraphIndent) style.paragraphIndent = k.paragraphIndent;
    return style;
  }

  private fontMeta(k: KiwiNode, font: KiwiNode): KiwiNode | undefined {
    const metas: KiwiNode[] = k.derivedTextData?.fontMetaData ?? [];
    return (
      metas.find((m) => m.key?.family === font.family && m.key?.style === font.style) ??
      metas.find((m) => m.key?.family === font.family)
    );
  }

  private fontWeight(k: KiwiNode, font: KiwiNode): number {
    const meta = this.fontMeta(k, font);
    const weight = meta?.key?.style === font.style ? meta?.fontWeight : undefined;
    if (isNum(weight)) return weight;
    return weightFromStyle(font.style ?? "Regular");
  }

  private fontLineHeight(k: KiwiNode, font: KiwiNode): number {
    const lineHeight = this.fontMeta(k, font)?.fontLineHeight;
    return isNum(lineHeight) ? lineHeight : 1.2;
  }

  // ---------------------------------------------------------------- components

  private component(view: View, k: KiwiNode, out: Rest): void {
    if (k.type === "INSTANCE") {
      const main = this.scene.node(guidId(k.symbolData?.symbolID));
      if (main) {
        out.componentId = guidId(main.guid);
        this.registerComponent(main);
        const properties = this.instanceProperties(main, k);
        if (Object.keys(properties).length) out.componentProperties = properties;
      }
    }
    if (k.type === "SYMBOL") this.registerComponent(k);
    const restType = this.restType(k);
    if (restType === "COMPONENT_SET") this.registerSet(k);
    if (restType === "COMPONENT_SET" || (k.type === "SYMBOL" && !this.setOf(k))) {
      const definitions = this.propertyDefinitions(k);
      if (Object.keys(definitions).length) out.componentPropertyDefinitions = definitions;
    }
    const refs = this.propertyReferences(view, k);
    if (refs) out.componentPropertyReferences = refs;
  }

  private setOf(component: KiwiNode): KiwiNode | undefined {
    const parent = this.scene.parentOf(component);
    return parent?.isStateGroup ? parent : undefined;
  }

  private registerComponent(main: KiwiNode): void {
    const id = guidId(main.guid);
    if (this.ctx.components[id]) return;
    const set = this.setOf(main);
    // The publish key lives on Figma's servers; a saved file has it only for
    // components imported from a library. Omitted rather than faked.
    this.ctx.components[id] = {
      ...(main.componentKey ? { key: main.componentKey } : {}),
      name: main.name,
      description: main.symbolDescription ?? "",
      remote: false,
      ...(set ? { componentSetId: guidId(set.guid) } : {}),
      documentationLinks: [],
    };
    if (set) this.registerSet(set);
  }

  private registerSet(set: KiwiNode): void {
    const id = guidId(set.guid);
    this.ctx.componentSets[id] ??= {
      ...(set.componentKey ? { key: set.componentKey } : {}),
      name: set.name,
      description: set.symbolDescription ?? "",
      remote: false,
    };
  }

  /** A component's def by its local id, resolved to the set-level def it inherits. */
  private definition(main: KiwiNode, defId: string): KiwiNode | undefined {
    const own = (main.componentPropDefs ?? []).find((d: KiwiNode) => guidId(d.id) === defId);
    const set = this.setOf(main);
    const parentId = own?.parentPropDefId ? guidId(own.parentPropDefId) : own ? undefined : defId;
    if (parentId && set) {
      return (set.componentPropDefs ?? []).find((d: KiwiNode) => guidId(d.id) === parentId);
    }
    return own;
  }

  private propertyDefinitions(owner: KiwiNode): Rest {
    const out: Rest = {};
    for (const def of owner.componentPropDefs ?? []) {
      if (!def.name) continue;
      const type = PROP_TYPES[def.type] ?? def.type;
      const entry: Rest = { type, defaultValue: propValue(def.initialValue, type) };
      const preferred = def.preferredValues?.instanceSwapValues;
      if (preferred?.length) {
        entry.preferredValues = preferred.map((v: KiwiNode) => ({
          type: "COMPONENT",
          key: v.key ?? "",
        }));
      }
      out[`${def.name}#${guidId(def.id)}`] = entry;
    }
    if (owner.isStateGroup) {
      for (const axis of this.variantAxes(owner)) {
        out[axis.name] = {
          type: "VARIANT",
          defaultValue: axis.values[0],
          variantOptions: axis.values,
        };
      }
    }
    return out;
  }

  private variantAxes(set: KiwiNode): Array<{ name: string; values: string[] }> {
    const ordered: KiwiNode[] = set.stateGroupPropertyValueOrders ?? [];
    if (ordered.length) {
      return ordered.map((o) => ({ name: o.property, values: [...(o.values ?? [])] }));
    }
    const axes = new Map<string, string[]>();
    for (const variant of this.scene.childrenOf(set)) {
      for (const [name, value] of parseVariantName(variant.name ?? "")) {
        const values = axes.get(name) ?? [];
        if (!values.includes(value)) values.push(value);
        axes.set(name, values);
      }
    }
    return [...axes].map(([name, values]) => ({ name, values }));
  }

  private instanceProperties(main: KiwiNode, k: KiwiNode): Rest {
    const out: Rest = {};
    const assigned = new Map<string, KiwiNode>();
    for (const a of k.componentPropAssignments ?? []) assigned.set(guidId(a.defID), a);
    for (const own of main.componentPropDefs ?? []) {
      const defId = guidId(own.id);
      const def = this.definition(main, defId);
      if (!def?.name) continue;
      const type = PROP_TYPES[def.type] ?? def.type;
      const value = assigned.get(defId)?.value ?? def.initialValue;
      out[`${def.name}#${guidId(def.id)}`] = {
        type,
        value: propValue(value, type),
        ...(type === "INSTANCE_SWAP" ? { preferredValues: [] } : {}),
      };
    }
    if (this.setOf(main)) {
      for (const [name, value] of parseVariantName(main.name ?? "")) {
        out[name] = { type: "VARIANT", value, boundVariables: {} };
      }
    }
    return out;
  }

  private propertyReferences(view: View, k: KiwiNode): Record<string, string> | undefined {
    const refs: KiwiNode[] = k.componentPropRefs ?? [];
    if (!refs.length) return undefined;
    const owner = this.owningComponent(view);
    if (!owner) return undefined;
    const out: Record<string, string> = {};
    for (const ref of refs) {
      const def = this.definition(owner, guidId(ref.defID));
      if (!def?.name) continue;
      const field =
        ref.componentPropNodeField === "TEXT_DATA"
          ? "characters"
          : ref.componentPropNodeField === "VISIBLE"
            ? "visible"
            : ref.componentPropNodeField === "OVERRIDDEN_SYMBOL_ID"
              ? "mainComponent"
              : undefined;
      if (field) out[field] = `${def.name}#${guidId(def.id)}`;
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** The component whose properties a node's references point at: its nearest SYMBOL ancestor. */
  private owningComponent(view: View): KiwiNode | undefined {
    for (let at = this.scene.parentOf(view.placed); at; at = this.scene.parentOf(at)) {
      if (at.type === "SYMBOL") return at;
    }
    return undefined;
  }

  // ---------------------------------------------------------------- variables export

  /** Definitions of every variable the converted nodes reference, aliases followed. */
  variables(): VariablesExport {
    const variables: Rest[] = [];
    const collections = new Map<string, Rest>();
    const queue = [...this.ctx.variableIds];
    const seen = new Set<string>();
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const variable = this.scene.node(id);
      if (!variable || variable.type !== "VARIABLE") continue;
      const setId = guidId(variable.variableSetID?.guid);
      const valuesByMode: Rest = {};
      for (const entry of variable.variableDataValues?.entries ?? []) {
        const value = entry.variableData?.value;
        if (!value) continue;
        if (value.alias?.guid) {
          const target = guidId(value.alias.guid);
          queue.push(target);
          valuesByMode[guidId(entry.modeID)] = {
            type: "VARIABLE_ALIAS",
            id: `VariableID:${target}`,
          };
        } else {
          valuesByMode[guidId(entry.modeID)] = literalOf(value);
        }
      }
      const codeSyntax: Rest = {};
      for (const entry of variable.codeSyntax?.entries ?? [])
        codeSyntax[entry.platform] = entry.value;
      variables.push({
        id: `VariableID:${id}`,
        name: variable.name,
        description: variable.description ?? "",
        resolvedType: variable.variableResolvedType,
        variableCollectionId: `VariableCollectionId:${setId}`,
        valuesByMode,
        ...(Object.keys(codeSyntax).length ? { codeSyntax } : {}),
      });
      if (!collections.has(setId)) {
        const set = this.scene.node(setId);
        if (set) {
          const modes = (set.variableSetModes ?? []).map((m: KiwiNode) => ({
            modeId: guidId(m.id),
            name: m.name,
          }));
          collections.set(setId, {
            id: `VariableCollectionId:${setId}`,
            name: set.name,
            modes,
            defaultModeId: modes[0]?.modeId,
          });
        }
      }
    }
    return { collections: [...collections.values()], variables };
  }
}

const EFFECT_TYPES = new Set(["DROP_SHADOW", "INNER_SHADOW", "FOREGROUND_BLUR", "BACKGROUND_BLUR"]);
const PROP_TYPES: Record<string, string> = {
  BOOL: "BOOLEAN",
  TEXT: "TEXT",
  INSTANCE_SWAP: "INSTANCE_SWAP",
};

function effect(e: KiwiNode): Rest {
  const out: Rest = {
    type: e.type === "FOREGROUND_BLUR" ? "LAYER_BLUR" : e.type,
    visible: e.visible !== false,
    radius: e.radius ?? 0,
  };
  if (e.color) out.color = rgba(e.color);
  if (e.offset) out.offset = { x: e.offset.x, y: e.offset.y };
  if (isNum(e.spread)) out.spread = e.spread;
  if (e.blendMode) out.blendMode = e.blendMode;
  if (e.type === "DROP_SHADOW") out.showShadowBehindNode = !!e.showShadowBehindNode;
  return out;
}

function propValue(value: KiwiNode | undefined, type: string): unknown {
  if (!value) return undefined;
  if (type === "TEXT") return value.textValue?.characters ?? "";
  if (type === "BOOLEAN") return !!value.boolValue;
  if (type === "INSTANCE_SWAP") return guidId(value.guidValue);
  return undefined;
}

function parseVariantName(name: string): Array<[string, string]> {
  return name
    .split(",")
    .map((part) => part.split("="))
    .filter((pair) => pair.length === 2)
    .map(([key, value]) => [key.trim(), value.trim()] as [string, string]);
}

function paintAliases(paints: KiwiNode[] | undefined, alias: (id: string) => Alias): Alias[] {
  const out: Alias[] = [];
  for (const paint of paints ?? []) {
    const guid = paint.colorVar?.value?.alias?.guid;
    if (guid) out.push(alias(guidId(guid)));
  }
  return out;
}

function literalOf(value: KiwiNode): unknown {
  if (value.colorValue) return rgba(value.colorValue);
  if (isNum(value.floatValue)) return value.floatValue;
  if (value.textValue !== undefined) return value.textValue;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  return undefined;
}

// The file omits a field at its default, and the primary axis defaults to
// hugging its content while the counter axis defaults to a fixed size.
function primaryHugs(k: KiwiNode): boolean {
  return k.stackPrimarySizing === undefined || hugs(k.stackPrimarySizing);
}

// REST reports layout sizing on boxes and text, not on vector shapes.
const SIZED_TYPES = new Set([
  "FRAME",
  "SYMBOL",
  "INSTANCE",
  "TEXT",
  "ROUNDED_RECTANGLE",
  "RECTANGLE",
]);

function hugs(mode: string | undefined): boolean {
  return mode === "RESIZE_TO_FIT" || mode === "RESIZE_TO_FIT_WITH_IMPLICIT_SIZE";
}

function isContainer(k: KiwiNode): boolean {
  return k.type === "FRAME" || k.type === "SYMBOL" || k.type === "INSTANCE" || k.type === "SECTION";
}

function isNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function rgba(c: KiwiNode | undefined): Rest {
  return { r: c?.r ?? 0, g: c?.g ?? 0, b: c?.b ?? 0, a: c?.a ?? 1 };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function hex(hash: KiwiNode | undefined): string | undefined {
  if (!hash) return undefined;
  const bytes: number[] = Array.from(hash as ArrayLike<number>);
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

const WEIGHTS: Array<[RegExp, number]> = [
  [/thin|hairline/i, 100],
  [/extra\s*light|ultra\s*light/i, 200],
  [/light/i, 300],
  [/medium/i, 500],
  [/semi\s*bold|demi\s*bold/i, 600],
  [/extra\s*bold|ultra\s*bold/i, 800],
  [/black|heavy/i, 900],
  [/bold/i, 700],
];

function weightFromStyle(style: string): number {
  for (const [pattern, weight] of WEIGHTS) if (pattern.test(style)) return weight;
  return 400;
}

// REST describes a gradient by handle positions in the node's unit square; the
// file stores the transform from that square into gradient space. The handles
// are the gradient-space anchors mapped back through its inverse.
function gradientHandles(t: KiwiNode | undefined): Rest[] {
  if (!t) {
    return [
      { x: 0, y: 0.5 },
      { x: 1, y: 0.5 },
      { x: 0, y: 1 },
    ];
  }
  const [a, b, c, d, e, f] = [t.m00, t.m01, t.m02, t.m10, t.m11, t.m12];
  const det = a * e - b * d;
  if (!det) {
    return [
      { x: 0, y: 0.5 },
      { x: 1, y: 0.5 },
      { x: 0, y: 1 },
    ];
  }
  const inv = [
    [e / det, -b / det, (b * f - c * e) / det],
    [-d / det, a / det, (c * d - a * f) / det],
  ];
  const apply = (x: number, y: number) => ({
    x: inv[0][0] * x + inv[0][1] * y + inv[0][2],
    y: inv[1][0] * x + inv[1][1] * y + inv[1][2],
  });
  return [apply(0, 0.5), apply(1, 0.5), apply(0, 1)];
}
