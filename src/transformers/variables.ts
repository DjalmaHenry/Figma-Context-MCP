import type {
  LocalVariable,
  LocalVariableCollection,
  Node as FigmaDocumentNode,
  Paint,
  RGBA,
  VariableAlias,
} from "@figma/rest-api-spec";
import { isVisible } from "~/utils/common.js";

/**
 * Design-token bindings on a node: CSS-ish property → Figma variable id. The
 * walk records raw ids; `applyVariableNames` swaps them for the variable names
 * once the lookup is known, so the walker stays free of IO.
 */
export type VariableBindings = Record<string, string>;

/**
 * A variable as surfaced to the consumer. `value` for single-mode collections,
 * `values` keyed by mode name otherwise (e.g. Light/Dark) — the mode table is
 * what lets an implementation emit one CSS custom property per token with
 * per-theme overrides instead of hardcoding the resolved color.
 */
export interface SimplifiedVariable {
  collection?: string;
  type?: string;
  value?: string | number | boolean;
  values?: Record<string, string | number | boolean>;
}

export interface VariableLookup {
  variables: Record<string, Pick<LocalVariable, "name"> & Partial<LocalVariable>>;
  collections: Record<string, Partial<LocalVariableCollection>>;
}

type BoundVariables = Record<string, unknown>;

const PADDING_SIDES = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;
const RADIUS_CORNERS = [
  "topLeftRadius",
  "topRightRadius",
  "bottomRightRadius",
  "bottomLeftRadius",
] as const;
const RECT_RADIUS_CORNERS = [
  "RECTANGLE_TOP_LEFT_CORNER_RADIUS",
  "RECTANGLE_TOP_RIGHT_CORNER_RADIUS",
  "RECTANGLE_BOTTOM_RIGHT_CORNER_RADIUS",
  "RECTANGLE_BOTTOM_LEFT_CORNER_RADIUS",
] as const;
const STROKE_SIDES = ["top", "right", "bottom", "left"] as const;

// Typography fields are arrays (one alias per styled text segment). The first
// segment is the node's base style, which is what `textStyle` describes.
const TEXT_FIELDS = [
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontWeight",
  "letterSpacing",
  "lineHeight",
  "paragraphSpacing",
  "paragraphIndent",
] as const;

const DIRECT_FIELDS: Record<string, string> = {
  itemSpacing: "gap",
  minWidth: "minWidth",
  maxWidth: "maxWidth",
  minHeight: "minHeight",
  maxHeight: "maxHeight",
  opacity: "opacity",
  characters: "text",
};

function aliasId(value: unknown): string | undefined {
  if (Array.isArray(value)) return aliasId(value[0]);
  if (value && typeof value === "object" && (value as VariableAlias).type === "VARIABLE_ALIAS") {
    return (value as VariableAlias).id;
  }
  return undefined;
}

// Four sides bound to one variable collapse to a single shorthand key, matching
// how the layout already emits `padding` / `borderRadius` as CSS shorthands.
function collapseSides(
  out: VariableBindings,
  shorthand: string,
  ids: (string | undefined)[],
  longhands: readonly string[],
): void {
  if (ids.every((id) => id === undefined)) return;
  if (ids.every((id) => id === ids[0])) {
    out[shorthand] = ids[0]!;
    return;
  }
  ids.forEach((id, i) => {
    if (id) out[longhands[i]] = id;
  });
}

// The topmost visible paint is what renders, so only its binding is the
// token. A bound paint underneath an unbound one is covered — naming it would
// point the consumer at a token whose color isn't what shows.
function paintVariable(paints: unknown): string | undefined {
  if (!Array.isArray(paints)) return undefined;
  const top = (paints as Paint[]).filter(isVisible).at(-1) as
    | (Paint & { boundVariables?: { color?: VariableAlias } })
    | undefined;
  return aliasId(top?.boundVariables?.color);
}

export function collectVariableBindings(node: FigmaDocumentNode): VariableBindings | undefined {
  const bound = ("boundVariables" in node ? node.boundVariables : undefined) as
    | BoundVariables
    | undefined;
  const out: VariableBindings = {};

  const fill = paintVariable("fills" in node ? node.fills : undefined);
  if (fill) out.fill = fill;
  const stroke = paintVariable("strokes" in node ? node.strokes : undefined);
  if (stroke) out.stroke = stroke;

  if (!bound) return Object.keys(out).length ? out : undefined;

  const effect = aliasId(bound.effects);
  if (effect) out.effect = effect;

  for (const [field, key] of Object.entries(DIRECT_FIELDS)) {
    const id = aliasId(bound[field]);
    if (id) out[key] = id;
  }

  // Between wrapped lines: rows for a horizontal layout, columns for a vertical one.
  const lineGap = aliasId(bound.counterAxisSpacing);
  if (lineGap) {
    const vertical = "layoutMode" in node && node.layoutMode === "VERTICAL";
    out[vertical ? "columnGap" : "rowGap"] = lineGap;
  }

  const size = bound.size as Record<string, unknown> | undefined;
  const width = aliasId(size?.x);
  const height = aliasId(size?.y);
  if (width) out.width = width;
  if (height) out.height = height;

  collapseSides(
    out,
    "padding",
    PADDING_SIDES.map((side) => aliasId(bound[side])),
    PADDING_SIDES,
  );

  const rectRadii = bound.rectangleCornerRadii as Record<string, unknown> | undefined;
  collapseSides(
    out,
    "borderRadius",
    RADIUS_CORNERS.map(
      (corner, i) => aliasId(bound[corner]) ?? aliasId(rectRadii?.[RECT_RADIUS_CORNERS[i]]),
    ),
    RADIUS_CORNERS,
  );

  const strokeWeights = bound.individualStrokeWeights as Record<string, unknown> | undefined;
  collapseSides(
    out,
    "strokeWeight",
    // The REST API keys these BORDER_TOP_WEIGHT…; older payloads used top….
    STROKE_SIDES.map(
      (side) =>
        aliasId(strokeWeights?.[`BORDER_${side.toUpperCase()}_WEIGHT`]) ??
        aliasId(strokeWeights?.[side]),
    ),
    STROKE_SIDES.map((side) => `strokeWeight-${side}`),
  );

  for (const field of TEXT_FIELDS) {
    const id = aliasId(bound[field]);
    if (id) out[field] = id;
  }

  return Object.keys(out).length ? out : undefined;
}

/**
 * Display name for a variable the lookup can't name. Figma ids are
 * `VariableID:<local>` or `VariableID:<libraryKey>/<local>`; the library key is
 * a 40-char hash that costs tokens and carries no meaning to the consumer, so
 * only its first 6 chars are kept to keep ids from different libraries apart.
 */
function unresolvedVariableName(id: string): string {
  const bare = id.replace(/^VariableID:/, "");
  const slash = bare.indexOf("/");
  return slash === -1 ? `var:${bare}` : `var:${bare.slice(0, 6)}/${bare.slice(slash + 1)}`;
}

function formatColor({ r, g, b, a }: RGBA): string {
  const to255 = (v: number) => Math.round(v * 255);
  if (a === undefined || a >= 1) {
    const hex = [r, g, b].map((v) => to255(v).toString(16).padStart(2, "0")).join("");
    return `#${hex.toUpperCase()}`;
  }
  return `rgba(${to255(r)}, ${to255(g)}, ${to255(b)}, ${Math.round(a * 100) / 100})`;
}

function formatValue(value: unknown, lookup: VariableLookup): string | number | boolean {
  if (typeof value === "number") return Math.round(value * 100) / 100;
  if (typeof value === "string" || typeof value === "boolean") return value;
  const alias = aliasId(value);
  if (alias) {
    // An alias to another token is the useful fact ("brand/primary" → "blue/500"),
    // so surface the target's name rather than chasing it to a raw value.
    return `{${lookup.variables[alias]?.name ?? unresolvedVariableName(alias)}}`;
  }
  return formatColor(value as RGBA);
}

function describeVariable(id: string, lookup: VariableLookup): SimplifiedVariable | undefined {
  const variable = lookup.variables[id];
  if (!variable?.valuesByMode) return undefined;
  const collection = variable.variableCollectionId
    ? lookup.collections[variable.variableCollectionId]
    : undefined;
  const result: SimplifiedVariable = {};
  if (collection?.name) result.collection = collection.name;
  if (variable.resolvedType) result.type = variable.resolvedType.toLowerCase();

  const modeName = (modeId: string) =>
    collection?.modes?.find((m) => m.modeId === modeId)?.name ?? modeId;
  const entries = Object.entries(variable.valuesByMode);
  if (entries.length === 1) {
    result.value = formatValue(entries[0][1], lookup);
  } else {
    result.values = Object.fromEntries(
      entries.map(([modeId, value]) => [modeName(modeId), formatValue(value, lookup)]),
    );
  }
  return result;
}

// Exact id match only. A library variable appears in a consuming file as
// `VariableID:<libraryKey>/<local>`; matching it by its local part against an
// export would collide with the consumer's own small local ids (`5:30` exists
// in nearly every file) and name the binding after an unrelated variable.
function findVariable(id: string, lookup: VariableLookup | undefined) {
  const variable = lookup?.variables[id];
  return variable ? { id, variable } : undefined;
}

/**
 * Rewrite raw ids on every node body to names: `vars` (property → variable) and
 * `modes` (collection → mode, the explicit variable-mode overrides such as a
 * frame set to Dark). Returns the definitions of every referenced variable,
 * keyed by the same name.
 *
 * Bindings the lookup can't name are dropped, and counted so the caller can
 * say so. An opaque `var:5:30` costs about as many tokens as a real name while
 * telling the consumer almost nothing it can act on — the resolved value is
 * already in the node's style — so emitting it would grow every payload by a
 * double-digit percentage to carry noise.
 *
 * Maps are rewritten in place, and a body shared by reference (element dedup
 * copies shallowly) would otherwise be rewritten twice — the second pass would
 * look the already-rewritten name up as an id. `seen` makes the pass idempotent.
 */
/**
 * Variable names are unique only within a collection, so two collections (or
 * two libraries) can both have `color/primary`. The first one referenced keeps
 * the bare name; a different variable with the same name is qualified with its
 * collection, so `vars` and `VARIABLES` never point at the wrong token.
 */
function displayName(id: string, lookup: VariableLookup, owners: Map<string, string>): string {
  const variable = lookup.variables[id];
  let name = variable.name;
  const owner = owners.get(name);
  if (owner !== undefined && owner !== id) {
    const collection = variable.variableCollectionId
      ? lookup.collections[variable.variableCollectionId]?.name
      : undefined;
    name = `${collection ?? id}/${variable.name}`;
  }
  owners.set(name, id);
  return name;
}

export function applyVariableNames(
  holders: Iterable<{ vars?: VariableBindings; modes?: Record<string, string> }>,
  lookup: VariableLookup | undefined,
): { definitions: Record<string, SimplifiedVariable>; dropped: number } {
  const definitions: Record<string, SimplifiedVariable> = {};
  const seen = new Set<Record<string, string>>();
  const owners = new Map<string, string>();
  let dropped = 0;
  // A token that aliases another is listed with the target's name, so the
  // target is listed too, transitively: without it a semantic token such as
  // `{neutral/50}` names a value the reader cannot find, and the model falls
  // back to copying resolved hex values with no token behind them.
  const define = (id: string, name: string) => {
    if (name in definitions) return;
    const def = describeVariable(id, lookup!);
    if (!def) return;
    definitions[name] = def;
    for (const value of Object.values(lookup!.variables[id].valuesByMode ?? {})) {
      const target = aliasId(value);
      const targetName = target && lookup!.variables[target]?.name;
      if (targetName) define(target, targetName);
    }
  };
  for (const holder of holders) {
    if (holder.vars && !seen.has(holder.vars)) {
      for (const [prop, id] of Object.entries(holder.vars)) {
        const found = findVariable(id, lookup);
        if (!found || !lookup) {
          delete holder.vars[prop];
          dropped++;
          continue;
        }
        const name = displayName(found.id, lookup, owners);
        holder.vars[prop] = name;
        define(found.id, name);
      }
      seen.add(holder.vars);
      if (Object.keys(holder.vars).length === 0) delete holder.vars;
    }

    if (holder.modes && !seen.has(holder.modes)) {
      const named: Record<string, string> = {};
      for (const [collectionId, modeId] of Object.entries(holder.modes)) {
        const collection = lookup?.collections[collectionId];
        const mode = collection?.modes?.find((m) => m.modeId === modeId);
        if (collection?.name && mode) named[collection.name] = mode.name;
        else dropped++;
      }
      if (Object.keys(named).length) {
        holder.modes = named;
        seen.add(named);
      } else {
        delete holder.modes;
      }
    }
  }
  return { definitions, dropped };
}

/**
 * Build a lookup from whatever variables export a team has on disk. Exports
 * differ in shape — the REST response (`{ meta: { variables, variableCollections } }`),
 * plugin dumps (arrays of variables, collections nesting their variables) —
 * but all of them carry Figma's own objects, and those are recognizable by id
 * prefix: `VariableID:` for a variable, `VariableCollectionId:` for a
 * collection. So rather than special-casing each shape, walk the JSON and
 * collect every such object. A flat `{ "VariableID:1:2": "color/primary" }`
 * map is also accepted.
 */
export function parseVariableLookup(json: unknown): VariableLookup {
  const lookup: VariableLookup = { variables: {}, collections: {} };
  const visit = (value: unknown, key?: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item));
      return;
    }
    if (typeof value === "string" && key?.startsWith("VariableID:")) {
      lookup.variables[key] ??= { name: value };
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    // REST maps key objects by id; plugin arrays carry the id inside.
    const id = typeof record.id === "string" ? record.id : key;
    if (typeof record.name === "string" && id?.startsWith("VariableID:")) {
      lookup.variables[id] = record as VariableLookup["variables"][string];
    } else if (typeof record.name === "string" && id?.startsWith("VariableCollectionId:")) {
      lookup.collections[id] = record as VariableLookup["collections"][string];
    }
    for (const [childKey, child] of Object.entries(record)) {
      if (childKey !== "valuesByMode") visit(child, childKey);
    }
  };
  visit(json);
  return lookup;
}

export function droppedBindingsNote(dropped: number, problems: string[]): string {
  const why = problems.length
    ? problems.join("; ")
    : "they are not in the variables lookup (library variables are named only by the variables API)";
  return (
    `${dropped} design-token bindings omitted because their variable names are unknown: ${why}. ` +
    `Resolved values are still exact. To get token names, export variables with the bundled ` +
    `Figma plugin (figma-plugin/export-variables) and set FIGMA_VARIABLES_FILE.`
  );
}
