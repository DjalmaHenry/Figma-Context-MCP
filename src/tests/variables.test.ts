import { describe, expect, it } from "vitest";
import type { Node as FigmaNode } from "@figma/rest-api-spec";
import {
  applyVariableNames,
  collectVariableBindings,
  parseVariableLookup,
} from "~/transformers/variables.js";

const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

const node = (overrides: Record<string, unknown>) =>
  ({ id: "1:1", type: "FRAME", ...overrides }) as unknown as FigmaNode;

const lookup = parseVariableLookup({
  meta: {
    variableCollections: {
      "VariableCollectionId:1:0": {
        id: "VariableCollectionId:1:0",
        name: "Theme",
        modes: [
          { modeId: "1:0", name: "Light" },
          { modeId: "1:1", name: "Dark" },
        ],
      },
    },
    variables: {
      "VariableID:1:1": {
        id: "VariableID:1:1",
        name: "color/surface",
        resolvedType: "COLOR",
        variableCollectionId: "VariableCollectionId:1:0",
        valuesByMode: { "1:0": { r: 1, g: 1, b: 1, a: 1 }, "1:1": alias("VariableID:1:3") },
      },
      "VariableID:1:2": { id: "VariableID:1:2", name: "space/16", valuesByMode: { "1:0": 16 } },
      "VariableID:1:3": { id: "VariableID:1:3", name: "gray/900", valuesByMode: { "1:0": 0 } },
    },
  },
});

describe("collectVariableBindings", () => {
  it("reads paint-level color bindings and collapses four equal paddings into one", () => {
    const bindings = collectVariableBindings(
      node({
        fills: [
          { type: "SOLID", visible: true, boundVariables: { color: alias("VariableID:1:1") } },
        ],
        boundVariables: {
          paddingTop: alias("VariableID:1:2"),
          paddingRight: alias("VariableID:1:2"),
          paddingBottom: alias("VariableID:1:2"),
          paddingLeft: alias("VariableID:1:2"),
          itemSpacing: alias("VariableID:1:2"),
        },
      }),
    );

    expect(bindings).toEqual({
      fill: "VariableID:1:1",
      padding: "VariableID:1:2",
      gap: "VariableID:1:2",
    });
  });
});

describe("applyVariableNames", () => {
  it("names bindings and modes, and defines each token per mode with aliases by name, alias targets included", () => {
    const body = {
      vars: { fill: "VariableID:1:1", gap: "VariableID:1:2" },
      modes: { "VariableCollectionId:1:0": "1:1" },
    };
    const { definitions, dropped } = applyVariableNames([body], lookup);

    expect(body).toEqual({
      vars: { fill: "color/surface", gap: "space/16" },
      modes: { Theme: "Dark" },
    });
    expect(definitions["color/surface"]).toEqual({
      collection: "Theme",
      type: "color",
      values: { Light: "#FFFFFF", Dark: "{gray/900}" },
    });
    // Bound by no node, listed because a listed token aliases it.
    expect(definitions["gray/900"]).toEqual({ value: 0 });
    expect(dropped).toBe(0);
  });

  // An opaque id costs as much as a name but tells the consumer nothing it can
  // act on, so unresolved bindings are dropped — and counted for the note.
  it("drops bindings it cannot name and reports how many", () => {
    const body = { vars: { fill: "VariableID:9:9" } };
    const { dropped } = applyVariableNames([body], undefined);

    expect(body).toEqual({});
    expect(dropped).toBe(1);
  });

  // Names are unique only per collection; two same-named tokens must not share
  // one VARIABLES entry, or one node's binding points at the other's values.
  it("qualifies a same-named variable from another collection", () => {
    const twoCollections = parseVariableLookup({
      variableCollections: {
        "VariableCollectionId:1:0": { id: "VariableCollectionId:1:0", name: "Brand A" },
        "VariableCollectionId:2:0": { id: "VariableCollectionId:2:0", name: "Brand B" },
      },
      variables: {
        "VariableID:1:1": {
          id: "VariableID:1:1",
          name: "primary",
          variableCollectionId: "VariableCollectionId:1:0",
          valuesByMode: { m: 1 },
        },
        "VariableID:2:1": {
          id: "VariableID:2:1",
          name: "primary",
          variableCollectionId: "VariableCollectionId:2:0",
          valuesByMode: { m: 2 },
        },
      },
    });
    const a = { vars: { gap: "VariableID:1:1" } };
    const b = { vars: { gap: "VariableID:2:1" } };
    const { definitions } = applyVariableNames([a, b], twoCollections);

    expect([a.vars.gap, b.vars.gap]).toEqual(["primary", "Brand B/primary"]);
    expect(definitions["Brand B/primary"].value).toBe(2);
  });
});

describe("parseVariableLookup", () => {
  it("accepts plugin-style arrays and flat id→name maps", () => {
    const fromArray = parseVariableLookup({
      collections: [{ id: "VariableCollectionId:2:0", name: "Brand", modes: [] }],
      variables: [{ id: "VariableID:2:1", name: "brand/primary" }],
    });
    const fromMap = parseVariableLookup({ "VariableID:3:1": "radius/md" });

    expect(fromArray.variables["VariableID:2:1"].name).toBe("brand/primary");
    expect(fromArray.collections["VariableCollectionId:2:0"].name).toBe("Brand");
    expect(fromMap.variables["VariableID:3:1"].name).toBe("radius/md");
  });
});
