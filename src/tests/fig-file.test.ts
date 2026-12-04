import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { zipSync, strToU8 } from "fflate";
import { compileSchema, encodeBinarySchema, parseSchema } from "kiwi-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FigmaService } from "~/services/figma.js";
import { getFigmaData } from "~/services/get-figma-data.js";

// A .fig is a ZIP whose canvas.fig carries its own Kiwi schema, so a test can
// write one with just the fields it exercises. Real files use the same shapes
// for these fields; the schema below is a subset of Figma's.
const SCHEMA = `
enum NodeType { NONE = 0; DOCUMENT = 1; CANVAS = 2; FRAME = 3; TEXT = 4; VECTOR = 5; SYMBOL = 6; INSTANCE = 7; VARIABLE_SET = 8; VARIABLE = 9; }
enum StackMode { NONE = 0; HORIZONTAL = 1; VERTICAL = 2; }
enum PaintType { SOLID = 0; }
enum ComponentPropType { BOOL = 0; TEXT = 1; INSTANCE_SWAP = 2; }
enum ComponentPropNodeField { VISIBLE = 0; TEXT_DATA = 1; OVERRIDDEN_SYMBOL_ID = 2; }
enum VariableDataType { BOOLEAN = 0; FLOAT = 1; STRING = 2; ALIAS = 3; COLOR = 4; }
enum VariableResolvedDataType { BOOLEAN = 0; FLOAT = 1; STRING = 2; COLOR = 3; }
enum VariableField { STACK_SPACING = 0; }
enum MessageType { NODE_CHANGES = 0; }
struct GUID { uint sessionID; uint localID; }
struct Color { float r; float g; float b; float a; }
struct Vector { float x; float y; }
struct Matrix { float m00; float m01; float m02; float m10; float m11; float m12; }
message ParentIndex { GUID guid = 1; string position = 2; }
message GUIDPath { GUID[] guids = 1; }
message VariableAlias { GUID guid = 1; }
message VariableAnyValue { bool boolValue = 1; float floatValue = 2; string stringValue = 3; VariableAlias alias = 4; Color colorValue = 5; }
message VariableData { VariableAnyValue value = 1; VariableDataType dataType = 2; }
message Paint { PaintType type = 1; Color color = 2; float opacity = 3; bool visible = 4; }
message TextData { string characters = 1; }
message ComponentPropValue { bool boolValue = 1; TextData textValue = 2; GUID guidValue = 3; }
message ComponentPropDef { GUID id = 1; string name = 2; ComponentPropValue initialValue = 3; ComponentPropType type = 4; }
message ComponentPropRef { GUID defID = 1; ComponentPropNodeField componentPropNodeField = 2; }
message ComponentPropAssignment { GUID defID = 1; ComponentPropValue value = 2; }
message SymbolOverride { GUIDPath guidPath = 1; Paint[] fillPaints = 2; }
message DerivedSymbolData { GUIDPath guidPath = 1; Vector size = 2; Matrix transform = 3; }
message SymbolData { GUID symbolID = 1; SymbolOverride[] symbolOverrides = 2; }
message VariableDataValuesEntry { GUID modeID = 1; VariableData variableData = 2; }
message VariableDataValues { VariableDataValuesEntry[] entries = 1; }
message VariableSetMode { GUID id = 1; string name = 2; }
message VariableConsumptionEntry { VariableData variableData = 1; VariableField variableField = 2; }
message VariableConsumptionMap { VariableConsumptionEntry[] entries = 1; }
message NodeChange {
  GUID guid = 1; ParentIndex parentIndex = 2; NodeType type = 3; string name = 4;
  Vector size = 5; Matrix transform = 6; Paint[] fillPaints = 7;
  StackMode stackMode = 8; float stackSpacing = 9;
  TextData textData = 10; float fontSize = 11;
  SymbolData symbolData = 12; DerivedSymbolData[] derivedSymbolData = 13;
  ComponentPropDef[] componentPropDefs = 14; ComponentPropRef[] componentPropRefs = 15;
  ComponentPropAssignment[] componentPropAssignments = 16;
  VariableAlias variableSetID = 17; VariableResolvedDataType variableResolvedType = 18;
  VariableDataValues variableDataValues = 19; VariableSetMode[] variableSetModes = 20;
  VariableConsumptionMap variableConsumptionMap = 21; bool internalOnly = 22;
}
message Message { MessageType type = 1; NodeChange[] nodeChanges = 2; string pasteFileKey = 3; }
`;

const FILE_KEY = "FILEKEY123";
const g = (sessionID: number, localID: number) => ({ sessionID, localID });
const under = (parent: [number, number], position: string) => ({
  guid: g(...parent),
  position,
});
const move = (x: number, y: number) => ({ m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y });
const solid = (r: number, gr: number, b: number) => ({
  type: "SOLID",
  color: { r, g: gr, b, a: 1 },
  opacity: 1,
  visible: true,
});

// A page with a Button component (text label, inside a frame, bound to a "Label" property, gap
// bound to a token) and a screen holding an instance of it that sets the
// label, overrides its fill, and was laid out wider than the component.
const NODES = [
  { guid: g(0, 0), type: "DOCUMENT", name: "Document" },
  { guid: g(0, 1), parentIndex: under([0, 0], "a"), type: "CANVAS", name: "Page" },
  // Figma keeps variables on a hidden internal canvas.
  { guid: g(0, 2), parentIndex: under([0, 0], "b"), type: "CANVAS", internalOnly: true },
  {
    guid: g(5, 1),
    parentIndex: under([0, 2], "a"),
    type: "VARIABLE_SET",
    name: "Layout",
    variableSetModes: [{ id: g(5, 0), name: "Value" }],
  },
  {
    guid: g(5, 2),
    parentIndex: under([0, 2], "b"),
    type: "VARIABLE",
    name: "spacing/2",
    variableSetID: { guid: g(5, 1) },
    variableResolvedType: "FLOAT",
    variableDataValues: {
      entries: [{ modeID: g(5, 0), variableData: { value: { floatValue: 8 }, dataType: "FLOAT" } }],
    },
  },
  {
    guid: g(1, 1),
    parentIndex: under([0, 1], "a"),
    type: "SYMBOL",
    name: "Button",
    size: { x: 100, y: 40 },
    transform: move(0, 0),
    stackMode: "HORIZONTAL",
    stackSpacing: 8,
    fillPaints: [solid(0, 0, 1)],
    componentPropDefs: [
      {
        id: g(1, 9),
        name: "Label",
        type: "TEXT",
        initialValue: { textValue: { characters: "Button" } },
      },
    ],
    variableConsumptionMap: {
      entries: [
        {
          variableField: "STACK_SPACING",
          variableData: { value: { alias: { guid: g(5, 2) } }, dataType: "ALIAS" },
        },
      ],
    },
  },
  // A frame between the component and its label: instance-scoped ids skip it.
  {
    guid: g(1, 3),
    parentIndex: under([1, 1], "a"),
    type: "FRAME",
    name: "Content",
    size: { x: 100, y: 40 },
    transform: move(0, 0),
  },
  {
    guid: g(1, 2),
    parentIndex: under([1, 3], "a"),
    type: "TEXT",
    name: "Label",
    size: { x: 50, y: 20 },
    transform: move(10, 10),
    fontSize: 16,
    textData: { characters: "Button" },
    fillPaints: [solid(1, 1, 1)],
    componentPropRefs: [{ defID: g(1, 9), componentPropNodeField: "TEXT_DATA" }],
  },
  {
    guid: g(2, 1),
    parentIndex: under([0, 1], "b"),
    type: "FRAME",
    name: "Screen",
    size: { x: 390, y: 800 },
    transform: move(500, 0),
  },
  {
    guid: g(2, 2),
    parentIndex: under([2, 1], "a"),
    type: "INSTANCE",
    name: "CTA",
    size: { x: 200, y: 40 },
    transform: move(20, 30),
    componentPropAssignments: [{ defID: g(1, 9), value: { textValue: { characters: "Comprar" } } }],
    symbolData: {
      symbolID: g(1, 1),
      symbolOverrides: [{ guidPath: { guids: [g(1, 2)] }, fillPaints: [solid(1, 0, 0)] }],
    },
    derivedSymbolData: [
      { guidPath: { guids: [g(1, 2)] }, size: { x: 70, y: 20 }, transform: move(12, 10) },
    ],
  },
];

/** `fig-kiwi`, a version, then the deflated schema and message, each length-prefixed. */
function figFile(fileKey: string | undefined = FILE_KEY): Uint8Array {
  const schema = parseSchema(SCHEMA);
  const message = compileSchema(schema).encodeMessage({
    type: "NODE_CHANGES",
    pasteFileKey: fileKey,
    nodeChanges: NODES,
  });
  const chunks = [deflateRawSync(encodeBinarySchema(schema)), deflateRawSync(message)];
  const canvas = new Uint8Array(12 + chunks.reduce((sum, c) => sum + 4 + c.length, 0));
  const view = new DataView(canvas.buffer);
  canvas.set(strToU8("fig-kiwi"));
  view.setUint32(8, 1, true);
  let offset = 12;
  for (const chunk of chunks) {
    view.setUint32(offset, chunk.length, true);
    canvas.set(chunk, offset + 4);
    offset += 4 + chunk.length;
  }
  return zipSync({
    "canvas.fig": canvas,
    "meta.json": strToU8(
      JSON.stringify({ file_name: "Design", exported_at: "2026-12-03T18:00:00.000Z" }),
    ),
  });
}

type RestNode = {
  id: string;
  type: string;
  characters?: string;
  fills: Array<{ color: Record<string, number> }>;
  absoluteBoundingBox: Record<string, number>;
  componentProperties?: Record<string, unknown>;
  componentPropertyReferences?: Record<string, string>;
  children?: RestNode[];
};

const noAuth = { figmaApiKey: "", figmaOAuthToken: "", useOAuth: false };
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "framelink-fig-"));
  await writeFile(join(dir, "design.fig"), figFile());
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("saved .fig files", () => {
  it("serves a Figma link from the saved copy, instances expanded as REST returns them", async () => {
    const service = new FigmaService(noAuth, { figFiles: [dir] });
    const { data, origin } = await service.getRawNode(FILE_KEY, "2:1");

    expect(origin).toMatchObject({ kind: "fig", path: join(dir, "design.fig") });
    const cta = (data.nodes["2:1"]!.document as unknown as RestNode).children![0];
    expect(cta).toMatchObject({ type: "INSTANCE", componentId: "1:1", layoutMode: "HORIZONTAL" });
    expect(cta.componentProperties).toEqual({ "Label#1:9": { type: "TEXT", value: "Comprar" } });

    // Inside the instance: REST's id scheme, the property's text, the
    // instance's fill override, and the layout computed for this instance.
    const label = cta.children![0].children![0];
    expect(label.id).toBe("I2:2;1:2");
    expect(label.characters).toBe("Comprar");
    expect(label.fills[0].color).toMatchObject({ r: 1, g: 0, b: 0 });
    expect(label.absoluteBoundingBox).toEqual({ x: 532, y: 40, width: 70, height: 20 });
    expect(label.componentPropertyReferences).toEqual({ characters: "Label#1:9" });

    // The same node asked for by its own id, as a link or an image export does.
    const direct = await service.getRawNode(FILE_KEY, "I2:2;1:2");
    expect(direct.data.nodes["I2:2;1:2"]!.document).toMatchObject({ characters: "Comprar" });
  });

  it("names design tokens with no variables API", async () => {
    const service = new FigmaService(noAuth, { figFiles: [dir] });
    const { formatted } = await getFigmaData(service, { fileKey: FILE_KEY, nodeId: "2:2" }, "yaml");

    expect(formatted).toContain("gap: spacing/2");
    expect(formatted).toMatch(/spacing\/2:\s+collection: Layout\s+type: float\s+value: 8/);
    expect(formatted).toContain("Read from a local copy of the file");
  });

  // With no copy and no API credentials nothing can answer, and a model told
  // only "not found" builds the screen from guesswork. The read must stop the
  // task until the user provides the file.
  it("stops until the user provides the file, then reads the copy they point at", async () => {
    const service = new FigmaService(noAuth, { figFiles: [], pluginPort: 0 });
    await expect(service.getRawNode(FILE_KEY, "2:1")).rejects.toThrow(/^STOP.*Save local copy/s);

    await service.useFigFile(join(dir, "design.fig"));
    const { origin } = await service.getRawNode(FILE_KEY, "2:1");
    expect(origin).toMatchObject({ kind: "fig", path: join(dir, "design.fig") });
  });

  // The usual request names screens by page and frame, with no link. Some
  // saved copies record no file key, and the key handed back must still
  // address them.
  it("serves a copy that records no file key when the user gives no link", async () => {
    const path = join(dir, "unkeyed.fig");
    await writeFile(path, figFile(undefined));
    const service = new FigmaService(noAuth, { figFiles: [], pluginPort: 0 });

    const { fileKey } = await service.useFigFile(path);
    const { origin } = await service.getRawNode(fileKey, "2:1");
    expect(origin).toMatchObject({ kind: "fig", path });
  });
});
