/* global figma, __html__ */
// Writes the file's local variables in the shape of Figma's REST
// GET /v1/files/:key/variables/local response, which the MCP server reads via
// FIGMA_VARIABLES_FILE. The Plugin API exposes variables on every plan; the
// REST endpoint requires Enterprise — this plugin is the bridge.
figma.showUI(__html__, { width: 420, height: 320 });

(async () => {
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const variables = await figma.variables.getLocalVariablesAsync();
  const meta = { variables: {}, variableCollections: {} };
  for (const c of collections) {
    meta.variableCollections[c.id] = {
      id: c.id,
      name: c.name,
      modes: c.modes,
      defaultModeId: c.defaultModeId,
      variableIds: c.variableIds,
    };
  }
  for (const v of variables) {
    meta.variables[v.id] = {
      id: v.id,
      name: v.name,
      description: v.description,
      resolvedType: v.resolvedType,
      variableCollectionId: v.variableCollectionId,
      valuesByMode: v.valuesByMode,
    };
  }
  figma.ui.postMessage({
    fileName: figma.root.name,
    count: variables.length,
    json: JSON.stringify({ meta }, null, 2),
  });
})();
