import { describe, expect, it } from "vitest";
import type { GetFileNodesResponse, GetFileResponse } from "@figma/rest-api-spec";
import { simplifyRawFigmaObject } from "~/extractors/design-extractor.js";
import { allExtractors, collapseSvgContainers } from "~/extractors/built-in.js";
import { wrapForSerialization } from "~/utils/serializable-design.js";
import { serializeResult } from "~/utils/serialize.js";
import type { SimplifiedDesign, SimplifiedNode } from "~/extractors/types.js";
import type { SimplifiedLayout } from "~/transformers/layout.js";

// Covers the design intent that the bounding box and fills can't reveal on
// their own: min/max sizes, resize constraints, sticky/fixed scrolling,
// clipping, prototype wiring and variant axes. Each was a gap that made an
// implementation built from the payload drift from the design.

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

function nodesResponse(document: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    name: "Test file",
    nodes: {
      [document.id as string]: {
        document,
        components: {},
        componentSets: {},
        styles: {},
        ...extra,
      },
    },
  } as unknown as GetFileNodesResponse;
}

async function simplify(raw: GetFileNodesResponse | GetFileResponse) {
  return simplifyRawFigmaObject(raw, allExtractors, { afterChildren: collapseSvgContainers });
}

function find(nodes: SimplifiedNode[], id: string): SimplifiedNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const hit = find(node.children ?? [], id);
    if (hit) return hit;
  }
  return undefined;
}

// Single-use styles are inlined by the finalize pass, so a node's layout is
// either the object itself or a globalVars ref.
function layoutOf(design: SimplifiedDesign, id: string): SimplifiedLayout {
  const layout = find(design.nodes, id)?.layout;
  return (
    typeof layout === "string" ? design.globalVars.styles[layout] : layout
  ) as SimplifiedLayout;
}

const screen = (children: Record<string, unknown>[], overrides: Record<string, unknown> = {}) => ({
  id: "1:1",
  name: "Screen",
  type: "FRAME",
  visible: true,
  clipsContent: false,
  layoutMode: "NONE",
  absoluteBoundingBox: box(0, 0, 400, 800),
  children,
  ...overrides,
});

describe("layout intent", () => {
  it("emits authored min/max sizes, which the bounding box can't show", async () => {
    const button = {
      id: "1:2",
      name: "Button",
      type: "FRAME",
      visible: true,
      clipsContent: false,
      layoutMode: "HORIZONTAL",
      layoutSizingHorizontal: "FILL",
      layoutSizingVertical: "HUG",
      minHeight: 50,
      maxWidth: 390,
      absoluteBoundingBox: box(0, 0, 390, 50),
      children: [],
    };
    const parent = screen([button], { layoutMode: "VERTICAL" });
    const design = await simplify(nodesResponse(parent));

    expect(layoutOf(design, "1:2").dimensions).toMatchObject({ minHeight: 50, maxWidth: 390 });
  });

  it("emits non-default constraints and sticky scrolling for a freely placed child", async () => {
    const header = {
      id: "1:2",
      name: "Header",
      type: "FRAME",
      visible: true,
      clipsContent: false,
      layoutMode: "NONE",
      scrollBehavior: "STICKY_SCROLLS",
      constraints: { horizontal: "LEFT_RIGHT", vertical: "TOP" },
      absoluteBoundingBox: box(0, 0, 400, 64),
    };
    const design = await simplify(nodesResponse(screen([header])));
    const layout = layoutOf(design, "1:2");

    expect(layout.constraints).toEqual({ horizontal: "left-right" });
    expect(layout.scrollBehavior).toBe("sticky");
  });

  it("marks overflow hidden only when a clipping frame actually has content past its edge", async () => {
    const child = (id: string, x: number) => ({
      id,
      name: "Card",
      type: "RECTANGLE",
      visible: true,
      absoluteBoundingBox: box(x, 0, 100, 100),
    });
    const clipped = screen([child("1:2", 350)], { clipsContent: true });
    const contained = screen([child("1:2", 10)], { clipsContent: true });

    expect(layoutOf(await simplify(nodesResponse(clipped)), "1:1").overflow).toBe("hidden");
    expect(layoutOf(await simplify(nodesResponse(contained)), "1:1").overflow).toBeUndefined();
  });
});

describe("visual intent", () => {
  // The bounding box of a rotated node is already rotated; emitting `rotate`
  // without the element's own size would make the consumer rotate twice.
  it("pairs rotation with the element's pre-rotation size", async () => {
    const bar = {
      id: "1:2",
      name: "Bar",
      type: "FRAME",
      visible: true,
      clipsContent: false,
      rotation: Math.PI / 2,
      absoluteBoundingBox: box(0, 0, 20, 100),
      children: [],
    };
    const node = find((await simplify(nodesResponse(screen([bar])))).nodes, "1:2");

    expect(node?.rotate).toBe("-90deg");
    expect(node?.unrotatedSize).toBe("100x20");
  });
});

describe("prototype intent", () => {
  const cta = {
    id: "1:2",
    name: "CTA",
    type: "FRAME",
    visible: true,
    clipsContent: false,
    absoluteBoundingBox: box(0, 0, 100, 40),
    interactions: [
      {
        trigger: { type: "ON_CLICK" },
        actions: [
          {
            type: "NODE",
            destinationId: "1:9",
            navigation: "NAVIGATE",
            transition: { type: "SMART_ANIMATE", duration: 0.3, easing: { type: "EASE_OUT" } },
          },
        ],
      },
    ],
  };

  it("flattens interactions into trigger, action, destination and a ms transition", async () => {
    const design = await simplify(nodesResponse(screen([cta])));

    expect(find(design.nodes, "1:2")?.interactions).toEqual([
      { on: "click", do: "navigate", to: "1:9", transition: "smart_animate 300ms ease_out" },
    ]);
  });

  it("names destinations found in the fetched tree, hidden frames included", async () => {
    const target = {
      id: "1:9",
      name: "Checkout",
      type: "FRAME",
      visible: false,
      absoluteBoundingBox: box(500, 0, 400, 800),
    };
    const design = await simplify(nodesResponse(screen([cta, target])));

    expect(design.prototypeDestinations).toEqual({ "1:9": "Checkout" });
    const tree = serializeResult(wrapForSerialization(design), "tree");
    expect(tree).toContain("PROTOTYPE_DESTINATIONS:");
  });

  it("reads the deprecated single click-through destination of older files", async () => {
    const legacy = { ...cta, interactions: [], transitionNodeID: "1:9" };
    const design = await simplify(nodesResponse(screen([legacy])));

    expect(find(design.nodes, "1:2")?.interactions).toEqual([
      { on: "click", do: "navigate", to: "1:9" },
    ]);
  });

  it("surfaces flow starting points declared on pages", async () => {
    const file = {
      name: "Test file",
      components: {},
      componentSets: {},
      styles: {},
      document: {
        id: "0:0",
        type: "DOCUMENT",
        children: [
          {
            id: "0:1",
            name: "Page",
            type: "CANVAS",
            visible: true,
            flowStartingPoints: [{ nodeId: "1:1", name: "Checkout flow" }],
            children: [screen([])],
          },
        ],
      },
    } as unknown as GetFileResponse;

    expect((await simplify(file)).flows).toEqual([{ name: "Checkout flow", startNodeId: "1:1" }]);
  });
});

describe("component intent", () => {
  it("derives variant axes from variant names when the set lives outside the fetched node", async () => {
    const instance = (id: string, componentId: string) => ({
      id,
      name: "Button",
      type: "INSTANCE",
      visible: true,
      componentId,
      absoluteBoundingBox: box(0, 0, 100, 40),
    });
    const raw = nodesResponse(screen([instance("1:2", "7:1"), instance("1:3", "7:2")]), {
      components: {
        "7:1": { key: "a", name: "Style=Primary, State=Default", componentSetId: "7:0" },
        "7:2": { key: "b", name: "Style=Secondary, State=Default", componentSetId: "7:0" },
      },
      componentSets: { "7:0": { key: "s", name: "Button", description: "" } },
    });
    const design = await simplify(raw);

    expect(design.componentSets["7:0"]).toEqual({
      id: "7:0",
      key: "s",
      name: "Button",
      variants: { Style: ["Primary", "Secondary"], State: ["Default"] },
    });
  });
});
