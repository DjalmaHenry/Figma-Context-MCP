import type { FigArchive, KiwiNode } from "./read.js";

/**
 * The document as a tree of `View`s: each one a node as it actually renders,
 * with a REST-style id. Plain nodes are their own view. Instances are not
 * stored expanded in a .fig — the file holds the main component once, plus
 * per-instance overrides — so an instance's subtree is rebuilt here from its
 * main component, which is what REST returns and what the extractors expect.
 *
 * How an instance resolves (the rules Figma's own renderer follows):
 * - A node inside an instance is addressed by a *guid path*: the guids of the
 *   nested instances crossed on the way down, then the node's own guid. Its
 *   REST id is `I<outermost instance id>;<path joined by ;>`.
 * - Overrides (`symbolData.symbolOverrides`) and computed layout
 *   (`derivedSymbolData`: size, transform, text layout, geometry) are keyed by
 *   that path, relative to the instance that stores them. Each nested level
 *   adds its own set; the outer level wins, as an edit on the outer instance
 *   overrides the nested component's own.
 * - Component properties bind a node field (text, visibility, the swapped
 *   component) to a property the nearest instance assigns.
 */
export type View = {
  /** REST id. */
  id: string;
  /** Effective node fields: the stored node with overrides, props and derived layout applied. */
  k: KiwiNode;
  /** The stored node whose children this view lists (for an instance: its main component). */
  source: KiwiNode;
  /** The stored node at this position in the tree (for an instance: the instance node). */
  placed: KiwiNode;
  /** Set for nodes inside an instance. */
  scope?: InstanceScope;
  /** Guid path inside the outermost instance (empty outside instances). */
  path: string[];
  /** Variable modes in effect: collection guid → mode guid. */
  modes: Map<string, string>;
  /** Accumulated 2×3 transform from the page origin. */
  world: Matrix;
  /**
   * Product of the uniform scales of the instances this node sits in (an
   * instance resized with the scale tool). Geometry inside one is stored at
   * its final size already; stroke weights are not, and need this.
   */
  scale: number;
};

export type Matrix = [number, number, number, number, number, number]; // a b c d e f: x' = a·x + c·y + e

type Layer = {
  /** Path length at which the instance that owns this layer sits. */
  depth: number;
  overrides: Map<string, KiwiNode>;
  derived: Map<string, KiwiNode>;
};

type InstanceScope = {
  /** REST id of the outermost instance. */
  rootId: string;
  /** Path of the instance this scope belongs to (prefix of every node in it). */
  prefix: string[];
  layers: Layer[];
  /** Property assignments of the nearest instance, by the main component's def id. */
  props: Map<string, KiwiNode>;
  /** Scale of the nodes inside: the enclosing scales times this instance's own. */
  scale: number;
};

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function guidId(guid: { sessionID: number; localID: number } | undefined): string {
  return guid ? `${guid.sessionID}:${guid.localID}` : "";
}

// Fields an instance never inherits from its main component: identity,
// tree position, and the component's own definition.
const NOT_INHERITED = new Set([
  "guid",
  "parentIndex",
  "name",
  "transform",
  "size",
  "phase",
  "symbolData",
  "derivedSymbolData",
  "componentPropDefs",
  "componentPropAssignments",
  "variantPropSpecs",
  "componentKey",
  "symbolDescription",
  "isSymbolPublishable",
  "sharedSymbolVersion",
  "publishID",
  "key",
  "editInfo",
]);

// Override entries carry bookkeeping next to the fields they set.
const OVERRIDE_META = new Set([
  "guidPath",
  "overrideLevel",
  "componentPropAssignments",
  "overriddenSymbolID",
]);

export class FigScene {
  readonly fileKey?: string;
  readonly fileName: string;
  readonly exportedAt?: string;
  readonly images: Map<string, Uint8Array>;
  readonly blobs: Uint8Array[];
  private readonly nodes = new Map<string, KiwiNode>();
  private readonly kids = new Map<string, KiwiNode[]>();
  readonly document: KiwiNode;

  constructor(archive: FigArchive) {
    this.fileKey = archive.fileKey;
    this.fileName = archive.fileName ?? "Untitled";
    this.exportedAt = archive.exportedAt;
    this.images = archive.images;
    this.blobs = (archive.message.blobs ?? []).map((blob) => blob.bytes);

    let document: KiwiNode | undefined;
    for (const node of archive.message.nodeChanges) {
      if (node.phase === "REMOVED") continue;
      const id = guidId(node.guid);
      this.nodes.set(id, node);
      if (node.type === "DOCUMENT") document = node;
      const parent = guidId(node.parentIndex?.guid);
      if (!parent) continue;
      let list = this.kids.get(parent);
      if (!list) this.kids.set(parent, (list = []));
      list.push(node);
    }
    if (!document) throw new Error("The .fig file has no document node.");
    this.document = document;
    // Sibling order is a fractional-index string; plain string order is z-order.
    for (const list of this.kids.values()) {
      list.sort((a, b) => (a.parentIndex.position < b.parentIndex.position ? -1 : 1));
    }
  }

  node(id: string): KiwiNode | undefined {
    return this.nodes.get(id);
  }

  childrenOf(node: KiwiNode): KiwiNode[] {
    return this.kids.get(guidId(node.guid)) ?? [];
  }

  parentOf(node: KiwiNode): KiwiNode | undefined {
    return this.nodes.get(guidId(node.parentIndex?.guid));
  }

  /** Pages, in order, without Figma's hidden canvas of variables and styles. */
  pages(): KiwiNode[] {
    return this.childrenOf(this.document).filter((page) => !page.internalOnly);
  }

  /**
   * The view of a node by REST id, with the modes and position its ancestors
   * give it. Ids inside instances (`I1:2;3:4`) are found by expanding the
   * outermost instance.
   */
  view(id: string): View | undefined {
    if (id.startsWith("I")) {
      const [rootId] = id.slice(1).split(";");
      const root = this.view(rootId);
      return root ? this.find(root, id) : undefined;
    }
    const node = this.nodes.get(id);
    if (!node) return undefined;

    const chain: KiwiNode[] = [];
    for (let at = this.parentOf(node); at; at = this.parentOf(at)) chain.unshift(at);
    let modes = new Map<string, string>();
    let world = IDENTITY;
    for (const ancestor of chain) {
      modes = withModes(modes, ancestor.variableModeBySetMap);
      if (ancestor.type !== "DOCUMENT" && ancestor.type !== "CANVAS") {
        world = multiply(world, matrixOf(ancestor.transform));
      }
    }
    return this.plainView(node, { modes, world, scale: 1 });
  }

  private find(view: View, id: string): View | undefined {
    if (view.id === id) return view;
    // Every child is searched: an instance-scoped id names only the instances
    // crossed plus the node's own guid, so frames and groups between them leave
    // no trace in it and cannot be pruned by prefix. The search starts at the
    // id's root instance, so it stays within one component's tree.
    for (const child of this.children(view)) {
      const found = this.find(child, id);
      if (found) return found;
    }
    return undefined;
  }

  private plainView(node: KiwiNode, parent: Placement): View {
    if (node.type === "INSTANCE") {
      return this.instanceView(node, guidId(node.guid), [], undefined, node, parent);
    }
    return {
      id: guidId(node.guid),
      k: node,
      source: node,
      placed: node,
      path: [],
      modes: withModes(parent.modes, node.variableModeBySetMap),
      world: worldOf(node, parent.world),
      scale: parent.scale,
    };
  }

  children(view: View): View[] {
    return this.childrenOf(view.source).map((child) =>
      view.scope ? this.scopedView(child, view) : this.plainView(child, view),
    );
  }

  /** A node of a main component, seen inside the instance `parent` belongs to. */
  private scopedView(node: KiwiNode, parent: View): View {
    const scope = parent.scope!;
    const path = [...scope.prefix, guidId(node.guid)];
    let k: KiwiNode = { ...node };
    const assignments = new Map<string, KiwiNode>();
    for (const assignment of node.componentPropAssignments ?? []) {
      assignments.set(guidId(assignment.defID), assignment);
    }
    let swap = node.symbolData?.symbolID;

    // Innermost layer first, so the outermost instance's edits land last.
    for (const layer of [...scope.layers].reverse()) {
      const override = layer.overrides.get(path.slice(layer.depth).join("/"));
      if (!override) continue;
      k = applyOverride(k, override);
      if (override.overriddenSymbolID) swap = override.overriddenSymbolID;
      for (const assignment of override.componentPropAssignments ?? []) {
        assignments.set(guidId(assignment.defID), assignment);
      }
    }

    for (const ref of node.componentPropRefs ?? []) {
      const value = scope.props.get(guidId(ref.defID))?.value;
      if (!value) continue;
      if (ref.componentPropNodeField === "TEXT_DATA" && value.textValue) {
        k.textData = value.textValue;
      } else if (ref.componentPropNodeField === "VISIBLE" && value.boolValue !== undefined) {
        k.visible = value.boolValue;
      } else if (ref.componentPropNodeField === "OVERRIDDEN_SYMBOL_ID" && value.guidValue) {
        swap = value.guidValue;
      }
    }

    // Derived layout is computed at the instance's final size, scale included,
    // so it lands as-is.
    for (const layer of [...scope.layers].reverse()) {
      const derived = layer.derived.get(path.slice(layer.depth).join("/"));
      if (derived) k = applyOverride(k, derived);
    }

    const id = `I${scope.rootId};${path.join(";")}`;
    if (node.type === "INSTANCE") {
      k.componentPropAssignments = [...assignments.values()];
      if (swap) k.symbolData = { ...node.symbolData, symbolID: swap };
      return this.instanceView(k, scope.rootId, path, scope, node, parent, id);
    }
    return {
      id,
      k,
      source: node,
      placed: node,
      scope,
      path,
      modes: withModes(parent.modes, k.variableModeBySetMap),
      world: worldOf(k, parent.world),
      scale: scope.scale,
    };
  }

  /**
   * An instance: its main component's fields under its own, and a scope its
   * children resolve in. `k` is the instance node with any outer overrides
   * already applied.
   */
  private instanceView(
    k: KiwiNode,
    rootId: string,
    path: string[],
    outer: InstanceScope | undefined,
    stored: KiwiNode,
    parent: Placement,
    id = rootId,
  ): View {
    const main = this.nodes.get(guidId(k.symbolData?.symbolID));
    const inherited: KiwiNode = {};
    if (main) {
      for (const [key, value] of Object.entries(main)) {
        if (!NOT_INHERITED.has(key)) inherited[key] = value;
      }
    }
    let merged: KiwiNode = { ...inherited, ...k };
    // An override addressed to the main component's own guid edits the instance
    // root. Its size is in the main component's units, before the instance's
    // own scale: the instance node's size is the rendered one.
    const ownOverride = (k.symbolData?.symbolOverrides ?? []).find(
      (o: KiwiNode) =>
        o.guidPath?.guids?.length === 1 && guidId(o.guidPath.guids[0]) === guidId(main?.guid),
    );
    if (ownOverride) merged = { ...applyOverride(merged, ownOverride), size: k.size };

    const layer: Layer = {
      depth: path.length,
      overrides: keyByPath(k.symbolData?.symbolOverrides),
      derived: keyByPath(k.derivedSymbolData),
    };
    const props = new Map<string, KiwiNode>();
    for (const assignment of k.componentPropAssignments ?? []) {
      props.set(guidId(assignment.defID), assignment);
    }
    const uniform = k.symbolData?.uniformScaleFactor;
    const scope: InstanceScope = {
      rootId,
      prefix: path,
      layers: [...(outer?.layers ?? []), layer],
      props,
      scale: typeof uniform === "number" && uniform > 0 ? parent.scale * uniform : parent.scale,
    };

    return {
      id,
      k: merged,
      source: main ?? stored,
      placed: stored,
      scope,
      path,
      modes: withModes(withModes(parent.modes, main?.variableModeBySetMap), k.variableModeBySetMap),
      world: worldOf(merged, parent.world),
      // The instance's own stroke is stored at its final size.
      scale: parent.scale,
    };
  }
}

/** What a node inherits from where it sits. */
type Placement = Pick<View, "modes" | "world" | "scale">;

function keyByPath(entries: KiwiNode[] | undefined): Map<string, KiwiNode> {
  const map = new Map<string, KiwiNode>();
  for (const entry of entries ?? []) {
    const guids = entry.guidPath?.guids;
    if (!guids?.length) continue;
    const key = guids.map(guidId).join("/");
    map.set(key, { ...map.get(key), ...entry });
  }
  return map;
}

function applyOverride(k: KiwiNode, override: KiwiNode): KiwiNode {
  const out = { ...k };
  for (const [key, value] of Object.entries(override)) {
    if (!OVERRIDE_META.has(key)) out[key] = value;
  }
  return out;
}

function withModes(modes: Map<string, string>, map: KiwiNode | undefined): Map<string, string> {
  if (!map?.entries?.length) return modes;
  const out = new Map(modes);
  for (const entry of map.entries) {
    out.set(guidId(entry.variableSetID?.guid), guidId(entry.variableModeID));
  }
  return out;
}

export function matrixOf(t: KiwiNode | undefined): Matrix {
  if (!t) return IDENTITY;
  return [t.m00, t.m10, t.m01, t.m11, t.m02, t.m12];
}

export function multiply(p: Matrix, q: Matrix): Matrix {
  return [
    p[0] * q[0] + p[2] * q[1],
    p[1] * q[0] + p[3] * q[1],
    p[0] * q[2] + p[2] * q[3],
    p[1] * q[2] + p[3] * q[3],
    p[0] * q[4] + p[2] * q[5] + p[4],
    p[1] * q[4] + p[3] * q[5] + p[5],
  ];
}

function worldOf(k: KiwiNode, parentWorld: Matrix): Matrix {
  // Pages and the document have no transform of their own.
  if (k.type === "CANVAS" || k.type === "DOCUMENT") return IDENTITY;
  return multiply(parentWorld, matrixOf(k.transform));
}
