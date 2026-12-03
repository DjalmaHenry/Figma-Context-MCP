/* global figma, __html__ */
// Framelink Bridge: answers the MCP server's design reads from the open
// document, in the shapes of Figma's REST responses (GET /files/:key and
// GET /files/:key/nodes), so the server's extractors run unchanged. Reading
// through the Plugin API costs no REST quota and works on every plan.
//
// Written without optional chaining / nullish coalescing on purpose: it runs
// in Figma's plugin sandbox, whose JS support has lagged the browser's.

figma.showUI(__html__, { width: 280, height: 140, themeColors: true });
figma.ui.postMessage({
  type: "file",
  fileKey: figma.fileKey || null,
  fileName: figma.root.name,
});

const MIXED = figma.mixed;

figma.ui.onmessage = async (message) => {
  if (!message || message.type !== "request") return;
  try {
    const result = await handle(message.method, message.params || {});
    figma.ui.postMessage({ type: "response", id: message.id, ok: true, result });
  } catch (error) {
    figma.ui.postMessage({
      type: "response",
      id: message.id,
      ok: false,
      error: error && error.message ? error.message : String(error),
    });
  }
};

async function handle(method, params) {
  if (method === "getNodes") return getNodes(params.ids || [], depthOf(params.depth));
  if (method === "getFile") return getFile(depthOf(params.depth));
  if (method === "exportImages") return exportImages(params.items || []);
  throw new Error("unknown method " + method);
}

function depthOf(value) {
  return typeof value === "number" && value >= 0 ? value : null;
}

// ---------------------------------------------------------------- reads

async function getNodes(ids, depth) {
  const nodes = {};
  const ctx = newContext();
  for (const id of ids) {
    const node = await figma.getNodeByIdAsync(id);
    if (!node) {
      nodes[id] = null;
      continue;
    }
    const document = await serialize(node, depth, ctx, null);
    nodes[id] = { document: document, components: {}, componentSets: {}, styles: {} };
  }
  await finish(ctx);
  // Every entry carries the whole context, as the REST response does for its node.
  for (const id of Object.keys(nodes)) {
    if (!nodes[id]) continue;
    nodes[id].components = ctx.components;
    nodes[id].componentSets = ctx.componentSets;
    nodes[id].styles = ctx.styles;
  }
  return {
    name: figma.root.name,
    lastModified: new Date().toISOString(),
    nodes: nodes,
    variables: ctx.variables,
  };
}

async function getFile(depth) {
  const ctx = newContext();
  const pages = [];
  for (const page of figma.root.children) {
    // dynamic-page access: a page's children exist only once it is loaded.
    if (depth === null || depth > 1) await page.loadAsync();
    pages.push(await serialize(page, depth === null ? null : depth - 1, ctx, null));
  }
  await finish(ctx);
  return {
    name: figma.root.name,
    lastModified: new Date().toISOString(),
    document: { id: figma.root.id, name: figma.root.name, type: "DOCUMENT", children: pages },
    components: ctx.components,
    componentSets: ctx.componentSets,
    styles: ctx.styles,
    variables: ctx.variables,
  };
}

function newContext() {
  return {
    components: {},
    componentSets: {},
    styles: {},
    styleIds: new Set(),
    variableIds: new Set(),
    variables: { collections: [], variables: [] },
  };
}

// ---------------------------------------------------------------- nodes

const LAYOUT_KEYS = [
  "layoutMode",
  "primaryAxisSizingMode",
  "counterAxisSizingMode",
  "primaryAxisAlignItems",
  "counterAxisAlignItems",
  "counterAxisAlignContent",
  "layoutWrap",
  "itemSpacing",
  "counterAxisSpacing",
  "paddingLeft",
  "paddingRight",
  "paddingTop",
  "paddingBottom",
  "itemReverseZIndex",
  "strokesIncludedInLayout",
  "overflowDirection",
  "gridRowGap",
  "gridColumnGap",
];
const CHILD_KEYS = [
  "layoutAlign",
  "layoutGrow",
  "layoutPositioning",
  "layoutSizingHorizontal",
  "layoutSizingVertical",
  "minWidth",
  "maxWidth",
  "minHeight",
  "maxHeight",
  "gridRowAnchorIndex",
  "gridColumnAnchorIndex",
  "gridRowSpan",
  "gridColumnSpan",
  "gridChildHorizontalAlign",
  "gridChildVerticalAlign",
];
const STYLE_KEYS = {
  fillStyleId: "fill",
  strokeStyleId: "stroke",
  effectStyleId: "effect",
  textStyleId: "text",
  gridStyleId: "grid",
};

async function serialize(node, depth, ctx, scrollBehavior) {
  const out = { id: node.id, name: node.name, type: node.type };
  if (node.visible === false) out.visible = false;
  if (scrollBehavior) out.scrollBehavior = scrollBehavior;

  copyGeometry(node, out);
  copyKeys(node, out, CHILD_KEYS);
  if ("layoutMode" in node) {
    copyKeys(node, out, LAYOUT_KEYS);
    if (node.layoutMode === "GRID") {
      out.gridRowsSizing = trackSizes(node.gridRowSizes);
      out.gridColumnsSizing = trackSizes(node.gridColumnSizes);
    }
  }
  if ("clipsContent" in node) out.clipsContent = node.clipsContent;
  if ("constraints" in node && node.constraints) out.constraints = constraints(node.constraints);
  copyVisuals(node, out);
  copyStyles(node, out, ctx);
  copyVariables(node, out);
  copyPrototype(node, out);
  if (node.type === "TEXT") copyText(node, out);
  await copyComponent(node, out, ctx);
  // After text and components: their paints and props bind variables too.
  collectAliases(out, ctx.variableIds);
  if (node.type === "PAGE") {
    out.type = "CANVAS";
    if (node.flowStartingPoints && node.flowStartingPoints.length) {
      out.flowStartingPoints = clone(node.flowStartingPoints);
    }
  }

  if ("children" in node && (depth === null || depth > 0)) {
    const children = node.children;
    // Fixed (non-scrolling) children are the last N in the list.
    const fixedFrom =
      "numberOfFixedChildren" in node && node.numberOfFixedChildren
        ? children.length - node.numberOfFixedChildren
        : Infinity;
    out.children = [];
    for (let i = 0; i < children.length; i++) {
      const behavior = i >= fixedFrom ? "FIXED" : null;
      out.children.push(
        await serialize(children[i], depth === null ? null : depth - 1, ctx, behavior),
      );
    }
  }
  return out;
}

function copyKeys(node, out, keys) {
  for (const key of keys) {
    if (!(key in node)) continue;
    let value;
    try {
      value = node[key];
    } catch {
      continue; // some getters throw on node kinds they don't apply to
    }
    if (value === null || value === undefined || value === MIXED) continue;
    out[key] = value;
  }
}

function copyGeometry(node, out) {
  if ("absoluteBoundingBox" in node && node.absoluteBoundingBox) {
    out.absoluteBoundingBox = rect(node.absoluteBoundingBox);
  }
  if ("absoluteRenderBounds" in node && node.absoluteRenderBounds) {
    out.absoluteRenderBounds = rect(node.absoluteRenderBounds);
  }
  // Plugin rotation is degrees; REST is radians, same direction.
  if ("rotation" in node && node.rotation) out.rotation = (node.rotation * Math.PI) / 180;
  if ("targetAspectRatio" in node && node.targetAspectRatio) out.preserveRatio = true;
}

function copyVisuals(node, out) {
  if ("opacity" in node && node.opacity !== 1) out.opacity = node.opacity;
  if ("blendMode" in node) out.blendMode = node.blendMode;
  if ("isMask" in node && node.isMask) out.isMask = true;
  if ("fills" in node && node.fills !== MIXED) out.fills = node.fills.map(paint);
  if ("strokes" in node && node.strokes.length) {
    out.strokes = node.strokes.map(paint);
    out.strokeAlign = node.strokeAlign;
    const sides =
      "strokeTopWeight" in node
        ? [
            node.strokeTopWeight,
            node.strokeRightWeight,
            node.strokeBottomWeight,
            node.strokeLeftWeight,
          ]
        : null;
    if (node.strokeWeight !== MIXED) out.strokeWeight = node.strokeWeight;
    if (sides && (node.strokeWeight === MIXED || sides.some((w) => w !== sides[0]))) {
      out.strokeWeight = Math.max.apply(null, sides);
      out.individualStrokeWeights = {
        top: sides[0],
        right: sides[1],
        bottom: sides[2],
        left: sides[3],
      };
    }
    if ("dashPattern" in node && node.dashPattern && node.dashPattern.length) {
      out.strokeDashes = node.dashPattern.slice();
    }
  }
  if ("cornerRadius" in node) {
    if (node.cornerRadius === MIXED) {
      out.rectangleCornerRadii = [
        node.topLeftRadius,
        node.topRightRadius,
        node.bottomRightRadius,
        node.bottomLeftRadius,
      ];
    } else if (node.cornerRadius) {
      out.cornerRadius = node.cornerRadius;
    }
  }
  if ("effects" in node && node.effects.length) out.effects = node.effects.map(effect);
}

function copyStyles(node, out, ctx) {
  const styles = {};
  for (const key of Object.keys(STYLE_KEYS)) {
    if (!(key in node)) continue;
    const id = node[key];
    if (typeof id !== "string" || !id) continue;
    styles[STYLE_KEYS[key]] = id;
    ctx.styleIds.add(id);
  }
  if (Object.keys(styles).length) out.styles = styles;
}

// REST keys a few bindings differently from the Plugin API; the extractors
// read the REST names.
function copyVariables(node, out) {
  if ("boundVariables" in node && node.boundVariables) {
    const bound = clone(node.boundVariables);
    const mapped = {};
    const strokes = {};
    const size = {};
    for (const key of Object.keys(bound)) {
      const value = bound[key];
      if (key === "width") size.x = value;
      else if (key === "height") size.y = value;
      else if (key === "strokeTopWeight") strokes.BORDER_TOP_WEIGHT = value;
      else if (key === "strokeRightWeight") strokes.BORDER_RIGHT_WEIGHT = value;
      else if (key === "strokeBottomWeight") strokes.BORDER_BOTTOM_WEIGHT = value;
      else if (key === "strokeLeftWeight") strokes.BORDER_LEFT_WEIGHT = value;
      else mapped[key] = value;
    }
    if (Object.keys(size).length) mapped.size = size;
    if (Object.keys(strokes).length) mapped.individualStrokeWeights = strokes;
    if (Object.keys(mapped).length) out.boundVariables = mapped;
  }
  if ("explicitVariableModes" in node && Object.keys(node.explicitVariableModes || {}).length) {
    out.explicitVariableModes = clone(node.explicitVariableModes);
  }
}

function copyPrototype(node, out) {
  if ("reactions" in node && node.reactions && node.reactions.length) {
    out.interactions = node.reactions.map((reaction) => ({
      trigger: clone(reaction.trigger),
      actions: clone(reaction.actions || (reaction.action ? [reaction.action] : [])),
    }));
  }
  if ("devStatus" in node && node.devStatus) out.devStatus = clone(node.devStatus);
}

async function copyComponent(node, out, ctx) {
  if (node.type === "INSTANCE") {
    const main = await node.getMainComponentAsync();
    if (main) {
      out.componentId = main.id;
      registerComponent(main, ctx);
    }
    if (node.componentProperties && Object.keys(node.componentProperties).length) {
      out.componentProperties = clone(node.componentProperties);
    }
  }
  if (node.type === "COMPONENT") registerComponent(node, ctx);
  if (node.type === "COMPONENT_SET") registerSet(node, ctx);
  if (node.type === "COMPONENT" || node.type === "COMPONENT_SET") {
    try {
      // Throws on a variant: its definitions live on the set.
      const definitions = node.componentPropertyDefinitions;
      if (definitions && Object.keys(definitions).length) {
        out.componentPropertyDefinitions = clone(definitions);
      }
    } catch {
      // a variant inside a set
    }
  }
  if ("componentPropertyReferences" in node && node.componentPropertyReferences) {
    out.componentPropertyReferences = clone(node.componentPropertyReferences);
  }
}

function registerComponent(component, ctx) {
  let set = null;
  try {
    // A library component's parent can be unreadable from this file.
    if (component.parent && component.parent.type === "COMPONENT_SET") set = component.parent;
  } catch {
    set = null;
  }
  ctx.components[component.id] = {
    key: component.key,
    name: component.name,
    description: component.description || "",
    remote: component.remote,
    componentSetId: set ? set.id : undefined,
  };
  if (set) registerSet(set, ctx);
}

function registerSet(set, ctx) {
  if (ctx.componentSets[set.id]) return;
  ctx.componentSets[set.id] = {
    key: set.key,
    name: set.name,
    description: set.description || "",
    remote: set.remote,
  };
}

// ---------------------------------------------------------------- text

const SEGMENT_FIELDS = [
  "fontName",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textDecoration",
  "textCase",
  "hyperlink",
  "fills",
];

function copyText(node, out) {
  out.characters = node.characters;
  const mixed = SEGMENT_FIELDS.some((field) => node[field] === MIXED);
  const segments = mixed ? node.getStyledTextSegments(SEGMENT_FIELDS) : null;
  // The longest run is the node's base style; the others become overrides,
  // as REST's characterStyleOverrides / styleOverrideTable express them.
  const base = segments
    ? segments.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a))
    : node;
  const style = typeStyle(base);
  style.textAlignHorizontal = node.textAlignHorizontal;
  style.textAlignVertical = node.textAlignVertical;
  style.textAutoResize = node.textAutoResize;
  if (node.paragraphSpacing) style.paragraphSpacing = node.paragraphSpacing;
  if (node.paragraphIndent) style.paragraphIndent = node.paragraphIndent;
  out.style = style;
  if (segments) {
    out.fills = base.fills.map(paint);
    const baseKey = JSON.stringify(style) + JSON.stringify(out.fills);
    const table = {};
    const overrides = new Array(node.characters.length).fill(0);
    let next = 1;
    for (const segment of segments) {
      const segmentStyle = Object.assign(typeStyle(segment), {
        textAlignHorizontal: style.textAlignHorizontal,
        textAlignVertical: style.textAlignVertical,
        textAutoResize: style.textAutoResize,
      });
      const fills = segment.fills.map(paint);
      if (JSON.stringify(segmentStyle) + JSON.stringify(fills) === baseKey) continue;
      const delta = {};
      for (const key of Object.keys(segmentStyle)) {
        if (JSON.stringify(segmentStyle[key]) !== JSON.stringify(style[key]))
          delta[key] = segmentStyle[key];
      }
      if (JSON.stringify(fills) !== JSON.stringify(out.fills)) delta.fills = fills;
      const id = next++;
      table[id] = delta;
      for (let i = segment.start; i < segment.end; i++) overrides[i] = id;
    }
    if (next > 1) {
      out.characterStyleOverrides = overrides;
      out.styleOverrideTable = table;
    }
  }
}

function typeStyle(source) {
  const style = {};
  const font = source.fontName;
  if (font && font !== MIXED) {
    style.fontFamily = font.family;
    style.fontStyle = font.style;
    if (/italic|oblique/i.test(font.style)) style.italic = true;
  }
  if (typeof source.fontWeight === "number") style.fontWeight = source.fontWeight;
  if (typeof source.fontSize === "number") style.fontSize = source.fontSize;
  const lineHeight = source.lineHeight;
  if (lineHeight && lineHeight !== MIXED) {
    if (lineHeight.unit === "PIXELS") {
      style.lineHeightUnit = "PIXELS";
      style.lineHeightPx = lineHeight.value;
    } else if (lineHeight.unit === "PERCENT") {
      style.lineHeightUnit = "FONT_SIZE_%";
      style.lineHeightPercentFontSize = lineHeight.value;
      if (style.fontSize) style.lineHeightPx = (lineHeight.value * style.fontSize) / 100;
    } else {
      style.lineHeightUnit = "INTRINSIC_%";
    }
  }
  const spacing = source.letterSpacing;
  if (spacing && spacing !== MIXED && spacing.value) {
    style.letterSpacing =
      spacing.unit === "PERCENT" ? (spacing.value / 100) * (style.fontSize || 0) : spacing.value;
  }
  if (source.textCase && source.textCase !== MIXED && source.textCase !== "ORIGINAL") {
    style.textCase = source.textCase;
  }
  if (
    source.textDecoration &&
    source.textDecoration !== MIXED &&
    source.textDecoration !== "NONE"
  ) {
    style.textDecoration = source.textDecoration;
  }
  const link = source.hyperlink;
  if (link && link !== MIXED) {
    style.hyperlink =
      link.type === "URL" ? { type: "URL", url: link.value } : { type: "NODE", nodeID: link.value };
  }
  return style;
}

// ---------------------------------------------------------------- values

function paint(p) {
  const out = { type: p.type };
  if (p.visible === false) out.visible = false;
  if (p.opacity !== undefined && p.opacity !== 1) out.opacity = p.opacity;
  if (p.blendMode) out.blendMode = p.blendMode;
  if (p.boundVariables && Object.keys(p.boundVariables).length)
    out.boundVariables = clone(p.boundVariables);
  if (p.type === "SOLID") {
    out.color = { r: p.color.r, g: p.color.g, b: p.color.b, a: 1 };
  } else if (p.type.indexOf("GRADIENT_") === 0) {
    out.gradientStops = p.gradientStops.map((stop) => {
      const s = { position: stop.position, color: rgba(stop.color) };
      if (stop.boundVariables && Object.keys(stop.boundVariables).length)
        s.boundVariables = clone(stop.boundVariables);
      return s;
    });
    out.gradientHandlePositions = gradientHandles(p.gradientTransform);
  } else if (p.type === "IMAGE") {
    out.imageRef = p.imageHash;
    // The Plugin API's CROP is REST's STRETCH (a transform-positioned image).
    out.scaleMode = p.scaleMode === "CROP" ? "STRETCH" : p.scaleMode;
    if (p.imageTransform) out.imageTransform = clone(p.imageTransform);
    if (p.scalingFactor) out.scalingFactor = p.scalingFactor;
    if (p.rotation) out.rotation = p.rotation;
    if (p.filters) out.filters = clone(p.filters);
  } else if (p.type === "VIDEO") {
    out.videoRef = p.videoHash;
    out.scaleMode = p.scaleMode;
  }
  return out;
}

function effect(e) {
  const out = { type: e.type, visible: e.visible !== false };
  for (const key of ["radius", "spread", "blendMode", "showShadowBehindNode"]) {
    if (e[key] !== undefined) out[key] = e[key];
  }
  if (e.color) out.color = rgba(e.color);
  if (e.offset) out.offset = { x: e.offset.x, y: e.offset.y };
  if (e.boundVariables && Object.keys(e.boundVariables).length)
    out.boundVariables = clone(e.boundVariables);
  return out;
}

// REST describes a gradient by handle positions in the node's unit square; the
// Plugin API by the transform from that square into gradient space. The
// handles are the gradient-space anchor points mapped back through its inverse.
function gradientHandles(transform) {
  const a = transform[0][0],
    b = transform[0][1],
    c = transform[0][2];
  const d = transform[1][0],
    e = transform[1][1],
    f = transform[1][2];
  const det = a * e - b * d;
  if (!det)
    return [
      { x: 0, y: 0.5 },
      { x: 1, y: 0.5 },
      { x: 0, y: 1 },
    ];
  const inv = [
    [e / det, -b / det, (b * f - c * e) / det],
    [-d / det, a / det, (c * d - a * f) / det],
  ];
  const apply = (x, y) => ({
    x: inv[0][0] * x + inv[0][1] * y + inv[0][2],
    y: inv[1][0] * x + inv[1][1] * y + inv[1][2],
  });
  return [apply(0, 0.5), apply(1, 0.5), apply(0, 1)];
}

const CONSTRAINT_H = {
  MIN: "LEFT",
  MAX: "RIGHT",
  CENTER: "CENTER",
  STRETCH: "LEFT_RIGHT",
  SCALE: "SCALE",
};
const CONSTRAINT_V = {
  MIN: "TOP",
  MAX: "BOTTOM",
  CENTER: "CENTER",
  STRETCH: "TOP_BOTTOM",
  SCALE: "SCALE",
};

function constraints(c) {
  return {
    horizontal: CONSTRAINT_H[c.horizontal] || c.horizontal,
    vertical: CONSTRAINT_V[c.vertical] || c.vertical,
  };
}

function trackSizes(tracks) {
  if (!tracks || !tracks.length) return undefined;
  return tracks
    .map((t) =>
      t.type === "FIXED" ? t.value + "px" : t.type === "FLEX" ? (t.value || 1) + "fr" : "auto",
    )
    .join(" ");
}

function rect(r) {
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function rgba(c) {
  return { r: c.r, g: c.g, b: c.b, a: c.a === undefined ? 1 : c.a };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function collectAliases(value, ids) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectAliases(item, ids);
    return;
  }
  if (value.type === "VARIABLE_ALIAS" && typeof value.id === "string") ids.add(value.id);
  for (const key of Object.keys(value)) collectAliases(value[key], ids);
}

// ---------------------------------------------------------------- lookups

// Style names and variable names, for the ids the serialized tree references.
// Variables resolve through aliases (a semantic token pointing at a primitive)
// so every name the payload can mention is defined.
async function finish(ctx) {
  for (const id of ctx.styleIds) {
    const style = await figma.getStyleByIdAsync(id);
    if (style) {
      ctx.styles[id] = {
        key: style.key,
        name: style.name,
        styleType: style.type,
        remote: style.remote,
        description: style.description || "",
      };
    }
  }

  const seen = new Set();
  const collections = new Map();
  const queue = Array.from(ctx.variableIds);
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const variable = await figma.variables.getVariableByIdAsync(id);
    if (!variable) continue;
    const valuesByMode = clone(variable.valuesByMode);
    collectAliases(valuesByMode, { add: (alias) => queue.push(alias) });
    ctx.variables.variables.push({
      id: variable.id,
      name: variable.name,
      description: variable.description || "",
      resolvedType: variable.resolvedType,
      variableCollectionId: variable.variableCollectionId,
      valuesByMode: valuesByMode,
    });
    if (!collections.has(variable.variableCollectionId)) {
      collections.set(
        variable.variableCollectionId,
        await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId),
      );
    }
  }
  for (const [id, collection] of collections) {
    if (!collection) continue;
    ctx.variables.collections.push({
      id: id,
      name: collection.name,
      modes: clone(collection.modes),
      defaultModeId: collection.defaultModeId,
    });
  }
}

// ---------------------------------------------------------------- images

async function exportImages(items) {
  const images = {};
  for (const item of items) {
    try {
      images[item.key] = item.imageRef ? await exportFill(item.imageRef) : await exportNode(item);
    } catch {
      images[item.key] = null;
    }
  }
  return { images: images };
}

async function exportNode(item) {
  const node = await figma.getNodeByIdAsync(item.nodeId);
  if (!node || !("exportAsync" in node)) return null;
  const svg = item.format === "SVG";
  const settings = svg
    ? {
        format: "SVG",
        svgOutlineText: item.svg ? item.svg.outlineText !== false : true,
        svgIdAttribute: item.svg ? !!item.svg.includeId : false,
        svgSimplifyStroke: item.svg ? item.svg.simplifyStroke !== false : true,
      }
    : { format: "PNG", constraint: { type: "SCALE", value: item.scale || 2 } };
  const bytes = await node.exportAsync(settings);
  return { base64: figma.base64Encode(bytes), mime: svg ? "image/svg+xml" : "image/png" };
}

async function exportFill(hash) {
  const image = figma.getImageByHash(hash);
  if (!image) return null;
  const bytes = await image.getBytesAsync();
  return { base64: figma.base64Encode(bytes), mime: sniff(bytes) };
}

function sniff(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46)
    return "image/webp";
  return "image/png";
}
