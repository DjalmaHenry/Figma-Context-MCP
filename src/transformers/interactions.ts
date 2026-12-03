import type {
  Action,
  Interaction,
  Node as FigmaDocumentNode,
  Transition,
  Trigger,
} from "@figma/rest-api-spec";

/**
 * One prototype wire, flattened to what an implementation needs: what the user
 * does (`on`), what happens (`do`), and where it goes (`to`, a node id). An
 * interaction with several actions becomes several entries — each is one
 * handler in code. Destination names live once in the design-level
 * `prototypeDestinations` map instead of being repeated on every wire.
 */
export interface SimplifiedInteraction {
  on: string;
  do: string;
  to?: string;
  url?: string;
  transition?: string;
  preserveScroll?: boolean;
}

/**
 * The REST spec documents timeouts, delays and transition durations as
 * milliseconds, but the API has been observed returning seconds (0.3 for a
 * 300ms dissolve), matching the Plugin API. No real prototype waits 30ms or
 * animates for 30s, so values under 30 are read as seconds — correct whichever
 * unit the API settles on.
 */
function toMs(value: number): number {
  return Math.round(value < 30 ? value * 1000 : value);
}

function describeTrigger(trigger: Trigger): string {
  const base = trigger.type.toLowerCase().replace(/^on_/, "");
  switch (trigger.type) {
    case "AFTER_TIMEOUT":
      return `${base} ${toMs(trigger.timeout)}ms`;
    case "MOUSE_ENTER":
    case "MOUSE_LEAVE":
    case "MOUSE_UP":
    case "MOUSE_DOWN":
      return trigger.delay ? `${base} delay=${toMs(trigger.delay)}ms` : base;
    case "ON_KEY_DOWN":
      return `${base} ${trigger.keyCodes.join("+")}`;
    case "ON_MEDIA_HIT":
      return `${base} ${trigger.mediaHitTime}s`;
    default:
      return base;
  }
}

function describeTransition(transition: Transition | null): string | undefined {
  if (!transition) return undefined;
  const parts = [transition.type.toLowerCase()];
  if ("direction" in transition) parts.push(transition.direction.toLowerCase());
  parts.push(`${toMs(transition.duration)}ms`);
  const easing = transition.easing?.type;
  if (easing) parts.push(easing.toLowerCase());
  return parts.join(" ");
}

function simplifyAction(on: string, action: Action): SimplifiedInteraction {
  switch (action.type) {
    case "NODE": {
      const result: SimplifiedInteraction = { on, do: action.navigation.toLowerCase() };
      if (action.destinationId) result.to = action.destinationId;
      const transition = describeTransition(action.transition);
      if (transition) result.transition = transition;
      if (action.preserveScrollPosition) result.preserveScroll = true;
      return result;
    }
    case "URL":
      return { on, do: "open_url", url: action.url };
    case "UPDATE_MEDIA_RUNTIME":
      return { on, do: `media_${action.mediaAction.toLowerCase()}` };
    case "SET_VARIABLE":
      return { on, do: "set_variable" };
    case "SET_VARIABLE_MODE":
      return { on, do: "set_variable_mode" };
    case "CONDITIONAL":
      return { on, do: "conditional" };
    default:
      return { on, do: action.type.toLowerCase() };
  }
}

export function simplifyInteractions(node: FigmaDocumentNode): SimplifiedInteraction[] | undefined {
  const interactions = "interactions" in node ? (node.interactions as Interaction[]) : undefined;
  const result: SimplifiedInteraction[] = [];
  for (const interaction of interactions ?? []) {
    if (!interaction.trigger) continue;
    const on = describeTrigger(interaction.trigger);
    for (const action of interaction.actions ?? []) {
      result.push(simplifyAction(on, action));
    }
  }

  // Files last edited before multi-action prototyping only carry the
  // deprecated single click-through destination.
  if (result.length === 0 && "transitionNodeID" in node && node.transitionNodeID) {
    result.push({ on: "click", do: "navigate", to: node.transitionNodeID });
  }

  return result.length ? result : undefined;
}
