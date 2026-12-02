/**
 * Which tool calls a native plugin's UI draws: only the ones its own plugin
 * made. A bundled plugin stamps every result it returns, partial updates
 * included, with `details.pichamberPlugin` (its `pichamber.ui` id). Results
 * from before the stamp are recognised by the plugin's own exact details
 * shape. A call still running with no details yet is the plugin's only while
 * the plugin is on.
 *
 * So a plugin that is off draws nothing new, another extension's tool of the
 * same name is never drawn as the plugin's (that extension can draw its own
 * with `details.pichamber.view`), and runs the plugin made keep drawing after
 * it is turned off: they are part of the session.
 */

export const PLUGIN_RESULT_KEY = 'pichamberPlugin';

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

/** The plugin that stamped a tool result, or null. */
export const resultPluginId = (metadata: unknown): string | null => {
  if (!isRecord(metadata)) return null;
  const id = metadata[PLUGIN_RESULT_KEY];
  return typeof id === 'string' && id.length > 0 ? id : null;
};

/** Details with no key outside `allowed`: an older result's exact shape. */
export const hasOnlyKeys = (metadata: unknown, allowed: readonly string[]): metadata is Record<string, unknown> => (
  isRecord(metadata) && Object.keys(metadata).every((key) => allowed.includes(key))
);

export interface PluginCall {
  pluginId: string;
  metadata: unknown;
  /** The plugin's own details from before it stamped them. */
  isLegacyResult?: (metadata: unknown) => boolean;
  /** For a call still running: whether the plugin is on. */
  working?: { pluginOn: boolean };
}

/** Whether the plugin made this tool call (see the module comment). */
export const pluginMadeCall = ({ pluginId, metadata, isLegacyResult, working }: PluginCall): boolean => {
  const stamp = resultPluginId(metadata);
  if (stamp) return stamp === pluginId;
  if (isLegacyResult?.(metadata)) return true;
  // The plugin stamps its first update, so unstamped details are another
  // extension's; before any details, only the plugin being on says whose.
  const noDetails = !isRecord(metadata) || Object.keys(metadata).length === 0;
  return Boolean(working?.pluginOn) && noDetails;
};
