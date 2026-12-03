import type { Component, ComponentSet } from "@figma/rest-api-spec";

export interface SimplifiedPropertyDefinition {
  type: string;
  defaultValue: boolean | string;
  /** VARIANT only: every value the variant axis accepts. */
  options?: string[];
}

export interface SimplifiedComponentDefinition {
  id: string;
  key: string;
  name: string;
  description?: string;
  componentSetId?: string;
  propertyDefinitions?: Record<string, SimplifiedPropertyDefinition>;
}

export interface SimplifiedComponentSetDefinition {
  id: string;
  key: string;
  name: string;
  description?: string;
  propertyDefinitions?: Record<string, SimplifiedPropertyDefinition>;
  /**
   * Variant axes → values, read from the names of the variants present in this
   * payload ("Style=Primary, State=Hover"). Emitted only when the set's own
   * propertyDefinitions are unknown (the set lives outside the fetched node),
   * so it lists the values seen here, not necessarily every option.
   */
  variants?: Record<string, string[]>;
}

type RawPropertyDefinition = {
  type: string;
  defaultValue: boolean | string;
  variantOptions?: string[];
};

/**
 * Strip the #nodeId suffix from Figma property names.
 * "On Sale#341:0" → "On Sale"
 */
export function stripPropertyNameSuffix(name: string): string {
  const hashIndex = name.indexOf("#");
  return hashIndex === -1 ? name : name.substring(0, hashIndex);
}

// All four Figma property kinds carry design intent: VARIANT axes are the
// component's states (Style=Primary, State=Hover) and INSTANCE_SWAP slots say
// which nested component fills an icon/slot. Both map directly onto props of
// the component an implementation builds.
const PROPERTY_TYPES = new Set(["BOOLEAN", "TEXT", "VARIANT", "INSTANCE_SWAP"]);

/**
 * Simplify componentPropertyDefinitions from the raw Figma format to a flat
 * Record of property name → { type, defaultValue, options? }.
 */
export function simplifyPropertyDefinitions(
  definitions: Record<string, RawPropertyDefinition>,
): Record<string, SimplifiedPropertyDefinition> {
  const result: Record<string, SimplifiedPropertyDefinition> = {};
  for (const [name, def] of Object.entries(definitions)) {
    if (!PROPERTY_TYPES.has(def.type)) continue;
    const simplified: SimplifiedPropertyDefinition = {
      type: def.type.toLowerCase(),
      defaultValue: def.defaultValue,
    };
    if (def.variantOptions?.length) simplified.options = def.variantOptions;
    result[stripPropertyNameSuffix(name)] = simplified;
  }
  return result;
}

// Figma's reference keys renamed to the SimplifiedNode field they drive.
const REFERENCE_KEYS: Record<string, string> = {
  visible: "visible",
  characters: "text",
  mainComponent: "component",
};

/**
 * Simplify componentPropertyReferences from the raw Figma format: strip the
 * #nodeId suffixes and rename keys to the fields they control (`characters` →
 * `text`, `mainComponent` → `component` for instance-swap slots).
 */
export function simplifyPropertyReferences(
  references: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(references)) {
    const outputKey = REFERENCE_KEYS[key];
    if (outputKey) result[outputKey] = stripPropertyNameSuffix(value);
  }
  return result;
}

/**
 * Simplify instance componentProperties from the verbose Figma format to a flat
 * Record of property name → value. INSTANCE_SWAP values are component node ids,
 * resolvable through the COMPONENTS section.
 */
export function simplifyComponentProperties(
  properties: Record<string, { type: string; value: boolean | string }>,
): Record<string, boolean | string> {
  const result: Record<string, boolean | string> = {};
  for (const [name, prop] of Object.entries(properties)) {
    if (PROPERTY_TYPES.has(prop.type)) {
      result[stripPropertyNameSuffix(name)] = prop.value;
    }
  }
  return result;
}

/**
 * Remove unnecessary component properties and convert to simplified format.
 */
export function simplifyComponents(
  aggregatedComponents: Record<string, Component>,
  propertyDefinitions?: Record<string, Record<string, SimplifiedPropertyDefinition>>,
): Record<string, SimplifiedComponentDefinition> {
  return Object.fromEntries(
    Object.entries(aggregatedComponents).map(([id, comp]) => [
      id,
      {
        id,
        key: comp.key,
        name: comp.name,
        ...(comp.description && { description: comp.description }),
        componentSetId: comp.componentSetId,
        ...(propertyDefinitions?.[id] && {
          propertyDefinitions: propertyDefinitions[id],
        }),
      },
    ]),
  );
}

/**
 * Remove unnecessary component set properties and convert to simplified format.
 */
export function simplifyComponentSets(
  aggregatedComponentSets: Record<string, ComponentSet>,
  propertyDefinitions?: Record<string, Record<string, SimplifiedPropertyDefinition>>,
): Record<string, SimplifiedComponentSetDefinition> {
  return Object.fromEntries(
    Object.entries(aggregatedComponentSets).map(([id, set]) => [
      id,
      {
        id,
        key: set.key,
        name: set.name,
        ...(set.description && { description: set.description }),
        ...(propertyDefinitions?.[id] && {
          propertyDefinitions: propertyDefinitions[id],
        }),
      },
    ]),
  );
}

/**
 * Fill `variants` on every component set whose definitions weren't walked,
 * from its variant components' names. Free (no API call), and enough to model
 * the set as a component with one prop per axis.
 */
export function deriveVariantAxes(
  components: Record<string, SimplifiedComponentDefinition>,
  componentSets: Record<string, SimplifiedComponentSetDefinition>,
): void {
  for (const component of Object.values(components)) {
    const set = component.componentSetId ? componentSets[component.componentSetId] : undefined;
    if (!set || set.propertyDefinitions) continue;
    for (const pair of component.name.split(",")) {
      const [axis, value] = pair.split("=").map((part) => part.trim());
      if (!axis || value === undefined) continue;
      set.variants ??= {};
      const values = (set.variants[axis] ??= []);
      if (!values.includes(value)) values.push(value);
    }
  }
}
